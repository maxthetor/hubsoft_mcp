import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
 * O corpo do PUT foi inferido do padrão $resource da tela e NÃO foi capturado no DevTools.
 * Enquanto for false, hubsoft_plano_composicao_editar só simula (confirmar=true é recusado).
 * Depois de capturar a requisição real (método, Content-Type e corpo), ajuste montarCorpoPut e troque para true.
 */
export const PUT_FORMATO_CONFIRMADO = false;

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
export function auditarPlano(plano: any): Alerta[] {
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

    if (!ehNfcom(i) && !i.incluir_nfcom && (i.percentual_cbs === null || i.percentual_cbs === undefined || i.percentual_cbs === ""))
      add(i, 5, `Item fora da NFCom (${docDisplay(i) ?? "sem documento"}) sem percentual_cbs.`, "Configurar CBS/IBS (alíquotas, CST e cClassTrib) neste item.");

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

/** Corpo do PUT: o plano inteiro com servico_composicao aninhado (SUPOSIÇÃO — ver PUT_FORMATO_CONFIRMADO). */
export function montarCorpoPut(plano: any) {
  return plano;
}

function salvarBackup(hs: HubsoftClient, id: number, plano: any): string {
  mkdirSync(hs.config.exportDir, { recursive: true });
  const arquivo = join(hs.config.exportDir, `backup_plano_${hs.config.nome}_${id}_${carimbo()}.json`);
  writeFileSync(arquivo, JSON.stringify(plano, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
  return arquivo;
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
        const itens = composicao(r.plano);
        const soma = itens.reduce((s, i) => s + (num(i.representacao_percentual) ?? 0), 0);
        return responder(hs, {
          plano: resumoPlano(r.plano),
          soma_percentuais: Math.round(soma * 100) / 100,
          composicao: itens.map(resumoItem),
          ...(completo ? { composicao_bruta: itens } : {}),
          alertas_fiscais: auditarPlano(r.plano).map(({ regra, id_composicao, problema, sugestao }) => ({ regra, id_composicao, problema, sugestao })),
          aviso: AVISO_ROTA,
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
        "que não somam 100; (8) mesmo tipo de item com PIS/COFINS diferentes entre planos. Sem `ids_servico`, audita todos os " +
        "planos ativos (lista de configuracao/servico) e grava um CSV com os alertas em HUBSOFT_EXPORT_DIR. Para no prazo de " +
        "~50 s e devolve `retomar_a_partir_de`. Exige uma única base em `servidor`.",
      inputSchema: {
        ids_servico: z.array(z.number().int().positive()).max(500).optional().describe("Planos a auditar. Vazio = todos os ativos."),
        a_partir_de: z.number().int().min(0).optional().describe("Índice para retomar uma auditoria interrompida (valor de retomar_a_partir_de)."),
        regras: z.array(z.number().int().min(1).max(8)).optional().describe("Só estas regras (1 a 8). Padrão: todas."),
        detalhar: z.boolean().optional().describe("Lista cada alerta na resposta. Padrão: só com até 5 planos; acima disso, contagem por plano e detalhes no CSV."),
      },
      annotations: READ,
    },
    async ({ ids_servico, a_partir_de, regras, detalhar }) => {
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
        let alertas = [...planos.flatMap(auditarPlano), ...auditarEntrePlanos(planos)];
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
          aviso: `${AVISO_ROTA} As sugestões são pontos de revisão: decisões tributárias são validadas pela contabilidade.`,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  if (hs.config.readOnly) return;

  server.registerTool(
    "hubsoft_plano_composicao_editar",
    {
      title: "Editar composição fiscal de um item do plano",
      description:
        "ESCRITA. Altera campos FISCAIS de UM item (id_composicao) de UM plano, pela rota interna PUT " +
        "/api/v1/configuracao/geral/servico/{id} (não documentada). Só aceita a lista branca de campos fiscais. Valida ids " +
        "contra as listas do /edit, percentuais (soma 100) e números (texto com ponto). confirmar=false (padrão) devolve o " +
        "diff antes → depois sem enviar nada; confirmar=true salva um backup JSON do plano em HUBSOFT_EXPORT_DIR, envia e relê. " +
        (PUT_FORMATO_CONFIRMADO ? "" : "NESTA VERSÃO O FORMATO DO PUT AINDA NÃO FOI CONFIRMADO: a ferramenta só simula. ") +
        "Muda só as próximas notas/faturas. Exige uma única base em `servidor`. Fluxo: hubsoft_plano_ler → simular → OK " +
        "explícito do usuário (e da contabilidade em decisões tributárias) → confirmar=true.",
      inputSchema: {
        id_servico: idServico,
        id_composicao: z.number().int().positive().describe("id_composicao do item (veja hubsoft_plano_ler)."),
        alteracoes: ALTERACOES.describe("Somente os campos fiscais a mudar; qualquer outro campo é recusado."),
        confirmar: z.boolean().optional().describe("false (padrão) = só simula. true = executa."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ id_servico, id_composicao, alteracoes, confirmar }) => {
      try {
        const campos = Object.keys(alteracoes ?? {});
        if (!campos.length) return responder(hs, { erro: "Informe ao menos um campo em alteracoes." }, true);

        const lido = await lerPlano(hs, id_servico);
        if (!lido.plano) return responder(hs, { encontrado: false, ...lido, aviso: AVISO_ROTA }, true);
        const antes = lido.plano;
        const idx = composicao(antes).findIndex((i) => Number(i?.id_composicao) === id_composicao);
        if (idx < 0) {
          return responder(hs, {
            erro: `O item id_composicao=${id_composicao} não pertence ao plano ${id_servico}.`,
            itens_do_plano: composicao(antes).map((i) => ({ id_composicao: i.id_composicao, descricao_nota_fiscal: i.descricao_nota_fiscal ?? i.descricao })),
          }, true);
        }

        // aplica em memória
        const depois = structuredClone(antes);
        const item = depois.servico_composicao[idx];
        const bloqueios: string[] = [];
        const avisos: string[] = [AVISO_ROTA, AVISO_EFEITO];
        for (const [k, v] of Object.entries(alteracoes)) {
          try {
            item[k] = NUMERICOS.has(k) ? normalizarNumero(v) : v;
          } catch (e) {
            bloqueios.push(`${k}: ${(e as Error).message}`);
          }
          if (IDS.has(k) && OBJETO_DO_ID[k] && OBJETO_DO_ID[k] in item) delete item[OBJETO_DO_ID[k]];
        }
        for (const k of NUMERICOS) {
          if (!(k in alteracoes)) continue;
          const n = num(item[k]);
          if (n !== null && (n < 0 || n > 100)) bloqueios.push(`${k} = ${item[k]} fora de 0 a 100.`);
        }

        // ids contra as listas do /edit
        const camposId = campos.filter((k) => IDS.has(k) && (alteracoes as any)[k] !== null);
        if (camposId.length) {
          const op = await lerOpcoes(hs, id_servico);
          if (!op.listas) bloqueios.push(`Não foi possível ler as opções (/edit, HTTP ${op.http_status}) para validar ${camposId.join(", ")}.`);
          else
            for (const k of camposId) {
              const l = acharLista(op.listas, k);
              const v = (alteracoes as any)[k];
              if (!l) avisos.push(`${k}=${v}: lista de opções não identificada no /edit; id não validado.`);
              else if (!l.itens.some((o) => Number(idDe(o)) === Number(v))) bloqueios.push(`${k}=${v} não existe em ${l.chave} (veja hubsoft_plano_opcoes).`);
            }
        }
        const soma = composicao(depois).reduce((s, i) => s + (num(i.representacao_percentual) ?? 0), 0);
        if ("representacao_percentual" in alteracoes && Math.abs(soma - 100) > 0.01)
          bloqueios.push(`Com a alteração, a soma de representacao_percentual fica ${Math.round(soma * 100) / 100} (precisa ser 100). Ajuste os outros itens em chamadas separadas antes, ou combine os valores.`);

        const mudancas = diff(resumoBruto(antes.servico_composicao[idx]), resumoBruto(item));
        const alertasDepois = auditarPlano(depois).filter((a) => a.id_composicao === id_composicao || a.id_composicao === null)
          .map(({ regra, problema, sugestao }) => ({ regra, problema, sugestao }));
        const requisicao = { metodo: "PUT", url: `${hs.config.baseUrl}${ROTA_PLANO}/${id_servico}`, corpo: "plano inteiro com servico_composicao (formato a confirmar)" };
        if (!mudancas.length) bloqueios.push("Nada muda: os valores pedidos já são os atuais.");
        if (confirmar && !PUT_FORMATO_CONFIRMADO)
          bloqueios.push("O formato do salvamento (PUT) ainda não foi confirmado no DevTools; nesta versão a ferramenta só simula. Faça a alteração pela tela do Hubsoft com base neste diff.");

        if (!confirmar || bloqueios.length) {
          return responder(hs, {
            modo: "simulacao",
            nada_foi_enviado: true,
            ...(bloqueios.length ? { bloqueado: bloqueios } : {}),
            plano: resumoPlano(antes),
            item_antes: resumoItem(antes.servico_composicao[idx]),
            item_depois: resumoItem(item),
            diff: mudancas,
            alertas_fiscais_depois: alertasDepois,
            requisicao_que_seria_enviada: requisicao,
            avisos,
            ...(bloqueios.length ? {} : { para_executar: "Mostre o diff ao usuário, obtenha o OK explícito e repita com confirmar=true." }),
          }, Boolean(confirmar && bloqueios.length));
        }

        // execução
        const backup = salvarBackup(hs, id_servico, antes);
        await vez(hs.config.baseUrl);
        const r = await hs.raw("PUT", `${ROTA_PLANO}/${id_servico}`, { body: montarCorpoPut(depois) });
        const sucesso = r.ok && r.body?.status !== "error";
        const relido = await lerPlano(hs, id_servico);
        const itemReal = composicao(relido.plano).find((i) => Number(i?.id_composicao) === id_composicao);
        const diffReal = diff(resumoBruto(antes.servico_composicao[idx]), resumoBruto(itemReal));
        const naoAplicados = campos.filter((k) => String(itemReal?.[k] ?? "") !== String(item[k] ?? ""));
        if (sucesso && naoAplicados.length)
          avisos.push(`ATENÇÃO: a releitura não mostra ${naoAplicados.join(", ")} com o valor pedido. O formato do PUT pode estar diferente; confira na tela e, se preciso, restaure pelo backup.`);
        const registro: Record<string, unknown> = {
          ferramenta: "hubsoft_plano_composicao_editar",
          metodo: "PUT",
          url: requisicao.url,
          id_servico,
          id_composicao,
          alteracoes,
          http_status: r.status,
          resposta: r.body,
          backup,
          diff: diffReal,
        };
        auditar(hs, registro);
        return responder(hs, {
          modo: "execucao",
          resultado: { http_status: r.status, sucesso, resposta: r.body, ...(r.status === 429 ? { retry_after: r.retryAfter, observacao: "Não foi repetido." } : {}) },
          backup,
          diff: diffReal,
          ...(naoAplicados.length ? { nao_aplicados: naoAplicados } : {}),
          item_depois: itemReal ? resumoItem(itemReal) : null,
          avisos,
          ...(registro.aviso_auditoria ? { aviso_auditoria: registro.aviso_auditoria } : {}),
        }, !sucesso || naoAplicados.length > 0);
      } catch (e) {
        return fail(e);
      }
    },
  );
}

/** Campos editáveis de um item (para o diff), sem os objetos aninhados. */
function resumoBruto(item: any) {
  if (!item) return {};
  return Object.fromEntries(Object.keys(ALTERACOES.shape).map((k) => [k, item[k] ?? null]));
}
