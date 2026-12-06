// Testes de hubsoft_notas_listar/notas_cliente/consulta_tela/nota_emitir contra um Hubsoft simulado.
// Nenhuma chamada vai à API real.
import http from "node:http";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const API = "/api/v1/integracao";
const EMP = [
  { id_empresa: 16, nome_razaosocial: "SIGA FIBRA LTDA", cnpj: "11111111000101", display: "SIGA FIBRA LTDA" },
  { id_empresa: 18, nome_razaosocial: "SIGA SERVICOS DIGITAIS LTDA", cnpj: "22222222000191", display: "SIGA DIGITAIS" },
];
const CLIENTE = { id_cliente: 10449, codigo_cliente: 11978, nome_razaosocial: "CLIENTE TESTE", cpf_cnpj: "98765432100",
  servicos: [{ id_cliente_servico: 95203, nome: "SIGA NITRO 800Mb" }, { id_cliente_servico: 10821, nome: "SIGA MOVEL 1GB" }] };
const cob = (id, valor, desc) => ({ id_cobranca: id, valor_nota: valor, descricao_nota: desc, data_vencimento: "2026-11-10" });

let reqs, flags;
let NFSES;
function reset() {
  reqs = []; flags = { estranho: false, mudarDepois: 0, carregarErro: false, putErro: false, putIgnora: false };
  NFSES = {
    7259: { id_nfse: 7259, numero: null, serie: "1", status: "transmitido", codigo_verificacao: null, id_externo: "abc", id_externo2: null, data_emissao: null, valor: "41.97", prestador: { nome_razaosocial: "SIGA DIGITAIS" }, tomador: { nome_razaosocial: "CLIENTE TESTE", cpf_cnpj: "98765432100" }, _cnpj: "22222222000191" },
    7300: { id_nfse: 7300, numero: "1500", serie: "1", status: "autorizado", codigo_verificacao: "XYZ9", id_externo: null, id_externo2: null, data_emissao: "2026-11-10 10:00:00", valor: "10.00", _cnpj: "11111111000101" },
  };
}
reset();

function registros(body) {
  if (body?.cliente?.id_cliente !== 10449 || flags.estranho)
    return [{ cliente_servico: { id_cliente_servico: 777, id_cliente: 1, cliente: { display: "(1) OUTRO CLIENTE" } }, cobrancas: [cob(1, 10, "X")] }];
  const r = [
    { cliente_servico: { id_cliente_servico: 95203, id_cliente: 10449, cliente: { display: "(11978) CLIENTE TESTE 98765432100" } }, valor_total: 64.68,
      cobrancas: [cob(8244554, 41.97, "SERVICO SCM"), cob(8244555, 22.71, "SVA LIVROS")] },
    { cliente_servico: { id_cliente_servico: 10821, id_cliente: 10449, cliente: { display: "(11978) CLIENTE TESTE" } }, valor_total: 19.9,
      cobrancas: [cob(9000001, 19.9, "MOVEL")] },
  ];
  if (flags.mudarDepois && flags.carregamentos > flags.mudarDepois) r[0].cobrancas.push(cob(8244999, 5, "NOVA"));
  return r;
}

const srv = http.createServer((q, r) => { let b = ""; q.on("data", d => b += d); q.on("end", () => {
  const send = (o, s = 200) => { r.writeHead(s, { "Content-Type": "application/json" }); r.end(JSON.stringify(o)); };
  const u = new URL(q.url, "http://x"); const p = u.pathname; const qs = u.searchParams;
  if (p === "/oauth/token") return send({ token_type: "Bearer", access_token: "tok", expires_in: 3600 });
  const body = b ? JSON.parse(b) : null;
  reqs.push({ m: q.method, p, qs: Object.fromEntries(qs), body });
  if (p === `${API}/configuracao/empresa`) return send({ status: "success", empresas: EMP });
  if (p === `${API}/nota_fiscal/nfcom`) {
    const lista = qs.get("documento") === "11111111000101" ? [{ id_nfcom: 1, numero_nf: 10, serie: "1", modelo: "62", status: "rejeitada", status_mensagem: "Rejeição: X", valor_nota: "41.97", data_emissao: "2026-11-11", chave: "ch", destinatario: { nome_razaosocial: "CLIENTE TESTE", documento: "98765432100" } }] : [];
    return send({ status: "success", paginacao: { total_registros: lista.length }, nfcoms: lista });
  }
  if (p === `${API}/nota_fiscal/telecom`) { assert.equal(qs.get("modelo"), "21"); return send({ status: "success", notas_fiscais: [] }); }
  if (p === `${API}/cliente` && qs.get("busca") === "id_cliente_servico")
    return send({ status: "success", clientes: ["95203", "10821"].includes(qs.get("termo_busca")) ? [CLIENTE] : [] });
  if (p === `${API}/cliente/nota_fiscal`)
    return send({ status: "success", cliente: { id_cliente: 10449 }, notas_fiscais: [{ id_nota_fiscal: 5, numero_nota: 9, tipo_documento_fiscal: { display: "0 - Fatura de Serviços" }, valor: "1", nota_fiscal_cobranca: [{ id_cobranca: 3 }] }], nfes: [], nfses: [], nfcoms: [] });
  // NFS-e (API oficial): leitura por id_nfse + documento obrigatório; PUT de atualização
  if (p === `${API}/nota_fiscal/nfse` && q.method === "GET") {
    for (const k of ["data_inicio", "data_fim", "documento", "pagina", "itens_por_pagina"])
      if (!qs.get(k)) return send({ status: "error", msg: "Erro de validação", errors: [`${k} obrigatório`] });
    const n = NFSES[qs.get("id_nfse")];
    const lista = n && n._cnpj === qs.get("documento") ? [Object.fromEntries(Object.entries(n).filter(([k]) => k !== "_cnpj"))] : [];
    return send({ status: "success", paginacao: { total_registros: lista.length }, nfses: lista });
  }
  const pn = p.match(new RegExp(`^${API}/nota_fiscal/nfse/(update_id_externo2/)?(\\d+)$`));
  if (pn && q.method === "PUT") {
    const n = NFSES[pn[2]];
    if (!n) return send({ status: "error", msg: "NFS-e não encontrada" }, 404);
    if (flags.putErro) return send({ status: "error", msg: "Erro de validação", errors: ["status inválido"] }, 422);
    if (!flags.putIgnora) Object.assign(n, pn[1] ? { id_externo2: body.id_externo2 } : body);
    return send({ status: "success", msg: "Nota atualizada" });
  }
  // rotas internas
  const m = p.match(/^\/api\/v1\/nota_fiscal\/(nfcom|nfse|telecom|nfe)(\/.*)?$/);
  if (m) {
    const [, mod, resto = ""] = m;
    if (q.method === "GET" && (resto === "/create" || resto === "/create/massivo")) {
      const empresas = mod === "nfse" ? EMP : mod === "nfe" ? [EMP[1]] : [EMP[0]];
      return send({ status: "success", empresas, tipos_documento_fiscal: [{ id_tipo_documento_fiscal: 27, codigo: "62", descricao: "NFCOM", display: "62 - NFCOM" }] });
    }
    if (q.method === "POST" && (resto === "/carregar" || resto === "/carregar_massivo")) {
      flags.carregamentos = (flags.carregamentos ?? 0) + 1;
      if (flags.carregarErro) return send({ status: "error", msg: "Filtro inválido" }, 422);
      const regs = registros(body);
      return send({ status: "success", registros: regs, quantidade_registros: regs.length, valor_total_faturar: 0 });
    }
    if (q.method === "POST" && (resto === "" || resto === "/massivo")) return send({ status: "success", msg: "Notas enviadas para emissão" });
    if (q.method === "GET" && resto === "/123") return send({ status: "success", nfcom: { id_nfcom: 123 } });
  }
  send({ status: "error", msg: "rota inexistente " + q.method + " " + p }, 404);
}); }).listen(0);
await new Promise(r => srv.listening ? r() : srv.once("listening", r));
const url = `http://127.0.0.1:${srv.address().port}`;

const raiz = mkdtempSync(join(tmpdir(), "hs-notas-"));
const auditoria = join(raiz, "auditoria.jsonl");
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HUBSOFT_")));
const cred = (pfx) => ({ [`${pfx}URL`]: url, [`${pfx}CLIENT_ID`]: "1", [`${pfx}CLIENT_SECRET`]: "s", [`${pfx}USERNAME`]: "u", [`${pfx}PASSWORD`]: "p" });
async function conectar(extra = {}) {
  const t = new StdioClientTransport({ command: "node", args: ["server/hubsoft-mcp.mjs"], stderr: "pipe", env: { ...baseEnv,
    HUBSOFT_TOKENS: "off", HUBSOFT_2FA_DIALOGO: "off", HUBSOFT_AUDITORIA: auditoria, HUBSOFT_EXPORT_DIR: join(raiz, "export"), HUBSOFT_EXPORT_ESPERA_MS: "10",
    HUBSOFT_NOME: "base_pf", ...cred("HUBSOFT_"), HUBSOFT_2_NOME: "base_pj", ...cred("HUBSOFT_2_"), ...extra } });
  const c = new Client({ name: "notas", version: "0" }); await c.connect(t); return c;
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  const text = r.content[0].text;
  return { err: r.isError, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
};
const emissoes = () => reqs.filter(x => x.m === "POST" && /^\/api\/v1\/nota_fiscal\/(nfcom|nfse|telecom|nfe(\/massivo)?)$/.test(x.p));
const B = { servidor: "base_pf" };

// ---------------------------------------------------------------- leitura
let c = await conectar();
let nomes = (await c.listTools()).tools.map(t => t.name);
for (const n of ["hubsoft_notas_listar", "hubsoft_notas_cliente", "hubsoft_consulta_tela"]) assert.ok(nomes.includes(n));
assert.ok(!nomes.includes("hubsoft_nota_emitir"), "emissão só com HUBSOFT_PERMITIR_ESCRITA");

let r = await call(c, "hubsoft_notas_listar", { ...B, modelo: "nfcom", data_inicio: "2026-11-01", data_fim: "2026-11-30", status: "rejeitada" });
assert.ok(!r.err, r.text);
assert.equal(r.json.empresas.length, 1, "só empresas com nota quando são várias");
assert.equal(r.json.empresas[0].notas[0].status, "rejeitada");
assert.equal(r.json.empresas[0].notas[0].tomador, "CLIENTE TESTE");
assert.equal(reqs.filter(x => x.p === `${API}/nota_fiscal/nfcom`).length, 2, "uma consulta por empresa");
assert.equal(reqs.find(x => x.p === `${API}/nota_fiscal/nfcom`).qs.status, "rejeitada");
assert.ok(!r.text.includes("11111111000101"), "CNPJ não aparece na saída");

r = await call(c, "hubsoft_notas_listar", { ...B, modelo: "telecom", data_inicio: "2026-11-01", data_fim: "2026-11-30", empresa: 16 });
assert.ok(!r.err, r.text); assert.equal(r.json.empresas.length, 1);

reqs = [];
r = await call(c, "hubsoft_notas_cliente", { ...B, id_cliente_servico: 95203, data_inicio: "2026-06-01", data_fim: "2026-11-30" });
assert.ok(!r.err, r.text);
const chamadas = reqs.filter(x => x.p === `${API}/cliente/nota_fiscal`);
assert.equal(chamadas.length, 4, "183 dias divididos em blocos de 60");
for (const ch of chamadas) assert.ok((Date.parse(ch.qs.data_fim) - Date.parse(ch.qs.data_inicio)) / 86400000 < 60);
assert.equal(r.json.telecom_e_fatura[0].documento_fiscal, "0 - Fatura de Serviços");

r = await call(c, "hubsoft_consulta_tela", { ...B, rota: "cliente/cadastro/1" });
assert.ok(r.err && /prefixos/.test(r.text));
r = await call(c, "hubsoft_consulta_tela", { ...B, rota: "nota_fiscal/nfcom/cancelar" });
assert.ok(r.err && /ação/.test(r.text));
r = await call(c, "hubsoft_consulta_tela", { ...B, rota: "nota_fiscal/nfcom/123" });
assert.ok(!r.err, r.text); assert.equal(r.json.resposta.nfcom.id_nfcom, 123);
r = await call(c, "hubsoft_consulta_tela", { ...B, rota: "nota_fiscal/nfcom/create" });
assert.ok(!r.err, r.text);
await c.close();

// ---------------------------------------------------------------- emissão
c = await conectar({ HUBSOFT_PERMITIR_ESCRITA: "true" });
const NF = { ...B, modelo: "nfcom", id_cliente_servico: 95203, data_inicio: "2026-11-01", data_fim: "2026-11-30" };

reset();
r = await call(c, "hubsoft_nota_emitir", NF);
assert.ok(!r.err, r.text);
assert.equal(r.json.modo, "simulacao"); assert.equal(r.json.nada_foi_enviado, true);
assert.deepEqual(r.json.cobrancas.map(x => x.id_cobranca), [8244554, 8244555], "só as cobranças do serviço");
assert.equal(r.json.valor_total, "64.68");
assert.equal(r.json.outros_servicos_do_cliente_ignorados, 1);
assert.equal(r.json.requisicao_que_seria_enviada.cobrancas_ignoradas, 1);
assert.equal(emissoes().length, 0, "simulação não emite");
const filtro = reqs.find(x => x.p === "/api/v1/nota_fiscal/nfcom/carregar").body;
assert.equal(filtro.cliente.id_cliente, 10449); assert.equal(filtro.status_cobranca, "quitado");
assert.equal(filtro.data_inicio, "2026-11-01T15:00:00.000Z"); assert.equal(filtro.tipo_documento_fiscal.id_tipo_documento_fiscal, 27);
assert.equal(filtro.empresa.id_empresa, 16);
assert.ok(!r.text.includes("98765432100"), "CPF mascarado");

r = await call(c, "hubsoft_nota_emitir", { ...NF, confirmar: true });
assert.ok(r.err && r.json.bloqueado.some(x => /confirmar_valor_total="64.68"/.test(x)));
r = await call(c, "hubsoft_nota_emitir", { ...NF, confirmar: true, confirmar_valor_total: "60.00" });
assert.ok(r.err && r.json.bloqueado.some(x => /difere/.test(x)));
assert.equal(emissoes().length, 0);

// seleção muda entre a conferência e o envio
reset(); flags.mudarDepois = 1;
r = await call(c, "hubsoft_nota_emitir", { ...NF, confirmar: true, confirmar_valor_total: "64.68" });
assert.ok(r.err && r.json.bloqueado.some(x => /mudou/.test(x)), r.text);
assert.equal(emissoes().length, 0);

// servidor ignora o filtro de cliente
reset(); flags.estranho = true;
r = await call(c, "hubsoft_nota_emitir", { ...NF, confirmar: true, confirmar_valor_total: "10,00" });
assert.ok(r.err && r.json.bloqueado.some(x => /outros clientes/.test(x)), r.text);
assert.equal(emissoes().length, 0);

// erro no carregar
reset(); flags.carregarErro = true;
r = await call(c, "hubsoft_nota_emitir", NF);
assert.ok(r.err && r.json.etapa === "carregar");

// execução NFCom: envia selecionadas + ignoradas, uma vez, com auditoria
reset();
r = await call(c, "hubsoft_nota_emitir", { ...NF, confirmar: true, confirmar_valor_total: "64,68" });
assert.ok(!r.err, r.text);
assert.equal(r.json.modo, "execucao"); assert.equal(r.json.resultado.sucesso, true);
assert.equal(emissoes().length, 1);
const enviado = emissoes()[0].body;
assert.deepEqual(enviado.cobrancas.map(x => x.id_cobranca), [8244554, 8244555]);
assert.deepEqual(enviado.cobrancas_ignorar.map(x => x.id_cobranca), [9000001]);
assert.equal(reqs.filter(x => x.p === "/api/v1/nota_fiscal/nfcom/carregar").length, 2, "recarrega antes de enviar");
const aud = readFileSync(auditoria, "utf8").trim().split("\n").map(JSON.parse).pop();
assert.equal(aud.ferramenta, "hubsoft_nota_emitir"); assert.deepEqual(aud.cobrancas, [8244554, 8244555]);

// só uma cobrança pedida
reset();
r = await call(c, "hubsoft_nota_emitir", { ...NF, ids_cobranca: [8244555] });
assert.equal(r.json.valor_total, "22.71"); assert.equal(r.json.requisicao_que_seria_enviada.cobrancas_ignoradas, 2);
r = await call(c, "hubsoft_nota_emitir", { ...NF, ids_cobranca: [123] });
assert.ok(r.json.bloqueado.some(x => /não vieram/.test(x)));
r = await call(c, "hubsoft_nota_emitir", { ...NF, max_cobrancas: 1 });
assert.ok(r.json.bloqueado.some(x => /max_cobrancas/.test(x)));

// NFS-e: duas empresas → exige id_empresa; corpo sem "cobrancas"
reset();
r = await call(c, "hubsoft_nota_emitir", { ...NF, modelo: "nfse" });
assert.ok(r.json.bloqueado.some(x => /2 opções para id_empresa/.test(x)), r.text);
r = await call(c, "hubsoft_nota_emitir", { ...NF, modelo: "nfse", id_empresa: 99 });
assert.ok(r.json.bloqueado.some(x => /id_empresa=99 não está/.test(x)));
r = await call(c, "hubsoft_nota_emitir", { ...NF, modelo: "nfse", id_empresa: 16, confirmar: true, confirmar_valor_total: "64.68" });
assert.ok(!r.err, r.text);
const nfse = emissoes().pop();
assert.equal(nfse.p, "/api/v1/nota_fiscal/nfse"); assert.ok(!("cobrancas" in nfse.body)); assert.equal(nfse.body.cobrancas_ignorar.length, 1);
assert.ok(r.json.avisos.some(x => /refaz a seleção/.test(x)));

// telecom: data_emissao; NF-e: rotas massivo
reset();
r = await call(c, "hubsoft_nota_emitir", { ...NF, modelo: "telecom", data_emissao: "2026-12-05" });
assert.equal(r.json.data_emissao, "2026-12-05");
assert.equal(reqs.find(x => x.p === "/api/v1/nota_fiscal/telecom/carregar").body.data_emissao, "2026-12-05T15:00:00.000Z");
r = await call(c, "hubsoft_nota_emitir", { ...NF, modelo: "nfe", confirmar: true, confirmar_valor_total: "64.68" });
assert.ok(!r.err, r.text);
assert.equal(emissoes().pop().p, "/api/v1/nota_fiscal/nfe/massivo");
assert.ok(reqs.some(x => x.p === "/api/v1/nota_fiscal/nfe/create/massivo"));

// validações de entrada e base obrigatória
r = await call(c, "hubsoft_nota_emitir", { ...NF, data_inicio: "2026-01-01", data_fim: "2026-12-01" });
assert.ok(r.err && /92 dias/.test(r.text));
r = await call(c, "hubsoft_nota_emitir", { ...NF, id_cliente_servico: 1 });
assert.ok(r.err && /não encontrado/.test(r.text));
r = await call(c, "hubsoft_nota_emitir", { ...NF, servidor: undefined });
assert.ok(r.err);
await c.close();

// ---------------------------------------------------------------- hubsoft_nfse_atualizar
c = await conectar();
assert.ok(!(await c.listTools()).tools.some(t => t.name === "hubsoft_nfse_atualizar"), "escrita desligada por padrão");
await c.close();
c = await conectar({ HUBSOFT_PERMITIR_ESCRITA: "true" });
const puts = () => reqs.filter(x => x.m === "PUT");
const NS = { ...B, id_nfse: 7259 };

// aceite: simulação transmitido → rejeitado
reset();
r = await call(c, "hubsoft_nfse_atualizar", { ...NS, alteracoes: { status: "rejeitado" } });
assert.ok(!r.err, r.text);
assert.equal(r.json.modo, "simulacao"); assert.equal(r.json.nada_foi_enviado, true);
assert.deepEqual(r.json.diff, [{ campo: "status", antes: "transmitido", depois: "rejeitado" }]);
assert.equal(r.json.requisicoes_que_seriam_enviadas[0].metodo, "PUT");
assert.ok(r.json.requisicoes_que_seriam_enviadas[0].url.endsWith(`${API}/nota_fiscal/nfse/7259`));
assert.equal(puts().length, 0, "simulação não grava");
const leit = reqs.filter(x => x.p === `${API}/nota_fiscal/nfse`);
assert.equal(leit.length, 2, "procura nas duas empresas (está na segunda)");
assert.equal(leit[1].qs.id_nfse, "7259"); assert.equal(leit[1].qs.documento, "22222222000191");
assert.ok(!r.text.includes("98765432100"), "CPF do tomador não aparece");

// validações de entrada
r = await call(c, "hubsoft_nfse_atualizar", { ...NS, alteracoes: { status: "aprovado" } });
assert.ok(r.err, "status fora da lista");
r = await call(c, "hubsoft_nfse_atualizar", { ...NS, alteracoes: { valor: "1" } });
assert.ok(r.err, "campo fora da lista branca");
r = await call(c, "hubsoft_nfse_atualizar", { ...NS, alteracoes: { data_emissao: "2026-12-05" } });
assert.ok(r.err, "data_emissao exige Y-m-d H:i:s");
r = await call(c, "hubsoft_nfse_atualizar", NS);
assert.ok(r.err && /Informe/.test(r.text));
r = await call(c, "hubsoft_nfse_atualizar", { ...NS, servidor: undefined, alteracoes: { status: "rejeitado" } });
assert.ok(r.err, "exige servidor");
r = await call(c, "hubsoft_nfse_atualizar", { ...NS, servidor: "todos", alteracoes: { status: "rejeitado" } });
assert.ok(r.err, "uma base só");
r = await call(c, "hubsoft_nfse_atualizar", { ...NS, id_nfse: 1, alteracoes: { status: "rejeitado" } });
assert.ok(r.err && /não encontrada/.test(r.text));
r = await call(c, "hubsoft_nfse_atualizar", { ...NS, alteracoes: { status: "transmitido" } });
assert.ok(r.json.bloqueado.some(x => /Nada muda/.test(x)));

// trava: autorizado com número/código
reset();
r = await call(c, "hubsoft_nfse_atualizar", { ...B, id_nfse: 7300, alteracoes: { status: "cancelado" }, confirmar: true });
assert.ok(r.err && r.json.bloqueado.some(x => /forcar=true/.test(x)), r.text);
assert.equal(puts().length, 0);
r = await call(c, "hubsoft_nfse_atualizar", { ...B, id_nfse: 7300, alteracoes: { status: "cancelado" }, forcar: true, confirmar: true });
assert.ok(!r.err, r.text); assert.equal(NFSES[7300].status, "cancelado");

// execução + releitura + id_externo2 + auditoria
reset();
r = await call(c, "hubsoft_nfse_atualizar", { ...NS, alteracoes: { status: "rejeitado", link_pdf: "https://x.test/a.pdf" }, id_externo2: "ext-2", confirmar: true });
assert.ok(!r.err, r.text);
assert.equal(r.json.modo, "execucao");
assert.deepEqual(puts().map(x => x.p), [`${API}/nota_fiscal/nfse/7259`, `${API}/nota_fiscal/nfse/update_id_externo2/7259`]);
assert.deepEqual(puts()[0].body, { status: "rejeitado", link_pdf: "https://x.test/a.pdf" });
assert.deepEqual(puts()[1].body, { id_externo2: "ext-2" });
assert.ok(r.json.diff_real.every(d => String(d.relido) === String(d.depois)));
assert.equal(r.json.nota.status, "rejeitado");
let audN = readFileSync(auditoria, "utf8").trim().split("\n").map(JSON.parse).pop();
assert.equal(audN.ferramenta, "hubsoft_nfse_atualizar"); assert.equal(audN.antes.status, "transmitido"); assert.equal(audN.depois.status, "rejeitado");
assert.ok(!JSON.stringify(audN).includes("tok"), "sem token na auditoria");

// Hubsoft recusa: sem nova tentativa e sem o PUT do id_externo2
reset(); flags.putErro = true;
r = await call(c, "hubsoft_nfse_atualizar", { ...NS, alteracoes: { status: "rejeitado" }, id_externo2: "x", confirmar: true });
assert.ok(r.err && /nada foi repetido/.test(r.text), r.text);
assert.equal(puts().length, 1, "um PUT só, sem retry");
assert.equal(NFSES[7259].status, "transmitido");

// Hubsoft responde success mas não aplica: nao_aplicados
reset(); flags.putIgnora = true;
r = await call(c, "hubsoft_nfse_atualizar", { ...NS, alteracoes: { status: "rejeitado" }, confirmar: true });
assert.ok(r.err); assert.deepEqual(r.json.nao_aplicados, ["status"]);
await c.close();

srv.close();
console.log("✅ notas ok");
