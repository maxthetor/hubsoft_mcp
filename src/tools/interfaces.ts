import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { HubsoftError, type HubsoftClient } from "../client.js";
import { API, fail, mascararTexto } from "../util.js";
import { carimbo, gravarCsvNome, lerCsv, pausar, segundos, vez } from "../exportar.js";
import { auditar, diff, responder } from "./cpe.js";
import { resolverArquivoLote } from "./lote.js";

/**
 * VLAN de interfaces GPON — ROTAS INTERNAS DA TELA (não documentadas). A API de integração
 * (rede/equipamento) e o GraphQL só leem.
 *
 * Confirmado no código da tela (/scripts/app.js, componente hubsoftInterfaceConexao, 17/12/2026):
 *   recurso  rede.interface_conexao = $resource("rede/interface_conexao/:id", {id:"@id_interface_conexao"}, {update:{method:"PUT"}})
 *   salvar   rede.interface_conexao.update({id}, hsInterfaceConexao) → PUT com o objeto PURO no corpo;
 *            resposta {status, msg, interface_conexao}
 *   VLAN     hsInterfaceConexao.interface_x.vlan (interface_x = detalhe do tipo: chassi, slot, pon, vlan…)
 *   a lista da tela vem de GET rede/equipamento_conexao/{id} → equipamento_conexao.interfaces_conexao[]
 *
 * Leitura: GET rede/interface_conexao/{id} responde "Método não implementado (show)" na API real (18/12/2026);
 * a leitura usa o item da lista do equipamento (exatamente o que a tela edita).
 */
export const ROTA_INTERFACE = "/api/v1/rede/interface_conexao";
const ROTA_EQUIPAMENTO = "/api/v1/rede/equipamento_conexao";
const AVISO_ROTA = "Rota interna do Hubsoft, não documentada (fora de /api/v1/integracao): pode mudar sem aviso.";
const AVISO_EFEITO =
  "Mudar a VLAN da PON no Hubsoft não reconfigura a OLT: confira se a VLAN na OLT/roteamento é a mesma (provisionamentos novos usam a VLAN do Hubsoft).";

export const VLAN_MIN = 1;
export const VLAN_MAX = 4094;
export const MAX_ERROS_SEGUIDOS_VLAN = 3;

const vlanSchema = z.number().int().min(VLAN_MIN).max(VLAN_MAX);

// ---------------------------------------------------------------- leitura

/** Extrai a interface de {interface_conexao: {...}}, {interface: {...}}, {data: {...}} ou o próprio objeto. */
export function extrairInterface(body: any): any {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  if ("id_interface_conexao" in body && ("tipo" in body || "interface_x" in body || "nome" in body)) return body;
  for (const k of ["interface_conexao", "interface", "data", "dados"]) {
    const v = body[k];
    if (v && typeof v === "object" && !Array.isArray(v)) return extrairInterface(v) ?? v;
  }
  return undefined;
}

const idEquip = (i: any) => Number(i?.id_equipamento_conexao ?? i?.equipamento_conexao?.id_equipamento_conexao) || null;

/** VLAN atual (número) da interface, ou null. Só interface_x, que é o que a tela grava. */
export function vlanDe(i: any): number | null {
  const v = i?.interface_x?.vlan;
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

function dicaPermissao(status: number) {
  return status === 401 || status === 403
    ? "Sem acesso à rota interna de interfaces: o usuário do MCP precisa da permissão de Rede › Equipamentos de conexão no Hubsoft."
    : status === 404
      ? "Interface não encontrada nesta base (confira id_interface e servidor)."
      : undefined;
}

async function obter(hs: HubsoftClient, rota: string) {
  await vez(hs.config.baseUrl);
  const r = await hs.raw("GET", rota);
  if (r.status === 429) pausar(hs.config.baseUrl, r.retryAfter ?? 1);
  return r;
}

export interface Leitura {
  http_status: number;
  interface?: any;
  origem?: string;
  resposta?: unknown;
  dica?: string;
  retry_after?: number;
}

/** Cache por chamada: listas de interfaces por equipamento e mapa interface → equipamento. */
export type CacheEquip = Map<number | string, any>;

async function interfacesDoEquipamento(hs: HubsoftClient, id: number, cache?: CacheEquip): Promise<{ lista: any[] | null; http_status: number; resposta?: unknown }> {
  if (cache?.has(id)) return cache.get(id);
  const r = await obter(hs, `${ROTA_EQUIPAMENTO}/${id}`);
  const e = r.ok && r.body?.status !== "error" ? (r.body?.equipamento_conexao ?? r.body?.data ?? r.body) : undefined;
  const lista = Array.isArray(e?.interfaces_conexao) ? e.interfaces_conexao : Array.isArray(e?.interfaces) ? e.interfaces : null;
  const out = { lista, http_status: r.status, ...(lista ? {} : { resposta: r.body }) };
  cache?.set(id, out);
  return out;
}

/** id_interface_conexao → id do equipamento, pela API de integração (GET rede/equipamento, uma vez por chamada). */
async function equipamentoDaInterface(hs: HubsoftClient, id: number, cache?: CacheEquip): Promise<number | null> {
  let mapa: Map<number, number> | undefined = cache?.get("mapa");
  if (!mapa) {
    await vez(hs.config.baseUrl);
    const r = await hs.raw("GET", `${API}/rede/equipamento`);
    if (r.status === 429) pausar(hs.config.baseUrl, r.retryAfter ?? 1);
    mapa = new Map();
    for (const e of Array.isArray(r.body?.equipamentos) ? r.body.equipamentos : [])
      for (const i of Array.isArray(e?.interfaces) ? e.interfaces : [])
        mapa.set(Number(i?.id_interface_conexao), Number(e?.id_equipamento ?? e?.id_equipamento_conexao));
    cache?.set("mapa", mapa);
  }
  return mapa.get(id) ?? null;
}

/**
 * Lê a interface como a tela edita: o item de GET rede/equipamento_conexao/{id} → interfaces_conexao[]
 * (GET rede/interface_conexao/{id} responde "Método não implementado (show)" na API real, 18/12/2026).
 * Sem id_equipamento, descobre o equipamento pela API de integração (rede/equipamento).
 */
export async function lerInterface(hs: HubsoftClient, id: number, cache?: CacheEquip, idEquipamento?: number | null): Promise<Leitura> {
  const eq = idEquipamento ?? (await equipamentoDaInterface(hs, id, cache));
  if (eq) {
    const l = await interfacesDoEquipamento(hs, eq, cache);
    const item = l.lista?.find((x) => Number(x?.id_interface_conexao) === id);
    if (item) return { http_status: l.http_status, interface: item, origem: `GET rede/equipamento_conexao/${eq} (interfaces_conexao)` };
    if (!l.lista) return { http_status: l.http_status, resposta: l.resposta, dica: dicaPermissao(l.http_status) };
    if (idEquipamento) return { http_status: 404, dica: `A interface ${id} não está no equipamento ${idEquipamento}.` };
  }
  // último recurso: a rota da própria interface (não implementada na versão atual do Hubsoft)
  const r = await obter(hs, `${ROTA_INTERFACE}/${id}`);
  const obj = r.ok && r.body?.status !== "error" ? extrairInterface(r.body) : undefined;
  if (obj) return { http_status: r.status, interface: obj, origem: `GET rede/interface_conexao/${id}` };
  return { http_status: eq ? r.status : 404, resposta: r.body, dica: eq ? dicaPermissao(r.status) : "Interface não encontrada nesta base (não aparece em rede/equipamento).", ...(r.retryAfter ? { retry_after: r.retryAfter } : {}) };
}

/** Quantos serviços estão ligados à interface (GET rede/interface_conexao/{id}?with_clientes=true, como a tela de migração). null = não deu para saber. */
export async function contarClientes(hs: HubsoftClient, id: number): Promise<number | null> {
  const r = await obter(hs, `${ROTA_INTERFACE}/${id}?with_clientes=true`);
  const l = r.ok && r.body?.status !== "error" ? r.body?.interface_conexao?.cliente_servicos_autenticacao : undefined;
  return Array.isArray(l) ? l.length : null;
}

export function resumoInterface(i: any) {
  const x = i?.interface_x ?? {};
  return {
    id_interface_conexao: i?.id_interface_conexao ?? null,
    nome: i?.nome ?? null,
    descricao: i?.descricao ?? null,
    tipo: i?.tipo ?? null,
    id_equipamento_conexao: idEquip(i),
    equipamento: i?.equipamento_conexao?.nome ?? null,
    vlan: x.vlan ?? null,
    chassi: x.chassi ?? null,
    slot: x.slot ?? null,
    pon: x.pon ?? null,
    max_clientes: x.max_clientes ?? i?.max_clientes ?? null,
    roteamento: i?.interface_conexao_roteamento?.nome ?? null,
  };
}

// ---------------------------------------------------------------- preparo e gravação

export interface PreparoVlan {
  /** OK = pode gravar; PULAR = não grava (motivo); BLOQUEAR = erro de dado. */
  acao: "GRAVAR" | "PULAR" | "BLOQUEAR";
  motivo: string;
  mensagem: string;
  vlan_lida: number | null;
  depois?: any;
}

/** interface_x.vlan sem valor (null, ausente ou texto vazio). */
export function vlanVazia(i: any): boolean {
  const v = i?.interface_x?.vlan;
  return v === null || v === undefined || (typeof v === "string" && v.trim() === "");
}

const mostrar = (v: number | null) => (v === null ? "vazia" : String(v));

/**
 * Decide e monta o corpo: o objeto lido, intacto, com SÓ interface_x.vlan trocada (mesmo tipo: número ou texto).
 * vlanEsperada null = "esperar vazia": só grava se a interface estiver sem VLAN.
 */
export function prepararVlan(atual: any, vlanNova: number, vlanEsperada: number | null): PreparoVlan {
  const vlan_lida = vlanDe(atual);
  const tipo = String(atual?.tipo ?? "").toLowerCase();
  if (tipo !== "gpon") return { acao: "BLOQUEAR", motivo: "NAO_GPON", mensagem: `A interface é do tipo "${atual?.tipo ?? "?"}"; esta ferramenta só altera interfaces GPON.`, vlan_lida };
  if (!atual?.interface_x || typeof atual.interface_x !== "object")
    return { acao: "BLOQUEAR", motivo: "SEM_INTERFACE_X", mensagem: "A leitura não trouxe interface_x (onde a tela guarda a VLAN); nada foi alterado.", vlan_lida };
  const vazia = vlanVazia(atual);
  if (vlan_lida === null && !vazia) return { acao: "BLOQUEAR", motivo: "VLAN_ILEGIVEL", mensagem: `interface_x.vlan = ${JSON.stringify(atual.interface_x.vlan)} não é uma VLAN.`, vlan_lida };
  if (vlan_lida === vlanNova) return { acao: "PULAR", motivo: "JA_NA_VLAN_NOVA", mensagem: `A VLAN já é ${vlanNova}.`, vlan_lida };
  if (vlan_lida !== vlanEsperada)
    return { acao: "PULAR", motivo: "VLAN_ATUAL_DIFERENTE", mensagem: `VLAN atual ${mostrar(vlan_lida)} ≠ esperada ${mostrar(vlanEsperada)}: alguém mudou ou a planilha está desatualizada.`, vlan_lida };
  const depois = structuredClone(atual);
  depois.interface_x.vlan = typeof atual.interface_x.vlan === "string" ? String(vlanNova) : vlanNova;
  return { acao: "GRAVAR", motivo: "VLAN_ALTERADA", mensagem: `interface_x.vlan: ${mostrar(vlan_lida)} → ${vlanNova}`, vlan_lida, depois };
}

/** Corpo do PUT: sem as chaves internas do AngularJS ($$hashKey, $promise…), o resto como veio. */
export function corpoPut(o: any): any {
  if (Array.isArray(o)) return o.map(corpoPut);
  if (o && typeof o === "object") return Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("$")).map(([k, v]) => [k, corpoPut(v)]));
  return o;
}

const VOLATIL = /^(\$|data_atualizacao$|updated_at$|data_alteracao$|display$|pivot$)|(_br|_timestamp|_formatado)$/;
const NUMERO = /^-?\d+(\.\d+)?$/;

/**
 * Cópia comparável da interface: campos simples do registro e de interface_x (a tabela editada),
 * sem campos voláteis e sem objetos de outras tabelas (equipamento, roteamento…), que o servidor
 * pode devolver com outro formato. Números em texto viram número.
 */
export function normalizarInterface(i: any) {
  const simples = (o: any) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o ?? {})) {
      if (VOLATIL.test(k) || (v && typeof v === "object")) continue;
      out[k] = typeof v === "string" && NUMERO.test(v.trim()) ? Number(v) : v;
    }
    return out;
  };
  return { ...simples(i), interface_x: simples(i?.interface_x) };
}

export interface GravacaoVlan {
  sucesso: boolean;
  http_status: number;
  resposta: unknown;
  backup: string;
  vlan_relida?: number | null;
  divergencias?: { campo: string; motivo: string; antes?: unknown; depois?: unknown }[];
  retry_after?: number;
}

function salvarBackup(hs: HubsoftClient, id: number, obj: any): string {
  mkdirSync(hs.config.exportDir, { recursive: true });
  const nome = `backup_interface_${hs.config.nome}_${id}_${carimbo()}`;
  for (let n = 1; n < 100; n++) {
    const arquivo = join(hs.config.exportDir, `${nome}${n > 1 ? `_${n}` : ""}.json`);
    try {
      writeFileSync(arquivo, JSON.stringify(obj, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
      return arquivo;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  throw new Error(`Não foi possível criar o backup ${nome} em ${hs.config.exportDir}.`);
}

const respostaCurta = (b: any) => {
  if (!b || typeof b !== "object") return b;
  const { status, msg, message, errors } = b;
  return { status, msg: msg ?? message, ...(errors ? { errors } : {}) };
};

/** Backup → PUT (uma vez, sem repetir) → releitura → confere que só a VLAN mudou. */
export async function gravarVlan(hs: HubsoftClient, id: number, original: any, alterado: any, vlanNova: number, registro: Record<string, unknown>, idEquipamento?: number | null): Promise<GravacaoVlan> {
  const backup = salvarBackup(hs, id, original);
  await vez(hs.config.baseUrl);
  const r = await hs.raw("PUT", `${ROTA_INTERFACE}/${id}`, { body: corpoPut(alterado) });
  if (r.status === 429) pausar(hs.config.baseUrl, r.retryAfter ?? 1);
  const g: GravacaoVlan = {
    sucesso: r.ok && r.body?.status !== "error",
    http_status: r.status,
    resposta: respostaCurta(r.body),
    backup,
    ...(r.status === 429 ? { retry_after: r.retryAfter } : {}),
  };
  if (g.sucesso) {
    // releitura sem cache: lista nova do equipamento
    const relido = await lerInterface(hs, id, undefined, idEquip(original) ?? idEquipamento ?? null);
    if (!relido.interface) g.divergencias = [{ campo: "*", motivo: `não foi possível reler a interface (HTTP ${relido.http_status})` }];
    else {
      g.vlan_relida = vlanDe(relido.interface);
      const div: NonNullable<GravacaoVlan["divergencias"]> = [];
      if (g.vlan_relida !== vlanNova) div.push({ campo: "interface_x.vlan", motivo: "VLAN relida diferente da pedida", antes: vlanDe(original), depois: g.vlan_relida });
      for (const d of diff(normalizarInterface(original), normalizarInterface(relido.interface)))
        if (d.campo !== "interface_x.vlan") div.push({ campo: d.campo, motivo: "mudou sem ser pedido", antes: d.antes, depois: d.depois });
      g.divergencias = div;
    }
  }
  auditar(hs, {
    ...registro,
    metodo: "PUT",
    url: `${hs.config.baseUrl}${ROTA_INTERFACE}/${id}`,
    id_interface_conexao: id,
    vlan_antes: vlanDe(original),
    vlan_nova: vlanNova,
    http_status: r.status,
    resposta: respostaCurta(r.body),
    backup,
    vlan_relida: g.vlan_relida,
    divergencias: g.divergencias,
  });
  return g;
}

// ---------------------------------------------------------------- registro

export function registerInterfaces(server: McpServer, hs: HubsoftClient) {
  const idInterface = z.number().int().positive().describe("id_interface_conexao (veja hubsoft_exportar_equipamentos ou rede/equipamento).");
  const idEquipamento = z.number().int().positive().optional().describe("Opcional: id do equipamento (OLT) da interface; sem ele, é descoberto por rede/equipamento.");

  server.registerTool(
    "hubsoft_interface_ler",
    {
      title: "Ler interface de conexão (VLAN da PON)",
      description:
        "Somente leitura. Lê uma interface de conexão (PON GPON) como a tela de edição: nome, tipo, equipamento, chassi/slot/pon e a VLAN " +
        "(interface_x.vlan), pela rota interna da tela GET /api/v1/rede/equipamento_conexao/{id} → interfaces_conexao[] (não documentada; o equipamento " +
        "é descoberto por rede/equipamento se id_equipamento não vier) e conta os serviços ligados (?with_clientes=true). completo=true devolve o JSON bruto. Exige uma única base em `servidor`.",
      inputSchema: {
        id_interface: idInterface,
        id_equipamento: idEquipamento,
        completo: z.boolean().optional().describe("Devolve também o objeto bruto (o mesmo que seria enviado num PUT)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ id_interface, id_equipamento, completo }) => {
      try {
        const r = await lerInterface(hs, id_interface, undefined, id_equipamento);
        if (!r.interface) return responder(hs, { encontrada: false, ...r, aviso: AVISO_ROTA }, true);
        const clientes = await contarClientes(hs, id_interface);
        return responder(hs, {
          interface: resumoInterface(r.interface),
          servicos_na_interface: clientes ?? "não foi possível contar (GET rede/interface_conexao/{id}?with_clientes=true)",
          editavel_pela_ferramenta: String(r.interface.tipo ?? "").toLowerCase() === "gpon" && vlanDe(r.interface) !== null,
          origem: r.origem,
          ...(completo ? { bruto: r.interface } : {}),
          aviso: AVISO_ROTA,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  if (hs.config.readOnly) return;
  registerEscritaInterfaces(server, hs);
}

const COLUNAS_ENTRADA = ["servidor", "id_equipamento", "id_interface", "olt", "interface", "vlan_atual", "vlan_nova", "nome_pon"];
const OBRIGATORIAS = ["servidor", "id_interface", "vlan_atual", "vlan_nova"];
export const COLUNAS_RESULTADO_VLAN = [
  "linha", ...COLUNAS_ENTRADA, "resultado", "motivo", "mensagem", "nome_lido", "vlan_lida", "vlan_relida", "http_status", "backup",
];
/** Motivos que não são falha de verdade (não entram em primeiras_falhas). */
const ADMINISTRATIVOS = new Set(["OUTRA_BASE", "ACIMA_DO_LIMITE", "TEMPO_ESGOTADO", "LOTE_INTERROMPIDO", "JA_NA_VLAN_NOVA"]);

type Resultado = "OK" | "PULADO" | "ERRO" | "EXECUTARIA";

function registerEscritaInterfaces(server: McpServer, hs: HubsoftClient) {
  const avisos = [AVISO_ROTA, AVISO_EFEITO];

  server.registerTool(
    "hubsoft_interface_vlan",
    {
      title: "Alterar VLAN de uma interface GPON",
      description:
        "ESCRITA. Troca a VLAN (interface_x.vlan) de UMA interface GPON, pela rota interna da tela: lê o objeto completo, muda SÓ a VLAN e " +
        "devolve o resto como veio (PUT /api/v1/rede/interface_conexao/{id}, corpo = objeto puro, como a tela). Pula se a VLAN atual for " +
        "diferente de vlan_esperada (null = esperar vazia) ou já for vlan_nova. simular=true (padrão): mostra o diff, nada é enviado. simular=false: backup JSON " +
        "em HUBSOFT_EXPORT_DIR, PUT uma vez (sem repetir), releitura e conferência de que só a VLAN mudou. Não reconfigura a OLT. " +
        "Exige uma única base. Fluxo: hubsoft_interface_ler → simular → OK explícito do usuário → simular=false.",
      inputSchema: {
        id_interface: z.number().int().positive().describe("id_interface_conexao."),
        id_equipamento: z.number().int().positive().optional().describe("Opcional: id do equipamento (OLT); sem ele, é descoberto por rede/equipamento."),
        vlan_nova: vlanSchema.describe("VLAN nova (1 a 4094)."),
        vlan_esperada: z
          .union([vlanSchema, z.null()])
          .describe("VLAN que a interface deve ter agora; se for outra, nada é feito. null = esperar a interface SEM VLAN (vazia)."),
        simular: z.boolean().optional().describe("true (padrão) = só simula. false = grava."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ id_interface, id_equipamento, vlan_nova, vlan_esperada, simular }) => {
      try {
        const gravar = simular === false;
        const lido = await lerInterface(hs, id_interface, undefined, id_equipamento);
        if (!lido.interface) return responder(hs, { encontrada: false, ...lido, aviso: AVISO_ROTA }, true);
        const antes = lido.interface;
        const p = prepararVlan(antes, vlan_nova, vlan_esperada);
        const clientes = await contarClientes(hs, id_interface);
        const base = { interface: resumoInterface(antes), servicos_na_interface: clientes, origem_leitura: lido.origem };
        if (p.acao !== "GRAVAR")
          return responder(hs, { modo: gravar ? "execucao" : "simulacao", nada_foi_enviado: true, resultado: p.acao === "PULAR" ? "PULADO" : "BLOQUEADO", motivo: p.motivo, mensagem: p.mensagem, ...base, avisos }, p.acao === "BLOQUEAR");
        const d = diff(antes, p.depois);
        if (!gravar)
          return responder(hs, {
            modo: "simulacao",
            nada_foi_enviado: true,
            ...base,
            diff: d,
            requisicao_que_seria_enviada: { metodo: "PUT", url: `${hs.config.baseUrl}${ROTA_INTERFACE}/${id_interface}`, corpo: "objeto lido, intacto, com interface_x.vlan trocada" },
            para_executar: "Mostre o diff ao usuário, obtenha o OK explícito e repita com simular=false.",
            avisos,
          });
        const g = await gravarVlan(hs, id_interface, antes, p.depois, vlan_nova, { ferramenta: "hubsoft_interface_vlan" }, id_equipamento);
        const divergente = g.sucesso && (g.divergencias?.length ?? 0) > 0;
        return responder(hs, {
          modo: "execucao",
          resultado: !g.sucesso ? "ERRO" : divergente ? "DIVERGENTE" : "OK",
          http_status: g.http_status,
          resposta: g.resposta,
          ...(g.retry_after ? { retry_after: g.retry_after, observacao: "Não foi repetido." } : {}),
          ...base,
          vlan_antes: p.vlan_lida,
          vlan_relida: g.vlan_relida ?? null,
          backup: g.backup,
          ...(divergente ? { erro: "Gravação divergente: a interface relida não bate com o pedido. Nada foi corrigido automaticamente.", divergencias: g.divergencias } : {}),
          ...(g.sucesso ? {} : { observacao_erro: "O Hubsoft recusou a gravação; nada foi repetido. O backup do estado anterior foi salvo mesmo assim." }),
          ...(divergente
            ? {
                reverter:
                  p.vlan_lida === null
                    ? "A VLAN estava vazia antes; esta ferramenta não grava VLAN vazia. Confira o backup e ajuste pela tela do Hubsoft."
                    : `Volte com hubsoft_interface_vlan (vlan_nova=${p.vlan_lida}, vlan_esperada=${g.vlan_relida ?? vlan_nova}) e confira o backup.`,
              }
            : {}),
          avisos,
        }, !g.sucesso || divergente);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "hubsoft_interface_vlan_lote",
    {
      title: "Alterar VLAN de interfaces GPON em lote (CSV)",
      description:
        "ESCRITA EM MASSA. Troca a VLAN de várias interfaces GPON a partir de um CSV (';', UTF-8, com ou sem BOM) da pasta " +
        "HUBSOFT_EXPORT_DIR (caminhos fora dela são recusados). Colunas: servidor;id_equipamento;id_interface;olt;interface;vlan_atual;" +
        "vlan_nova;nome_pon (obrigatórias: servidor, id_interface, vlan_atual, vlan_nova; vlan_atual vazia = esperar a interface sem VLAN). Processa só as linhas da base em `servidor`, " +
        "uma por vez: lê o objeto completo, pula se a VLAN atual ≠ vlan_atual ou já = vlan_nova (ou se id_equipamento não bater), e, com " +
        "simular=false, faz backup JSON, PUT uma vez (só a VLAN muda), releitura e conferência. simular=true (padrão) só classifica. " +
        "Para após 3 erros seguidos; até `limite` linhas (padrão 50) e ~55 s por chamada, com retomar_a_partir_de. Grava " +
        "<arquivo>_resultado_<data>.csv (ou _simulacao_) ao lado do arquivo e devolve o resumo.",
      inputSchema: {
        arquivo_csv: z.string().min(1).describe("Nome do CSV dentro de HUBSOFT_EXPORT_DIR (pode ter subpasta)."),
        simular: z.boolean().optional().describe("true (padrão) = só classifica, nada é enviado. false = grava."),
        limite: z.number().int().min(1).max(300).optional().describe("Máximo de linhas processadas nesta chamada (padrão 50)."),
        a_partir_de: z.number().int().min(2).optional().describe("Linha do arquivo onde começar (2 = primeira linha de dados; use retomar_a_partir_de)."),
        pausa_ms: z.number().int().min(0).max(10_000).optional().describe("Pausa entre gravações (padrão 300)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (a: { arquivo_csv: string; simular?: boolean; limite?: number; a_partir_de?: number; pausa_ms?: number }) => {
      try {
        const inicio = Date.now();
        const tempoMax = Number(process.env.HUBSOFT_LOTE_TEMPO_MAX_S);
        const prazo = inicio + (Number.isFinite(tempoMax) && tempoMax > 0 ? tempoMax : 55) * 1000;
        const gravar = a.simular === false;
        const limite = a.limite ?? 50;
        const desde = a.a_partir_de ?? 2;
        const pausa = a.pausa_ms ?? 300;
        const base = hs.config.nome;

        const caminho = resolverArquivoLote(hs.config.exportDir, a.arquivo_csv);
        const { cabecalho, linhas: brutas } = lerCsv(readFileSync(caminho, "utf8"));
        const faltam = OBRIGATORIAS.filter((c) => !cabecalho.includes(c));
        if (faltam.length) throw new Error(`Colunas obrigatórias ausentes no CSV: ${faltam.join(", ")} (separador ';'; esperado: ${COLUNAS_ENTRADA.join(";")}).`);
        const col = (cells: string[], nome: string) => {
          const i = cabecalho.indexOf(nome);
          return i < 0 ? "" : String(cells[i] ?? "").trim();
        };
        type Linha = Record<string, string | number | undefined> & { linha: number; resultado?: Resultado; motivo?: string };
        const linhas: Linha[] = brutas
          .map((cells, i) => ({ linha: i + 2, ...Object.fromEntries(COLUNAS_ENTRADA.map((c) => [c, col(cells, c)])) }) as Linha)
          .filter((l) => l.linha >= desde);

        const cache: CacheEquip = new Map();
        const vistos = new Set<string>();
        let processadas = 0;
        let gravadas = 0;
        let seguidos = 0;
        let interrompido: string | undefined;
        let retomar: number | undefined;
        const inteiro = (s: unknown) => (/^\d+$/.test(String(s)) ? Number(s) : NaN);

        for (const l of linhas) {
          const definir = (resultado: Resultado, motivo: string, mensagem = "") => {
            l.resultado = resultado;
            l.motivo = motivo;
            if (mensagem) l.mensagem = mascararTexto(mensagem).slice(0, 300);
          };
          if (String(l.servidor).toLowerCase() !== base.toLowerCase()) { definir("PULADO", "OUTRA_BASE"); continue; }
          const id = inteiro(l.id_interface);
          const vAtualVazia = String(l.vlan_atual ?? "").trim() === "";
          const vAtual = vAtualVazia ? null : inteiro(l.vlan_atual); // vazio = esperar a interface sem VLAN
          const vNova = inteiro(l.vlan_nova);
          const eqCsv = l.id_equipamento ? inteiro(l.id_equipamento) : null;
          const vlanOk = (v: number) => Number.isInteger(v) && v >= VLAN_MIN && v <= VLAN_MAX;
          if (!(id > 0) || (vAtual !== null && !vlanOk(vAtual)) || !vlanOk(vNova) || (eqCsv !== null && !(eqCsv > 0))) {
            definir("PULADO", "DADOS_INVALIDOS", `id_interface/id_equipamento precisam ser inteiros positivos, vlan_nova de ${VLAN_MIN} a ${VLAN_MAX} e vlan_atual de ${VLAN_MIN} a ${VLAN_MAX} ou vazia.`);
            continue;
          }
          if (vistos.has(String(id))) { definir("PULADO", "DUPLICADO_NO_ARQUIVO"); continue; }
          vistos.add(String(id));
          if (interrompido) { definir("PULADO", "LOTE_INTERROMPIDO"); retomar ??= l.linha; continue; }
          if (processadas >= limite) { definir("PULADO", "ACIMA_DO_LIMITE"); retomar ??= l.linha; continue; }
          if (Date.now() > prazo) { definir("PULADO", "TEMPO_ESGOTADO"); retomar ??= l.linha; continue; }

          processadas++;
          try {
            const lido = await lerInterface(hs, id, cache);
            l.http_status = lido.http_status;
            if (!lido.interface) {
              if (lido.http_status === 404) definir("PULADO", "INTERFACE_NAO_ENCONTRADA");
              else definir("ERRO", "FALHA_LEITURA", `HTTP ${lido.http_status}${lido.dica ? `: ${lido.dica}` : ""}`);
            } else {
              const atual = lido.interface;
              l.nome_lido = atual.nome ?? "";
              l.vlan_lida = vlanDe(atual) ?? "";
              const eqLido = idEquip(atual);
              if (eqCsv !== null && eqLido !== null && eqLido !== eqCsv) definir("PULADO", "EQUIPAMENTO_DIFERENTE", `A interface pertence ao equipamento ${eqLido}, não ao ${eqCsv}.`);
              else {
                const p = prepararVlan(atual, vNova, vAtual);
                if (p.acao === "PULAR") definir("PULADO", p.motivo, p.mensagem);
                else if (p.acao === "BLOQUEAR") definir("PULADO", p.motivo, p.mensagem);
                else if (!gravar) definir("EXECUTARIA", "ALTERARIA_VLAN", p.mensagem);
                else {
                  if (gravadas > 0 && pausa > 0) await new Promise((r) => setTimeout(r, pausa));
                  gravadas++;
                  const g = await gravarVlan(hs, id, atual, p.depois, vNova, { ferramenta: "hubsoft_interface_vlan_lote", lote: basename(caminho), linha: l.linha }, eqLido);
                  l.backup = g.backup;
                  l.http_status = g.http_status;
                  l.vlan_relida = g.vlan_relida ?? "";
                  const r: any = g.resposta;
                  const msgApi = r && typeof r === "object" ? [r.msg, Array.isArray(r.errors) ? r.errors.join(" ") : r.errors ? JSON.stringify(r.errors) : ""].filter(Boolean).join(" ") : "";
                  if (!g.sucesso) definir("ERRO", g.http_status === 429 ? "LIMITE_429" : "FALHA_GRAVACAO", `HTTP ${g.http_status}${msgApi ? `: ${msgApi}` : ""}${g.retry_after ? ` (retry_after ${g.retry_after}s; não repetido)` : ""}`);
                  else if (g.divergencias?.length) definir("ERRO", "DIVERGENTE", g.divergencias.map((d) => `${d.campo}: ${d.motivo} (${JSON.stringify(d.antes)} → ${JSON.stringify(d.depois)})`).join(" | "));
                  else definir("OK", "VLAN_ALTERADA", `${p.vlan_lida} → ${vNova}${msgApi ? ` (${msgApi})` : ""}`);
                }
              }
            }
          } catch (e) {
            definir("ERRO", e instanceof HubsoftError ? "AUTENTICACAO" : "EXCECAO", (e as Error).message ?? String(e));
            if (e instanceof HubsoftError) interrompido = "falha de autenticação";
          }
          seguidos = l.resultado === "ERRO" ? seguidos + 1 : 0;
          if (seguidos >= MAX_ERROS_SEGUIDOS_VLAN && !interrompido) interrompido = `${MAX_ERROS_SEGUIDOS_VLAN} erros seguidos`;
        }

        const nomeEntrada = basename(caminho).replace(/\.csv$/i, "");
        const arquivoResultado = gravarCsvNome(dirname(caminho), `${nomeEntrada}_${gravar ? "resultado" : "simulacao"}_${carimbo()}`, COLUNAS_RESULTADO_VLAN, linhas);
        const contagem: Record<string, number> = {};
        const porMotivo: Record<string, number> = {};
        for (const l of linhas) {
          contagem[l.resultado!] = (contagem[l.resultado!] ?? 0) + 1;
          porMotivo[l.motivo!] = (porMotivo[l.motivo!] ?? 0) + 1;
        }
        const falhas = linhas
          .filter((l) => (l.resultado === "ERRO" || l.resultado === "PULADO") && !ADMINISTRATIVOS.has(l.motivo!))
          .sort((x, y) => Number(y.resultado === "ERRO") - Number(x.resultado === "ERRO") || x.linha - y.linha)
          .slice(0, 10)
          .map((l) => ({ linha: l.linha, id_interface: l.id_interface, nome_pon: l.nome_pon || l.nome_lido, resultado: l.resultado, motivo: l.motivo, ...(l.mensagem ? { mensagem: l.mensagem } : {}) }));

        return responder(hs, {
          modo: gravar ? "execucao" : "simulacao",
          ...(gravar ? {} : { nada_foi_enviado: true }),
          arquivo_entrada: caminho,
          arquivo_resultado: arquivoResultado,
          linhas_lidas: linhas.length,
          processadas,
          contagem,
          por_motivo: porMotivo,
          ...(interrompido ? { interrompido } : {}),
          ...(retomar !== undefined ? { retomar_a_partir_de: retomar } : {}),
          tempo_s: segundos(inicio),
          primeiras_falhas: falhas,
          ...(gravar ? {} : { para_executar: "Revise o CSV de simulação; com OK explícito do usuário, repita com simular=false." }),
          avisos,
        }, Boolean(gravar && (contagem.ERRO ?? 0) > 0));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
