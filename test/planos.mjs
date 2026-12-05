// Testes de hubsoft_plano_ler/opcoes/auditar_fiscal/composicao_editar contra um Hubsoft simulado.
// Nenhuma chamada vai à API real.
import http from "node:http";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const API = "/api/v1/integracao";
const ROTA = "/api/v1/configuracao/geral/servico";
const nfse = {
  31: { id_servico_nfse: 31, codigo: "1.07", descricao: "NOTA REF. A EQUIPAMENTOS", aliquota_iss: "2" },
  40: { id_servico_nfse: 40, codigo: "990101", descricao: "LOCAÇÃO DE EQUIPAMENTOS", aliquota_iss: "0" },
};
const item = (id, extra) => ({
  id_composicao: id, descricao: "item", descricao_nota_fiscal: "item", representacao_percentual: "50",
  id_tipo_documento_fiscal: 36, tipo_documento_fiscal: { id_tipo_documento_fiscal: 36, display: "62 NFCom" },
  tipo_tributo: "icms", icms: "20", id_cst_tributacao: 1, pis: "0.65", cofins: "3",
  tipo_bc_pis: "valor_original_menos_icms", tipo_bc_cofins: "valor_original_menos_icms", id_cst_pis: 9, id_cst_cofins: 9,
  fust: "1", funttel: "0.5", irrf: null, csll: null, id_cclass: 2, cclass: { id_cclass: 2, codigo: "0100201" },
  id_servico_nfse: null, servico_nfse: null, id_cst_tributacao_ibs_cbs: 1, id_cclass_tributacao: 1,
  tipo_bc_ibs_cbs: "valor_original_menos_outros_impostos", percentual_cbs: "0.9", percentual_ibs_uf: "0.1", percentual_ibs_mun: "0",
  incluir_nfcom: true, id_empresa: 16, empresa: { nome_fantasia: "SIGA FIBRA" }, ...extra,
});
const fora = (extra) => ({ id_tipo_documento_fiscal: 8, tipo_documento_fiscal: null, tipo_tributo: "outro", icms: null, incluir_nfcom: false, id_cclass: null, cclass: null, ...extra });

let st, reqs, flags;
function reset() {
  st = new Map([
    [101, { id_servico: 101, descricao: "FIBRA 500", valor: "100.00", ativo: true, servico_composicao: [
      item(5914, { descricao_nota_fiscal: "INTERNET [[nome_plano]]", representacao_percentual: "60", pis: "3", cofins: "0.65", tipo_bc_pis: "valor_original", tipo_bc_cofins: "valor_original", tipo_bc_ibs_cbs: "valor_original" }),
      item(5915, fora({ descricao_nota_fiscal: "LOCAÇÃO DE EQUIPAMENTOS", representacao_percentual: "40", pis: "1.65", cofins: "7.6", id_servico_nfse: 31, servico_nfse: nfse[31], tipo_bc_ibs_cbs: "valor_original", percentual_cbs: null, percentual_ibs_uf: null })),
    ] }],
    [102, { id_servico: 102, descricao: "FIBRA OK", valor: "120.00", ativo: true, servico_composicao: [
      item(6001, { descricao_nota_fiscal: "INTERNET", representacao_percentual: "60" }),
      item(6002, fora({ descricao_nota_fiscal: "ALUGUEL ROTEADOR", representacao_percentual: "40", id_tipo_documento_fiscal: 7, tipo_tributo: "isento" })),
    ] }],
    [103, { id_servico: 103, descricao: "INATIVO", ativo: false, servico_composicao: [] }],
    // estilo base_pf: NFCom com id 27 (código 62), tipo_servico com prefixo, SVA com "Fibra" no nome. Inativo: só por ids_servico.
    [105, { id_servico: 105, descricao: "NITRO PF", ativo: false, servico_composicao: [
      item(8101, { descricao_nota_fiscal: "SERVICO SCM", representacao_percentual: "50", id_tipo_documento_fiscal: 27, tipo_documento_fiscal: { id_tipo_documento_fiscal: 27, codigo: "62", descricao: "NFCOM" },
        incluir_nfcom: false, pis: "3", cofins: "0.65", tipo_servico: { prefixo: "scm" }, id_empresa: 16, empresa: { nome_fantasia: "SIGA FIBRA" } }),
      item(8102, fora({ descricao_nota_fiscal: "SVA APP - Watch - Siga Fibra 3", representacao_percentual: "30", id_tipo_documento_fiscal: 7, tipo_documento_fiscal: { id_tipo_documento_fiscal: 7, codigo: "0", descricao: "Fatura de Serviços" },
        tipo_tributo: "isento", pis: "1.65", cofins: "7.6", percentual_cbs: null, tipo_servico: { prefixo: "sva" }, id_empresa: 16, empresa: { nome_fantasia: "SIGA FIBRA" } })),
      item(8103, fora({ descricao_nota_fiscal: "SVA - LIVROS DIGITAIS", representacao_percentual: "20", id_tipo_documento_fiscal: 6, tipo_documento_fiscal: { id_tipo_documento_fiscal: 6, codigo: "55", descricao: "NF-e" },
        tipo_tributo: "outro", pis: "0", cofins: "0", percentual_cbs: "0.9", tipo_servico: { prefixo: "sva" }, id_empresa: 18, empresa: { nome_fantasia: "SIGA DIGITAIS" } })),
    ] }],
    [104, { id_servico: 104, descricao: "SOMA ERRADA", ativo: true, servico_composicao: [
      item(7001, { descricao_nota_fiscal: "INTERNET", representacao_percentual: "90" }),
    ] }],
  ]);
  reqs = [];
  flags = { negar: new Set(), putErro: new Set(), putMudaValor: new Set(), normaliza: new Map() };
}
reset();

const srv = http.createServer((q, r) => { let b = ""; q.on("data", d => b += d); q.on("end", () => {
  const send = (o, s = 200) => { r.writeHead(s, { "Content-Type": "application/json" }); r.end(JSON.stringify(o)); };
  const p = new URL(q.url, "http://x").pathname;
  if (p === "/oauth/token") return send({ token_type: "Bearer", access_token: "tok", expires_in: 3600 });
  reqs.push({ m: q.method, p, body: b ? JSON.parse(b) : null });
  if (p === "/api/v1/configuracao/fiscal/servico_nfse")
    return send({ status: "success", servicos_nfse: { data: [
      { id_servico_nfse: 31, codigo: "1.07", descricao: "NOTA REF. A EQUIPAMENTOS", aliquota_iss: "2", aliquota_cbs: null, id_cst_ibs_cbs: null, id_cclass_tributacao: null, codigo_indicador_operacao_consumo: null, consumidor_final: "1" },
      { id_servico_nfse: 40, codigo: "990101", descricao: "LOCAÇÃO DE EQUIPAMENTOS", aliquota_iss: "0", aliquota_cbs: "0.9", id_cst_ibs_cbs: 1, id_cclass_tributacao: 1, codigo_indicador_operacao_consumo: "100301", consumidor_final: "0" },
    ] } });
  if (p === `${API}/configuracao/servico`)
    return send({ status: "success", servicos: [...st.values()].map(s => ({ id_servico: s.id_servico, descricao: s.descricao, ativo: s.ativo })) });
  const m = p.match(/^\/api\/v1\/configuracao\/geral\/servico\/(\d+)(\/edit)?$/);
  if (m) {
    const id = Number(m[1]);
    if (flags.negar.has(id)) return send({ status: "error", msg: "Acesso negado" }, 403);
    const s = st.get(id);
    if (!s) return send({ status: "error", msg: "não encontrado" }, 404);
    if (q.method === "PUT") {
      if (flags.putErro.has(id)) return send({ status: "error", msg: "O campo X é obrigatório", errors: ["X"] }, 422);
      const novo = JSON.parse(b);
      if (flags.putMudaValor.has(id)) novo.valor = "999.99"; // servidor muda algo que não foi pedido
      const nz = flags.normaliza.get(id);
      if (nz) { // normalizações do Hubsoft ao salvar
        novo.servico_historico = [...(novo.servico_historico ?? []), { id_servico_historico: 999, historico: "alterado" }];
        for (const it of novo.servico_composicao) if (nz.zerarCbs?.includes(it.id_composicao)) { it.percentual_cbs = null; it.id_cclass_tributacao = null; }
        if (nz.isencao) for (const it of novo.servico_composicao) if (it.id_isencao_base_calculo === nz.isencao) { it.id_isencao_base_calculo = null; it.isencao_base_calculo = null; }
        if (nz.desconto !== undefined) for (const dsc of novo.servico_desconto ?? []) { dsc.porcentagem = nz.desconto; if (nz.descontoValor) dsc.valor_desconto = nz.descontoValor; }
        if (nz.perfil) { novo.id_perfil_migracao_servico = null; for (const c of novo.servico_contrato ?? []) c.servico.id_perfil_migracao_servico = null; }
      }
      novo.data_atualizacao = "2026-12-05 17:00:00"; // volátil: não conta como divergência
      novo.servico_composicao = [...novo.servico_composicao].reverse(); // ordem diferente: não conta
      st.set(id, novo);
      return send({ status: "success", msg: "Servico atualizado com sucesso", servico: novo });
    }
    if (m[2]) return send({ status: "success", servico: structuredClone(s), tipos_documento_fiscal: [
      { id_tipo_documento_fiscal: 36, codigo: "62", descricao: "NFCom" }, { id_tipo_documento_fiscal: 8, codigo: "NFSE", descricao: "NFS-e" }, { id_tipo_documento_fiscal: 7, codigo: "0", descricao: "Fatura de Serviços" }],
      servicos_nfse: Object.values(nfse), csts_tributacao: [{ id_cst_tributacao: 1, codigo: "00", descricao: "Tributada integralmente" }],
      perfis_migracao_servico: [{ id_perfil_migracao_servico: 5, descricao: "UP 2026" }],
      plano_contas: [] });
    return send({ status: "success", msg: "ok", servico: structuredClone(s) });
  }
  send({ status: "error", msg: "rota inexistente " + p }, 404);
}); }).listen(0);
await new Promise(r => srv.listening ? r() : srv.once("listening", r));
const url = `http://127.0.0.1:${srv.address().port}`;

const raiz = mkdtempSync(join(tmpdir(), "hs-planos-"));
const exportDir = join(raiz, "export");
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HUBSOFT_")));
const cred = (pfx) => ({ [`${pfx}URL`]: url, [`${pfx}CLIENT_ID`]: "1", [`${pfx}CLIENT_SECRET`]: "s", [`${pfx}USERNAME`]: "u", [`${pfx}PASSWORD`]: "p" });
async function conectar(extra = {}) {
  const t = new StdioClientTransport({ command: "node", args: ["server/hubsoft-mcp.mjs"], stderr: "pipe", env: { ...baseEnv,
    HUBSOFT_TOKENS: "off", HUBSOFT_2FA_DIALOGO: "off", HUBSOFT_AUDITORIA: join(raiz, "auditoria.jsonl"),
    HUBSOFT_EXPORT_DIR: exportDir, HUBSOFT_EXPORT_ESPERA_MS: "10",
    HUBSOFT_NOME: "base_pf", ...cred("HUBSOFT_"), HUBSOFT_2_NOME: "base_pj", ...cred("HUBSOFT_2_"), ...extra } });
  const c = new Client({ name: "planos", version: "0" }); await c.connect(t); return c;
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  const text = r.content[0].text;
  return { err: r.isError, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
};
const puts = () => reqs.filter(x => x.m !== "GET");

// ---------------------------------------------------------------- somente leitura
let c = await conectar();
let nomes = (await c.listTools()).tools.map(t => t.name);
for (const n of ["hubsoft_plano_ler", "hubsoft_plano_opcoes", "hubsoft_plano_auditar_fiscal"]) assert.ok(nomes.includes(n), `${n} existe sem escrita`);
assert.ok(!nomes.includes("hubsoft_plano_composicao_editar"), "edição só com HUBSOFT_PERMITIR_ESCRITA");

let r = await call(c, "hubsoft_plano_ler", { id_servico: 101 });
assert.ok(r.err && /obrigatório|servidor/.test(r.text), "ler exige uma base: " + r.text);

r = await call(c, "hubsoft_plano_ler", { servidor: "base_pj", id_servico: 101 });
assert.ok(!r.err, r.text);
assert.equal(r.json.plano.descricao, "FIBRA 500");
assert.equal(r.json.composicao.length, 2);
const i1 = r.json.composicao[0];
assert.equal(i1.documento_fiscal, "36 = 62 NFCom"); assert.equal(i1.cclass, "0100201"); assert.equal(i1.pis, "3");
assert.deepEqual(r.json.composicao[1].servico_nfse, { id: 31, codigo: "1.07", descricao: "NOTA REF. A EQUIPAMENTOS", aliquota_iss: "2" });
assert.equal(r.json.soma_percentuais, 100);
assert.ok(!r.json.composicao_bruta);
const regras101 = r.json.alertas_fiscais.map(a => a.regra).sort();
assert.deepEqual(regras101, [1, 2, 3, 3, 5, 6, 9, 9], JSON.stringify(r.json.alertas_fiscais));
const a5 = r.json.alertas_fiscais.find(a => a.regra === 5);
assert.ok(/Serviço NFS-e 1.07 .* sem alíquota CBS, CST IBS\/CBS, cClassTrib/.test(a5.problema), a5.problema);
assert.ok(r.json.alertas_fiscais.some(a => a.regra === 9 && /cIndOp/.test(a.problema)));
assert.ok(r.json.alertas_fiscais.some(a => a.regra === 9 && /consumidor final fixo = 1 numa base PJ/.test(a.problema)));

r = await call(c, "hubsoft_plano_ler", { servidor: "base_pj", id_servico: 101, completo: true });
assert.equal(r.json.composicao_bruta[0].id_composicao, 5914);

r = await call(c, "hubsoft_plano_ler", { servidor: "base_pj", id_servico: 999 });
assert.ok(r.err); assert.equal(r.json.http_status, 404);

flags.negar.add(101);
r = await call(c, "hubsoft_plano_ler", { servidor: "base_pj", id_servico: 101 });
assert.ok(r.err && /Configurações › Serviços/.test(r.json.dica), "403 explica a permissão");
flags.negar.clear();

// opções
r = await call(c, "hubsoft_plano_opcoes", { servidor: "base_pj", id_servico: 101 });
assert.ok(!r.err, r.text);
assert.deepEqual(r.json.listas.servicos_nfse[1], { id: 40, codigo: "990101", descricao: "LOCAÇÃO DE EQUIPAMENTOS", aliquota: "0" });
assert.deepEqual(r.json.listas.tipos_documento_fiscal[0], { id: 36, codigo: "62", descricao: "NFCom" });
assert.ok(!("servico" in r.json.listas), "o plano não entra como lista");
r = await call(c, "hubsoft_plano_opcoes", { servidor: "base_pj", id_servico: 101, listas: ["servicos_nfse", "nao_existe"] });
assert.deepEqual(Object.keys(r.json.listas), ["servicos_nfse"]);
assert.deepEqual(r.json.nao_encontradas, ["nao_existe"]);

// auditoria de todos os planos ativos
reqs = [];
r = await call(c, "hubsoft_plano_auditar_fiscal", { servidor: "base_pj" });
assert.ok(!r.err, r.text);
assert.equal(r.json.planos_na_lista, 3, "inativo fica de fora");
assert.equal(r.json.planos_auditados, 3);
assert.ok(!reqs.some(x => x.p.endsWith("/103")), "não lê o plano inativo");
const pr = r.json.alertas_por_regra;
assert.equal(pr["1. PIS/COFINS invertidos na NFCom"], 1);
assert.equal(pr["4. Fatura de Serviços sem DF-e (2027)"], 1);
assert.equal(pr["6. Locação com serviço NFS-e 1.07"], 1);
assert.equal(pr["7. Soma dos percentuais ≠ 100"], 1);
assert.equal(pr["8. PIS/COFINS diferentes para o mesmo tipo de item"], 5, "locação 1.65/7.6 × 0.65/3 (2) + internet 3/0.65 × 0.65/3 (3)");
assert.equal(pr["5. Item fora da NFCom sem CBS"], 1, "102 tem CBS; 101 não");
assert.ok(r.json.arquivo_csv && r.json.arquivo_csv.startsWith(exportDir));
const csvTxt = readFileSync(r.json.arquivo_csv, "utf8");
assert.ok(csvTxt.startsWith("﻿id_servico;plano;id_composicao;item;regra;problema;sugestao"));
assert.equal(puts().length, 0, "auditoria nunca escreve");
assert.equal(r.json.planos_sem_alerta, 0);

// auditoria de uma lista, só algumas regras, sem CSV
const antesCsv = readdirSync(exportDir).length;
r = await call(c, "hubsoft_plano_auditar_fiscal", { servidor: "base_pj", ids_servico: [102, 104], regras: [7] });
assert.equal(r.json.total_alertas, 1); assert.equal(r.json.planos[0].id_servico, 104);
assert.deepEqual(Object.keys(r.json.alertas_por_regra), ["7. Soma dos percentuais ≠ 100"]);
assert.equal(readdirSync(exportDir).length, antesCsv, "lista explícita não grava CSV");

// base_pf: documento pelo código (NFCom = id 27), regra 8 por prefixo e por empresa
r = await call(c, "hubsoft_plano_auditar_fiscal", { servidor: "base_pj", ids_servico: [105, 102] });
const al105 = r.json.planos.find(p => p.id_servico === 105).alertas;
assert.ok(al105.some(a => a.regra === 1 && a.id_composicao === 8101), "NFCom id 27 reconhecida pelo código 62: " + JSON.stringify(al105));
assert.ok(al105.some(a => a.regra === 4 && a.id_composicao === 8102));
assert.ok(!al105.some(a => a.regra === 5 && a.id_composicao === 8101), "NFCom não cai na regra 5");
assert.ok(!r.json.planos.some(p => p.alertas.some(a => a.regra === 8 && [8102, 8103].includes(a.id_composicao))), "SVA \"Siga Fibra\" não é internet; empresas diferentes não se comparam");
assert.ok(r.json.planos.some(p => p.alertas.some(a => a.regra === 8 && a.id_composicao === 8101)), "SCM 3/0.65 × 0.65/3 continua apontado");
r = await call(c, "hubsoft_plano_ler", { servidor: "base_pj", id_servico: 105 });
assert.equal(r.json.composicao[0].documento_fiscal, "27 = NFCOM"); assert.equal(r.json.composicao[0].tipo_servico, "scm");

// resposta compacta: sem o texto de cada alerta; CSV mesmo com lista explícita
const nCsv = readdirSync(exportDir).length;
r = await call(c, "hubsoft_plano_auditar_fiscal", { servidor: "base_pj", ids_servico: [101, 105], detalhar: false });
assert.ok(!r.err, r.text);
assert.ok(r.json.sugestoes && r.json.detalhes);
const p101 = r.json.planos.find(p => p.id_servico === 101);
assert.deepEqual(p101.regras["6"], [5915]); assert.ok(!("alertas" in p101));
assert.ok(r.json.arquivo_csv); assert.equal(readdirSync(exportDir).length, nCsv + 1);

// sem permissão: para na primeira negação
flags.negar = new Set([101, 102, 104]); reqs = [];
r = await call(c, "hubsoft_plano_auditar_fiscal", { servidor: "base_pj" });
assert.equal(r.json.planos_auditados, 0); assert.equal(r.json.falhas.length, 1); assert.equal(r.json.falhas[0].http_status, 403);
assert.equal(r.json.retomar_a_partir_de, 1);
flags.negar.clear();
await c.close();

// prazo esgotado: devolve onde retomar
c = await conectar({ HUBSOFT_PLANOS_PRAZO_MS: "0" });
r = await call(c, "hubsoft_plano_auditar_fiscal", { servidor: "base_pj", ids_servico: [101, 102] });
assert.equal(r.json.interrompida, true); assert.equal(r.json.retomar_a_partir_de, 0);
await c.close();

// ---------------------------------------------------------------- edição (simulação)
c = await conectar({ HUBSOFT_PERMITIR_ESCRITA: "true" });
nomes = (await c.listTools()).tools.map(t => t.name);
assert.ok(nomes.includes("hubsoft_plano_composicao_editar"));

reqs = [];
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 101, id_composicao: 5914,
  alteracoes: { pis: "0,65", cofins: 3, tipo_bc_pis: "valor_original_menos_icms", tipo_bc_cofins: "valor_original_menos_icms", tipo_bc_ibs_cbs: "valor_original_menos_outros_impostos" } });
assert.ok(!r.err, r.text);
assert.equal(r.json.modo, "simulacao"); assert.equal(r.json.nada_foi_enviado, true);
assert.equal(r.json.item_depois.pis, "0.65"); assert.equal(r.json.item_depois.cofins, "3");
const d = Object.fromEntries(r.json.diff.map(x => [x.campo, [x.antes, x.depois]]));
assert.deepEqual(d.pis, ["3", "0.65"]); assert.deepEqual(d.tipo_bc_ibs_cbs, ["valor_original", "valor_original_menos_outros_impostos"]);
assert.equal(r.json.alertas_fiscais_depois.length, 0, "item corrigido não tem mais alertas");
assert.ok(r.json.avisos.some(a => /PRÓXIMAS/.test(a)));
assert.equal(puts().length, 0);
assert.equal(st.get(101).servico_composicao[0].pis, "3", "nada mudou no simulador");

// campo fora da lista branca
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 101, id_composicao: 5914, alteracoes: { valor: "1.00" } });
assert.ok(r.err, "campo fora da lista branca é recusado");

// id de serviço NFS-e inexistente × válido
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 101, id_composicao: 5915, alteracoes: { id_servico_nfse: 999 } });
assert.ok(r.json.bloqueado.some(b => /id_servico_nfse=999 não existe em servicos_nfse/.test(b)), r.text);
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 101, id_composicao: 5915, alteracoes: { id_servico_nfse: 40 } });
assert.ok(!r.json.bloqueado, r.text);
assert.equal(r.json.item_depois.servico_nfse.id, 40);
assert.ok(!r.json.alertas_fiscais_depois.some(a => a.regra === 6), "regra 6 resolvida");
assert.ok(r.json.avisos.length >= 2);

// cClass sem lista no /edit: bloqueia (não dá para atualizar o objeto aninhado como a tela)
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 101, id_composicao: 5914, alteracoes: { id_cclass: 3 } });
assert.ok(r.json.bloqueado.some(b => /id_cclass=3: lista de opções não identificada/.test(b)), r.text);

// percentuais que não somam 100, item de outro plano, nada muda, fora de 0-100
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 101, id_composicao: 5914, alteracoes: { representacao_percentual: 70 } });
assert.ok(r.json.bloqueado.some(b => /soma .* fica 110/.test(b)), r.text);
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 101, id_composicao: 6001, alteracoes: { pis: 1 } });
assert.ok(r.err && /não pertence/.test(r.json.erro));
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 101, id_composicao: 5914, alteracoes: { pis: "3.00" } });
assert.ok(r.json.bloqueado.some(b => /Nada muda/.test(b)));
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 101, id_composicao: 5914, alteracoes: { icms: 120 } });
assert.ok(r.json.bloqueado.some(b => /fora de 0 a 100/.test(b)));

// ---------------------------------------------------------------- gravação real (PUT)
const bak = () => readdirSync(exportDir).filter(f => f.startsWith("backup_plano_"));
st.get(101).servico_composicao[0].$$hashKey = "object:12";
reqs = [];
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 101, id_composicao: 5915, alteracoes: { id_servico_nfse: 40, tipo_bc_ibs_cbs: "valor_original_menos_outros_impostos" }, confirmar: true });
assert.ok(!r.err, r.text);
assert.equal(r.json.modo, "execucao"); assert.equal(r.json.resultado.sucesso, true);
assert.equal(puts().length, 1, "um PUT");
const corpoPut = puts()[0].body;
assert.equal(puts()[0].p, "/api/v1/configuracao/geral/servico/101");
assert.ok(!("servico" in corpoPut) && corpoPut.id_servico === 101, "objeto servico puro, sem embrulho");
assert.ok(!JSON.stringify(corpoPut).includes("$$hashKey"), "sem $$hashKey");
const itPut = corpoPut.servico_composicao.find(x => x.id_composicao === 5915);
assert.equal(itPut.id_servico_nfse, 40); assert.equal(itPut.servico_nfse.codigo, "990101", "objeto aninhado atualizado junto com o id");
assert.ok(reqs.some(x => x.m === "GET" && x.p === "/api/v1/configuracao/geral/servico/101/edit"), "lê pelo /edit, como a tela");
assert.ok(!r.json.divergencias, "sem divergência (data_atualizacao e ordem ignoradas)");
assert.ok(r.json.backup && bak().length === 1);
assert.deepEqual(r.json.resultado.resposta, { status: "success", msg: "Servico atualizado com sucesso" }, "resposta curta, sem o plano inteiro");
const salvo = JSON.parse(readFileSync(r.json.backup, "utf8"));
assert.equal(salvo.servico_composicao.find(x => x.id_composicao === 5915).id_servico_nfse, 31, "backup é o estado anterior");
assert.ok(r.json.diff.some(d => d.campo === "id_servico_nfse" && d.antes === 31 && d.depois === 40));
const aud = readFileSync(join(raiz, "auditoria.jsonl"), "utf8").trim().split("\n").map(JSON.parse).pop();
assert.equal(aud.ferramenta, "hubsoft_plano_composicao_editar"); assert.equal(aud.metodo, "PUT");

// servidor muda algo não pedido → gravação divergente, sem correção automática
flags.putMudaValor.add(104); reqs = [];
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 104, id_composicao: 7001, alteracoes: { pis: "0.7" }, confirmar: true });
assert.ok(r.err && /divergente/.test(r.json.erro), r.text);
assert.ok(r.json.divergencias.some(d => d.campo === "valor" && d.motivo === "mudou sem ser pedido"), JSON.stringify(r.json.divergencias));
assert.equal(puts().length, 1, "não tenta corrigir");
assert.equal(r.json.reverter.ferramenta, "hubsoft_plano_restaurar_backup");
const backup104 = r.json.backup;

// restaurar o backup: simulação e execução
r = await call(c, "hubsoft_plano_restaurar_backup", { servidor: "base_pj", arquivo: backup104.split(/[\\/]/).pop() });
assert.ok(!r.err, r.text); assert.equal(r.json.modo, "simulacao"); assert.ok(r.json.campos_que_voltam >= 2);
flags.putMudaValor.clear();
r = await call(c, "hubsoft_plano_restaurar_backup", { servidor: "base_pj", arquivo: backup104, confirmar: true });
assert.ok(!r.err, r.text);
assert.equal(st.get(104).valor, undefined, "valor mudado pelo servidor saiu ao restaurar");
assert.equal(String(st.get(104).servico_composicao.find(x => x.id_composicao === 7001).pis), "0.65", "voltou ao backup");
r = await call(c, "hubsoft_plano_restaurar_backup", { servidor: "base_pf", arquivo: backup104 });
assert.ok(r.err && /é da base base_pj/.test(r.text));
r = await call(c, "hubsoft_plano_restaurar_backup", { servidor: "base_pj", arquivo: "/etc/passwd" });
assert.ok(r.err && /precisa estar em/.test(r.text));

// Hubsoft recusa (422): erro com a mensagem, sem repetir
flags.putErro.add(102); reqs = [];
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 102, id_composicao: 6001, alteracoes: { pis: "0.7" }, confirmar: true });
assert.ok(r.err); assert.equal(r.json.resultado.http_status, 422); assert.equal(puts().length, 1);
flags.putErro.clear();

// ---------------------------------------------------------------- lote
// planos 101 (5914 com base IBS/CBS valor_original) e 102 (6001 ok), 105 (inativo, 8101)
st.get(105).servico_composicao[0].tipo_bc_ibs_cbs = "valor_original";
reqs = [];
const ALT = { tipo_bc_ibs_cbs: "valor_original_menos_outros_impostos" };
r = await call(c, "hubsoft_plano_composicao_editar_lote", { servidor: "base_pj", usar_auditoria: { regra: 3, ids_servico: [101, 102, 105] }, alteracoes: ALT });
assert.ok(!r.err, r.text);
assert.equal(r.json.modo, "simulacao"); assert.equal(puts().length, 0);
assert.deepEqual(r.json.planos.map(x => x.id_servico), [101, 105], "só os planos com regra 3");
assert.ok(/confirmar_planos=2/.test(r.json.para_executar));
r = await call(c, "hubsoft_plano_composicao_editar_lote", { servidor: "base_pj", usar_auditoria: { regra: 3, ids_servico: [101, 102, 105] }, alteracoes: ALT, confirmar: true, confirmar_planos: 3 });
assert.ok(r.err && r.json.bloqueado.some(b => /confirmar_planos precisa ser 2/.test(b))); assert.equal(puts().length, 0);

// segundo plano falha → para, relatório CSV, retomar
flags.putErro.add(105);
r = await call(c, "hubsoft_plano_composicao_editar_lote", { servidor: "base_pj", itens: [{ id_servico: 105, id_composicao: 8101 }, { id_servico: 101, id_composicao: 5914 }], alteracoes: ALT, confirmar: true, confirmar_planos: 2, pausa_ms: 0 });
assert.ok(r.err, r.text);
assert.equal(r.json.feitos, 1); assert.equal(r.json.falhou.id_servico, 105); assert.equal(r.json.retomar_a_partir_de, 2);
assert.ok(r.json.arquivo_csv);
const csvLote = readFileSync(r.json.arquivo_csv, "utf8");
assert.ok(csvLote.includes("101;") && csvLote.includes(";ok;") && csvLote.includes(";erro;"), csvLote);
flags.putErro.clear();
r = await call(c, "hubsoft_plano_composicao_editar_lote", { servidor: "base_pj", itens: [{ id_servico: 105, id_composicao: 8101 }], alteracoes: ALT, confirmar: true, confirmar_planos: 1 });
assert.ok(!r.err, r.text); assert.equal(r.json.feitos, 1);
r = await call(c, "hubsoft_plano_auditar_fiscal", { servidor: "base_pj", ids_servico: [101, 105], regras: [3] });
assert.ok(!r.json.planos.some(p => p.alertas.some(a => [5914, 8101].includes(a.id_composicao))), "regra 3 resolvida nos itens gravados");

// ---------------------------------------------------------------- normalizações conhecidas do Hubsoft
// plano 102: 6001 NFCom (incluir_nfcom=true), 6002 Fatura de Serviços (incluir_nfcom=false, CBS 0.9); perfil 77 inexistente
const P = () => st.get(102);
let p102 = P();
p102.id_perfil_migracao_servico = 77; p102.servico_contrato = [{ id_servico_contrato: 1, servico: { id_servico: 102, id_perfil_migracao_servico: 77 } }];
p102.servico_historico = [{ id_servico_historico: 1, historico: "criado" }];
flags.normaliza.set(102, { zerarCbs: [6002], perfil: true });
r = await call(c, "hubsoft_plano_composicao_editar_lote", { servidor: "base_pj", itens: [{ id_servico: 102, id_composicao: 6001 }], alteracoes: { pis: "0.7" }, confirmar: true, confirmar_planos: 1 });
assert.ok(!r.err, r.text);
assert.equal(r.json.planos_gravados[0].normalizado_pelo_hubsoft, 6, "histórico (2 campos) + CBS e cClassTrib do 6002 + perfil no plano e no contrato");
const csvN = readFileSync(r.json.arquivo_csv, "utf8");
assert.ok(csvN.split("\r\n")[0].includes(";status;normalizacoes;backup"), csvN.split("\r\n")[0]);
assert.ok(/perfil de migração 77 inexistente removido/.test(csvN) && /IBS\/CBS limpo em item que não é NFCom \(id_composicao 6002\)/.test(csvN) && /histórico do plano/.test(csvN), csvN);
assert.ok(/;ok;/.test(csvN));

// edição simples também aceita e informa
p102 = P(); p102.servico_composicao.find(x => x.id_composicao === 6002).percentual_cbs = "0.9"; p102.id_perfil_migracao_servico = 77; p102.servico_contrato[0].servico.id_perfil_migracao_servico = 77;
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 102, id_composicao: 6001, alteracoes: { pis: "0.71" }, confirmar: true });
assert.ok(!r.err, r.text); assert.ok(r.json.normalizado_pelo_hubsoft.some(n => /perfil de migração 77/.test(n.regra)));

// fora das regras continua bloqueando: (a) CBS zerado no item PEDIDO
p102 = P(); p102.servico_composicao.find(x => x.id_composicao === 6002).percentual_cbs = "0.9";
flags.normaliza.set(102, { zerarCbs: [6002] });
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 102, id_composicao: 6002, alteracoes: { pis: "0.72" }, confirmar: true });
assert.ok(r.err && /divergente/.test(r.json.erro), r.text);
assert.ok(r.json.divergencias.some(d => /percentual_cbs/.test(d.campo)));
// (b) CBS zerado em item NFCom
p102 = P(); p102.servico_composicao.find(x => x.id_composicao === 6001).percentual_cbs = "0.9";
flags.normaliza.set(102, { zerarCbs: [6001] });
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 102, id_composicao: 6002, alteracoes: { pis: "0.73" }, confirmar: true });
assert.ok(r.err && r.json.divergencias.some(d => /percentual_cbs/.test(d.campo)), r.text);
// (c) perfil zerado mas existente no /edit (5)
p102 = P(); p102.id_perfil_migracao_servico = 5; p102.servico_contrato[0].servico.id_perfil_migracao_servico = 5;
flags.normaliza.set(102, { perfil: true });
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 102, id_composicao: 6002, alteracoes: { pis: "0.74" }, confirmar: true });
assert.ok(r.err && r.json.divergencias.some(d => d.campo === "id_perfil_migracao_servico"), r.text);
flags.normaliza.clear();

// isenção 3 → null e percentual de desconto recalculado: normalizações
const prep = (isencao, desconto) => {
  const p = P();
  for (const it of p.servico_composicao) { it.id_isencao_base_calculo = isencao; it.isencao_base_calculo = { id_isencao_base_calculo: isencao, codigo: "00", descricao: "Nenhum" }; }
  p.servico_desconto = [{ id_servico_desconto: 136, tipo_desconto: desconto.tipo, valor_desconto: "20", porcentagem: "16.68" }];
};
prep(3, { tipo: "valor_fixo" });
flags.normaliza.set(102, { isencao: 3, desconto: "16.675" });
r = await call(c, "hubsoft_plano_composicao_editar_lote", { servidor: "base_pj", itens: [{ id_servico: 102, id_composicao: 6001 }], alteracoes: { pis: "0.8" }, confirmar: true, confirmar_planos: 1 });
assert.ok(!r.err, r.text);
const csvI = readFileSync(r.json.arquivo_csv, "utf8");
assert.ok(/isenção da base ""00 - Nenhum"" \(id 3\)/.test(csvI) && !/undefined/.test(csvI) && /desconto de valor fixo recalculado/.test(csvI), csvI);
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 102, id_composicao: 6001, alteracoes: { pis: "0.81" }, confirmar: true });
assert.ok(!r.err, r.text);  // de novo com isenção já nula: nada a normalizar além do histórico
// fora das regras: isenção 5 → null; desconto percentual; diferença > 0,01; valor em R$ mudou
prep(5, { tipo: "valor_fixo" }); flags.normaliza.set(102, { isencao: 5 });
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 102, id_composicao: 6001, alteracoes: { pis: "0.82" }, confirmar: true });
assert.ok(r.err && r.json.divergencias.some(d => /id_isencao_base_calculo/.test(d.campo)), r.text);
prep(3, { tipo: "percentual" }); flags.normaliza.set(102, { desconto: "16.675" });
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 102, id_composicao: 6001, alteracoes: { pis: "0.83" }, confirmar: true });
assert.ok(r.err && r.json.divergencias.some(d => /porcentagem/.test(d.campo)), "desconto percentual não é normalização");
prep(3, { tipo: "valor_fixo" }); flags.normaliza.set(102, { desconto: "16.5" });
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 102, id_composicao: 6001, alteracoes: { pis: "0.84" }, confirmar: true });
assert.ok(r.err && r.json.divergencias.some(d => /porcentagem/.test(d.campo)), "diferença > 0,01 p.p.");
prep(3, { tipo: "valor_fixo" }); flags.normaliza.set(102, { desconto: "16.675", descontoValor: "21" });
r = await call(c, "hubsoft_plano_composicao_editar", { servidor: "base_pj", id_servico: 102, id_composicao: 6001, alteracoes: { pis: "0.85" }, confirmar: true });
assert.ok(r.err && r.json.divergencias.some(d => /valor_desconto/.test(d.campo)), "valor em R$ mudou");
flags.normaliza.clear();

// max_planos: divide em chamadas
r = await call(c, "hubsoft_plano_composicao_editar_lote", { servidor: "base_pj", itens: [{ id_servico: 102, id_composicao: 6001 }, { id_servico: 104, id_composicao: 7001 }], alteracoes: { pis: "0.66" }, max_planos: 1 });
assert.equal(r.json.desta_chamada.planos, 1); assert.equal(r.json.proxima_chamada_a_partir_de, 1);

// escrita exige uma base
r = await call(c, "hubsoft_plano_composicao_editar", { id_servico: 101, id_composicao: 5914, alteracoes: { pis: "0.65" } });
assert.ok(r.err && /servidor/.test(r.text), r.text);
await c.close();

srv.close();
console.log("planos: todos os testes passaram");
