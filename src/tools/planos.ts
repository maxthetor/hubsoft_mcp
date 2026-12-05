import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HubsoftClient } from "../client.js";
import { API, fail } from "../util.js";
import { carimbo, gravarCsv, pausar, vez } from "../exportar.js";
import { auditar, diff, responder } from "./cpe.js";

/**
 * Planos (serviços) e sua composição FISCAL — ROTAS INTERNAS, NÃO DOCUMENTADAS.
 * São as rotas da tela Configurações › Geral › Serviços / Planos (mesmo host e mesmo token Bearer):
 *   GET /api/v1/configuracao/geral/servico/{id}       plano completo com servico_composicao[]
 *   GET /api/v1/configuracao/geral/servico/{id}/edit  plano + listas de opções (CSTs, documentos, NFS-e…)
 *   PUT /api/v1/configuracao/geral/servico/{id}       salvar (formato do corpo AINDA NÃO CONFIRMADO)
 * A API de integração (configuracao/servico) só traz id/descrição/valor, sem a parte fiscal.
 */
export const ROTA_PLANO = "/api/v1/configuracao/geral/servico";

/**
 * Gravação confirmada no código da tela (ServicoController, 05/12/2026): o plano é carregado por
 * GET {id}/edit (chave `servico`) e salvo com `new servico.byId(servico).$update({id})`, ou seja,
 * PUT {id} com o objeto `servico` PURO no corpo (JSON; o AngularJS só remove as chaves `$$…`).
 */

const AVISO_ROTA = "Rota interna do Hubsoft, não documentada (fora de /api/v1/integracao): pode mudar sem aviso.";
const AVISO_EFEITO =
  "Alterar a composição muda só as PRÓXIMAS faturas/notas deste plano; notas e faturas já emitidas não mudam.";

// ---------------------------------------------------------------- tipos de documento fiscal

/**
 * Os ids de id_tipo_documento_fiscal MUDAM DE BASE PARA BASE (NFCom = 36 na base_pj, 27 na base_pf).
 * O documento é identificado pelo código de tipo_documento_fiscal ("62" NFCom, "0" fatura, "iss" NFS-e…).
 * O mapa por id só é usado quando o objeto não vem na resposta (ids vistos na base_pj).
 */
export const COD = { NFCOM: "62", NFSE: "iss", FATURA_SERVICOS: "0", NFE: "55" } as const;
const COD_POR_ID_PJ: Record<number, string> = { 36: "62", 8: "iss", 7: "0", 4: "21", 5: "22", 6: "55", 9: "nenhum" };
const NOME_COD: Record<string, string> = {
  "62": "62 - NFCom",
  iss: "NFS-e",
  "0": "0 - Fatura de Serviços",
  "21": "21 - NF de Serviço de Comunicação",
  "22": "22 - NF de Serviço de Telecomunicação",
  "55": "55 - NF-e",
  nenhum: "Nenhum",
};

/** Código do documento fiscal do item ("62", "0", "iss", "55"…), ou null. */
export function codigoDoc(item: any): string | null {
  const o = item?.tipo_documento_fiscal;
  if (o && typeof o === "object") {
    if (o.codigo !== undefined && o.codigo !== null && o.codigo !== "") return String(o.codigo).trim().toLowerCase();
    const d = String(o.descricao ?? o.display ?? "");
    if (/nfs-?e|servi[cç]o eletr/i.test(d)) return COD.NFSE;
    if (/nfcom/i.test(d)) return COD.NFCOM;
    if (/fatura de servi/i.test(d)) return COD.FATURA_SERVICOS;
  }
  const id = num(item?.id_tipo_documento_fiscal);
  return id !== null ? (COD_POR_ID_PJ[id] ?? null) : null;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : null;
};
const quase = (a: number | null, b: number) => a !== null && Math.abs(a - b) < 0.0001;

// ---------------------------------------------------------------- leitura

/** Extrai o plano de respostas {servico: {...}}, {data: {...}} ou o próprio objeto. */
export function extrairPlano(body: any): any {
  if (!body || typeof body !== "object") return undefined;
  if (Array.isArray(body.servico_composicao) || "id_servico" in body) return body;
  for (const k of ["servico", "data", "dados", "plano"]) {
    const v = body[k];
    if (v && typeof v === "object" && !Array.isArray(v)) return extrairPlano(v) ?? v;
  }
  return undefined;
}

async function obterInterno(hs: HubsoftClient, rota: string) {
  await vez(hs.config.baseUrl);
  const r = await hs.raw("GET", rota);
  if (r.status === 429) pausar(hs.config.baseUrl, r.retryAfter ?? 1);
  return r;
}

function dicaPermissao(status: number) {
  return status === 401 || status === 403
    ? "Sem acesso à rota interna de planos: o usuário do MCP precisa da permissão de Configurações › Serviços no Hubsoft."
    : undefined;
}

export async function lerPlano(hs: HubsoftClient, id: number) {
  const r = await obterInterno(hs, `${ROTA_PLANO}/${id}`);
  const plano = r.ok ? extrairPlano(r.body) : undefined;
  return {
    http_status: r.status,
    plano,
    ...(r.ok && plano ? {} : { resposta: r.body, dica: dicaPermissao(r.status), retry_after: r.retryAfter }),
  };
}

const composicao = (plano: any): any[] => (Array.isArray(plano?.servico_composicao) ? plano.servico_composicao : []);

function docDisplay(item: any) {
  const id = num(item?.id_tipo_documento_fiscal);
  const obj = item?.tipo_documento_fiscal;
  const cod = codigoDoc(item);
  const texto = obj?.display ?? obj?.descricao ?? (cod ? NOME_COD[cod] : undefined);
  return id === null ? null : `${id}${texto ? ` = ${texto}` : ""}`;
}

function servicoNfse(item: any) {
  const s = item?.servico_nfse;
  if (!s && item?.id_servico_nfse == null) return null;
  return {
    id: item?.id_servico_nfse ?? s?.id_servico_nfse ?? s?.id ?? null,
    codigo: s?.codigo ?? s?.codigo_servico ?? s?.item_lista_servico ?? null,
    descricao: s?.descricao ?? s?.nome ?? null,
    aliquota_iss: s?.aliquota_iss ?? s?.aliquota ?? s?.iss ?? null,
  };
}

const codigoDe = (o: any) => (o && typeof o === "object" ? (o.codigo ?? o.cst ?? o.display ?? o.descricao ?? null) : null);

/** Resumo enxuto de um item de composição (seção 4.1 do levantamento). */
export function resumoItem(item: any) {
  return {
    id_composicao: item?.id_composicao ?? null,
    descricao_nota_fiscal: item?.descricao_nota_fiscal ?? item?.descricao ?? null,
    representacao_percentual: item?.representacao_percentual ?? null,
    documento_fiscal: docDisplay(item),
    tipo_servico: prefixoServico(item) ?? item?.tipo_servico?.descricao ?? null,
    incluir_nfcom: item?.incluir_nfcom ?? null,
    tipo_tributo: item?.tipo_tributo ?? null,
    icms: item?.icms ?? null,
    pis: item?.pis ?? null,
    cofins: item?.cofins ?? null,
    tipo_bc_pis: item?.tipo_bc_pis ?? null,
    tipo_bc_cofins: item?.tipo_bc_cofins ?? null,
    tipo_bc_ibs_cbs: item?.tipo_bc_ibs_cbs ?? null,
    percentual_cbs: item?.percentual_cbs ?? null,
    percentual_ibs_uf: item?.percentual_ibs_uf ?? null,
    percentual_ibs_mun: item?.percentual_ibs_mun ?? null,
    cst_ibs_cbs: codigoDe(item?.cst_tributacao_ibs_cbs) ?? item?.id_cst_tributacao_ibs_cbs ?? null,
    cclass_tributacao: codigoDe(item?.cclass_tributacao) ?? item?.id_cclass_tributacao ?? null,
    cclass: codigoDe(item?.cclass) ?? item?.id_cclass ?? null,
    servico_nfse: servicoNfse(item),
    fust: item?.fust ?? null,
    funttel: item?.funttel ?? null,
  };
}

function resumoPlano(plano: any) {
  return {
    id_servico: plano?.id_servico ?? null,
    descricao: plano?.descricao ?? plano?.nome ?? null,
    valor: plano?.valor ?? null,
    ativo: plano?.ativo ?? null,
  };
}

// ---------------------------------------------------------------- opções (/edit)

export const LISTAS_OPCOES = [
  "tipos_documento_fiscal",
  "servicos_nfse",
  "csts_tributacao",
  "isencoes_base_calculo",
  "grupos_classificacao_item_doc_fiscal",
  "tipos_servico",
  "plano_contas",
];

/** Todas as listas (arrays de objetos) da resposta do /edit, até 2 níveis, menos o próprio plano. */
export function listasDoEdit(body: any): Record<string, any[]> {
  const out: Record<string, any[]> = {};
  const visitar = (o: any, nivel: number) => {
    if (!o || typeof o !== "object" || nivel > 2) return;
    for (const [k, v] of Object.entries(o)) {
      if (k === "servico" || k === "servico_composicao") continue;
      if (Array.isArray(v)) {
        if (v.length === 0 || (v[0] && typeof v[0] === "object")) out[k] ??= v;
      } else if (v && typeof v === "object") visitar(v, nivel + 1);
    }
  };
  visitar(body, 0);
  return out;
}

const idDe = (o: any): unknown => {
  if (!o || typeof o !== "object") return null;
  if ("id" in o) return o.id;
  const k = Object.keys(o).find((x) => x.startsWith("id_"));
  return k ? o[k] : null;
};

/** Opção normalizada: id + código + descrição (+ alíquota, quando houver). */
export function opcao(o: any) {
  return {
    id: idDe(o),
    codigo: o?.codigo ?? o?.cst ?? o?.codigo_servico ?? o?.item_lista_servico ?? null,
    descricao: o?.descricao ?? o?.nome ?? o?.display ?? null,
    ...(o?.aliquota_iss != null || o?.aliquota != null ? { aliquota: o?.aliquota_iss ?? o?.aliquota } : {}),
  };
}

async function lerOpcoes(hs: HubsoftClient, id: number) {
  const r = await obterInterno(hs, `${ROTA_PLANO}/${id}/edit`);
  return { http_status: r.status, listas: r.ok ? listasDoEdit(r.body) : undefined, ...(r.ok ? {} : { resposta: r.body, dica: dicaPermissao(r.status) }) };
}

/** Para cada campo de id, como achar a lista de opções correspondente no /edit. */
const LISTA_DO_CAMPO: Record<string, RegExp> = {
  id_tipo_documento_fiscal: /^tipos?_documento_fiscal/,
  id_servico_nfse: /^servicos?_nfse/,
  id_cst_tributacao_ibs_cbs: /cst.*ibs|ibs.*cbs.*cst|csts?_tributacao_ibs/,
  id_cclass_tributacao: /cclass_?tributa|classificacao_tributaria/,
  id_cclass: /^cclass(?!_?tributa)|^cclasses|classificacao_item/,
  id_cst_pis: /cst.*pis|^csts?_tributacao$/,
  id_cst_cofins: /cst.*cofins|^csts?_tributacao$/,
};

function acharLista(listas: Record<string, any[]>, campo: string) {
  const re = LISTA_DO_CAMPO[campo];
  if (!re) return undefined;
  const chave = Object.keys(listas).find((k) => re.test(k));
  return chave ? { chave, itens: listas[chave] } : undefined;
}

// ---------------------------------------------------------------- auditoria fiscal

export interface Alerta {
  id_servico: number | null;
  plano: string | null;
  id_composicao: number | null;
  item: string | null;
  regra: number;
  problema: string;
  sugestao: string;
}

export const REGRAS: Record<number, string> = {
  1: "PIS/COFINS invertidos na NFCom",
  2: "Base PIS/COFINS sem excluir o ICMS",
  3: "Base IBS/CBS com ICMS/ISS dentro",
  4: "Fatura de Serviços sem DF-e (2027)",
  5: "Item fora da NFCom sem CBS",
  6: "Locação com serviço NFS-e 1.07",
  7: "Soma dos percentuais ≠ 100",
  8: "PIS/COFINS diferentes para o mesmo tipo de item",
  9: "Serviço NFS-e sem cIndOp ou com consumidor final incompatível",
};

const ehNfcom = (i: any) => codigoDoc(i) === COD.NFCOM;
/** Prefixo do tipo de serviço do item (scm, sva, …), quando vem na resposta. */
const prefixoServico = (i: any): string | null => {
  const p = i?.tipo_servico?.prefixo;
  return typeof p === "string" && p ? p.toLowerCase() : null;
};
const textoItem = (i: any) => `${i?.descricao_nota_fiscal ?? ""} ${i?.descricao ?? ""}`;
const LOCACAO = /loca[cç][aã]o|aluguel|comodato/i;

/** Tipo de item para comparar PIS/COFINS entre planos (regra 8). */
export function tipoItem(i: any): string {
  const t = textoItem(i);
  if (/ip\s*fixo/i.test(t)) return "ip_fixo";
  if (LOCACAO.test(t)) return "locacao";
  if (/instala/i.test(t)) return "instalacao";
  const prefixo = prefixoServico(i);
  if (prefixo) return prefixo === "scm" ? "internet" : prefixo; // sva, stfc, …
  if (ehNfcom(i) || /\b(scm|internet|banda larga)\b/i.test(t)) return "internet";
  return "outro";
}

/** Regras 1 a 7, por plano (não alteram nada). */
export function auditarPlano(plano: any, opts: { tipoBase?: "pf" | "pj" | "misto" } = {}): Alerta[] {
  const alertas: Alerta[] = [];
  const base = { id_servico: plano?.id_servico ?? null, plano: plano?.descricao ?? plano?.nome ?? null };
  const add = (i: any, regra: number, problema: string, sugestao: string) =>
    alertas.push({ ...base, id_composicao: i?.id_composicao ?? null, item: i ? (i.descricao_nota_fiscal ?? i.descricao ?? null) : null, regra, problema, sugestao });

  const itens = composicao(plano);
  for (const i of itens) {
    const pis = num(i.pis);
    const cofins = num(i.cofins);
    const icms = num(i.icms);
    const doc = codigoDoc(i);
    const nfse = servicoNfse(i);
    const iss = num(nfse?.aliquota_iss);

    if (ehNfcom(i) && quase(pis, 3) && quase(cofins, 0.65))
      add(i, 1, "PIS 3 / COFINS 0,65 na NFCom (invertidos).", "Cumulativo é PIS 0,65 / COFINS 3: trocar os valores.");

    if (i.tipo_tributo === "icms" && (i.tipo_bc_pis === "valor_original" || i.tipo_bc_cofins === "valor_original"))
      add(i, 2, `Tributo ICMS com base PIS/COFINS = valor_original (PIS: ${i.tipo_bc_pis ?? "-"}, COFINS: ${i.tipo_bc_cofins ?? "-"}).`, "Usar tipo_bc_pis/tipo_bc_cofins = valor_original_menos_icms.");

    const temIcms = i.tipo_tributo === "icms" && (icms === null || icms > 0);
    const temIss = doc === COD.NFSE && iss !== null && iss > 0;
    if ((temIcms || temIss) && i.tipo_bc_ibs_cbs === "valor_original")
      add(i, 3, `Item com ${temIcms ? "ICMS" : "ISS"} e base IBS/CBS = valor_original.`, "Usar tipo_bc_ibs_cbs = valor_original_menos_outros_impostos (LC 214, art. 12, §2º: ICMS/ISS fora da base).");

    if (doc === COD.FATURA_SERVICOS)
      add(i, 4, "Documento = Fatura de Serviços (nota de débito, sem DF-e).", "A partir de 2027 a operação precisa de DF-e com CBS (LC 214, art. 60): avaliar NFS-e ou NFCom.");

    const vazio = (v: unknown) => v === null || v === undefined || v === "";
    if (!ehNfcom(i) && !i.incluir_nfcom) {
      if (doc === COD.NFSE) {
        // NFS-e: a CBS vem do serviço NFS-e vinculado, não dos campos IBS/CBS da composição.
        const s = i.servico_nfse;
        if (!s) add(i, 5, "Item NFS-e sem serviço NFS-e vinculado.", "Vincular um serviço NFS-e com CBS/IBS, CST e cClassTrib configurados.");
        else {
          const faltam: string[] = [];
          if ("aliquota_cbs" in s && vazio(s.aliquota_cbs)) faltam.push("alíquota CBS");
          if (["id_cst_ibs_cbs", "cst_ibs_cbs", "codigo_cst_ibs_cbs"].some((k) => k in s) && ["id_cst_ibs_cbs", "cst_ibs_cbs", "codigo_cst_ibs_cbs"].every((k) => vazio(s[k]))) faltam.push("CST IBS/CBS");
          if (["id_cclass_tributacao", "cclass_tributacao", "codigo_cclass_tributacao"].some((k) => k in s) && ["id_cclass_tributacao", "cclass_tributacao", "codigo_cclass_tributacao"].every((k) => vazio(s[k]))) faltam.push("cClassTrib");
          if (faltam.length)
            add(i, 5, `Serviço NFS-e ${s.codigo ?? ""} ${s.descricao ?? ""} sem ${faltam.join(", ")}.`.replace(/\s+/g, " "), "Configurar no serviço NFS-e (Configuração › Fiscal › Serviço NFS-e).");
        }
      } else if (doc === COD.NFE) {
        if (vazio(i.percentual_cbs))
          add(i, 5, "Item NF-e 55: a composição não traz IBS/CBS.", "Conferir IBS/CBS no produto/regra fiscal da NF-e da empresa emitente (não neste item).");
      } else if (vazio(i.percentual_cbs)) {
        add(i, 5, `Item fora da NFCom (${docDisplay(i) ?? "sem documento"}) sem percentual_cbs.`, "Configurar CBS/IBS (alíquotas, CST e cClassTrib) neste item.");
      }
    }

    if (doc === COD.NFSE && i.servico_nfse) {
      const s = i.servico_nfse;
      if ("codigo_indicador_operacao_consumo" in s && vazio(s.codigo_indicador_operacao_consumo))
        add(i, 9, `Serviço NFS-e ${s.codigo ?? ""} ${s.descricao ?? ""} sem código indicador da operação de consumo (cIndOp).`.replace(/\s+/g, " "), "Preencher o cIndOp no serviço NFS-e.");
      const cf = s.consumidor_final;
      if (opts.tipoBase === "pj" && (cf === "1" || cf === 1 || cf === true))
        add(i, 9, `Serviço NFS-e ${s.codigo ?? ""} ${s.descricao ?? ""} com consumidor final fixo = 1 numa base PJ.`.replace(/\s+/g, " "), "Revisar o campo consumidor final do serviço NFS-e para tomadores PJ.");
    }

    if (LOCACAO.test(textoItem(i)) && /^1\.07/.test(String(nfse?.codigo ?? "")))
      add(i, 6, `Locação usando serviço NFS-e ${nfse?.codigo} (${nfse?.descricao ?? "suporte técnico"}, com ISS).`, "Usar o serviço NFS-e 990101 LOCAÇÃO (ISS 0); confira o id em hubsoft_plano_opcoes.");
  }

  if (itens.length) {
    const soma = itens.reduce((s, i) => s + (num(i.representacao_percentual) ?? 0), 0);
    if (Math.abs(soma - 100) > 0.01)
      add(null, 7, `Soma de representacao_percentual = ${Math.round(soma * 100) / 100}.`, "Ajustar os percentuais para somarem 100.");
  }
  return alertas;
}

/** Regra 8: mesmo tipo de item com pares PIS/COFINS diferentes entre os planos auditados. */
export function auditarEntrePlanos(planos: any[]): Alerta[] {
  const grupos = new Map<string, Map<string, { id_servico: number; plano: string; id_composicao: number; item: string }[]>>();
  for (const p of planos)
    for (const i of composicao(p)) {
      const tipo = tipoItem(i);
      if (tipo === "outro") continue;
      // Empresas diferentes podem ter regimes diferentes: só compara dentro da mesma empresa emissora.
      const empresa = i.empresa?.nome_fantasia ?? i.empresa?.nome_razaosocial ?? (i.id_empresa != null ? `empresa ${i.id_empresa}` : "");
      const chave = `${tipo}${empresa ? ` (${empresa})` : ""}`;
      const par = `${num(i.pis) ?? "-"}/${num(i.cofins) ?? "-"}`;
      const g = grupos.get(chave) ?? new Map();
      grupos.set(chave, g);
      const l = g.get(par) ?? [];
      g.set(par, l);
      l.push({ id_servico: p.id_servico, plano: p.descricao ?? p.nome, id_composicao: i.id_composicao, item: i.descricao_nota_fiscal ?? i.descricao });
    }
  const alertas: Alerta[] = [];
  for (const [tipo, pares] of grupos) {
    if (pares.size < 2) continue;
    const resumo = [...pares].map(([par, l]) => `${par} em ${l.length} item(ns)`).join("; ");
    for (const [par, l] of pares)
      for (const x of l)
        alertas.push({
          ...x,
          regra: 8,
          problema: `Itens do tipo "${tipo}" com PIS/COFINS diferentes entre planos (${resumo}); este usa ${par}.`,
          sugestao: "Revisar com a contabilidade qual regime vale para este tipo de item (cumulativo 0,65/3 × não cumulativo 1,65/7,6).",
        });
  }
  return alertas;
}

/** Primeiro array de objetos que tenham `chave`, em qualquer nível (respostas paginadas ou não). */
function acharArrayCom(o: any, chave: string, nivel = 0): any[] | undefined {
  if (!o || typeof o !== "object" || nivel > 3) return undefined;
  if (Array.isArray(o)) return o.length && o[0] && typeof o[0] === "object" && chave in o[0] ? o : undefined;
  for (const v of Object.values(o)) {
    const a = acharArrayCom(v, chave, nivel + 1);
    if (a) return a;
  }
  return undefined;
}

/**
 * Completa servico_nfse dos itens NFS-e com o cadastro atual do serviço (configuracao/fiscal/servico_nfse),
 * onde ficam CBS/IBS, CST, cClassTrib, cIndOp e consumidor final. Devolve um aviso se não conseguir ler.
 */
export async function enriquecerServicosNfse(hs: HubsoftClient, planos: any[]): Promise<string | undefined> {
  const precisa = planos.some((p) => composicao(p).some((i) => codigoDoc(i) === COD.NFSE && (i.id_servico_nfse ?? i.servico_nfse)));
  if (!precisa) return undefined;
  const r = await obterInterno(hs, "/api/v1/configuracao/fiscal/servico_nfse");
  const lista = r.ok ? acharArrayCom(r.body, "id_servico_nfse") : undefined;
  if (!lista) return `Não foi possível ler os serviços NFS-e (configuracao/fiscal/servico_nfse, HTTP ${r.status}); as regras 5 e 9 usam só o que vem no plano.`;
  const mapa = new Map(lista.map((x: any) => [Number(x.id_servico_nfse), x]));
  for (const p of planos)
    for (const i of composicao(p)) {
      const id = Number(i.id_servico_nfse ?? i.servico_nfse?.id_servico_nfse);
      if (codigoDoc(i) === COD.NFSE && mapa.has(id)) i.servico_nfse = { ...(i.servico_nfse ?? {}), ...mapa.get(id) };
    }
  return undefined;
}

/** pf/pj pelo nome ou descrição da base (base_pf, "pessoa jurídica"…); senão "misto". */
export function tipoDaBase(hs: HubsoftClient): "pf" | "pj" | "misto" {
  const t = `${hs.config.nome} ${hs.config.descricao ?? ""}`;
  if (/(^|[_\s-])pj([_\s-]|$)|jur[ií]dic|empresa/i.test(t)) return "pj";
  if (/(^|[_\s-])pf([_\s-]|$)|f[ií]sic/i.test(t)) return "pf";
  return "misto";
}

/** Ids dos planos ativos pela API de integração (configuracao/servico). */
async function idsPlanosAtivos(hs: HubsoftClient): Promise<number[]> {
  const body: any = await hs.get(`${API}/configuracao/servico`);
  const lista: any[] = Array.isArray(body?.servicos) ? body.servicos : (Object.values(body ?? {}).find((v) => Array.isArray(v)) as any[]) ?? [];
  const ativo = (s: any) => {
    const v = s?.ativo ?? s?.status;
    if (v === undefined || v === null) return true;
    return v === true || v === 1 || /^(1|true|sim|ativo)$/i.test(String(v));
  };
  return lista.filter(ativo).map((s) => Number(s?.id_servico ?? s?.id)).filter((n) => Number.isInteger(n) && n > 0);
}

// ---------------------------------------------------------------- edição

const NUMERICOS = new Set(["pis", "cofins", "icms", "percentual_cbs", "percentual_ibs_uf", "percentual_ibs_mun", "representacao_percentual"]);
const IDS = new Set(["id_tipo_documento_fiscal", "id_servico_nfse", "id_cst_tributacao_ibs_cbs", "id_cclass_tributacao", "id_cst_pis", "id_cst_cofins", "id_cclass"]);
/** Objetos aninhados que acompanham um id e ficam desatualizados quando o id muda. */
const OBJETO_DO_ID: Record<string, string> = {
  id_tipo_documento_fiscal: "tipo_documento_fiscal",
  id_servico_nfse: "servico_nfse",
  id_cst_tributacao_ibs_cbs: "cst_tributacao_ibs_cbs",
  id_cclass_tributacao: "cclass_tributacao",
  id_cst_pis: "cst_pis",
  id_cst_cofins: "cst_cofins",
  id_cclass: "cclass",
};

const numeroTexto = z
  .union([z.number(), z.string()])
  .nullable()
  .describe('Percentual; vai como texto com ponto (ex.: "0.65"). null limpa.');
const idCampo = z.number().int().positive().nullable();

export const ALTERACOES = z
  .object({
    pis: numeroTexto.optional(),
    cofins: numeroTexto.optional(),
    icms: numeroTexto.optional(),
    percentual_cbs: numeroTexto.optional(),
    percentual_ibs_uf: numeroTexto.optional(),
    percentual_ibs_mun: numeroTexto.optional(),
    representacao_percentual: numeroTexto.optional(),
    tipo_bc_pis: z.enum(["valor_original", "valor_original_menos_icms"]).optional(),
    tipo_bc_cofins: z.enum(["valor_original", "valor_original_menos_icms"]).optional(),
    tipo_bc_ibs_cbs: z.enum(["valor_original", "valor_original_menos_outros_impostos"]).optional(),
    tipo_tributo: z.enum(["icms", "isento", "outro"]).optional(),
    id_tipo_documento_fiscal: idCampo.optional(),
    id_servico_nfse: idCampo.optional(),
    id_cst_tributacao_ibs_cbs: idCampo.optional(),
    id_cclass_tributacao: idCampo.optional(),
    id_cst_pis: idCampo.optional(),
    id_cst_cofins: idCampo.optional(),
    id_cclass: idCampo.optional(),
    incluir_nfcom: z.boolean().optional(),
    descricao_nota_fiscal: z.string().max(500).optional(),
  })
  .strict();

/** "0,65" | 0.65 → "0.65" (sem zeros sobrando). */
export function normalizarNumero(v: unknown): string | null {
  if (v === null) return null;
  const n = num(v);
  if (n === null) throw new Error(`Valor numérico inválido: ${JSON.stringify(v)}.`);
  return String(Math.round(n * 10000) / 10000);
}

/** Corpo do PUT: o objeto `servico` do /edit, sem as chaves internas do AngularJS ($$hashKey, $promise…). */
export function montarCorpoPut(plano: any): any {
  if (Array.isArray(plano)) return plano.map(montarCorpoPut);
  if (plano && typeof plano === "object")
    return Object.fromEntries(Object.entries(plano).filter(([k]) => !k.startsWith("$")).map(([k, v]) => [k, montarCorpoPut(v)]));
  return plano;
}

function salvarBackup(hs: HubsoftClient, id: number, plano: any): string {
  mkdirSync(hs.config.exportDir, { recursive: true });
  const nome = `backup_plano_${hs.config.nome}_${id}_${carimbo()}`;
  for (let n = 1; n < 100; n++) {
    const arquivo = join(hs.config.exportDir, `${nome}${n > 1 ? `_${n}` : ""}.json`);
    try {
      writeFileSync(arquivo, JSON.stringify(plano, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
      return arquivo;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  throw new Error(`Não foi possível criar o backup ${nome} em ${hs.config.exportDir}.`);
}

// ---------------------------------------------------------------- registro

export function registerPlanos(server: McpServer, hs: HubsoftClient) {
  const READ = { readOnlyHint: true, openWorldHint: true } as const;
  const idServico = z.number().int().positive().describe("id_servico do plano (o mesmo de configuracao/servico).");

  server.registerTool(
    "hubsoft_plano_ler",
    {
      title: "Ler plano e composição fiscal",
      description:
        "Somente leitura. Lê um plano (serviço) com a composição FISCAL de cada item (documento, ICMS, PIS/COFINS e bases, " +
        "CBS/IBS, cClass, serviço NFS-e, FUST/FUNTTEL), pela rota interna GET /api/v1/configuracao/geral/servico/{id} " +
        "(não documentada; a API de integração não traz essa parte). completo=true devolve o JSON bruto dos itens. " +
        "Exige uma única base em `servidor`.",
      inputSchema: {
        id_servico: idServico,
        completo: z.boolean().optional().describe("Devolve também o JSON bruto de cada item de servico_composicao."),
      },
      annotations: READ,
    },
    async ({ id_servico, completo }) => {
      try {
        const r = await lerPlano(hs, id_servico);
        if (!r.plano) return responder(hs, { encontrado: false, ...r, aviso: AVISO_ROTA }, true);
        const avisoNfse = await enriquecerServicosNfse(hs, [r.plano]);
        const itens = composicao(r.plano);
        const soma = itens.reduce((s, i) => s + (num(i.representacao_percentual) ?? 0), 0);
        return responder(hs, {
          plano: resumoPlano(r.plano),
          soma_percentuais: Math.round(soma * 100) / 100,
          composicao: itens.map(resumoItem),
          ...(completo ? { composicao_bruta: itens } : {}),
          alertas_fiscais: auditarPlano(r.plano, { tipoBase: tipoDaBase(hs) }).map(({ regra, id_composicao, problema, sugestao }) => ({ regra, id_composicao, problema, sugestao })),
          aviso: AVISO_ROTA,
          ...(avisoNfse ? { aviso_nfse: avisoNfse } : {}),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "hubsoft_plano_opcoes",
    {
      title: "Opções válidas para a composição fiscal",
      description:
        "Somente leitura. Lista as opções da tela de edição de plano (tipos de documento fiscal, serviços NFS-e com alíquota de ISS, " +
        "CSTs, isenções, classificações/cClass, tipos de serviço, plano de contas) como id + código + descrição, pela rota interna " +
        "GET /api/v1/configuracao/geral/servico/{id}/edit. Use antes de editar para escolher ids válidos. " +
        "`listas` filtra pelos nomes (padrão: todas as encontradas). Exige uma única base em `servidor`.",
      inputSchema: {
        id_servico: idServico,
        listas: z.array(z.string()).optional().describe(`Nomes das listas, ex.: ${LISTAS_OPCOES.slice(0, 3).join(", ")}.`),
      },
      annotations: READ,
    },
    async ({ id_servico, listas }) => {
      try {
        const r = await lerOpcoes(hs, id_servico);
        if (!r.listas) return responder(hs, { ...r, aviso: AVISO_ROTA }, true);
        const pedidas = listas?.length ? listas : Object.keys(r.listas);
        const out: Record<string, unknown> = {};
        const naoEncontradas: string[] = [];
        for (const k of pedidas) {
          if (r.listas[k]) out[k] = r.listas[k].map(opcao);
          else naoEncontradas.push(k);
        }
        return responder(hs, {
          id_servico,
          listas: out,
          ...(naoEncontradas.length ? { nao_encontradas: naoEncontradas, disponiveis: Object.keys(r.listas) } : {}),
          aviso: AVISO_ROTA,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "hubsoft_plano_auditar_fiscal",
    {
      title: "Auditar composição fiscal dos planos",
      description:
        "Somente leitura; nunca altera nada. Confere a composição fiscal de planos e aponta: (1) PIS/COFINS invertidos na NFCom; " +
        "(2) base PIS/COFINS sem excluir ICMS; (3) base IBS/CBS com ICMS/ISS dentro (LC 214 art. 12 §2º); (4) Fatura de Serviços " +
        "sem DF-e (2027, LC 214 art. 60); (5) item fora da NFCom sem CBS; (6) locação com serviço NFS-e 1.07; (7) percentuais " +
        "que não somam 100; (8) mesmo tipo de item com PIS/COFINS diferentes entre planos; (9) serviço NFS-e sem cIndOp ou com consumidor final 1 em base PJ. Na NFS-e, a CBS é conferida no serviço NFS-e vinculado. Sem `ids_servico`, audita todos os " +
        "planos ativos (lista de configuracao/servico) e grava um CSV com os alertas em HUBSOFT_EXPORT_DIR. Para no prazo de " +
        "~50 s e devolve `retomar_a_partir_de`. Exige uma única base em `servidor`.",
      inputSchema: {
        ids_servico: z.array(z.number().int().positive()).max(500).optional().describe("Planos a auditar. Vazio = todos os ativos."),
        a_partir_de: z.number().int().min(0).optional().describe("Índice para retomar uma auditoria interrompida (valor de retomar_a_partir_de)."),
        regras: z.array(z.number().int().min(1).max(9)).optional().describe("Só estas regras (1 a 9). Padrão: todas."),
        tipo_base: z.enum(["pf", "pj", "misto"]).optional().describe("Para a regra 9 (consumidor final). Padrão: deduzido do nome/descrição da base."),
        detalhar: z.boolean().optional().describe("Lista cada alerta na resposta. Padrão: só com até 5 planos; acima disso, contagem por plano e detalhes no CSV."),
      },
      annotations: READ,
    },
    async ({ ids_servico, a_partir_de, regras, detalhar, tipo_base }) => {
      try {
        const inicio = Date.now();
        const prazo = inicio + Number(process.env.HUBSOFT_PLANOS_PRAZO_MS ?? 50_000);
        const todos = !ids_servico?.length;
        const ids = todos ? await idsPlanosAtivos(hs) : [...new Set(ids_servico)];
        const planos: any[] = [];
        const falhas: { id_servico: number; http_status: number; dica?: string }[] = [];
        let i = a_partir_de ?? 0;
        for (; i < ids.length; i++) {
          if (Date.now() >= prazo) break;
          const r = await lerPlano(hs, ids[i]);
          if (r.plano) planos.push(r.plano);
          else {
            falhas.push({ id_servico: ids[i], http_status: r.http_status, ...(r.dica ? { dica: r.dica } : {}) });
            if (r.http_status === 401 || r.http_status === 403) { i++; break; } // sem permissão: não insiste
          }
        }
        const interrompida = i < ids.length;
        const filtro = regras?.length ? new Set(regras) : undefined;
        const avisoNfse = await enriquecerServicosNfse(hs, planos);
        const tipoBase = tipo_base ?? tipoDaBase(hs);
        let alertas = [...planos.flatMap((p) => auditarPlano(p, { tipoBase })), ...auditarEntrePlanos(planos)];
        if (filtro) alertas = alertas.filter((a) => filtro.has(a.regra));
        alertas.sort((a, b) => (a.id_servico ?? 0) - (b.id_servico ?? 0) || a.regra - b.regra);

        const porRegra = Object.fromEntries(
          Object.entries(REGRAS)
            .filter(([n]) => !filtro || filtro.has(Number(n)))
            .map(([n, nome]) => [`${n}. ${nome}`, alertas.filter((a) => a.regra === Number(n)).length]),
        );
        const detalhado = detalhar ?? planos.length <= 5;
        let arquivo: string | undefined;
        if ((todos || !detalhado) && alertas.length) {
          arquivo = gravarCsv(hs.config.exportDir, "auditoria_planos", hs.config.nome,
            ["id_servico", "plano", "id_composicao", "item", "regra", "problema", "sugestao"], alertas as any, interrompida);
        }
        const porPlano = new Map<number | null, Alerta[]>();
        for (const a of alertas) porPlano.set(a.id_servico, [...(porPlano.get(a.id_servico) ?? []), a]);
        return responder(hs, {
          planos_na_lista: ids.length,
          planos_auditados: planos.length,
          planos_sem_alerta: planos.filter((p) => !porPlano.has(p.id_servico)).length,
          total_alertas: alertas.length,
          alertas_por_regra: porRegra,
          ...(arquivo ? { arquivo_csv: arquivo } : {}),
          ...(detalhado
            ? {
                planos: [...porPlano].map(([id, l]) => ({
                  id_servico: id,
                  plano: l[0]?.plano,
                  alertas: l.map(({ regra, id_composicao, item, problema, sugestao }) => ({ regra, id_composicao, item, problema, sugestao })),
                })),
              }
            : {
                sugestoes: Object.fromEntries(
                  [...new Set(alertas.map((a) => a.regra))].sort().map((n) => [n, alertas.find((a) => a.regra === n)!.sugestao]),
                ),
                planos: [...porPlano].map(([id, l]) => ({
                  id_servico: id,
                  plano: l[0]?.plano,
                  regras: Object.fromEntries([...new Set(l.map((a) => a.regra))].sort().map((n) => [n, l.filter((a) => a.regra === n).map((a) => a.id_composicao)])),
                })),
                detalhes: "Cada plano mostra, por regra, os id_composicao com alerta. O texto completo de cada alerta está no CSV; use detalhar=true ou ids_servico com até 5 planos para vê-lo aqui.",
              }),
          ...(falhas.length ? { falhas } : {}),
          ...(interrompida ? { interrompida: true, retomar_a_partir_de: i, observacao: "A regra 8 só compara os planos lidos nesta chamada." } : {}),
          tempo_s: Math.round((Date.now() - inicio) / 100) / 10,
          tipo_base: tipoBase,
          ...(avisoNfse ? { aviso_nfse: avisoNfse } : {}),
          aviso: `${AVISO_ROTA} As sugestões são pontos de revisão: decisões tributárias são validadas pela contabilidade.`,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  if (hs.config.readOnly) return;
  registerEscritaPlanos(server, hs);
}

// ---------------------------------------------------------------- escrita (PUT)

/** Campos editáveis de um item (para o diff), sem os objetos aninhados. */
function resumoBruto(item: any) {
  if (!item) return {};
  return Object.fromEntries(Object.keys(ALTERACOES.shape).map((k) => [k, item[k] ?? null]));
}

/** Plano + listas como a tela carrega para editar (GET {id}/edit). */
export async function lerEdit(hs: HubsoftClient, id: number) {
  const r = await obterInterno(hs, `${ROTA_PLANO}/${id}/edit`);
  const servico = r.ok ? extrairPlano(r.body) : undefined;
  return {
    http_status: r.status,
    servico,
    listas: r.ok ? listasDoEdit(r.body) : undefined,
    ...(r.ok && servico ? {} : { resposta: r.body, dica: dicaPermissao(r.status), retry_after: r.retryAfter }),
  };
}

export interface Preparo {
  depois: any;
  bloqueios: string[];
  avisos: string[];
  mudancas: { id_composicao: number; item: string | null; diff: ReturnType<typeof diff> }[];
}

/** Aplica as alterações (lista branca) nos itens pedidos, em memória, como o diálogo da tela faz. */
export function aplicarAlteracoes(servico: any, listas: Record<string, any[]> | undefined, ids: number[], alteracoes: Record<string, unknown>): Preparo {
  const depois = structuredClone(servico);
  const bloqueios: string[] = [];
  const avisos: string[] = [];
  const mudancas: Preparo["mudancas"] = [];
  for (const idc of ids) {
    const item = composicao(depois).find((i) => Number(i?.id_composicao) === idc);
    if (!item) {
      bloqueios.push(`O item id_composicao=${idc} não pertence ao plano ${servico?.id_servico}.`);
      continue;
    }
    const antesItem = structuredClone(item);
    for (const [k, v] of Object.entries(alteracoes)) {
      if (v === undefined) continue;
      try {
        item[k] = NUMERICOS.has(k) ? normalizarNumero(v) : v;
      } catch (e) {
        bloqueios.push(`${k}: ${(e as Error).message}`);
        continue;
      }
      if (NUMERICOS.has(k)) {
        const n = num(item[k]);
        if (n !== null && (n < 0 || n > 100)) bloqueios.push(`${k} = ${item[k]} fora de 0 a 100.`);
      }
      const obj = OBJETO_DO_ID[k];
      if (IDS.has(k) && obj) {
        if (v === null) item[obj] = null;
        else {
          const l = listas ? acharLista(listas, k) : undefined;
          const op = l?.itens.find((o) => Number(idDe(o)) === Number(v));
          if (!l) bloqueios.push(`${k}=${v}: lista de opções não identificada no /edit; sem ela não dá para atualizar o objeto ${obj} como a tela faz.`);
          else if (!op) bloqueios.push(`${k}=${v} não existe em ${l.chave} (veja hubsoft_plano_opcoes).`);
          else item[obj] = structuredClone(op);
        }
      }
    }
    const d = diff(resumoBruto(antesItem), resumoBruto(item));
    if (d.length) mudancas.push({ id_composicao: idc, item: item.descricao_nota_fiscal ?? item.descricao ?? null, diff: d });
  }
  if ("representacao_percentual" in alteracoes) {
    const soma = composicao(depois).reduce((s, i) => s + (num(i.representacao_percentual) ?? 0), 0);
    if (Math.abs(soma - 100) > 0.01) bloqueios.push(`Com a alteração, a soma de representacao_percentual fica ${Math.round(soma * 100) / 100} (precisa ser 100).`);
  }
  if (!mudancas.length && !bloqueios.length) bloqueios.push("Nada muda: os valores pedidos já são os atuais.");
  return { depois, bloqueios, avisos, mudancas };
}

/** Campos que o servidor pode mudar sozinho ao salvar (não contam como divergência). */
const VOLATIL = /^(\$|data_atualizacao$|updated_at$|data_alteracao$|display$|pivot$)|(_br|_timestamp|_formatado)$/;
const NUMERO = /^-?\d+(\.\d+)?$/;
/** Cópia comparável: sem campos voláteis, números em texto viram número e, nos itens da composição, sem objetos aninhados (dados de outras tabelas). */
export function normalizarPlano(o: any, chave = "", dentroDeItem = false): any {
  if (Array.isArray(o)) {
    const lista = chave === "servico_composicao" ? [...o].sort((x, y) => Number(x?.id_composicao ?? 0) - Number(y?.id_composicao ?? 0)) : o;
    return lista.map((x) => normalizarPlano(x, chave, chave === "servico_composicao"));
  }
  if (o && typeof o === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      if (VOLATIL.test(k)) continue;
      if (dentroDeItem && v && typeof v === "object") continue;
      out[k] = normalizarPlano(v, k, false);
    }
    return out;
  }
  if (typeof o === "string" && NUMERO.test(o.trim())) return Number(o);
  return o;
}

/** Campos IBS/CBS que o Hubsoft limpa em itens que não são NFCom (incluir_nfcom=false). */
const IBS_CBS_LIMPOS = new Set(["id_cst_tributacao_ibs_cbs", "cst_tributacao_ibs_cbs", "id_cclass_tributacao", "cclass_tributacao", "percentual_cbs", "percentual_ibs_uf", "percentual_ibs_mun"]);
const zerado = (v: unknown) => v === null || v === undefined || v === "" || v === 0;
/** id_isencao_base_calculo "00 - Nenhum" (mesmo id nas bases PF, PJ e VTAL). */
const ISENCAO_NENHUMA = 3;

export interface ContextoConferencia {
  /** id_composicao dos itens que foram pedidos (nunca contam como normalização). */
  itensPedidos?: number[];
  /** Listas do /edit do estado original (para conferir perfis_migracao_servico). */
  listas?: Record<string, any[]>;
}

/**
 * Normalizações conhecidas do Hubsoft ao salvar (não são erro):
 *  1. servico_historico.* sempre ganha entrada nova;
 *  2. campos IBS/CBS zerados em item que não é NFCom e tem incluir_nfcom=false, se não for item pedido;
 *  3. id_perfil_migracao_servico (no plano ou em servico_contrato.*.servico) zerado quando o id antigo
 *     não existe em perfis_migracao_servico do /edit (referência a perfil inexistente).
 *  4. id_isencao_base_calculo 3 ("00 - Nenhum") → null (o objeto isencao_base_calculo some junto);
 *  5. servico_desconto.*.porcentagem de desconto de valor fixo recalculado (≤ 0,01 p.p., valor em R$ igual).
 * Devolve a descrição da regra aplicada, ou undefined se a diferença não é uma normalização conhecida.
 */
export function classificarNormalizacao(d: { campo: string; antes: unknown; depois: unknown }, original: any, ctx: ContextoConferencia, relido?: any): string | undefined {
  if (/^servico_historico(\.|$)/.test(d.campo)) return "histórico do plano (entrada nova)";
  // 4. isenção da base de cálculo: id 3 ("00 - Nenhum", igual nas três bases) → null é equivalente.
  const mz = d.campo.match(/^servico_composicao\.(\d+)\.(id_isencao_base_calculo|isencao_base_calculo)$/);
  if (mz && zerado(d.depois)) {
    const ordenados = [...composicao(original)].sort((x, y) => Number(x?.id_composicao ?? 0) - Number(y?.id_composicao ?? 0));
    const item = ordenados[Number(mz[1])];
    if (item && Number(item.id_isencao_base_calculo) === ISENCAO_NENHUMA)
      return `isenção da base "00 - Nenhum" (id ${ISENCAO_NENHUMA}) gravada como vazia`;
  }
  // 5. desconto de valor fixo: o Hubsoft recalcula e arredonda o percentual; vale se ≤ 0,01 p.p. e o valor em R$ não mudou.
  const md = d.campo.match(/^servico_desconto\.(\d+)\.porcentagem$/);
  if (md) {
    const idx = Number(md[1]);
    const antes = (original?.servico_desconto ?? [])[idx];
    const depois = (relido?.servico_desconto ?? [])[idx];
    const pa = num(d.antes), pd = num(d.depois);
    if (antes && depois && antes.tipo_desconto === "valor_fixo" && depois.tipo_desconto === "valor_fixo" && pa !== null && pd !== null && Math.abs(pa - pd) <= 0.01 + 1e-9 && num(antes.valor_desconto) === num(depois.valor_desconto))
      return `percentual do desconto de valor fixo recalculado (${pa} → ${pd}; R$ ${num(antes.valor_desconto)} igual)`;
  }
  const mi = d.campo.match(/^servico_composicao\.(\d+)\.([a-z_]+)$/);
  if (mi && IBS_CBS_LIMPOS.has(mi[2]) && zerado(d.depois)) {
    const ordenados = [...composicao(original)].sort((x, y) => Number(x?.id_composicao ?? 0) - Number(y?.id_composicao ?? 0));
    const item = ordenados[Number(mi[1])];
    if (item && codigoDoc(item) !== COD.NFCOM && !item.incluir_nfcom && !(ctx.itensPedidos ?? []).includes(Number(item.id_composicao)))
      return `IBS/CBS limpo em item que não é NFCom (id_composicao ${item.id_composicao})`;
  }
  if (/^(servico_contrato\.\d+\.servico\.)?id_perfil_migracao_servico$/.test(d.campo) && zerado(d.depois) && !zerado(d.antes)) {
    const perfis = ctx.listas?.perfis_migracao_servico;
    if (Array.isArray(perfis) && !perfis.some((p) => Number(p?.id_perfil_migracao_servico ?? idDe(p)) === Number(d.antes)))
      return `perfil de migração ${d.antes} inexistente removido`;
  }
  return undefined;
}

export interface Gravacao {
  sucesso: boolean;
  http_status: number;
  resposta: unknown;
  backup: string;
  diff_real?: ReturnType<typeof diff>;
  divergencias?: { campo: string; motivo: string; esperado?: unknown; antes?: unknown; depois?: unknown }[];
  relido?: any;
  retry_after?: number;
  normalizacoes?: { campo: string; antes: unknown; depois: unknown; regra: string }[];
}

/** O PUT devolve o plano inteiro: guarda só status, mensagem e erros. */
export function respostaCurta(b: any) {
  if (!b || typeof b !== "object") return b;
  const { status, msg, message, errors } = b;
  return { status, msg: msg ?? message, ...(errors ? { errors } : {}) };
}

/** Backup → PUT (uma vez, sem repetir) → releitura → confere que só mudou o pedido. */
export async function gravarPlano(hs: HubsoftClient, id: number, original: any, alterado: any, registro: Record<string, unknown>, ctx: ContextoConferencia = {}): Promise<Gravacao> {
  const backup = salvarBackup(hs, id, original);
  await vez(hs.config.baseUrl);
  const r = await hs.raw("PUT", `${ROTA_PLANO}/${id}`, { body: montarCorpoPut(alterado) });
  if (r.status === 429) pausar(hs.config.baseUrl, r.retryAfter ?? 1);
  const g: Gravacao = { sucesso: r.ok && r.body?.status !== "error", http_status: r.status, resposta: respostaCurta(r.body), backup, ...(r.status === 429 ? { retry_after: r.retryAfter } : {}) };
  if (g.sucesso) {
    const relido = await lerEdit(hs, id);
    if (!relido.servico) {
      g.divergencias = [{ campo: "*", motivo: `não foi possível reler o plano (HTTP ${relido.http_status})` }];
    } else {
      const esperado = diff(normalizarPlano(original), normalizarPlano(alterado));
      const real = diff(normalizarPlano(original), normalizarPlano(relido.servico));
      const esp = new Map(esperado.map((d) => [d.campo, d.depois]));
      const div: NonNullable<Gravacao["divergencias"]> = [];
      const norm: NonNullable<Gravacao["normalizacoes"]> = [];
      for (const d of real) {
        const regra = esp.has(d.campo) ? undefined : classificarNormalizacao(d, original, ctx, relido.servico);
        if (regra) norm.push({ campo: d.campo, antes: d.antes, depois: d.depois, regra });
        else if (!esp.has(d.campo)) div.push({ campo: d.campo, motivo: "mudou sem ser pedido", antes: d.antes, depois: d.depois });
        else if (JSON.stringify(esp.get(d.campo)) !== JSON.stringify(d.depois)) div.push({ campo: d.campo, motivo: "valor diferente do pedido", esperado: esp.get(d.campo), depois: d.depois });
      }
      for (const [campo, valor] of esp) if (!real.some((d) => d.campo === campo)) div.push({ campo, motivo: "não foi aplicado", esperado: valor });
      g.diff_real = real.filter((d) => !norm.some((n) => n.campo === d.campo));
      g.divergencias = div;
      if (norm.length) g.normalizacoes = norm;
      g.relido = relido.servico;
    }
  }
  auditar(hs, { ...registro, metodo: "PUT", url: `${hs.config.baseUrl}${ROTA_PLANO}/${id}`, id_servico: id, http_status: r.status, resposta: respostaCurta(r.body), backup, diff: g.diff_real, divergencias: g.divergencias, normalizado_pelo_hubsoft: g.normalizacoes });
  return g;
}

const resultadoGravacao = (g: Gravacao) => ({
  http_status: g.http_status,
  sucesso: g.sucesso,
  resposta: g.resposta,
  ...(g.retry_after ? { retry_after: g.retry_after, observacao: "Não foi repetido." } : {}),
});

function registerEscritaPlanos(server: McpServer, hs: HubsoftClient) {
  const idServico = z.number().int().positive().describe("id_servico do plano.");
  const avisosPadrao = [AVISO_ROTA, AVISO_EFEITO];

  server.registerTool(
    "hubsoft_plano_composicao_editar",
    {
      title: "Editar composição fiscal de um item do plano",
      description:
        "ESCRITA. Altera campos FISCAIS de UM item (id_composicao) de UM plano, pela rota interna da tela: lê GET " +
        "configuracao/geral/servico/{id}/edit, aplica a lista branca de campos (ao mudar um id_*, atualiza também o objeto aninhado " +
        "com a opção do /edit) e grava com PUT configuracao/geral/servico/{id} (corpo = objeto servico puro, como a tela). " +
        "confirmar=false (padrão): diff antes → depois, sem enviar. confirmar=true: backup JSON em HUBSOFT_EXPORT_DIR, PUT uma " +
        "vez, releitura e conferência de que SÓ o pedido mudou (senão: 'gravação divergente' com o diff e o backup; restaure com " +
        "hubsoft_plano_restaurar_backup). Muda só as próximas notas/faturas. Exige uma única base. Fluxo: hubsoft_plano_ler → " +
        "simular → OK explícito do usuário (e da contabilidade em decisões tributárias) → confirmar=true.",
      inputSchema: {
        id_servico: idServico,
        id_composicao: z.number().int().positive().describe("id_composicao do item (veja hubsoft_plano_ler)."),
        alteracoes: ALTERACOES.describe("Somente os campos fiscais a mudar; qualquer outro campo é recusado."),
        confirmar: z.boolean().optional().describe("false (padrão) = só simula. true = grava."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ id_servico, id_composicao, alteracoes, confirmar }) => {
      try {
        if (!Object.keys(alteracoes ?? {}).length) return responder(hs, { erro: "Informe ao menos um campo em alteracoes." }, true);
        const lido = await lerEdit(hs, id_servico);
        if (!lido.servico) return responder(hs, { encontrado: false, ...lido, aviso: AVISO_ROTA }, true);
        const antes = lido.servico;
        if (!composicao(antes).some((i) => Number(i?.id_composicao) === id_composicao)) {
          return responder(hs, {
            erro: `O item id_composicao=${id_composicao} não pertence ao plano ${id_servico}.`,
            itens_do_plano: composicao(antes).map((i) => ({ id_composicao: i.id_composicao, descricao_nota_fiscal: i.descricao_nota_fiscal ?? i.descricao })),
          }, true);
        }
        const p = aplicarAlteracoes(antes, lido.listas, [id_composicao], alteracoes);
        const itemAntes = composicao(antes).find((i) => Number(i.id_composicao) === id_composicao);
        const itemDepois = composicao(p.depois).find((i) => Number(i.id_composicao) === id_composicao);
        const alertasDepois = auditarPlano(p.depois).filter((a) => a.id_composicao === id_composicao || a.id_composicao === null).map(({ regra, problema, sugestao }) => ({ regra, problema, sugestao }));
        const requisicao = { metodo: "PUT", url: `${hs.config.baseUrl}${ROTA_PLANO}/${id_servico}`, corpo: "objeto servico do /edit com o item alterado" };
        if (!confirmar || p.bloqueios.length) {
          return responder(hs, {
            modo: "simulacao",
            nada_foi_enviado: true,
            ...(p.bloqueios.length ? { bloqueado: p.bloqueios } : {}),
            plano: resumoPlano(antes),
            item_antes: resumoItem(itemAntes),
            item_depois: resumoItem(itemDepois),
            diff: p.mudancas[0]?.diff ?? [],
            alertas_fiscais_depois: alertasDepois,
            requisicao_que_seria_enviada: requisicao,
            avisos: [...avisosPadrao, ...p.avisos],
            ...(p.bloqueios.length ? {} : { para_executar: "Mostre o diff ao usuário, obtenha o OK explícito e repita com confirmar=true." }),
          }, Boolean(confirmar && p.bloqueios.length));
        }
        const g = await gravarPlano(hs, id_servico, antes, p.depois, { ferramenta: "hubsoft_plano_composicao_editar", id_composicao, alteracoes }, { itensPedidos: [id_composicao], listas: lido.listas });
        const divergente = g.sucesso && (g.divergencias?.length ?? 0) > 0;
        const itemReal = g.relido ? composicao(g.relido).find((i) => Number(i.id_composicao) === id_composicao) : undefined;
        return responder(hs, {
          modo: "execucao",
          resultado: resultadoGravacao(g),
          backup: g.backup,
          ...(divergente ? { erro: "Gravação divergente: o plano relido não bate com o pedido. Nada foi corrigido automaticamente.", divergencias: g.divergencias } : {}),
          diff: itemReal ? diff(resumoBruto(itemAntes), resumoBruto(itemReal)) : g.diff_real,
          ...(g.normalizacoes ? { normalizado_pelo_hubsoft: g.normalizacoes } : {}),
          item_depois: itemReal ? resumoItem(itemReal) : null,
          alertas_fiscais_depois: g.relido ? auditarPlano(g.relido).filter((a) => a.id_composicao === id_composicao || a.id_composicao === null).map(({ regra, problema }) => ({ regra, problema })) : undefined,
          ...(g.sucesso ? {} : { observacao: "O Hubsoft recusou a gravação; nada foi repetido. O backup do estado anterior foi salvo mesmo assim." }),
          ...(divergente || !g.sucesso ? { reverter: { ferramenta: "hubsoft_plano_restaurar_backup", argumentos: { servidor: hs.config.nome, arquivo: g.backup } } } : {}),
          avisos: avisosPadrao,
        }, !g.sucesso || divergente);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "hubsoft_plano_composicao_editar_lote",
    {
      title: "Editar composição fiscal em lote",
      description:
        "ESCRITA EM MASSA. Aplica a MESMA alteração fiscal (lista branca) em vários itens de vários planos de UMA base: `itens` " +
        "[{id_servico, id_composicao}] ou `usar_auditoria` {regra} para pegar os itens que a auditoria aponta (regras 1–7). " +
        "Agrupa por plano (um PUT por plano). confirmar=false (padrão): diff plano a plano, nada enviado. confirmar=true (exige " +
        "confirmar_planos = nº de planos desta chamada): para cada plano, backup → PUT → releitura → conferência, em sequência e " +
        "com pausa; PARA no primeiro erro ou gravação divergente. Até max_planos (padrão 25) por chamada e ~50 s; devolve " +
        "retomar_a_partir_de. Grava relatório CSV lote_<base>_<data>.csv em HUBSOFT_EXPORT_DIR.",
      inputSchema: {
        itens: z.array(z.object({ id_servico: z.number().int().positive(), id_composicao: z.number().int().positive() })).max(1000).optional(),
        usar_auditoria: z.object({
          regra: z.number().int().min(1).max(7),
          ids_servico: z.array(z.number().int().positive()).max(500).optional().describe("Padrão: todos os planos ativos."),
        }).optional(),
        alteracoes: ALTERACOES.describe("A mesma alteração para todos os itens."),
        confirmar: z.boolean().optional(),
        confirmar_planos: z.number().int().min(1).optional().describe("Obrigatório para gravar: quantos planos esta chamada vai gravar (valor da simulação)."),
        max_planos: z.number().int().min(1).max(200).optional().describe("Padrão 25."),
        pausa_ms: z.number().int().min(0).max(10_000).optional().describe("Pausa entre planos (padrão 500)."),
        a_partir_de: z.number().int().min(0).optional().describe("Índice do plano para retomar (retomar_a_partir_de)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      try {
        const inicio = Date.now();
        const prazo = inicio + Number(process.env.HUBSOFT_PLANOS_PRAZO_MS ?? 50_000);
        if (!Object.keys(a.alteracoes ?? {}).length) return responder(hs, { erro: "Informe ao menos um campo em alteracoes." }, true);
        if (!a.itens?.length && !a.usar_auditoria) return responder(hs, { erro: "Informe itens ou usar_auditoria." }, true);

        // monta a lista de planos → itens
        const porPlano = new Map<number, Set<number>>();
        const add = (s: number, c: number) => porPlano.set(s, (porPlano.get(s) ?? new Set()).add(c));
        for (const x of a.itens ?? []) add(x.id_servico, x.id_composicao);
        if (a.usar_auditoria) {
          const ids = a.usar_auditoria.ids_servico?.length ? a.usar_auditoria.ids_servico : await idsPlanosAtivos(hs);
          for (const id of ids) {
            if (Date.now() >= prazo) return responder(hs, { erro: "Prazo esgotado montando a lista pela auditoria; use ids_servico menores ou itens." }, true);
            const r = await lerPlano(hs, id);
            if (!r.plano) continue;
            for (const al of auditarPlano(r.plano)) if (al.regra === a.usar_auditoria.regra && al.id_composicao) add(id, al.id_composicao);
          }
        }
        const planos = [...porPlano.keys()].sort((x, y) => x - y);
        const desde = a.a_partir_de ?? 0;
        const max = a.max_planos ?? 25;
        const fatia = planos.slice(desde, desde + max);
        const totalItens = [...porPlano.values()].reduce((s, v) => s + v.size, 0);
        const base = { total_planos: planos.length, total_itens: totalItens, desta_chamada: { a_partir_de: desde, planos: fatia.length } };
        if (!fatia.length) return responder(hs, { ...base, observacao: "Nada a fazer a partir deste índice." });

        if (!a.confirmar) {
          const sim: any[] = [];
          let i = 0;
          for (; i < fatia.length && Date.now() < prazo; i++) {
            const id = fatia[i];
            const lido = await lerEdit(hs, id);
            if (!lido.servico) { sim.push({ id_servico: id, erro: `HTTP ${lido.http_status}`, dica: lido.dica }); continue; }
            const p = aplicarAlteracoes(lido.servico, lido.listas, [...porPlano.get(id)!], a.alteracoes);
            sim.push({ id_servico: id, plano: lido.servico.descricao ?? null, itens: p.mudancas.map((m) => ({ id_composicao: m.id_composicao, item: m.item, diff: m.diff.map((d) => `${d.campo}: ${JSON.stringify(d.antes)} → ${JSON.stringify(d.depois)}`) })), ...(p.bloqueios.length ? { bloqueado: p.bloqueios } : {}) });
          }
          const bloqueados = sim.filter((x) => x.bloqueado || x.erro).length;
          return responder(hs, {
            modo: "simulacao",
            nada_foi_enviado: true,
            ...base,
            planos_simulados: sim.length,
            planos_com_bloqueio: bloqueados,
            planos: sim,
            ...(i < fatia.length ? { simulacao_interrompida: true, observacao: "Prazo esgotado; simule com a_partir_de maior ou max_planos menor." } : {}),
            ...(desde + fatia.length < planos.length ? { proxima_chamada_a_partir_de: desde + fatia.length } : {}),
            para_executar: bloqueados
              ? "Há planos com bloqueio: resolva ou remova-os da lista antes de gravar."
              : `Mostre o resumo ao usuário; com OK explícito, repita com confirmar=true, confirmar_planos=${fatia.length} e a_partir_de=${desde}.`,
            avisos: avisosPadrao,
          });
        }

        if (a.confirmar_planos !== fatia.length)
          return responder(hs, { modo: "execucao", nada_foi_enviado: true, bloqueado: [`confirmar_planos precisa ser ${fatia.length} (planos desta chamada a partir do índice ${desde}).`], ...base }, true);

        const feitos: any[] = [];
        const linhas: Record<string, unknown>[] = [];
        let falhou: any;
        let i = 0;
        for (; i < fatia.length; i++) {
          if (Date.now() >= prazo) break;
          if (i > 0 && (a.pausa_ms ?? 500) > 0) await new Promise((r) => setTimeout(r, a.pausa_ms ?? 500));
          const id = fatia[i];
          const lido = await lerEdit(hs, id);
          if (!lido.servico) { falhou = { id_servico: id, motivo: `leitura falhou (HTTP ${lido.http_status})` }; break; }
          const ids = [...porPlano.get(id)!];
          const p = aplicarAlteracoes(lido.servico, lido.listas, ids, a.alteracoes);
          if (p.bloqueios.length) { falhou = { id_servico: id, plano: lido.servico.descricao, motivo: p.bloqueios.join(" ") }; break; }
          const g = await gravarPlano(hs, id, lido.servico, p.depois, { ferramenta: "hubsoft_plano_composicao_editar_lote", itens: ids, alteracoes: a.alteracoes }, { itensPedidos: ids, listas: lido.listas });
          const divergente = g.sucesso && (g.divergencias?.length ?? 0) > 0;
          const status = !g.sucesso ? "erro" : divergente ? "divergente" : "ok";
          const normalizacoes = (g.normalizacoes ?? []).map((n) => `${n.campo}: ${n.antes === undefined ? "—" : JSON.stringify(n.antes)} → ${n.depois === undefined ? "—" : JSON.stringify(n.depois)} (${n.regra})`).join(" | ");
          for (const m of p.mudancas)
            for (const d of m.diff)
              linhas.push({ id_servico: id, plano: lido.servico.descricao, id_composicao: m.id_composicao, item: m.item, campo: d.campo, antes: d.antes, depois: d.depois, status, normalizacoes, backup: g.backup });
          if (status !== "ok") {
            falhou = { id_servico: id, plano: lido.servico.descricao, motivo: status === "erro" ? "o Hubsoft recusou a gravação" : "gravação divergente", resultado: resultadoGravacao(g), divergencias: g.divergencias, ...(g.normalizacoes ? { normalizado_pelo_hubsoft: g.normalizacoes } : {}), backup: g.backup, reverter: { ferramenta: "hubsoft_plano_restaurar_backup", argumentos: { servidor: hs.config.nome, arquivo: g.backup } } };
            break;
          }
          feitos.push({ id_servico: id, plano: lido.servico.descricao, itens: ids.length, backup: g.backup, ...(g.normalizacoes ? { normalizado_pelo_hubsoft: g.normalizacoes.length } : {}) });
        }
        const proximo = desde + feitos.length;
        let arquivo: string | undefined;
        if (linhas.length)
          arquivo = gravarCsv(hs.config.exportDir, "lote", hs.config.nome, ["id_servico", "plano", "id_composicao", "item", "campo", "antes", "depois", "status", "normalizacoes", "backup"], linhas);
        return responder(hs, {
          modo: "execucao",
          ...base,
          feitos: feitos.length,
          planos_gravados: feitos,
          ...(falhou ? { falhou } : {}),
          pendentes: planos.length - proximo - (falhou ? 1 : 0),
          ...(proximo < planos.length ? { retomar_a_partir_de: falhou ? proximo + 1 : proximo, observacao: falhou ? "Parou no erro. Resolva o plano que falhou antes de retomar (o índice indicado pula ele)." : i < fatia.length ? "Prazo esgotado; retome deste índice." : "Fim desta chamada; retome deste índice." } : {}),
          ...(arquivo ? { arquivo_csv: arquivo } : {}),
          tempo_s: Math.round((Date.now() - inicio) / 100) / 10,
          avisos: avisosPadrao,
        }, Boolean(falhou));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "hubsoft_plano_restaurar_backup",
    {
      title: "Restaurar plano a partir do backup",
      description:
        "ESCRITA. Regrava um plano exatamente como estava num backup backup_plano_<base>_<id>_<data>.json de HUBSOFT_EXPORT_DIR " +
        "(criado antes de cada gravação). confirmar=false (padrão): mostra o que mudaria (estado atual → backup). confirmar=true: " +
        "faz backup do estado atual, PUT uma vez, relê e confere. Só aceita backups da mesma base. Exige uma única base.",
      inputSchema: {
        arquivo: z.string().describe("Caminho (ou só o nome) do backup em HUBSOFT_EXPORT_DIR."),
        confirmar: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ arquivo, confirmar }) => {
      try {
        const dir = resolve(hs.config.exportDir);
        const caminho = resolve(dir, arquivo.includes("/") || arquivo.includes("\\") ? arquivo : join(dir, arquivo));
        if (!caminho.startsWith(dir + sep)) return responder(hs, { erro: `O backup precisa estar em ${dir}.` }, true);
        const m = basename(caminho).match(/^backup_plano_(.+)_(\d+)_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(_\d+)?\.json$/);
        if (!m) return responder(hs, { erro: "Nome de arquivo fora do padrão backup_plano_<base>_<id>_<data>.json." }, true);
        if (m[1] !== hs.config.nome) return responder(hs, { erro: `Este backup é da base ${m[1]}; o servidor escolhido é ${hs.config.nome}.` }, true);
        const id = Number(m[2]);
        let salvo: any;
        try {
          salvo = JSON.parse(readFileSync(caminho, "utf8"));
        } catch (e) {
          return responder(hs, { erro: `Não foi possível ler o backup: ${(e as Error).message}` }, true);
        }
        if (Number(salvo?.id_servico) !== id) return responder(hs, { erro: `O conteúdo do backup não é do plano ${id}.` }, true);
        const atual = await lerEdit(hs, id);
        if (!atual.servico) return responder(hs, { ...atual, aviso: AVISO_ROTA }, true);
        const mudancas = diff(normalizarPlano(atual.servico), normalizarPlano(salvo));
        const resumo = { id_servico: id, plano: salvo.descricao ?? null, arquivo: caminho, campos_que_voltam: mudancas.length, diff: mudancas.slice(0, 200) };
        if (!mudancas.length) return responder(hs, { ...resumo, modo: "simulacao", nada_foi_enviado: true, observacao: "O plano já está igual ao backup." });
        if (!confirmar)
          return responder(hs, { modo: "simulacao", nada_foi_enviado: true, ...resumo, para_executar: "Mostre o diff ao usuário; com OK explícito, repita com confirmar=true.", avisos: avisosPadrao });
        const g = await gravarPlano(hs, id, atual.servico, salvo, { ferramenta: "hubsoft_plano_restaurar_backup", arquivo: caminho }, { listas: atual.listas });
        const divergente = g.sucesso && (g.divergencias?.length ?? 0) > 0;
        return responder(hs, {
          modo: "execucao",
          resultado: resultadoGravacao(g),
          ...resumo,
          backup_do_estado_anterior: g.backup,
          ...(g.normalizacoes ? { normalizado_pelo_hubsoft: g.normalizacoes } : {}),
          ...(divergente ? { erro: "Gravação divergente: o plano relido não bate com o backup.", divergencias: g.divergencias } : {}),
          avisos: avisosPadrao,
        }, !g.sucesso || divergente);
      } catch (e) {
        return fail(e);
      }
    },
  );
}
