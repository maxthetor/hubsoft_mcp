import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HubsoftClient } from "../client.js";
import { API, fail, ok } from "../util.js";
import { pausar, vez } from "../exportar.js";
import { auditar, responder } from "./cpe.js";

/**
 * Notas fiscais.
 *  - LEITURA: API oficial (/api/v1/integracao/nota_fiscal/{nfcom|nfse|telecom|nfe} e cliente/nota_fiscal).
 *  - EMISSÃO: rotas internas da tela (não documentadas), mapeadas no código do frontend em 05/12/2026:
 *      opções   GET  /api/v1/nota_fiscal/<modelo>/create            (nfe: nfe/create/massivo)
 *      carregar POST /api/v1/nota_fiscal/<modelo>/carregar          (nfe: nfe/carregar_massivo)  — só lista
 *      emitir   POST /api/v1/nota_fiscal/<modelo>                   (nfe: nfe/massivo)
 *    Corpo da emissão = os mesmos filtros do carregar + cobrancas_ignorar (+ cobrancas, só na NFCom).
 *    NFS-e, telecom e NF-e NÃO enviam a lista escolhida: o servidor refaz a seleção pelos filtros e
 *    descarta cobrancas_ignorar. Por isso a ferramenta filtra por cliente, ignora tudo o que não foi
 *    escolhido e recarrega antes de enviar para conferir que a seleção não mudou.
 */
const INTERNO = "/api/v1";

export type Modelo = "nfcom" | "nfse" | "telecom" | "nfe";
export const MODELOS: Record<
  Modelo,
  { nome: string; opcoes: string; carregar: string; emitir: string; enviaSelecionadas: boolean; oficial: string; chave: string; id: string }
> = {
  nfcom: { nome: "NFCom (62)", opcoes: "nota_fiscal/nfcom/create", carregar: "nota_fiscal/nfcom/carregar", emitir: "nota_fiscal/nfcom", enviaSelecionadas: true, oficial: "nota_fiscal/nfcom", chave: "nfcoms", id: "id_nfcom" },
  nfse: { nome: "NFS-e", opcoes: "nota_fiscal/nfse/create", carregar: "nota_fiscal/nfse/carregar", emitir: "nota_fiscal/nfse", enviaSelecionadas: false, oficial: "nota_fiscal/nfse", chave: "nfses", id: "id_nfse" },
  telecom: { nome: "Telecom (21/22)", opcoes: "nota_fiscal/telecom/create", carregar: "nota_fiscal/telecom/carregar", emitir: "nota_fiscal/telecom", enviaSelecionadas: false, oficial: "nota_fiscal/telecom", chave: "notas_fiscais", id: "id_nota_fiscal" },
  nfe: { nome: "NF-e (55)", opcoes: "nota_fiscal/nfe/create/massivo", carregar: "nota_fiscal/nfe/carregar_massivo", emitir: "nota_fiscal/nfe/massivo", enviaSelecionadas: false, oficial: "nota_fiscal/nfe", chave: "nfes", id: "id_nfe" },
};
const modelo = z.enum(["nfcom", "nfse", "telecom", "nfe"]).describe("nfcom = NFCom 62; nfse = NFS-e; telecom = modelos 21/22; nfe = NF-e 55.");
const data = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use AAAA-MM-DD");
const READ = { readOnlyHint: true, openWorldHint: true } as const;

/** Prefixos internos que a consulta de tela pode ler (só GET). */
export const PREFIXOS_TELA = ["nota_fiscal/", "cliente/nota_fiscal/", "configuracao/geral/servico", "configuracao/fiscal/", "configuracao/geral/empresa/log_emissao_auto_nota_fiscal"];

const dia = 86_400_000;
const somarDias = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * dia).toISOString().slice(0, 10);
const hoje = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10); // America/Fortaleza/Sao_Paulo
/** Como a tela manda as datas: meio-dia local (UTC-3) serializado em ISO. */
export const iso12 = (d: string) => `${d}T15:00:00.000Z`;
const dinheiro = (n: unknown) => (Math.round(Number(n ?? 0) * 100) / 100).toFixed(2);

// ---------------------------------------------------------------- leitura (oficial)

async function empresas(hs: HubsoftClient): Promise<any[]> {
  const r: any = await hs.get(`${API}/configuracao/empresa`);
  return Array.isArray(r?.empresas) ? r.empresas : [];
}

function escolherEmpresas(lista: any[], empresa?: string | number) {
  if (empresa === undefined || empresa === "") return lista;
  const e = String(empresa).trim().toUpperCase();
  return lista.filter((x) => String(x.id_empresa) === e || String(x.nome_razaosocial ?? "").toUpperCase().includes(e) || String(x.cnpj ?? "").replace(/\D/g, "") === e.replace(/\D/g, ""));
}

/** Resumo enxuto de uma nota, qualquer modelo. */
export function resumoNota(n: any, m: Modelo) {
  const tomador = n.tomador ?? n.destinatario ?? n.nfe_destinatario ?? n.cliente;
  return {
    id: n[MODELOS[m].id] ?? n.id ?? null,
    numero: n.numero_nf ?? n.numero ?? n.numero_nota ?? null,
    serie: n.serie ?? n.serie_nota ?? null,
    modelo: n.modelo ?? (m === "nfse" ? "nfse" : null),
    status: n.status ?? (n.situacao === "N" ? "normal" : n.situacao === "S" ? "cancelada" : n.situacao) ?? null,
    status_mensagem: n.status_mensagem ?? null,
    valor: n.valor_nota ?? n.valor ?? null,
    data_emissao: n.data_emissao ?? n.data_emissao_br ?? null,
    data_cancelamento: n.data_cancelamento ?? null,
    chave: n.chave ?? n.codigo_autenticacao ?? n.codigo_verificacao ?? null,
    tomador: tomador ? (tomador.nome_razaosocial ?? tomador.display ?? null) : null,
    codigo_cliente: tomador?.codigo ?? tomador?.codigo_cliente ?? null,
    link: n.link_pdf ?? n.link ?? n.link_publico ?? null,
    id_externo: n.id_externo ?? n.id_externo2 ?? null,
  };
}

// ---------------------------------------------------------------- emissão (tela)

async function interno(hs: HubsoftClient, method: "GET" | "POST", rota: string, body?: unknown) {
  await vez(hs.config.baseUrl);
  const r = await hs.raw(method, `${INTERNO}/${rota}`, body === undefined ? {} : { body });
  if (r.status === 429) pausar(hs.config.baseUrl, r.retryAfter ?? 1);
  return r;
}

/** Cliente do serviço pela API oficial (id_cliente_servico → cliente). */
async function clienteDoServico(hs: HubsoftClient, idServico: number) {
  const r: any = await hs.get(`${API}/cliente`, { busca: "id_cliente_servico", termo_busca: idServico });
  const c = (r?.clientes ?? [])[0];
  if (!c) return undefined;
  const s = (c.servicos ?? []).find((x: any) => Number(x.id_cliente_servico) === idServico);
  return { cliente: c, servico: s };
}

/** Objeto "cliente" como o autocomplete da tela envia. */
export function clienteFiltro(c: any) {
  return {
    id_cliente: c.id_cliente,
    codigo_cliente: c.codigo_cliente,
    nome_razaosocial: c.nome_razaosocial,
    display: `(${c.codigo_cliente}) ${c.nome_razaosocial}`,
  };
}

export interface ParametrosEmissao {
  modelo: Modelo;
  data_inicio: string;
  data_fim: string;
  tipo_data?: "data_vencimento" | "data_pagamento";
  status_cobranca?: "quitado" | "aberto" | "todos";
  base_valor_nota?: "valor_pago" | "valor_liquido" | "valor_original" | "valor_original_desconto";
  incluir_encargos?: boolean;
  data_emissao?: string;
}

/** Filtros no formato da tela (mesmos padrões dos diálogos de emissão). */
export function montarFiltros(p: ParametrosEmissao, cliente: any, empresa: any, tipoDoc: any) {
  const f: Record<string, unknown> = {
    data_inicio: iso12(p.data_inicio),
    data_fim: iso12(p.data_fim),
    unidade_negocio: [],
    caixa_financeiro: [],
    forma_cobranca: [],
    grupo_cliente: [],
    grupo_cliente_servico: [],
    tipo_servico: [],
    servico_status: [],
    tipo_pessoa: "todos",
    status_cobranca: p.status_cobranca ?? "quitado",
    status_detalhado_cobranca: [],
    meio_pagamento: [],
    letras_inicial_cliente: [],
    cliente,
    tipo_data: p.tipo_data ?? "data_vencimento",
    incluir_encargos: p.incluir_encargos ?? true,
    base_valor_nota: p.base_valor_nota ?? "valor_pago",
    tipo_resultado: "detalhado",
  };
  if (empresa) f.empresa = empresa;
  if (p.modelo === "nfcom") {
    if (tipoDoc) f.tipo_documento_fiscal = tipoDoc;
    f.chave_acesso_nfcom_original = null;
    f.nfcom_substituicao = null;
  }
  if (p.modelo === "telecom") f.data_emissao = iso12(p.data_emissao ?? hoje());
  return f;
}

const idServicoDoRegistro = (r: any) => Number(r?.cliente_servico?.id_cliente_servico ?? r?.id_cliente_servico ?? NaN);
const idClienteDoRegistro = (r: any) => {
  const cs = r?.cliente_servico;
  const id = cs?.id_cliente ?? cs?.cliente?.id_cliente ?? r?.id_cliente;
  return id === undefined || id === null ? undefined : Number(id);
};
const displayDoRegistro = (r: any) => String(r?.cliente_servico?.cliente?.display ?? r?.cliente?.display ?? "");

export interface Selecao {
  selecionadas: any[];
  ignoradas: any[];
  registros_outros_servicos: number;
  clientes_estranhos: string[];
  total: string;
}

/** Separa o que será emitido do que será ignorado e confere que o servidor aplicou o filtro de cliente. */
export function selecionar(registros: any[], cliente: any, idServico: number, idsCobranca?: number[]): Selecao {
  const sel: any[] = [];
  const ign: any[] = [];
  const estranhos = new Set<string>();
  let outros = 0;
  const filtroIds = idsCobranca?.length ? new Set(idsCobranca.map(Number)) : undefined;
  for (const r of registros ?? []) {
    const idc = idClienteDoRegistro(r);
    const disp = displayDoRegistro(r);
    const doCliente = idc !== undefined ? idc === Number(cliente.id_cliente) : disp.startsWith(`(${cliente.codigo_cliente})`);
    if (!doCliente) estranhos.add(disp || `registro sem cliente identificável`);
    const doServico = doCliente && idServicoDoRegistro(r) === idServico;
    if (doCliente && !doServico) outros++;
    for (const c of r?.cobrancas ?? []) {
      const escolhida = doServico && (!filtroIds || filtroIds.has(Number(c.id_cobranca)));
      (escolhida ? sel : ign).push(c);
    }
  }
  const total = dinheiro(sel.reduce((s, c) => s + Number(c.valor_nota ?? 0), 0));
  return { selecionadas: sel, ignoradas: ign, registros_outros_servicos: outros, clientes_estranhos: [...estranhos], total };
}

const resumoCobranca = (c: any) => ({
  id_cobranca: c.id_cobranca,
  descricao_nota: c.descricao_nota ?? c.descricao ?? null,
  valor_nota: c.valor_nota ?? null,
  data_vencimento: c.data_vencimento ?? null,
  status: c.status ?? null,
});

function escolherOpcao(lista: any[] | undefined, idKey: string, pedido?: number | string, codigo?: string) {
  if (!Array.isArray(lista) || !lista.length) return { valor: undefined, erro: undefined };
  if (pedido !== undefined) {
    const v = lista.find((x) => String(x[idKey]) === String(pedido));
    return v ? { valor: v, erro: undefined } : { valor: undefined, erro: `${idKey}=${pedido} não está nas opções: ${lista.map((x) => `${x[idKey]} ${x.display ?? x.nome_razaosocial ?? x.descricao ?? ""}`.trim()).join("; ")}` };
  }
  if (codigo) {
    const v = lista.find((x) => String(x.codigo ?? "").toLowerCase() === codigo);
    if (v) return { valor: v, erro: undefined };
  }
  if (lista.length === 1) return { valor: lista[0], erro: undefined };
  return { valor: undefined, erro: `Há ${lista.length} opções para ${idKey}; informe uma: ${lista.map((x) => `${x[idKey]} ${x.display ?? x.nome_razaosocial ?? x.descricao ?? ""}`.trim()).join("; ")}` };
}

// ---------------------------------------------------------------- registro

export function registerNotas(server: McpServer, hs: HubsoftClient) {
  const max = hs.config.maxResponseChars;

  server.registerTool(
    "hubsoft_notas_listar",
    {
      title: "Listar notas fiscais (API oficial)",
      description:
        "Somente leitura, API oficial. Lista notas emitidas de um modelo (NFCom, NFS-e, telecom 21/22/0, NF-e 55) num período, " +
        "por empresa emitente, com filtro de status (ex.: rejeitada, timeout, em_transmissao, cancelada). Sem `empresa`, consulta " +
        "todas as empresas da base. Resumo por nota: número, série, status, valor, emissão, chave, tomador e link. Exige uma única base.",
      inputSchema: {
        modelo,
        data_inicio: data.describe("AAAA-MM-DD"),
        data_fim: data.describe("AAAA-MM-DD"),
        tipo_data: z.enum(["data_emissao", "data_cadastro", "data_cancelamento"]).optional().describe("Padrão: data_emissao."),
        empresa: z.union([z.string(), z.number()]).optional().describe("id_empresa, parte do nome ou CNPJ. Padrão: todas."),
        status: z.string().optional().describe("NFCom: efetivada, rejeitada, timeout, em_transmissao, cancelada…; NFS-e: autorizado, rejeitado, pendente…; NF-e: efetivada, rejeitada…; telecom: normal ou cancelada."),
        numero: z.string().optional(),
        modelo_telecom: z.enum(["21", "22", "0"]).optional().describe("Só para modelo=telecom (padrão 21)."),
        pagina: z.number().int().min(0).optional(),
        itens_por_pagina: z.number().int().min(1).max(500).optional().describe("Padrão 100."),
        completo: z.boolean().optional().describe("Devolve a nota inteira em vez do resumo."),
      },
      annotations: READ,
    },
    async (a) => {
      try {
        const m = MODELOS[a.modelo as Modelo];
        const alvo = escolherEmpresas(await empresas(hs), a.empresa);
        if (!alvo.length) return responder(hs, { erro: `Nenhuma empresa corresponde a "${a.empresa}".` }, true);
        const porEmpresa: any[] = [];
        for (const e of alvo) {
          const q: Record<string, string | number | undefined> = {
            tipo_data: a.tipo_data ?? "data_emissao",
            data_inicio: a.data_inicio,
            data_fim: a.data_fim,
            documento: String(e.cnpj ?? "").replace(/\D/g, ""),
            pagina: a.pagina ?? 0,
            itens_por_pagina: a.itens_por_pagina ?? 100,
            order_type: "desc",
            status: a.status ?? (a.modelo === "telecom" ? "todas" : a.modelo === "nfcom" ? "todos" : undefined),
          };
          if (a.numero) q[a.modelo === "nfcom" ? "n_nf" : "numero"] = a.numero;
          if (a.modelo === "telecom") q.modelo = a.modelo_telecom ?? "21";
          await vez(hs.config.baseUrl);
          try {
            const r: any = await hs.get(`${API}/${m.oficial}`, q);
            const lista: any[] = r?.[m.chave] ?? [];
            if (lista.length || alvo.length === 1)
              porEmpresa.push({ id_empresa: e.id_empresa, empresa: e.nome_razaosocial, paginacao: r?.paginacao, notas: a.completo ? lista : lista.map((n) => resumoNota(n, a.modelo as Modelo)) });
          } catch (err) {
            porEmpresa.push({ id_empresa: e.id_empresa, empresa: e.nome_razaosocial, erro: (err as Error).message });
          }
        }
        return ok({ modelo: m.nome, periodo: `${a.data_inicio} a ${a.data_fim}`, empresas: porEmpresa, ...(porEmpresa.length ? {} : { observacao: "Nenhuma nota no período em nenhuma empresa." }) }, max);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "hubsoft_notas_cliente",
    {
      title: "Notas fiscais de um cliente (API oficial)",
      description:
        "Somente leitura, API oficial (cliente/nota_fiscal). Notas já autorizadas de um cliente: telecom 21/22 e Fatura de Serviços (0), " +
        "NF-e, NFS-e e NFCom, por data de emissão. Aceita id_cliente ou id_cliente_servico; períodos acima de 60 dias são divididos. Exige uma única base.",
      inputSchema: {
        id_cliente: z.number().int().positive().optional(),
        id_cliente_servico: z.number().int().positive().optional().describe("Alternativa a id_cliente."),
        data_inicio: data.optional().describe("Padrão: 60 dias atrás."),
        data_fim: data.optional().describe("Padrão: hoje."),
      },
      annotations: READ,
    },
    async ({ id_cliente, id_cliente_servico, data_inicio, data_fim }) => {
      try {
        let id = id_cliente;
        if (!id && id_cliente_servico) id = (await clienteDoServico(hs, id_cliente_servico))?.cliente?.id_cliente;
        if (!id) return responder(hs, { erro: "Informe id_cliente ou um id_cliente_servico existente." }, true);
        const fim = data_fim ?? hoje();
        let ini = data_inicio ?? somarDias(fim, -59);
        const blocos: [string, string][] = [];
        while (ini <= fim) {
          const f = somarDias(ini, 59) < fim ? somarDias(ini, 59) : fim;
          blocos.push([ini, f]);
          ini = somarDias(f, 1);
          if (blocos.length > 12) break;
        }
        const out: Record<string, any[]> = { telecom_e_fatura: [], nfe: [], nfse: [], nfcom: [] };
        let cliente: any;
        for (const [a, b] of blocos) {
          await vez(hs.config.baseUrl);
          const r: any = await hs.get(`${API}/cliente/nota_fiscal`, { busca: "id_cliente", termo_busca: id, data_inicio: a, data_fim: b });
          cliente ??= r?.cliente;
          for (const n of r?.notas_fiscais ?? [])
            out.telecom_e_fatura.push({ id: n.id_nota_fiscal, numero: n.numero_nota, serie: n.serie_nota, documento_fiscal: n.tipo_documento_fiscal?.display, empresa: n.empresa?.nome_razaosocial, valor: n.valor, emissao: n.data_emissao_br, cancelada: n.cancelado, link: n.link_publico, cobrancas: (n.nota_fiscal_cobranca ?? []).map((x: any) => x.id_cobranca) });
          for (const n of r?.nfes ?? []) out.nfe.push(resumoNota(n, "nfe"));
          for (const n of r?.nfses ?? []) out.nfse.push(resumoNota(n, "nfse"));
          for (const n of r?.nfcoms ?? []) out.nfcom.push(resumoNota(n, "nfcom"));
        }
        return ok({ cliente, periodo: `${blocos[0][0]} a ${fim}`, ...out, observacao: "Só aparecem notas autorizadas/normais (API oficial). Notas pendentes, em preparação, em transmissão, rejeitadas ou em timeout NÃO aparecem: use hubsoft_notas_listar com tipo_data=data_cadastro (e status) ou hubsoft_consulta_tela em cliente/nota_fiscal/<modelo>/cliente/<id_cliente>/<início>/<fim>." }, max);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "hubsoft_consulta_tela",
    {
      title: "Consulta GET em rota interna (tela)",
      description:
        "Somente leitura. GET numa rota interna da tela do Hubsoft (fora de /api/v1/integracao, não documentada), para dados que a " +
        `API oficial não tem. Só prefixos: ${PREFIXOS_TELA.join(", ")}. Ex.: "nota_fiscal/nfcom/create" (opções do formulário), ` +
        '"nota_fiscal/nfcom/123", "cliente/nota_fiscal/nfcom/cliente/10449/2026-11-01/2026-11-30". Exige uma única base.',
      inputSchema: {
        rota: z.string().regex(/^[a-z0-9_\/-]+$/i, "Use apenas letras, números, _ - e /").describe("Relativa a /api/v1/."),
        parametros: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      },
      annotations: READ,
    },
    async ({ rota, parametros }) => {
      try {
        const r0 = rota.replace(/^\/+/, "");
        if (r0.includes("..") || !PREFIXOS_TELA.some((p) => r0.startsWith(p)))
          return responder(hs, { erro: `Rota fora dos prefixos permitidos (${PREFIXOS_TELA.join(", ")}).` }, true);
        if (/\/(create|carregar|store|massivo|emitir|cancelar|retransmitir|excluir|inutilizar|voltar_fila|forcar_cancelamento)(\/|$)/.test(r0) && !/\/create$|\/create\/massivo$/.test(r0))
          return responder(hs, { erro: "Rotas de ação não são aceitas aqui (só leitura)." }, true);
        await vez(hs.config.baseUrl);
        const r = await hs.raw("GET", `${INTERNO}/${r0}`, { query: parametros });
        return responder(hs, { http_status: r.status, resposta: r.body, aviso: "Rota interna, não documentada: pode mudar sem aviso." }, !r.ok);
      } catch (e) {
        return fail(e);
      }
    },
  );

  if (hs.config.readOnly) return;

  registerNfseAtualizar(server, hs);

  server.registerTool(
    "hubsoft_nota_emitir",
    {
      title: "Emitir nota fiscal (rota interna da tela)",
      description:
        "ESCRITA, IRREVERSÍVEL. Emite notas fiscais (NFCom, NFS-e, telecom 21/22 ou NF-e 55) das cobranças de UM serviço de cliente, pelas " +
        "rotas internas da tela (não documentadas). Fluxo igual ao do diálogo 'Emitir' do Hubsoft: lê as opções, carrega as cobranças do " +
        "período com o filtro do cliente, escolhe só as do serviço (ou as ids_cobranca pedidas) e ignora todas as outras. " +
        "confirmar=false (padrão): mostra as cobranças, o valor total, a empresa e a requisição, sem enviar nada. Para emitir: confirmar=true " +
        "e confirmar_valor_total igual ao total da simulação; antes de enviar a ferramenta recarrega e recusa se a seleção mudou. " +
        "Nota autorizada não se desfaz (só cancelamento, com prazo e regras da SEFAZ/prefeitura). Nunca repete o envio. Exige uma única base.",
      inputSchema: {
        modelo,
        id_cliente_servico: z.number().int().positive().describe("Serviço do cliente cujas cobranças viram nota."),
        data_inicio: data.describe("Início do período das cobranças (AAAA-MM-DD)."),
        data_fim: data.describe("Fim do período (AAAA-MM-DD); no máximo 92 dias depois do início."),
        tipo_data: z.enum(["data_vencimento", "data_pagamento"]).optional().describe("Padrão: data_vencimento."),
        status_cobranca: z.enum(["quitado", "aberto", "todos"]).optional().describe("Padrão da tela: quitado (só pagas)."),
        base_valor_nota: z.enum(["valor_pago", "valor_liquido", "valor_original", "valor_original_desconto"]).optional().describe("Padrão da tela: valor_pago."),
        incluir_encargos: z.boolean().optional().describe("Padrão: true."),
        id_empresa: z.number().int().positive().optional().describe("Empresa emitente (obrigatória se houver mais de uma nas opções)."),
        id_tipo_documento_fiscal: z.number().int().positive().optional().describe("Só NFCom; padrão: o de código 62."),
        data_emissao: data.optional().describe("Só telecom 21/22; padrão: hoje."),
        ids_cobranca: z.array(z.number().int().positive()).max(50).optional().describe("Emite só estas cobranças do serviço."),
        max_cobrancas: z.number().int().min(1).max(50).optional().describe("Trava: recusa se a seleção passar disso (padrão 12)."),
        confirmar: z.boolean().optional().describe("false (padrão) = só simula. true = emite."),
        confirmar_valor_total: z.string().optional().describe('Obrigatório para emitir: o valor total da simulação, ex.: "64.68".'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (a) => {
      try {
        const m = MODELOS[a.modelo as Modelo];
        const bloqueios: string[] = [];
        const avisos: string[] = [
          "Rotas internas do Hubsoft, não documentadas: podem mudar sem aviso.",
          "Nota autorizada é documento fiscal: não se desfaz; corrigir só por cancelamento (com prazo) ou substituição.",
        ];
        if (a.data_fim < a.data_inicio) return responder(hs, { erro: "data_fim antes de data_inicio." }, true);
        if (Date.parse(a.data_fim) - Date.parse(a.data_inicio) > 92 * dia) return responder(hs, { erro: "Período maior que 92 dias." }, true);

        const cs = await clienteDoServico(hs, a.id_cliente_servico);
        if (!cs) return responder(hs, { erro: `Serviço ${a.id_cliente_servico} não encontrado nesta base.` }, true);
        const cliente = clienteFiltro(cs.cliente);

        const op = await interno(hs, "GET", m.opcoes);
        if (!op.ok) return responder(hs, { etapa: "opcoes", http_status: op.status, resposta: op.body, dica: op.status === 403 ? "O usuário precisa da permissão de emitir este tipo de nota no Hubsoft." : undefined }, true);
        const emp = escolherOpcao(op.body?.empresas, "id_empresa", a.id_empresa);
        if (emp.erro) bloqueios.push(emp.erro);
        const td = a.modelo === "nfcom" ? escolherOpcao(op.body?.tipos_documento_fiscal, "id_tipo_documento_fiscal", a.id_tipo_documento_fiscal, "62") : { valor: undefined, erro: undefined };
        if (td.erro) bloqueios.push(td.erro);

        const filtros = montarFiltros(a as ParametrosEmissao, cliente, emp.valor, td.valor);
        const car = async () => interno(hs, "POST", m.carregar, filtros);
        const c1 = await car();
        if (!c1.ok || c1.body?.status !== "success")
          return responder(hs, { etapa: "carregar", http_status: c1.status, resposta: c1.body, filtros_enviados: filtros, aviso: avisos[0] }, true);
        const registros: any[] = c1.body?.registros ?? [];
        const sel = selecionar(registros, cliente, a.id_cliente_servico, a.ids_cobranca);
        const limite = a.max_cobrancas ?? 12;
        if (sel.clientes_estranhos.length)
          bloqueios.push(`O carregamento trouxe cobranças de outros clientes (${sel.clientes_estranhos.slice(0, 3).join("; ")}): o filtro de cliente não foi aplicado. Nada será emitido.`);
        if (!sel.selecionadas.length)
          bloqueios.push(`Nenhuma cobrança do serviço ${a.id_cliente_servico} no período com status_cobranca=${filtros.status_cobranca} (o padrão da tela emite só cobranças quitadas).`);
        if (sel.selecionadas.length > limite) bloqueios.push(`A seleção tem ${sel.selecionadas.length} cobranças, acima de max_cobrancas=${limite}.`);
        if (a.ids_cobranca?.length) {
          const achadas = new Set(sel.selecionadas.map((c) => Number(c.id_cobranca)));
          const faltam = a.ids_cobranca.filter((x) => !achadas.has(x));
          if (faltam.length) bloqueios.push(`Cobranças pedidas que não vieram no carregamento: ${faltam.join(", ")}.`);
        }
        if (!m.enviaSelecionadas)
          avisos.push(`${m.nome}: a tela não envia a lista escolhida; o servidor refaz a seleção pelos filtros e descarta as ${sel.ignoradas.length} cobrança(s) em cobrancas_ignorar.`);

        const requisicao = {
          metodo: "POST",
          url: `${hs.config.baseUrl}${INTERNO}/${m.emitir}`,
          ...(m.enviaSelecionadas
            ? { cobrancas_enviadas: sel.selecionadas.length }
            : { selecao_feita_pelo_servidor: `${sel.selecionadas.length} cobrança(s) pelos filtros (a lista não vai no corpo)` }),
          cobrancas_ignoradas: sel.ignoradas.length,
        };
        const resumo = {
          modelo: m.nome,
          empresa: emp.valor ? (emp.valor.display ?? emp.valor.nome_razaosocial) : null,
          ...(td.valor ? { tipo_documento_fiscal: td.valor.display ?? td.valor.descricao } : {}),
          cliente: cliente.display,
          servico: cs.servico ? `${a.id_cliente_servico} ${cs.servico.nome ?? ""}`.trim() : a.id_cliente_servico,
          periodo: `${a.data_inicio} a ${a.data_fim} (${filtros.tipo_data}), cobranças ${filtros.status_cobranca}, base ${filtros.base_valor_nota}`,
          ...(a.modelo === "telecom" ? { data_emissao: (filtros.data_emissao as string).slice(0, 10) } : {}),
          cobrancas: sel.selecionadas.map(resumoCobranca),
          valor_total: sel.total,
          outros_servicos_do_cliente_ignorados: sel.registros_outros_servicos,
        };

        if (a.confirmar && !bloqueios.length) {
          if (!a.confirmar_valor_total) bloqueios.push(`Informe confirmar_valor_total="${sel.total}" para emitir.`);
          else if (dinheiro(a.confirmar_valor_total.replace(",", ".")) !== sel.total)
            bloqueios.push(`confirmar_valor_total=${a.confirmar_valor_total} difere do total atual ${sel.total}.`);
        }
        if (!a.confirmar || bloqueios.length) {
          return responder(hs, {
            modo: "simulacao",
            nada_foi_enviado: true,
            ...(bloqueios.length ? { bloqueado: bloqueios } : {}),
            ...resumo,
            requisicao_que_seria_enviada: requisicao,
            avisos,
            ...(bloqueios.length ? {} : { para_executar: `Mostre ao usuário as cobranças e o total; com OK explícito, repita com confirmar=true e confirmar_valor_total="${sel.total}".` }),
          }, Boolean(a.confirmar && bloqueios.length));
        }

        // execução: recarrega e confere que nada mudou
        const c2 = await car();
        const sel2 = c2.ok ? selecionar(c2.body?.registros ?? [], cliente, a.id_cliente_servico, a.ids_cobranca) : undefined;
        const ids = (s: Selecao) => s.selecionadas.map((c) => Number(c.id_cobranca)).sort().join(",");
        if (!sel2 || sel2.clientes_estranhos.length || ids(sel2) !== ids(sel) || sel2.total !== sel.total || sel2.ignoradas.length !== sel.ignoradas.length) {
          return responder(hs, { modo: "execucao", nada_foi_enviado: true, bloqueado: ["A seleção mudou entre a conferência e o envio (ou o recarregamento falhou). Simule de novo."], ...resumo }, true);
        }
        await vez(hs.config.baseUrl);
        const r = await hs.raw("POST", `${INTERNO}/${m.emitir}`, { body: { ...filtros, ...(m.enviaSelecionadas ? { cobrancas: sel2.selecionadas } : {}), cobrancas_ignorar: sel2.ignoradas } });
        const sucesso = r.ok && r.body?.status === "success";
        const registro: Record<string, unknown> = {
          ferramenta: "hubsoft_nota_emitir",
          metodo: "POST",
          url: requisicao.url,
          modelo: a.modelo,
          id_cliente_servico: a.id_cliente_servico,
          id_cliente: cliente.id_cliente,
          cobrancas: sel2.selecionadas.map((c) => c.id_cobranca),
          cobrancas_ignoradas: sel2.ignoradas.length,
          valor_total: sel2.total,
          http_status: r.status,
          resposta: r.body,
        };
        auditar(hs, registro);
        return responder(hs, {
          modo: "execucao",
          resultado: { http_status: r.status, sucesso, resposta: r.body, ...(r.status === 429 ? { retry_after: r.retryAfter, observacao: "Não foi repetido." } : {}) },
          ...resumo,
          proximo_passo: `A transmissão pode levar alguns minutos. Confira com hubsoft_notas_listar (modelo=${a.modelo}, status rejeitada/timeout/efetivada) ou hubsoft_notas_cliente. Não emita de novo sem conferir: a ferramenta nunca repete o envio.`,
          avisos,
          ...(registro.aviso_auditoria ? { aviso_auditoria: registro.aviso_auditoria } : {}),
        }, !sucesso);
      } catch (e) {
        return fail(e);
      }
    },
  );
}

// ---------------------------------------------------------------- NFS-e: atualizar (API oficial, escrita)

export const STATUS_NFSE = ["pendente", "em_transmissao", "transmitido", "autorizado", "rejeitado", "em_cancelamento", "cancelamento_transmitido", "cancelamento_rejeitado", "cancelado"] as const;
const CAMPOS_NFSE = ["id_externo", "numero", "serie", "data_emissao", "lote_rps", "link_pdf", "link_xml", "link_prefeitura", "status", "codigo_verificacao"] as const;
const url = z.string().url().max(1000);
export const ALTERACOES_NFSE = z
  .object({
    id_externo: z.string().max(255).optional(),
    numero: z.string().max(60).optional(),
    serie: z.string().max(20).optional(),
    data_emissao: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, "Formato Y-m-d H:i:s").optional(),
    lote_rps: z.string().max(60).optional(),
    link_pdf: url.optional(),
    link_xml: url.optional(),
    link_prefeitura: url.optional(),
    status: z.enum(STATUS_NFSE).optional(),
    codigo_verificacao: z.string().max(255).optional(),
  })
  .strict();

/** Lê uma NFS-e pelo id: API oficial (por empresa emitente, data_cadastro desde 2020); se não achar, GET da tela. */
export async function lerNfse(hs: HubsoftClient, id: number): Promise<{ nota?: any; empresa?: any; fonte?: string; erro?: string }> {
  const lista = await empresas(hs);
  for (const e of lista) {
    await vez(hs.config.baseUrl);
    try {
      const r: any = await hs.get(`${API}/nota_fiscal/nfse`, {
        id_nfse: id, tipo_data: "data_cadastro", data_inicio: "2020-01-01", data_fim: hoje(),
        documento: String(e.cnpj ?? "").replace(/\D/g, ""), pagina: 0, itens_por_pagina: 1,
      });
      const n = (r?.nfses ?? []).find((x: any) => Number(x.id_nfse) === id);
      if (n) return { nota: n, empresa: e, fonte: "API oficial (nota_fiscal/nfse)" };
    } catch {
      /* tenta a próxima empresa */
    }
  }
  const t = await interno(hs, "GET", `nota_fiscal/nfse/${id}`);
  const n = t.ok ? (t.body?.nfse ?? t.body?.data ?? (t.body?.id_nfse ? t.body : undefined)) : undefined;
  if (n && Number(n.id_nfse) === id) return { nota: n, fonte: "tela (nota_fiscal/nfse/{id})" };
  return { erro: `NFS-e ${id} não encontrada nesta base (API oficial em ${lista.length} empresa(s) e tela: HTTP ${t.status}).` };
}

const valoresNfse = (n: any): Record<string, any> => ({
  ...Object.fromEntries(CAMPOS_NFSE.map((k) => [k, n?.[k] ?? null])),
  id_externo2: n?.id_externo2 ?? null,
});

function registerNfseAtualizar(server: McpServer, hs: HubsoftClient) {
  server.registerTool(
    "hubsoft_nfse_atualizar",
    {
      title: "Atualizar dados de uma NFS-e (API oficial)",
      description:
        "ESCRITA, API oficial. Atualiza o registro de UMA NFS-e no Hubsoft (PUT /api/v1/integracao/nota_fiscal/nfse/{id_nfse}), útil para " +
        "quem emite em sistema próprio ou corrige status: id_externo, numero, serie, data_emissao (Y-m-d H:i:s), lote_rps, link_pdf, " +
        "link_xml, link_prefeitura, status (pendente, em_transmissao, transmitido, autorizado, rejeitado, em_cancelamento, " +
        "cancelamento_transmitido, cancelamento_rejeitado, cancelado) e codigo_verificacao; `id_externo2` opcional (PUT " +
        ".../update_id_externo2/{id}). NÃO transmite nada à prefeitura: só muda o registro no Hubsoft. confirmar=false (padrão): lê a " +
        "nota e mostra o diff antes → depois. confirmar=true: grava, relê e confere. Trava: recusa mexer em nota 'autorizado' com " +
        "número ou código de verificação, salvo forcar=true. Exige uma única base.",
      inputSchema: {
        id_nfse: z.number().int().positive(),
        alteracoes: ALTERACOES_NFSE.optional().describe("Só os campos a mudar (lista branca)."),
        id_externo2: z.string().max(255).optional().describe("Atualiza também o id_externo2 (rota própria)."),
        forcar: z.boolean().optional().describe("Permite alterar nota autorizada com número/código de verificação. Use só com pedido explícito."),
        confirmar: z.boolean().optional().describe("false (padrão) = só simula. true = grava."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ id_nfse, alteracoes, id_externo2, forcar, confirmar }) => {
      try {
        const alt = Object.fromEntries(Object.entries(alteracoes ?? {}).filter(([, v]) => v !== undefined)) as Record<string, string>;
        if (!Object.keys(alt).length && id_externo2 === undefined) return responder(hs, { erro: "Informe alteracoes e/ou id_externo2." }, true);
        const lido = await lerNfse(hs, id_nfse);
        if (!lido.nota) return responder(hs, { erro: lido.erro }, true);
        const antes = valoresNfse(lido.nota);
        const depois = { ...antes, ...alt, ...(id_externo2 !== undefined ? { id_externo2 } : {}) };
        const mudancas = Object.keys(depois).filter((k) => String((antes as any)[k] ?? "") !== String((depois as any)[k] ?? "")).map((k) => ({ campo: k, antes: (antes as any)[k], depois: (depois as any)[k] }));
        const bloqueios: string[] = [];
        if (!mudancas.length) bloqueios.push("Nada muda: os valores pedidos já são os atuais.");
        const autorizadaReal = antes.status === "autorizado" && Boolean(antes.numero || antes.codigo_verificacao);
        if (autorizadaReal && mudancas.length && !forcar)
          bloqueios.push(`A NFS-e ${id_nfse} está 'autorizado' com número ${antes.numero ?? "-"}${antes.codigo_verificacao ? " e código de verificação" : ""}: alterar pode 'desautorizar' uma nota real no Hubsoft. Só com forcar=true e pedido explícito.`);
        const nota = {
          id_nfse,
          numero: antes.numero,
          status: antes.status,
          valor: lido.nota.valor ?? null,
          data_emissao: antes.data_emissao,
          prestador: lido.nota.prestador?.nome_razaosocial ?? lido.empresa?.nome_razaosocial ?? null,
          tomador: lido.nota.tomador?.nome_razaosocial ?? lido.nota.cliente?.nome_razaosocial ?? null,
          lida_por: lido.fonte,
        };
        const avisos = ["Só muda o registro no Hubsoft; nada é enviado à prefeitura nem ao provedor de NFS-e."];
        const requisicoes = [
          ...(Object.keys(alt).length ? [{ metodo: "PUT", url: `${hs.config.baseUrl}${API}/nota_fiscal/nfse/${id_nfse}`, corpo: alt }] : []),
          ...(id_externo2 !== undefined ? [{ metodo: "PUT", url: `${hs.config.baseUrl}${API}/nota_fiscal/nfse/update_id_externo2/${id_nfse}`, corpo: { id_externo2 } }] : []),
        ];
        if (!confirmar || bloqueios.length) {
          return responder(hs, {
            modo: "simulacao",
            nada_foi_enviado: true,
            ...(bloqueios.length ? { bloqueado: bloqueios } : {}),
            nota,
            diff: mudancas,
            requisicoes_que_seriam_enviadas: requisicoes,
            avisos,
            ...(bloqueios.length ? {} : { para_executar: "Mostre o diff ao usuário; com OK explícito, repita com confirmar=true." }),
          }, Boolean(confirmar && bloqueios.length));
        }

        const resultados: any[] = [];
        let falhou = false;
        if (Object.keys(alt).length) {
          await vez(hs.config.baseUrl);
          const r = await hs.raw("PUT", `${API}/nota_fiscal/nfse/${id_nfse}`, { body: alt });
          const ok2 = r.ok && r.body?.status === "success";
          resultados.push({ rota: "nota_fiscal/nfse/{id}", http_status: r.status, sucesso: ok2, msg: r.body?.msg, ...(r.body?.errors ? { errors: r.body.errors } : {}), ...(r.status === 429 ? { retry_after: r.retryAfter } : {}) });
          falhou = !ok2;
        }
        if (!falhou && id_externo2 !== undefined) {
          await vez(hs.config.baseUrl);
          const r = await hs.raw("PUT", `${API}/nota_fiscal/nfse/update_id_externo2/${id_nfse}`, { body: { id_externo2 } });
          const ok2 = r.ok && r.body?.status === "success";
          resultados.push({ rota: "nota_fiscal/nfse/update_id_externo2/{id}", http_status: r.status, sucesso: ok2, msg: r.body?.msg, ...(r.body?.errors ? { errors: r.body.errors } : {}) });
          falhou = !ok2;
        }
        const relido = await lerNfse(hs, id_nfse);
        const agora = relido.nota ? valoresNfse(relido.nota) : undefined;
        const naoAplicados = agora ? mudancas.filter((m) => String((agora as any)[m.campo] ?? "") !== String(m.depois ?? "")).map((m) => m.campo) : mudancas.map((m) => m.campo);
        const registro: Record<string, unknown> = { ferramenta: "hubsoft_nfse_atualizar", id_nfse, alteracoes: alt, id_externo2, forcar: Boolean(forcar), antes, resultados, depois: agora, nao_aplicados: naoAplicados };
        auditar(hs, registro);
        return responder(hs, {
          modo: "execucao",
          resultados,
          ...(falhou ? { observacao: "O Hubsoft recusou; nada foi repetido." } : {}),
          diff_real: agora ? mudancas.map((m) => ({ ...m, relido: (agora as any)[m.campo] })) : undefined,
          ...(naoAplicados.length ? { nao_aplicados: naoAplicados } : {}),
          nota: { ...nota, status: agora?.status ?? nota.status },
          avisos,
          ...(registro.aviso_auditoria ? { aviso_auditoria: registro.aviso_auditoria } : {}),
        }, falhou || naoAplicados.length > 0);
      } catch (e) {
        return fail(e);
      }
    },
  );
}
