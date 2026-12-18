// Testes de hubsoft_interface_ler / hubsoft_interface_vlan / hubsoft_interface_vlan_lote contra um Hubsoft simulado.
// Nenhuma chamada vai à API real.
import http from "node:http";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const gpon = (id, vlan, extra = {}) => ({
  id_interface_conexao: id, nome: `GPON - 1/1/${id % 100}`, descricao: "PON", tipo: "gpon", id_equipamento_conexao: 7,
  habilitar_escaneamento: true, tipo_escaneamento: "simples", id_interface_conexao_roteamento: 3, called_sid: null, perfil_cpe: null,
  sinal_alarme_rx: "-27", sinal_alarme_tx: "-27", data_atualizacao: "2026-12-01 10:00:00",
  interface_x: { id_interface_gpon: id + 1000, chassi: 1, slot: 1, pon: id % 100, max_clientes: 128, vlan },
  interface_conexao_roteamento: { id_interface_conexao: 3, nome: "BNG", equipamento_conexao: { nome: "NE8000", ipv4: "10.0.0.1" } },
  equipamento_conexao: { id_equipamento_conexao: 7, nome: "OLT-CENTRO" },
  ...extra,
});

let st, reqs, flags;
function reset() {
  st = new Map([
    [11, gpon(11, 100)],
    [12, gpon(12, "200")], // VLAN como texto: precisa continuar texto
    [13, gpon(13, 300)],
    [14, gpon(14, 400)],
    [15, gpon(15, 500)],
    [16, gpon(16, 600)],
    [17, gpon(17, null)], // sem VLAN
    [18, gpon(18, "")], // sem VLAN, texto vazio
    [20, { ...gpon(20, 0), tipo: "vlan", interface_x: { tag: 20 } }],
  ]);
  reqs = [];
  flags = { putErro: new Set(), mudaOutro: new Set() };
}
reset();

const srv = http.createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => {
  const send = (o, s = 200) => { r.writeHead(s, { "Content-Type": "application/json" }); r.end(JSON.stringify(o)); };
  const u = new URL(q.url, "http://x");
  const p = u.pathname;
  if (p === "/oauth/token") return send({ token_type: "Bearer", access_token: "tok", expires_in: 3600 });
  reqs.push({ m: q.method, p, body: b ? JSON.parse(b) : null });
  if (p === "/api/v1/integracao/rede/equipamento")
    return send({ status: "success", equipamentos: [{ id_equipamento: 7, nome: "OLT-CENTRO", interfaces: [...st.values()].map((x) => ({ id_interface_conexao: x.id_interface_conexao, nome: x.nome, tipo: x.tipo })) }] });
  const me = p.match(/^\/api\/v1\/rede\/equipamento_conexao\/(\d+)$/);
  if (me && q.method === "GET" && me[1] !== "7") return send({ status: "error", msg: "Equipamento não encontrado" }, 404);
  if (me && q.method === "GET")
    return send({ status: "success", equipamento_conexao: { id_equipamento_conexao: Number(me[1]), nome: "OLT-CENTRO", interfaces_conexao: [...st.values()].map((x) => structuredClone(x)) } });
  const m = p.match(/^\/api\/v1\/rede\/interface_conexao\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    const s = st.get(id);
    if (!s) return send({ status: "error", msg: "Interface não encontrada" }, 404);
    if (q.method === "PUT") {
      if (flags.putErro.has(id)) return send({ status: "error", msg: "Erro de validação", errors: ["vlan"] }, 422);
      const novo = JSON.parse(b);
      if (flags.mudaOutro.has(id)) novo.nome = "RENOMEADA";
      novo.data_atualizacao = "2026-12-17 16:00:00"; // volátil
      novo.equipamento_conexao = { id_equipamento_conexao: 7, nome: "OLT-CENTRO", ipv4: "10.1.1.1" }; // relação com outro formato: ignorada
      st.set(id, novo);
      return send({ status: "success", msg: "Interface atualizada com sucesso", interface_conexao: novo });
    }
    // como na API real: show não implementado; só ?with_clientes=true responde
    if (u.searchParams.get("with_clientes") !== "true") return send({ status: "error", msg: "Método não implementado (Referência: show)" });
    return send({ status: "success", interface_conexao: { ...structuredClone(s), cliente_servicos_autenticacao: id === 11 ? [{ id_cliente_servico: 1 }, { id_cliente_servico: 2 }] : [] } });
  }
  send({ status: "error", msg: "rota inexistente " + p }, 404);
}); }).listen(0);
await new Promise((r) => (srv.listening ? r() : srv.once("listening", r)));
const url = `http://127.0.0.1:${srv.address().port}`;

const raiz = mkdtempSync(join(tmpdir(), "hs-if-"));
const exportDir = join(raiz, "export");
mkdirSync(exportDir, { recursive: true });
const audit = join(raiz, "auditoria.jsonl");
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HUBSOFT_")));
const cred = (pfx) => ({ [`${pfx}URL`]: url, [`${pfx}CLIENT_ID`]: "1", [`${pfx}CLIENT_SECRET`]: "s3gr3d0", [`${pfx}USERNAME`]: "u", [`${pfx}PASSWORD`]: "p4ss" });
async function conectar(extra = {}) {
  const t = new StdioClientTransport({ command: "node", args: ["server/hubsoft-mcp.mjs"], stderr: "pipe", env: { ...baseEnv,
    HUBSOFT_TOKENS: "off", HUBSOFT_2FA_DIALOGO: "off", HUBSOFT_AUDITORIA: audit, HUBSOFT_EXPORT_DIR: exportDir, HUBSOFT_EXPORT_ESPERA_MS: "10",
    HUBSOFT_NOME: "base_pf", ...cred("HUBSOFT_"), HUBSOFT_2_NOME: "base_pj", ...cred("HUBSOFT_2_"), ...extra } });
  const c = new Client({ name: "interfaces", version: "0" }); await c.connect(t); return c;
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  const text = r.content[0].text;
  return { err: r.isError, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
};
const puts = () => reqs.filter((x) => x.m !== "GET");

// ---------------------------------------------------------------- somente leitura
let c = await conectar();
let nomes = (await c.listTools()).tools.map((t) => t.name);
assert.ok(nomes.includes("hubsoft_interface_ler"));
assert.ok(!nomes.includes("hubsoft_interface_vlan") && !nomes.includes("hubsoft_interface_vlan_lote"), "escrita só com HUBSOFT_PERMITIR_ESCRITA");

let r = await call(c, "hubsoft_interface_ler", { id_interface: 11 });
assert.ok(r.err && /servidor/.test(r.text), "ler exige uma base: " + r.text);
r = await call(c, "hubsoft_interface_ler", { servidor: "todos", id_interface: 11 });
assert.ok(r.err, "ler não aceita todos");

r = await call(c, "hubsoft_interface_ler", { servidor: "base_pf", id_interface: 11 });
assert.ok(!r.err, r.text);
assert.equal(r.json.interface.vlan, 100);
assert.equal(r.json.interface.tipo, "gpon");
assert.equal(r.json.interface.equipamento, "OLT-CENTRO");
assert.equal(r.json.editavel_pela_ferramenta, true);
assert.match(r.json.origem, /equipamento_conexao\/7/);
assert.equal(r.json.servicos_na_interface, 2);

// com id_equipamento: vai direto ao equipamento (sem rede/equipamento)
const n1 = reqs.length;
r = await call(c, "hubsoft_interface_ler", { servidor: "base_pf", id_interface: 13, id_equipamento: 7, completo: true });
assert.ok(!r.err, r.text);
assert.equal(r.json.interface.vlan, 300);
assert.equal(r.json.servicos_na_interface, 0);
assert.equal(r.json.bruto.interface_x.vlan, 300);
assert.ok(!reqs.slice(n1).some((x) => x.p.endsWith("/integracao/rede/equipamento")));
r = await call(c, "hubsoft_interface_ler", { servidor: "base_pf", id_interface: 13, id_equipamento: 8 });
assert.ok(r.err, "interface fora do equipamento informado");

r = await call(c, "hubsoft_interface_ler", { servidor: "base_pf", id_interface: 99 });
assert.ok(r.err && r.json.encontrada === false && /não encontrada/.test(r.json.dica), r.text);
r = await call(c, "hubsoft_interface_ler", { servidor: "base_pf", id_interface: 20 });
assert.equal(r.json.editavel_pela_ferramenta, false, "interface VLAN não é editável pela ferramenta");
assert.equal(puts().length, 0);
await c.close();

// ---------------------------------------------------------------- escrita: uma interface
c = await conectar({ HUBSOFT_PERMITIR_ESCRITA: "true" });
nomes = (await c.listTools()).tools.map((t) => t.name);
for (const n of ["hubsoft_interface_vlan", "hubsoft_interface_vlan_lote"]) assert.ok(nomes.includes(n), n);

r = await call(c, "hubsoft_interface_vlan", { id_interface: 11, vlan_nova: 150, vlan_esperada: 100 });
assert.ok(r.err && /servidor/.test(r.text), "escrita exige servidor");
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 11, vlan_nova: 4095, vlan_esperada: 100 });
assert.ok(r.err, "VLAN 4095 recusada");
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 11, vlan_nova: 0, vlan_esperada: 100 });
assert.ok(r.err, "VLAN 0 recusada");

// simulação (padrão)
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 11, vlan_nova: 150, vlan_esperada: 100 });
assert.ok(!r.err, r.text);
assert.equal(r.json.modo, "simulacao");
assert.equal(r.json.nada_foi_enviado, true);
assert.deepEqual(r.json.diff, [{ campo: "interface_x.vlan", antes: 100, depois: 150 }]);
assert.equal(puts().length, 0, "simulação não envia");

// VLAN atual diferente da esperada → pula
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 11, vlan_nova: 150, vlan_esperada: 101, simular: false });
assert.ok(!r.err, r.text);
assert.equal(r.json.resultado, "PULADO"); assert.equal(r.json.motivo, "VLAN_ATUAL_DIFERENTE");
// já na nova → pula
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 11, vlan_nova: 100, vlan_esperada: 90, simular: false });
assert.equal(r.json.motivo, "JA_NA_VLAN_NOVA");
// não GPON → bloqueia
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 20, vlan_nova: 21, vlan_esperada: 20, simular: false });
assert.ok(r.err && r.json.motivo === "NAO_GPON", r.text);
assert.equal(puts().length, 0);

// execução
const antes11 = structuredClone(st.get(11));
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 11, vlan_nova: 150, vlan_esperada: 100, simular: false });
assert.ok(!r.err, r.text);
assert.equal(r.json.resultado, "OK");
assert.equal(r.json.vlan_antes, 100); assert.equal(r.json.vlan_relida, 150);
assert.equal(puts().length, 1);
const put = puts()[0];
assert.equal(put.m, "PUT"); assert.equal(put.p, "/api/v1/rede/interface_conexao/11");
const esperado = structuredClone(antes11); esperado.interface_x.vlan = 150;
assert.deepEqual(put.body, esperado, "corpo = objeto lido intacto, só a VLAN trocada");
const bk = JSON.parse(readFileSync(r.json.backup, "utf8"));
assert.deepEqual(bk, antes11, "backup = estado anterior");
assert.match(r.json.backup, /backup_interface_base_pf_11_/);

// VLAN em texto continua texto
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 12, vlan_nova: 210, vlan_esperada: 200, simular: false });
assert.ok(!r.err, r.text);
assert.equal(puts().at(-1).body.interface_x.vlan, "210");

// servidor muda algo não pedido → divergente
flags.mudaOutro.add(14);
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 14, vlan_nova: 410, vlan_esperada: 400, simular: false });
assert.ok(r.err && r.json.resultado === "DIVERGENTE", r.text);
assert.ok(r.json.divergencias.some((d) => d.campo === "nome"));
flags.mudaOutro.clear();

// recusa do Hubsoft: sem nova tentativa
flags.putErro.add(15);
const n0 = puts().length;
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 15, vlan_nova: 510, vlan_esperada: 500, simular: false });
assert.ok(r.err && r.json.resultado === "ERRO" && r.json.http_status === 422, r.text);
assert.equal(puts().length, n0 + 1, "PUT não é repetido");
flags.putErro.clear();

// vlan_esperada null = esperar vazia
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 17, vlan_nova: 700, vlan_esperada: null });
assert.ok(!r.err, r.text);
assert.deepEqual(r.json.diff, [{ campo: "interface_x.vlan", antes: null, depois: 700 }]);
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 11, vlan_nova: 700, vlan_esperada: null, simular: false });
assert.equal(r.json.motivo, "VLAN_ATUAL_DIFERENTE"); assert.match(r.json.mensagem, /esperada vazia/);
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 17, vlan_nova: 700, vlan_esperada: 5, simular: false });
assert.equal(r.json.motivo, "VLAN_ATUAL_DIFERENTE"); assert.match(r.json.mensagem, /atual vazia/);
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 17, vlan_nova: 700, vlan_esperada: null, simular: false });
assert.ok(!r.err && r.json.resultado === "OK" && r.json.vlan_antes === null && r.json.vlan_relida === 700, r.text);
assert.equal(puts().at(-1).body.interface_x.vlan, 700);
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 18, vlan_nova: 800, vlan_esperada: null, simular: false });
assert.ok(!r.err && r.json.resultado === "OK", r.text);
assert.equal(puts().at(-1).body.interface_x.vlan, "800", "texto vazio vira texto");
r = await call(c, "hubsoft_interface_vlan", { servidor: "base_pf", id_interface: 17, vlan_nova: 700 });
assert.ok(r.err, "vlan_esperada continua obrigatória (null explícito para vazia)");

// auditoria sem segredos
const aud = readFileSync(audit, "utf8");
assert.ok(aud.includes("hubsoft_interface_vlan") && !aud.includes("s3gr3d0") && !aud.includes("p4ss") && !aud.includes("Bearer tok"));

// ---------------------------------------------------------------- lote
reset();
const cab = "servidor;id_equipamento;id_interface;olt;interface;vlan_atual;vlan_nova;nome_pon";
const csv = (linhas) => "\uFEFF" + [cab, ...linhas].join("\r\n") + "\r\n";
writeFileSync(join(exportDir, "vlans.csv"), csv([
  "base_pf;7;11;OLT-CENTRO;GPON 1/1/11;100;110;PON A", // linha 2: ok
  "base_pj;7;12;OLT-CENTRO;GPON 1/1/12;200;210;PON B", // 3: outra base
  "base_pf;7;13;OLT-CENTRO;GPON 1/1/13;301;310;PON C", // 4: vlan atual diferente
  "base_pf;7;14;OLT-CENTRO;GPON 1/1/14;400;400;PON D", // 5: já na nova
  "base_pf;7;11;OLT-CENTRO;GPON 1/1/11;100;120;PON A", // 6: duplicada
  "base_pf;7;15;OLT-CENTRO;GPON 1/1/15;500;5000;PON E", // 7: vlan inválida
  "base_pf;8;16;OLT-OUTRA;GPON 1/1/16;600;610;PON F", // 8: equipamento diferente
  "base_pf;7;20;OLT-CENTRO;VLAN 20;20;21;X", // 9: não GPON
  "base_pf;7;99;OLT-CENTRO;?;10;11;Y", // 10: não encontrada
  "base_pf;7;12;OLT-CENTRO;GPON 1/1/12;200;220;PON B", // 11: ok (texto)
]));

r = await call(c, "hubsoft_interface_vlan_lote", { servidor: "base_pf", arquivo_csv: "vlans.csv" });
assert.ok(!r.err, r.text);
assert.equal(r.json.modo, "simulacao");
assert.equal(puts().length, 0, "simulação do lote não envia");
assert.equal(r.json.contagem.EXECUTARIA, 2);
assert.equal(r.json.por_motivo.OUTRA_BASE, 1);
assert.equal(r.json.por_motivo.VLAN_ATUAL_DIFERENTE, 1);
assert.equal(r.json.por_motivo.JA_NA_VLAN_NOVA, 1);
assert.equal(r.json.por_motivo.DUPLICADO_NO_ARQUIVO, 1);
assert.equal(r.json.por_motivo.DADOS_INVALIDOS, 1);
assert.equal(r.json.por_motivo.EQUIPAMENTO_DIFERENTE, 1);
assert.equal(r.json.por_motivo.NAO_GPON, 1);
assert.equal(r.json.por_motivo.INTERFACE_NAO_ENCONTRADA, 1);
assert.match(r.json.arquivo_resultado, /vlans_simulacao_/);

r = await call(c, "hubsoft_interface_vlan_lote", { servidor: "base_pf", arquivo_csv: "vlans.csv", simular: false, pausa_ms: 0 });
assert.ok(!r.err, r.text);
assert.equal(r.json.contagem.OK, 2);
assert.equal(puts().length, 2);
assert.deepEqual(puts().map((x) => x.p), ["/api/v1/rede/interface_conexao/11", "/api/v1/rede/interface_conexao/12"]);
assert.equal(st.get(11).interface_x.vlan, 110);
assert.equal(st.get(12).interface_x.vlan, "220");
const res = readFileSync(r.json.arquivo_resultado, "utf8");
assert.ok(res.startsWith("\uFEFFlinha;servidor;id_equipamento;id_interface"), "CSV de resultado com BOM e ';'");
assert.match(res, /;OK;VLAN_ALTERADA;/);
assert.ok(readdirSync(exportDir).filter((f) => f.startsWith("backup_interface_base_pf_")).length >= 2);

// de novo: nada a fazer (idempotente)
r = await call(c, "hubsoft_interface_vlan_lote", { servidor: "base_pf", arquivo_csv: "vlans.csv", simular: false, pausa_ms: 0 });
assert.equal(r.json.contagem.OK ?? 0, 0);
assert.equal(puts().length, 2);

// vlan_atual vazia no CSV = esperar a interface sem VLAN
writeFileSync(join(exportDir, "vazias.csv"), csv([
  "base_pf;7;17;OLT-CENTRO;GPON 1/1/17;;710;PON G", // 2: vazia e esperada vazia → grava
  "base_pf;7;13;OLT-CENTRO;GPON 1/1/13;;310;PON C", // 3: tem 300, esperada vazia → pula
  "base_pf;7;14;OLT-CENTRO;GPON 1/1/14;abc;410;PON D", // 4: inválida
]));
r = await call(c, "hubsoft_interface_vlan_lote", { servidor: "base_pf", arquivo_csv: "vazias.csv" });
assert.ok(!r.err, r.text);
assert.equal(r.json.contagem.EXECUTARIA, 1);
assert.equal(r.json.por_motivo.VLAN_ATUAL_DIFERENTE, 1);
assert.equal(r.json.por_motivo.DADOS_INVALIDOS, 1);
const nPut = puts().length;
r = await call(c, "hubsoft_interface_vlan_lote", { servidor: "base_pf", arquivo_csv: "vazias.csv", simular: false, pausa_ms: 0 });
assert.ok(!r.err, r.text);
assert.equal(r.json.contagem.OK, 1);
assert.equal(puts().length, nPut + 1);
assert.equal(st.get(17).interface_x.vlan, 710);

// 3 erros seguidos param o lote
reset();
for (const id of [11, 12, 13]) flags.putErro.add(id);
writeFileSync(join(exportDir, "erros.csv"), csv([
  "base_pf;7;11;;;100;101;", "base_pf;7;12;;;200;201;", "base_pf;7;13;;;300;301;", "base_pf;7;14;;;400;401;", "base_pf;7;15;;;500;501;",
]));
r = await call(c, "hubsoft_interface_vlan_lote", { servidor: "base_pf", arquivo_csv: "erros.csv", simular: false, pausa_ms: 0 });
assert.ok(r.err, "lote com erro marca isError");
assert.equal(r.json.interrompido, "3 erros seguidos");
assert.equal(r.json.contagem.ERRO, 3);
assert.equal(r.json.retomar_a_partir_de, 5);
assert.equal(puts().length, 3, "parou sem tocar nas linhas 5 e 6");

// limite + retomada
flags.putErro.clear();
r = await call(c, "hubsoft_interface_vlan_lote", { servidor: "base_pf", arquivo_csv: "erros.csv", simular: false, pausa_ms: 0, a_partir_de: 5, limite: 1 });
assert.ok(!r.err, r.text);
assert.equal(r.json.contagem.OK, 1);
assert.equal(r.json.retomar_a_partir_de, 6);
r = await call(c, "hubsoft_interface_vlan_lote", { servidor: "base_pf", arquivo_csv: "erros.csv", simular: false, pausa_ms: 0, a_partir_de: 6 });
assert.equal(r.json.contagem.OK, 1);
assert.equal(st.get(15).interface_x.vlan, 501);

// arquivo fora da pasta / colunas faltando
writeFileSync(join(raiz, "fora.csv"), csv(["base_pf;7;11;;;100;101;"]));
r = await call(c, "hubsoft_interface_vlan_lote", { servidor: "base_pf", arquivo_csv: "../fora.csv" });
assert.ok(r.err && /HUBSOFT_EXPORT_DIR/.test(r.text), r.text);
writeFileSync(join(exportDir, "ruim.csv"), "\uFEFFservidor;id_interface\r\nbase_pf;11\r\n");
r = await call(c, "hubsoft_interface_vlan_lote", { servidor: "base_pf", arquivo_csv: "ruim.csv" });
assert.ok(r.err && /vlan_atual, vlan_nova/.test(r.text), r.text);
r = await call(c, "hubsoft_interface_vlan_lote", { servidor: "todos", arquivo_csv: "vlans.csv" });
assert.ok(r.err, "lote exige uma base");

await c.close();
srv.close();
console.log("interfaces: OK");
