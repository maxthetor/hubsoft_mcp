import { z } from "zod";
import type { HubsoftConfig } from "./config.js";
import { normalizarNome } from "./config.js";
import { HubsoftClient } from "./client.js";
import { collectTools, type ToolDef } from "./registry.js";
import { fail, ok, run } from "./util.js";
import { VERSION } from "./version.js";

/** Estado das variáveis HUBSOFT_* recebidas (só nomes e estado, nunca valores). */
export function diagnosticoVariaveis(): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(process.env).sort()) {
    if (!k.startsWith("HUBSOFT_")) continue;
    const t = (v ?? "").trim();
    out.push(`${k}: ${!t ? "vazia" : /^\$\{[^}]+\}$/.test(t) ? `não substituída (${t})` : "preenchida"}`);
  }
  return out;
}

const TODOS = new Set(["", "todos", "todas", "all", "*"]);

/** Leituras que mesmo assim exigem uma única base (ex.: abrir gerenciamento ACS de uma CPE). */
const UMA_BASE_LEITURA = new Set([
  "hubsoft_cpe_iniciar_gerenciamento",
  "hubsoft_conectar",
  "hubsoft_exportar_servicos",
  "hubsoft_exportar_cpes",
  "hubsoft_exportar_equipamentos",
  "hubsoft_plano_ler",
  "hubsoft_plano_opcoes",
  "hubsoft_plano_auditar_fiscal",
  "hubsoft_notas_listar",
  "hubsoft_notas_cliente",
  "hubsoft_consulta_tela",
  "hubsoft_interface_ler",
]);

/** Ferramentas que alteram dados: exigem exatamente um servidor (IDs não valem entre bases). */
function exigeUmServidor(t: ToolDef) {
  return (t.config.annotations?.readOnlyHint === false && t.name !== "hubsoft_graphql") || UMA_BASE_LEITURA.has(t.name);
}

/**
 * Resolução ESTRITA para ferramentas de uma base só: o parâmetro é obrigatório, deve ser o
 * nome exato de UMA base; "todos", listas, vazio e busca pela descrição são recusados.
 */
export function resolverUmaBase(servers: HubsoftConfig[], pedido?: string): HubsoftConfig {
  const lista = descreverServidores(servers);
  const termo = (pedido ?? "").trim();
  if (!termo) throw new Error(`O parâmetro servidor é obrigatório nesta ferramenta: informe UMA base (${lista}).`);
  if (TODOS.has(termo.toLowerCase()) || termo.includes(",")) {
    throw new Error(`Esta ferramenta age em UMA base por vez: "todos" e listas não são aceitos. Bases: ${lista}.`);
  }
  const s = servers.find((x) => x.nome === normalizarNome(termo));
  if (!s) throw new Error(`Servidor "${termo}" não encontrado. Use o nome exato de uma base: ${lista}.`);
  return s;
}

/** Repassa a resposta de uma base acrescentando o nome dela, preservando isError. */
function comServidor(nome: string, r: { content: { type: "text"; text: string }[]; isError?: boolean }, max: number) {
  const d = parse(r.content.map((c) => c.text).join("\n"));
  const corpo = d && typeof d === "object" && !Array.isArray(d) ? { servidor: nome, ...d } : { servidor: nome, resultado: d };
  const saida = ok(corpo, max);
  return r.isError ? { ...saida, isError: true } : saida;
}

function rotulo(s: HubsoftConfig) {
  return s.descricao ? `${s.nome} (${s.descricao})` : s.nome;
}

/** Texto que lista os servidores, usado nas descrições e nas instruções do MCP. */
export function descreverServidores(servers: HubsoftConfig[]) {
  return servers.map(rotulo).join("; ");
}

export function instrucoesServidores(servers: HubsoftConfig[]) {
  if (servers.length < 2) return "";
  return (
    ` Há ${servers.length} servidores (bases) Hubsoft configurados: ${descreverServidores(servers)}. ` +
    "Todas as ferramentas aceitam o parâmetro `servidor`. Sem ele (ou com \"todos\"), a consulta " +
    "roda em todas as bases em paralelo e o resultado vem agrupado por base. Quando o usuário citar " +
    "uma base pelo nome ou pela descrição (ex.: \"pessoa física\"), passe só o nome dessa base. " +
    "Ações que alteram dados exigem uma única base: use a base onde o cliente foi encontrado."
  );
}

/** Escolhe os servidores a partir do parâmetro `servidor` (nome, lista "a,b", descrição ou "todos"). */
export function resolverServidores(servers: HubsoftConfig[], pedido?: string): HubsoftConfig[] {
  const termos = (pedido ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!termos.length || termos.some((t) => TODOS.has(t.toLowerCase()))) return servers;
  const out: HubsoftConfig[] = [];
  for (const termo of termos) {
    const n = normalizarNome(termo);
    let achou = servers.filter((s) => s.nome === n);
    if (!achou.length) {
      // tenta pela descrição (ex.: "pessoa fisica" → base_pf)
      achou = servers.filter((s) => s.descricao && normalizarNome(s.descricao).includes(n));
    }
    if (achou.length !== 1) {
      throw new Error(
        `Servidor "${termo}" ${achou.length ? "é ambíguo" : "não encontrado"}. ` +
          `Disponíveis: ${descreverServidores(servers)}.`,
      );
    }
    if (!out.includes(achou[0])) out.push(achou[0]);
  }
  return out;
}

/** Soma campos numéricos de objetos (para consolidar totais de várias bases). */
function somarNumeros(alvo: Record<string, any>, origem: Record<string, any>) {
  for (const [k, v] of Object.entries(origem)) {
    if (typeof v === "number") alvo[k] = Math.round(((alvo[k] ?? 0) + v) * 100) / 100;
  }
  return alvo;
}

/** Resultados com `grupos` (por `periodo`) e `totais` — ex.: hubsoft_resumo_financeiro — ganham um consolidado. */
function consolidar(resultados: Record<string, any>) {
  const lista = Object.values(resultados);
  if (lista.length < 2 || !lista.every((r) => r && Array.isArray(r.grupos) && r.totais)) return undefined;
  const grupos = new Map<string, Record<string, any>>();
  const totais: Record<string, any> = {};
  for (const r of lista) {
    for (const g of r.grupos) {
      const { periodo, ...nums } = g;
      grupos.set(periodo, somarNumeros(grupos.get(periodo) ?? {}, nums));
    }
    somarNumeros(totais, r.totais);
  }
  return {
    grupos: [...grupos.entries()].sort(([a], [b]) => String(a).localeCompare(String(b))).map(([periodo, n]) => ({ periodo, ...n })),
    totais,
  };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Monta as ferramentas para N servidores.
 * Com 1 servidor, as ferramentas são exatamente as da v0.3 (mais hubsoft_servidores).
 * Com 2+, cada ferramenta ganha o parâmetro `servidor` e agrega os resultados por base.
 */
export function collectMultiTools(servers: HubsoftConfig[]): ToolDef[] {
  const max = servers[0].maxResponseChars;
  const clientes = new Map(servers.map((s) => [s.nome, new HubsoftClient(s)]));

  const toolServidores: ToolDef = {
    name: "hubsoft_servidores",
    config: {
      title: "Servidores (bases) Hubsoft configurados",
      description:
        "Lista as bases Hubsoft configuradas (nome, descrição, endereço, GraphQL). " +
        "Mostra também o estado do login (token salvo, refresh, 2FA automático). Com testar=true, " +
        "verifica o acesso em cada uma. Use para saber em qual base procurar ou para diagnosticar " +
        "falhas de acesso; se o login falhar por 2FA, use hubsoft_conectar com o código do usuário.",
      inputSchema: {
        testar: z.boolean().optional().describe("Testa a autenticação em cada servidor."),
        diagnostico: z
          .boolean()
          .optional()
          .describe("Mostra a versão e quais variáveis HUBSOFT_* o servidor recebeu (só nomes e estado, sem valores)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    cb: async ({ testar, diagnostico }: { testar?: boolean; diagnostico?: boolean }) =>
      run(max, async () => {
        const lista = await Promise.all(
          servers.map(async (s) => {
            const info: Record<string, unknown> = {
              nome: s.nome,
              descricao: s.descricao,
              endereco: new URL(s.baseUrl).host,
              usuario: s.username,
              graphql: s.graphqlPath || "desativado",
            };
            const hc = clientes.get(s.nome)!;
            if (testar) {
              try {
                info.autenticacao = await hc.testarLogin();
                info.login = "ok";
              } catch (e) {
                info.login = `falhou (${(e as Error).message})`;
                info.autenticacao = hc.situacaoToken();
              }
            } else {
              info.autenticacao = hc.situacaoToken();
            }
            return info;
          }),
        );
        return diagnostico ? { versao: VERSION, servidores: lista, variaveis: diagnosticoVariaveis() } : lista;
      }),
  };

  if (servers.length === 1) {
    const unico = servers[0];
    return [
      toolServidores,
      ...collectTools(clientes.get(unico.nome)!).map((t): ToolDef => {
        if (!exigeUmServidor(t)) return t;
        // Mesmo com uma base só, ações de escrita/ACS exigem o servidor explícito.
        return {
          ...t,
          config: {
            ...t.config,
            inputSchema: {
              servidor: z.string().describe(`Obrigatório: a base onde executar (${rotulo(unico)}).`),
              ...(t.config.inputSchema ?? {}),
            },
          },
          cb: async (args: any, extra?: any) => {
            try {
              const { servidor, ...resto } = args ?? {};
              resolverUmaBase(servers, servidor);
              return comServidor(unico.nome, await t.cb(resto, extra), max);
            } catch (e) {
              return fail(e);
            }
          },
        };
      }),
    ];
  }

  // Ferramentas de cada servidor, com limite de tamanho só no resultado agregado.
  const porServidor = new Map(
    servers.map((s) => [
      s.nome,
      collectTools(new HubsoftClient({ ...s, maxResponseChars: Number.MAX_SAFE_INTEGER })),
    ]),
  );
  const nomes: string[] = [];
  for (const defs of porServidor.values()) for (const d of defs) if (!nomes.includes(d.name)) nomes.push(d.name);

  const lista = descreverServidores(servers);
  const combinadas = nomes.map((name): ToolDef => {
    const base = [...porServidor.values()].flat().find((d) => d.name === name)!;
    const umSo = exigeUmServidor(base);
    const servidorParam = umSo
      ? z.string().describe(`Obrigatório: UMA base onde executar, pelo nome exato (${lista}). "todos" e listas são recusados.`)
      : z
          .string()
          .optional()
          .describe(`Base(s) a consultar: nome, lista separada por vírgula ou "todos" (padrão). Bases: ${lista}.`);
    return {
      name,
      config: {
        ...base.config,
        description:
          `${base.config.description ?? ""} ` +
          (umSo
            ? "Exige o parâmetro servidor (uma única base)."
            : "Sem o parâmetro servidor, consulta todas as bases e agrupa o resultado por base."),
        inputSchema: { servidor: servidorParam, ...(base.config.inputSchema ?? {}) },
      },
      cb: async (args: any, extra?: any) => {
        try {
          const { servidor, ...resto } = args ?? {};
          if (umSo) {
            const alvo = resolverUmaBase(servers, servidor);
            const def = porServidor.get(alvo.nome)!.find((d) => d.name === name);
            if (!def) {
              throw new Error(
                `[${alvo.nome}] ferramenta indisponível nesta base` +
                  (base.config.annotations?.readOnlyHint === false ? " (escrita não habilitada: HUBSOFT_PERMITIR_ESCRITA)." : "."),
              );
            }
            return comServidor(alvo.nome, await def.cb(resto, extra), max);
          }
          const alvos = resolverServidores(servers, servidor);

          const resultados = await Promise.all(
            alvos.map(async (s) => {
              const def = porServidor.get(s.nome)!.find((d) => d.name === name);
              if (!def) return { s, erro: "ferramenta indisponível nesta base (GraphQL desativado?)" };
              const r = await def.cb(resto);
              const text = r.content.map((c) => c.text).join("\n");
              return r.isError ? { s, erro: text } : { s, dado: parse(text) };
            }),
          );

          if (alvos.length === 1) {
            const [r] = resultados;
            if ("erro" in r) throw new Error(`[${r.s.nome}] ${r.erro}`);
            const d = r.dado;
            return ok(d && typeof d === "object" && !Array.isArray(d) ? { servidor: r.s.nome, ...d } : { servidor: r.s.nome, resultado: d }, max);
          }

          const saida: Record<string, any> = {
            servidores_consultados: alvos.map((s) => s.nome),
            resultados: {},
          };
          const naoEncontrado: string[] = [];
          const erros: Record<string, string> = {};
          for (const r of resultados) {
            if ("erro" in r) erros[r.s.nome] = r.erro!;
            else if ((r.dado as any)?.encontrado === false) naoEncontrado.push(r.s.nome);
            else saida.resultados[r.s.nome] = r.dado;
          }
          const consolidado = consolidar(saida.resultados);
          if (consolidado) saida.consolidado_todas_bases = consolidado;
          if (naoEncontrado.length) saida.nao_encontrado_em = naoEncontrado;
          if (Object.keys(erros).length) saida.erros = erros;
          if (!Object.keys(saida.resultados).length && !naoEncontrado.length) {
            throw new Error(`Falhou em todas as bases: ${JSON.stringify(erros)}`);
          }
          return ok(saida, max);
        } catch (e) {
          return fail(e);
        }
      },
    };
  });

  return [toolServidores, ...combinadas];
}
