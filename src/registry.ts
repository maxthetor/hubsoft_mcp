import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HubsoftClient } from "./client.js";
import { registerSituacao } from "./tools/situacao.js";
import { registerStatus } from "./tools/status.js";
import { registerResumo } from "./tools/resumo.js";
import { registerHigiene } from "./tools/higiene.js";
import { registerCpe } from "./tools/cpe.js";
import { registerConexao } from "./tools/conexao.js";
import { registerLeitura } from "./tools/leitura.js";
import { registerEscrita } from "./tools/escrita.js";
import { registerGraphql } from "./tools/graphql.js";
import { registerExportacao } from "./tools/exportacao.js";
import { registerLote } from "./tools/lote.js";
import { registerEquipamento } from "./tools/equipamento.js";
import { registerPlanos } from "./tools/planos.js";
import { registerNotas } from "./tools/notas.js";
import { registerInterfaces } from "./tools/interfaces.js";

/** Definição de uma ferramenta, compartilhada entre o servidor MCP e a CLI. */
export interface ToolDef {
  name: string;
  config: {
    title?: string;
    description?: string;
    inputSchema?: Record<string, any>;
    annotations?: Record<string, unknown>;
  };
  cb: (args: any, extra?: any) => Promise<{
    content: { type: "text"; text: string }[];
    isError?: boolean;
  }>;
}

/**
 * Coleta todas as ferramentas habilitadas pela configuração.
 * Os módulos de ferramentas chamam `registerTool`; aqui capturamos as chamadas
 * para que MCP e CLI usem exatamente as mesmas definições.
 */
export function collectTools(hs: HubsoftClient): ToolDef[] {
  const defs: ToolDef[] = [];
  const collector = {
    registerTool: (name: string, config: ToolDef["config"], cb: ToolDef["cb"]) => {
      defs.push({ name, config, cb });
    },
  } as unknown as McpServer;

  registerConexao(collector, hs);
  registerSituacao(collector, hs);
  registerStatus(collector, hs);
  registerResumo(collector, hs);
  registerHigiene(collector, hs);
  registerLeitura(collector, hs);
  if (!hs.config.readOnly) registerEscrita(collector, hs);
  registerCpe(collector, hs); // leitura ACS sempre; escritas só com permissão
  registerGraphql(collector, hs);
  registerExportacao(collector, hs); // só GET; grava CSV local
  registerLote(collector, hs); // escrita: só com permissão
  registerEquipamento(collector, hs); // escrita (rotas internas): só com permissão
  registerNotas(collector, hs); // leitura: API oficial; emissão: rotas internas, só com permissão
  registerPlanos(collector, hs); // leitura/auditoria fiscal sempre; edição só com permissão (rotas internas)
  registerInterfaces(collector, hs); // VLAN de PON GPON: leitura sempre; edição só com permissão (rotas internas)
  return defs;
}
