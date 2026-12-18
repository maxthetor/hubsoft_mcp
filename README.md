# hubsoft-mcp

**MCP, skill e CLI** não oficiais para o **[Hubsoft](https://hubsoft.io/)**, o ERP de provedores de internet. Com eles, a equipe do provedor pergunta em linguagem natural, em qualquer agente de IA, e recebe dados de clientes, serviços bloqueados, sessões RADIUS, ONUs, faturas, atendimentos, OS e notas fiscais.

> Projeto da comunidade, **sem vínculo com a Hubsoft Brasil LTDA**.
> Documentação oficial da API: <https://docs.hubsoft.com.br/>

```
"Como está o cliente 123.456.789-00?"
  → cadastro, plano e status, PPPoE, ONU/VLAN, sessão RADIUS e faturas vencidas, numa resposta só
"Quem está bloqueado por débito e quanto deve?"
  → lista filtrada no próprio Hubsoft, com dias suspenso e débito vencido de cada um
"Quanto recebemos por mês este ano, em cada base e no total?"
  → hubsoft_resumo_financeiro soma no servidor e devolve só os totais
"Procure o CPF 123… em todas as bases" / "…só na minha base pessoa física"
  → consulta várias bases Hubsoft em paralelo, ou só a base citada
```

## O que vem no projeto

| Peça | O que é | Para quem |
|---|---|---|
| **Servidor MCP** (`server/hubsoft-mcp.mjs`) | As ferramentas `hubsoft_*` pelo protocolo aberto MCP | Qualquer agente com suporte a MCP |
| **Skill** (`skills/hubsoft/`) | Conhecimento do domínio no padrão aberto [Agent Skills](https://agentskills.io): qual ferramenta usar, armadilhas da API, regras de LGPD | Agentes com suporte a skills |
| **CLI** (`skills/hubsoft/scripts/hubsoft.mjs`) | As mesmas ferramentas pela linha de comando; vem dentro da skill | Agentes com terminal, mas sem MCP, e scripts |
| **Plugin do Claude** (`.claude-plugin/`) | MCP + skill num pacote, com configuração guiada | Claude Code e Cowork |
| **Extensão `.mcpb`** | MCP com instalação de um clique | Claude Desktop |

O servidor e a CLI são **arquivos únicos**: só precisam de Node.js 18+, sem `npm install`. A extensão `.mcpb` nem isso, porque o Claude Desktop já traz o Node.

## Compatibilidade

| Agente | Plugin | MCP | Skill (+CLI) | Como instalar |
|---|:-:|:-:|:-:|---|
| **Claude Code** | ✅ | ✅ | ✅ | [Plugin](#claude-code-plugin) (MCP + skill juntos) |
| **Cowork** (Claude Desktop) | ✅ | ✅ | ✅ | Plugin |
| **Claude Desktop** (chat) | — | ✅ | — | [Extensão `.mcpb`](#claude-desktop) |
| **OpenCode** | — | ✅ | ✅ | [MCP + skill](#opencode) |
| **Cursor** | — | ✅ | ✅ | [MCP + skill](#cursor-lm-studio-gemini-cli) |
| **VS Code / GitHub Copilot** | — | ✅ | ✅ | [MCP + skill](#vs-code--github-copilot) |
| **Codex CLI** | — | ✅ | ✅ | [MCP + skill](#codex-cli) |
| **Gemini CLI** | — | ✅ | ✅ | [MCP + skill](#cursor-lm-studio-gemini-cli) |
| **LM Studio** | — | ✅ | — | [MCP](#cursor-lm-studio-gemini-cli) |
| **n8n** | — | ⚠️ | — | MCP local (stdio) via nó comunitário ou gateway stdio→HTTP |
| Outro agente com terminal | — | — | ✅ | [Skill + CLI](#skill--cli-qualquer-agente) |

**Regra geral:** use o plugin onde existir. Fora dele, instale **MCP + skill**: a skill traz o conhecimento e o MCP traz a execução. Sem MCP, a skill usa a CLI.

## Pré-requisitos no Hubsoft

O administrador do provedor precisa:

1. criar um **cliente de API** (client ID e secret) e marcar **"Permite acesso à API GraphQL"**;
2. fornecer a cada pessoa um **usuário com acesso à API**.

### Usuários com 2FA

Funciona do mesmo jeito que no MCP oficial do Hubsoft. O código do app autenticador vai no campo `one_time_password` do login OAuth, e **só é pedido no primeiro acesso**:

1. Na primeira vez, quando o Hubsoft recusa o login (HTTP 401), **o MCP abre uma página no seu navegador** (`http://127.0.0.1:<porta>/2fa/<token aleatório>`) com um campo de código para cada base que precisa de 2FA.
   - **Se você digitar em até 45 s:** a consulta continua sozinha.
   - **Se demorar mais:** a ferramenta responde "Login 2FA pendente" com o link, e a página continua valendo. Quando você envia o código, o login é concluído e salvo, e é só repetir a consulta.
   - **Segurança:** a página só escuta em `127.0.0.1`, exige o token aleatório e confere o cabeçalho `Host`.
   - Um código recusado mostra o erro e deixa tentar de novo. Se você **cancelar**, a base não pergunta por 10 minutos.
   - **Sem área de trabalho** (servidor, SSH): usa o formulário MCP (*elicitation*) do cliente, se ele suportar (Claude Code CLI, VS Code). Na CLI com terminal, pergunta no próprio terminal.
   - **Alternativa manual:** `hubsoft_conectar { servidor: "base_pf", codigo_2fa: "123456" }`, ou pela CLI `hubsoft conectar --servidor base_pf --codigo_2fa 123456`.
2. O access token (30 dias) e o `refresh_token` ficam salvos em `~/.config/hubsoft/tokens.json` (permissão 0600). Quando o token vence, o MCP renova pelo refresh, sem pedir código. O refresh é de uso único: o novo é gravado na hora.
3. O código só volta a ser pedido se o refresh expirar ou for revogado.

**Opcional, login sem interação:** informe a semente TOTP em `HUBSOFT_OTP_SECRET` (por base: `HUBSOFT_2_OTP_SECRET`… ou `"otp_secret"` no `servidores.json`). Aceita o texto base32 ou a URI `otpauth://` do QR code, e o código é gerado sozinho. Atenção: com a semente no mesmo computador que a senha, o segundo fator deixa de ser independente. Prefira `hubsoft_conectar`, a menos que precise de uso sem ninguém por perto.

`hubsoft_servidores` mostra o estado de cada base (token válido até quando, refresh salvo, 2FA automático), sem expor tokens.

Cada pessoa usa **o próprio login**. Não há "super usuário" compartilhado, e as credenciais ficam só no computador dela.

## Várias bases (multi-servidor)

Provedores com mais de uma base Hubsoft (ex.: `base_pf`, `base_pj`, `base_vtal`) configuram todas de uma vez. Cada base tem:

- **nome** curto: usado no parâmetro `servidor`;
- **descrição**: o agente usa para escolher a base. "Procure na minha base pessoa física" consulta só a base cuja descrição diz "pessoa física".

Comportamento:

- **Sem indicar base**, a consulta roda em **todas em paralelo** e o resultado vem agrupado por base (`resultados.<base>`, `nao_encontrado_em`, `erros`). Uma base fora do ar não derruba as outras.
- **Indicando base** (`servidor: "base_pf"`, `"base_pf,base_pj"` ou pela descrição), consulta só as bases citadas.
- **Ações que alteram dados** (desbloqueio, envio de fatura) exigem uma única base.
- `hubsoft_servidores` lista as bases e, com `testar=true`, verifica o login em cada uma.

Como configurar:

| Onde | Como |
|---|---|
| Plugin do Claude e extensão `.mcpb` | A tela de configuração tem **3 servidores** (o 1º obrigatório, o 2º e o 3º opcionais). Para mais de 3, aponte um `servidores.json` no campo "Arquivo com mais servidores". |
| Variáveis de ambiente | Servidor 1: `HUBSOFT_NOME`, `HUBSOFT_DESCRICAO`, `HUBSOFT_URL`, …. Servidores 2 a 9: `HUBSOFT_2_NOME`, `HUBSOFT_2_URL`, `HUBSOFT_2_CLIENT_ID`, …. |
| Arquivo (sem limite) | `~/.config/hubsoft/servidores.json`, ou o caminho em `HUBSOFT_CONFIG`. Exemplo abaixo. |

```json
{
  "servidores": [
    { "nome": "base_pf", "descricao": "Clientes pessoa física", "url": "https://api.pf.seuprovedor.com.br",
      "client_id": "1", "client_secret": "{env:HS_PF_SECRET}", "usuario": "voce.api@provedor.com.br", "senha": "{env:HS_PF_SENHA}" },
    { "nome": "base_pj", "descricao": "Clientes pessoa jurídica", "url": "https://api.pj.seuprovedor.com.br",
      "client_id": "7", "client_secret": "{env:HS_PJ_SECRET}", "usuario": "voce.api@provedor.com.br", "senha": "{env:HS_PJ_SENHA}" }
  ]
}
```

`{env:VAR}` lê o valor de uma variável de ambiente, para não gravar segredos no arquivo. Se gravar, proteja com `chmod 600`.

Com uma base só, nada muda: as respostas são as mesmas da v0.3.

## Instalação

Nos exemplos abaixo, `HUBSOFT_MCP` é o comando do servidor:

```
npx -y github:maxthetor/hubsoft_mcp#v0.10.0
```

Ou clone o repositório e use `node /caminho/hubsoft_mcp/server/hubsoft-mcp.mjs`.

Variáveis: `HUBSOFT_URL`, `HUBSOFT_CLIENT_ID`, `HUBSOFT_CLIENT_SECRET`, `HUBSOFT_USERNAME`, `HUBSOFT_PASSWORD` ([todas as opções](#configuração)).

### Claude Code (plugin)

```
/plugin install hubsoft --marketplace maxthetor/hubsoft_mcp
```

Em versões anteriores à 2.1.275: `/plugin marketplace add maxthetor/hubsoft_mcp` e depois `/plugin install hubsoft@hubsoft-mcp`. O Claude Code pede URL, client ID, secret, usuário e senha; os campos secretos vão para o armazenamento seguro do sistema.

### Claude Desktop

Baixe o `hubsoft-mcp.mcpb` da [última release](https://github.com/maxthetor/hubsoft_mcp/releases/latest), dê dois cliques e preencha os campos.

### OpenCode

`~/.config/opencode/opencode.json` (ou `opencode.json` no projeto):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "hubsoft": {
      "type": "local",
      "command": ["npx", "-y", "github:maxthetor/hubsoft_mcp#v0.10.0"],
      "enabled": true,
      "environment": {
        "HUBSOFT_URL": "https://api.seuprovedor.hubsoft.com.br",
        "HUBSOFT_CLIENT_ID": "...",
        "HUBSOFT_CLIENT_SECRET": "{env:HUBSOFT_CLIENT_SECRET}",
        "HUBSOFT_USERNAME": "voce.api@provedor.com.br",
        "HUBSOFT_PASSWORD": "{env:HUBSOFT_PASSWORD}"
      }
    }
  }
}
```

Skill: copie `skills/hubsoft/` para `~/.config/opencode/skills/hubsoft/`. O OpenCode também lê `.claude/skills/`.

### Cursor, LM Studio, Gemini CLI

`~/.cursor/mcp.json`, `mcp.json` do LM Studio ou `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "hubsoft": {
      "command": "npx",
      "args": ["-y", "github:maxthetor/hubsoft_mcp#v0.10.0"],
      "env": {
        "HUBSOFT_URL": "https://api.seuprovedor.hubsoft.com.br",
        "HUBSOFT_CLIENT_ID": "...",
        "HUBSOFT_CLIENT_SECRET": "...",
        "HUBSOFT_USERNAME": "voce.api@provedor.com.br",
        "HUBSOFT_PASSWORD": "..."
      }
    }
  }
}
```

Skill: `.cursor/skills/hubsoft/` (Cursor) ou `~/.gemini/skills/hubsoft/` (Gemini CLI).

### VS Code / GitHub Copilot

`.vscode/mcp.json`. O VS Code pede o secret e a senha e os guarda com segurança:

```json
{
  "inputs": [
    { "id": "hs-secret", "type": "promptString", "description": "Hubsoft client secret", "password": true },
    { "id": "hs-pass", "type": "promptString", "description": "Sua senha do Hubsoft", "password": true }
  ],
  "servers": {
    "hubsoft": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "github:maxthetor/hubsoft_mcp#v0.10.0"],
      "env": {
        "HUBSOFT_URL": "https://api.seuprovedor.hubsoft.com.br",
        "HUBSOFT_CLIENT_ID": "...",
        "HUBSOFT_CLIENT_SECRET": "${input:hs-secret}",
        "HUBSOFT_USERNAME": "voce.api@provedor.com.br",
        "HUBSOFT_PASSWORD": "${input:hs-pass}"
      }
    }
  }
}
```

Skill: `.github/skills/hubsoft/`.

### Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.hubsoft]
command = "npx"
args = ["-y", "github:maxthetor/hubsoft_mcp#v0.10.0"]
env = { HUBSOFT_URL = "https://api.seuprovedor.hubsoft.com.br", HUBSOFT_CLIENT_ID = "...", HUBSOFT_CLIENT_SECRET = "...", HUBSOFT_USERNAME = "voce.api@provedor.com.br", HUBSOFT_PASSWORD = "..." }
```

Skill: `~/.codex/skills/hubsoft/` (ou `.agents/skills/hubsoft/` no projeto).

### Skill + CLI (qualquer agente)

1. Copie a pasta `skills/hubsoft/` para o diretório de skills do seu agente. Ou baixe `hubsoft-skill.zip` da [release](https://github.com/maxthetor/hubsoft_mcp/releases/latest).
2. Crie `~/.config/hubsoft/.env` com as variáveis (`chmod 600`).
3. Teste: `node skills/hubsoft/scripts/hubsoft.mjs consulta --rota configuracao/servico_status`.

```bash
node scripts/hubsoft.mjs ferramentas
node scripts/hubsoft.mjs situacao_cliente --cpf_cnpj 12345678900
node scripts/hubsoft.mjs servicos_por_status --status suspenso_debito --incluir_faturas_vencidas
node scripts/hubsoft.mjs graphql --query '{ pops(first: 10) { data { id_pop } } }'
```

## Ferramentas

| Ferramenta | Descrição |
|---|---|
| `hubsoft_servidores` | Lista as bases configuradas; `testar=true` verifica o login em cada uma |
| `hubsoft_situacao_cliente` | **Visão 360°:** cadastro, serviços, endereço, PPPoE, ONU/VLAN/OLT, RADIUS e resumo financeiro (vencidas com dias de atraso, PIX e linha digitável; próxima a vencer) |
| `hubsoft_resumo_financeiro` | **Totais por período** (dia/mês/ano): faturas pagas ou vencidas, total pago, faturado, em aberto e vencido. Pagina e soma no servidor; com várias bases, consolida |
| `hubsoft_clientes_ativos_sem_servico_ativo` | Clientes com **cadastro ativo e nenhum serviço ativo**: varre a base inteira no servidor e devolve código, nome, CPF/CNPJ e status dos serviços |
| `hubsoft_servicos_por_status` | **Bloqueados/suspensos** ou qualquer status, filtrado no servidor, com débito vencido opcional |
| `hubsoft_buscar_cliente` | Busca por CPF/CNPJ, código, nome, login, telefone… |
| `hubsoft_faturas_cliente` | Faturas, em resumo enxuto ou com `detalhado=true` |
| `hubsoft_atendimentos_cliente` | Atendimentos do cliente |
| `hubsoft_ordens_servico_cliente` | Ordens de serviço do cliente |
| `hubsoft_consulta` | GET genérico em `/api/v1/integracao/...` |
| `hubsoft_graphql_consultas` | Consultas GraphQL disponíveis **no seu Hubsoft**, lidas ao vivo |
| `hubsoft_graphql_tipo` | Campos de um tipo do esquema |
| `hubsoft_graphql` | Relatórios por período, POPs, CPEs, NFS-e, sessões RADIUS… |
| `hubsoft_conectar` | Login com 2FA manual (normalmente não é preciso: uma página no navegador pede o código sozinha) |
| `hubsoft_cpe_iniciar_gerenciamento` | Parâmetros gerenciáveis da CPE via ACS (Wi-Fi etc.), senhas mascaradas |
| `hubsoft_exportar_servicos` 📄 | **CSV** com todos os serviços não cancelados da base: cliente, plano, status, login, MAC/`phy_addr`, OLT/PON, BNG e CPEs |
| `hubsoft_exportar_cpes` 📄 | **CSV** do inventário de CPEs/ONUs (uma linha por CPE × serviço; CPE sem serviço = linha com serviço vazio) |
| `hubsoft_exportar_equipamentos` 📄 | **CSV** de equipamentos (uma linha por interface: chassi/slot/PON, VLAN, roteamento) e **CSV** de POPs |
| `hubsoft_plano_ler` 🔧 | Plano com a **composição fiscal** de cada item: documento (NFCom/NFS-e/fatura), ICMS, PIS/COFINS e bases, CBS/IBS, cClass, serviço NFS-e, FUST/FUNTTEL, com alertas |
| `hubsoft_plano_opcoes` 🔧 | Opções válidas da tela de edição de plano (documentos fiscais, serviços NFS-e, CSTs, cClass…) como id + código + descrição |
| `hubsoft_plano_auditar_fiscal` 🔧 | **Auditoria fiscal** de um, vários ou todos os planos ativos (8 regras: PIS/COFINS invertidos, bases sem excluir ICMS/ISS, fatura sem DF-e em 2027, item sem CBS…); grava CSV dos alertas |
| `hubsoft_notas_listar` | Notas emitidas por modelo (NFCom, NFS-e, telecom 21/22/0, NF-e 55), período, empresa e status (ex.: rejeitadas, timeout). API oficial |
| `hubsoft_notas_cliente` | Notas autorizadas de um cliente (todos os modelos), por id_cliente ou id_cliente_servico. API oficial |
| `hubsoft_interface_ler` 🔧 | Interface de conexão (PON GPON) como a tela de edição: equipamento, chassi/slot/PON, **VLAN** (`interface_x.vlan`) e nº de serviços ligados |
| `hubsoft_consulta_tela` 🔧 | GET de leitura em rotas internas de nota fiscal e configuração fiscal, para o que a API oficial não tem |
| `hubsoft_desbloqueio_confianca` ✏️ | Desbloqueio em confiança |
| `hubsoft_enviar_fatura_email` ✏️ | Envia fatura por e-mail |
| `hubsoft_configurar_autenticacao` ✏️ | `phy_addr`, interface (PON), login, senha e observações da autenticação |
| `hubsoft_vincular_cpe` ✏️ | Vincula a CPE ao serviço; o Hubsoft preenche OLT, PON e roteamento sozinho |
| `hubsoft_desvincular_cpe` ✏️⚠️ | Desvincula CPE(s); zera o `phy_addr` se for a CPE da autenticação |
| `hubsoft_reiniciar_cpe` ✏️⚠️ | Reinicia a CPE (cliente fica sem conexão durante o reboot) |
| `hubsoft_restaurar_cpe` ✏️⚠️ | Restaura a CPE para fábrica (exige `confirmar_phy_addr`) |
| `hubsoft_cpe_gerenciar` ✏️ | Altera parâmetros da CPE via ACS (SSID, senha Wi-Fi…) |
| `hubsoft_vincular_lote` ✏️⚠️ | Vincula em lote ONUs já autorizadas a partir de um CSV na pasta das exportações (`HUBSOFT_EXPORT_DIR`) (simulação, depois execução) |
| `hubsoft_equipamento_inativar` ✏️⚠️🔧 | Inativa (soft delete) um equipamento de conexão; recusa se houver serviços ligados, salvo `forcar=true` |
| `hubsoft_equipamento_reativar` ✏️🔧 | Reativa um equipamento inativado (restore) |
| `hubsoft_nota_emitir` ✏️⚠️🔧 | **Emite nota** (NFCom, NFS-e, telecom 21/22 ou NF-e 55) das cobranças de **um** serviço, pelas rotas da tela; simula primeiro e exige `confirmar_valor_total` |
| `hubsoft_nfse_atualizar` ✏️⚠️ | Atualiza o registro de **uma** NFS-e no Hubsoft (status, número, série, links, código de verificação, `id_externo`/`id_externo2`) pela API oficial; diff, trava em nota autorizada |
| `hubsoft_plano_composicao_editar` ✏️🔧 | Altera campos fiscais de **um** item da composição de **um** plano (lista branca, diff, backup, PUT, releitura e conferência) |
| `hubsoft_plano_composicao_editar_lote` ✏️⚠️🔧 | Mesma alteração fiscal em vários planos (lista de itens ou itens apontados por uma regra da auditoria); um PUT por plano, para no primeiro erro, relatório CSV |
| `hubsoft_plano_restaurar_backup` ✏️🔧 | Regrava um plano como estava num backup `backup_plano_*.json` |
| `hubsoft_interface_vlan` ✏️⚠️🔧 | Troca a **VLAN** de **uma** interface GPON (só a VLAN muda; confere a VLAN esperada; backup, PUT, releitura) |
| `hubsoft_interface_vlan_lote` ✏️⚠️🔧 | Troca a VLAN de várias interfaces GPON a partir de um CSV em `HUBSOFT_EXPORT_DIR`; para após 3 erros seguidos; CSV de resultado |

Com 2 ou mais bases, todas as ferramentas aceitam o parâmetro `servidor` (padrão: todas).

📄 = exportação para CSV (só leitura no Hubsoft; grava um arquivo local). Detalhes em [Exportações (CSV)](#exportações-csv).

✏️ = escrita/controle, **desligada por padrão**. ⚠️ = destrutiva. 🔧 = usa **rota interna não documentada** do Hubsoft (pode mudar). Detalhes em [Escrita e controle de CPE](#escrita-e-controle-de-cpe). Todas as ferramentas têm `title` e `readOnlyHint`/`destructiveHint`/`idempotentHint`.

**Atualizações do Hubsoft:** as ferramentas GraphQL leem o esquema **ao vivo**. Consultas novas que o Hubsoft lançar ficam disponíveis na hora, sem atualizar este projeto.

## Exportações (CSV)

As ferramentas 📄 geram planilhas da base inteira sem passar os dados pela conversa com a IA:

1. **Só leitura no Hubsoft.** Fazem apenas `GET`: `cliente/todos` (100 por página, `cancelado=nao`, com as relações `interface`, `equipamento_conexao`, `interface_roteamento`, `equipamento_roteamento` e `cpes`), `rede/cpe/todos` (500 por página, `somente_assinante_associado=nao`), `rede/equipamento` e `rede/pop`.
2. **Uma base por vez.** `servidor` é obrigatório e precisa ser o nome exato de uma base (ex.: `base_pf` ou `base_pj`). `"todos"`, listas e vazio são recusados.
3. **Arquivo novo a cada execução.** CSV em UTF-8 com BOM e separador `;` (abre direto no Excel), na pasta `HUBSOFT_EXPORT_DIR`. O nome traz tipo, base e data/hora (`servicos_base_pf_2026-11-20_09-30-12.csv`); nada é sobrescrito. A de equipamentos gera dois arquivos (`equipamentos_…` e `pops_…`).
4. **Só o resumo volta para a IA:** `arquivo`, `linhas`, `paginas_lidas`, `tempo_s`, `erros` e `completo`. Nenhuma linha de dados.
5. **Paginação automática e limite de requisições.** Até `HUBSOFT_EXPORT_PARALELO` páginas ao mesmo tempo, sem passar de `HUBSOFT_EXPORT_REQ_S` (padrão 20 req/s, com 10% de folga). Num HTTP 429, a exportação espera o `retry_after` e continua.
6. **Retomada.** Falha de rede, HTTP 5xx ou 408: até 3 tentativas na mesma página, sem reler as anteriores. Se a página não vier, o CSV sai com `_parcial` no nome e o resumo traz `retomar_de_pagina`; chame de novo com `pagina_inicial` igual a esse valor para buscar o restante num arquivo novo.
7. **LGPD.** As colunas são uma lista fechada: **não** exportam CPF/CNPJ, RG, telefones, e-mails, endereços nem senhas (o `cpf_cnpj` que vem em `rede/cpe/todos` é descartado). Nos POPs, os campos extras que vierem passam pelo mesmo filtro.
8. **Exportações longas.** Quando o cliente MCP pede, a ferramenta envia notificações de progresso (`notifications/progress`) a cada lote de páginas.

| Ferramenta | Colunas |
|---|---|
| `hubsoft_exportar_servicos` | `base`, `id_cliente`, `codigo_cliente`, `nome_razaosocial`, `tipo_pessoa`, `id_cliente_servico`, `numero_plano`, `plano`, `tecnologia`, `status`, `status_prefixo`, `login`, `mac_addr`, `phy_addr`, `interface_nome`, `interface_tipo`, `equipamento_conexao_nome`, `equipamento_conexao_ip`, `interface_roteamento_nome`, `equipamento_roteamento_nome`, `equipamento_roteamento_ip`, `cpes_ids`, `cpes_phy_addr` (separados por `\|`), `qtd_cpes` |
| `hubsoft_exportar_cpes` | `id_cpe`, `phy_addr`, `data_ultima_atualizacao`, `id_cliente_servico`, `login`, `status_servico`, `cliente` (texto como vem, incluindo "(INATIVO)") |
| `hubsoft_exportar_equipamentos` | `id_equipamento`, `nome`, `ipv4`, `tipo`, `modelo`, `fabricante`, `autentica_radius`, `id_interface_conexao`, `interface_nome`, `interface_tipo`, `chassi`, `slot`, `pon`, `vlan` (da PON ou a `tag` da interface VLAN), `max_clientes`, `roteamento_interface_nome`, `roteamento_equipamento_nome`, `roteamento_equipamento_ip` |
| (POPs) | `id_pop`, `nome`, demais campos simples que vierem, `qtd_equipamentos`, `equipamentos_ids`, `equipamentos_nomes` |

Clientes sem serviço não geram linha na exportação de serviços. Se a API informar mais registros do que os lidos (paginação instável), o resumo traz um `aviso`.

```
hubsoft_exportar_cpes { servidor: "base_pf" }
→ { "arquivo": ".../cpes_base_pf_2026-11-20_09-41-03.csv", "linhas": 41210, "paginas_lidas": 83, "tempo_s": 61.4, "erros": [], "completo": true }
```

## Escrita e controle de CPE

Serve para vincular ONTs/ONUs **já autorizadas na OLT** aos serviços do Hubsoft **sem desprovisionar**, e para controlar a CPE pelo Hubsoft. As regras valem para todas as ferramentas ✏️:

1. **Desligada por padrão.** As ferramentas só existem com `HUBSOFT_PERMITIR_ESCRITA=true`, global ou por base.
2. **Uma base por vez.** `servidor` é obrigatório e precisa ser o nome exato de uma base. `"todos"`, listas e vazio são recusados, mesmo com uma base só.
3. **Simulação primeiro.** Com `confirmar=false` (padrão), **nada é enviado**: a ferramenta lê o estado atual e mostra método, URL e corpo exatos, o efeito esperado e os avisos. Com `confirmar=true` ela executa, lê de novo e devolve o **diff antes/depois**.
4. **Leitura antes e depois.** O serviço é lido com as relações `interface`, `equipamento_conexao`, `interface_roteamento`, `equipamento_roteamento` e `cpes`. A CPE é lida pelo `phy_addr` em `rede/cpe/todos`.
5. **Erros visíveis.** O status HTTP e a resposta do Hubsoft vêm na íntegra (`status`, `msg`, `data`).
6. **Sem nova tentativa em POST.** Única exceção: um 401 renova o token **uma vez** e reenvia. Um 429 devolve o `retry_after` e não repete.
7. **Auditoria.** Cada execução (`confirmar=true`) vira uma linha em `HUBSOFT_AUDITORIA`, com data/hora, base, ferramenta, URL, corpo, status, resposta e diff. Tokens, `client_secret` e senhas aparecem como `***`.
8. **Senhas.** A `password` da autenticação nunca é exibida. Senhas de Wi-Fi vêm mascaradas; só aparecem com `mostrar_senhas=true`.
9. **CPF/CNPJ.** Ver [Privacidade](#privacidade): sempre mascarados, também nos diffs e na auditoria.

### Exemplo: vincular uma ONU já autorizada

```
1. hubsoft_configurar_autenticacao { servidor: "base_pf", id_cliente_servico: 1373, phy_addr: "ALCLFC203278" }
   → simulação: phy_addr atual → "ALCLFC203278"; avisa se a CPE já estiver vinculada a outro serviço
2. (mesma chamada) + confirmar: true
   → "Parâmetros de autenticação modificados com sucesso." + diff
3. hubsoft_vincular_cpe { servidor: "base_pf", id_cliente_servico: 1373 }            → simulação
4. hubsoft_vincular_cpe { servidor: "base_pf", id_cliente_servico: 1373, confirmar: true }
   → "CPE vinculada com sucesso à autenticação do cliente!" e o diff mostra OLT, PON e BNG/VLAN preenchidos
```

Na simulação, `hubsoft_desvincular_cpe` mostra o rollback pronto: `configurar_autenticacao` com o `phy_addr` e o `id_interface_conexao` atuais, seguido de `vincular_cpe`.

### Vínculo em lote (`hubsoft_vincular_lote`)

Faz o mesmo fluxo do exemplo acima para várias linhas de um CSV, **uma linha por vez** (nunca em paralelo).

1. **Arquivo.** CSV com `;`, UTF-8 (com ou sem BOM), **dentro da Pasta das exportações CSV (`HUBSOFT_EXPORT_DIR`, padrão `~/hubsoft-exportacoes`)**, a mesma das ferramentas 📄. Caminhos fora dela (`../`, absolutos, links) são recusados.
2. **Colunas.** Obrigatórias: `base`, `id_cliente_servico`, `sn`. Opcionais: `aprovar` e `desvincular_antes` (`S`/`N`).
3. **Parâmetros.** `servidor` (uma base; só as linhas dessa base são processadas), `arquivo`, `confirmar` (padrão `false`), `limite` (padrão 50, máx. 300), `so_aprovadas` (padrão `true`: só linhas com `aprovar=S`) e `a_partir_da_linha` (para retomar).
4. **Por linha:** leitura do serviço e da CPE → [`desvincular_cpe` só da CPE antiga, com o `phy_addr` dela, se `desvincular_antes=S`] → `configurar_autenticacao {id_cliente_servico, phy_addr: sn}` (o 422 "não é necessário a alteração" conta como OK) → `vincular_cpe {id_cliente_servico}` → releitura (OLT, interface e CPEs depois).
5. **Linhas puladas (com motivo):** `SERVICO_CANCELADO`, `SN_FORA_DO_INVENTARIO`, `SN_EM_OUTRO_SERVICO`, `JA_VINCULADO`, `OUTRA_CPE_VINCULADA` (o serviço já tem outra CPE não-MAC e `desvincular_antes≠S`), `VARIAS_CPES_VINCULADAS`, `SERVICO_NAO_ENCONTRADO`, `NAO_APROVADA`, `OUTRA_BASE`, `DUPLICADO_NO_ARQUIVO` (mesmo serviço ou mesmo SN duas vezes), `DADOS_INVALIDOS`, `ACIMA_DO_LIMITE`. CPEs identificadas por MAC (com `:`/`-`, ou iguais ao `mac_addr` do serviço) não bloqueiam e nunca são desvinculadas.
6. **Simulação.** Com `confirmar=false`, nada é enviado: cada linha é classificada como `EXECUTARIA` ou `PULADO` + motivo, e o arquivo sai como `<arquivo>_simulacao_<data>.csv`.
7. **Execução.** Grava `<arquivo>_resultado_<data>.csv` ao lado do arquivo de entrada (nunca sobrescreve), com `resultado` (`OK`/`PULADO`/`ERRO`), `motivo`, `mensagem_api`, `cpe_desvinculada`, estado antes e `olt_depois`, `interface_depois`, `cpes_depois`. Cada linha executada vira um registro na auditoria JSONL.
8. **Segurança.** POST nunca é repetido; num 429, a linha vira `ERRO` e o lote espera o `retry_after` antes da próxima. O lote **para após 5 erros seguidos** (`LOTE_INTERROMPIDO`). Rodar o mesmo arquivo de novo é seguro: o que já foi feito vira `JA_VINCULADO`.
9. **Tempo.** Para caber no limite de ~80 s do Claude Desktop/Cowork, o lote para **entre linhas** quando passa de `HUBSOFT_LOTE_TEMPO_MAX_S` (padrão 55 s) e o resumo traz `retomar_a_partir_da_linha`.
10. **Resultado da ferramenta:** só o resumo (contagem por resultado e por motivo, caminho do CSV de resultado e as primeiras 10 falhas, sem dados pessoais).

```
base;id_cliente_servico;sn;aprovar;desvincular_antes
base_pf;1373;ALCLFC203278;S;N
base_pf;1388;FHTT0A1B2C3D;S;S
```

### Inativar e reativar equipamento (rotas internas) 🔧

> ⚠️ **Rotas internas, não documentadas.** Ficam fora de `/api/v1/integracao` (mesmo host e mesmo token Bearer) e podem mudar ou deixar de funcionar numa atualização do Hubsoft, sem aviso.

| Ação | Rota |
|---|---|
| Leitura prévia | `GET /api/v1/rede/equipamento_conexao/{id}` (nome, ipv4, `deleted_at`, nº de interfaces) |
| Inativar (soft delete; preenche `deleted_at`) | `DELETE /api/v1/rede/equipamento_conexao/{id}` |
| Reativar | `GET /api/v1/rede/equipamento_conexao/{id}/restore` (um GET que altera dados: nunca é repetido) |

- **Parâmetros:** `servidor` (uma base), `id_equipamento`, `confirmar` (padrão `false`) e `confirmar_nome`, que precisa ser **igual ao nome atual** para executar.
- **Serviços ligados.** Antes de inativar, conta os serviços não cancelados com `equipamento_conexao` = esse equipamento (por nome + IP): usa a última exportação **completa** de serviços da base com até 24 h (`hubsoft_exportar_servicos`); sem ela, varre `cliente/todos` com `relacoes=equipamento_conexao` (até ~45 s). `fonte_contagem` força `api` ou `exportacao`.
- **Recusa** a inativação se houver serviços ligados ou se a contagem não terminar, salvo `forcar=true`.
- **Reativar.** Um equipamento inativo costuma não aparecer na leitura prévia (404). Nesse caso o nome é conferido depois do restore e uma divergência é apontada, com a sugestão de inativar de novo.
- O resultado traz o diff antes/depois e o comando para reverter; cada execução vai para a auditoria.

## Notas fiscais

**Leitura pela API oficial; emissão pelas rotas internas da tela** (a API oficial não tem rota de emissão: só lista, edita id externo, edita NFS-e de sistema próprio e reenvia por e-mail).

| Modelo | Opções (GET) | Carregar cobranças (POST) | Emitir (POST) | Corpo da emissão |
|---|---|---|---|---|
| NFCom (62) | `nota_fiscal/nfcom/create` | `nota_fiscal/nfcom/carregar` | `nota_fiscal/nfcom` | filtros + `cobrancas` + `cobrancas_ignorar` |
| NFS-e | `nota_fiscal/nfse/create` | `nota_fiscal/nfse/carregar` | `nota_fiscal/nfse` | filtros + `cobrancas_ignorar` |
| Telecom 21/22 | `nota_fiscal/telecom/create` | `nota_fiscal/telecom/carregar` | `nota_fiscal/telecom` | filtros + `data_emissao` + `cobrancas_ignorar` |
| NF-e 55 | `nota_fiscal/nfe/create/massivo` | `nota_fiscal/nfe/carregar_massivo` | `nota_fiscal/nfe/massivo` | filtros + `cobrancas_ignorar` |

Prefixo `/api/v1/` (fora de `/integracao`), mapeado no código da tela em 05/12/2026. `hubsoft_nota_emitir`:

1. Busca o cliente do `id_cliente_servico` (API oficial), lê as opções (empresa emitente; na NFCom, o tipo de documento de código 62) e carrega as cobranças do período com o **filtro do cliente** e os mesmos padrões da tela (`status_cobranca=quitado`, `base_valor_nota=valor_pago`, `tipo_data=data_vencimento`).
2. Escolhe só as cobranças do serviço (ou as `ids_cobranca` pedidas) e põe **todas** as outras em `cobrancas_ignorar`. Na NFS-e, telecom e NF-e a tela não manda a lista escolhida: o servidor refaz a seleção pelos filtros.
3. Recusa se o carregamento trouxer outro cliente (filtro não aplicado), se não houver cobrança, se passar de `max_cobrancas` (padrão 12) ou se houver mais de uma empresa e `id_empresa` não for informado.
4. Simulação (padrão): cobranças, total, empresa e requisição. Para emitir: `confirmar=true` e `confirmar_valor_total` igual ao total; a ferramenta **recarrega** e recusa se a seleção mudou, envia **uma vez** e grava auditoria.
5. Nota autorizada não se desfaz. Confira o resultado com `hubsoft_notas_listar` (status `rejeitada`, `timeout`, `efetivada`…).

### Atualizar o registro de uma NFS-e (API oficial)

`hubsoft_nfse_atualizar` usa `PUT /api/v1/integracao/nota_fiscal/nfse/{id_nfse}` (e, se pedir `id_externo2`, `PUT .../nfse/update_id_externo2/{id_nfse}`). Serve para quem emite a NFS-e em sistema próprio ou precisa corrigir o status no Hubsoft. **Não transmite nada à prefeitura.**

- Campos aceitos (lista branca): `id_externo`, `numero`, `serie`, `data_emissao` (`Y-m-d H:i:s`), `lote_rps`, `link_pdf`, `link_xml`, `link_prefeitura`, `status` e `codigo_verificacao`. `status` só aceita: `pendente`, `em_transmissao`, `transmitido`, `autorizado`, `rejeitado`, `em_cancelamento`, `cancelamento_transmitido`, `cancelamento_rejeitado` e `cancelado`.
- `confirmar=false` (padrão): lê a nota pela API oficial (`GET nota_fiscal/nfse?id_nfse=`, procurando em cada empresa emitente) e mostra o diff antes → depois e as requisições.
- `confirmar=true`: um PUT por rota, sem nova tentativa; se o primeiro falhar, o do `id_externo2` não é enviado. Depois relê, confere campo a campo (`nao_aplicados`) e grava auditoria.
- **Trava:** recusa alterar nota `autorizado` com número ou código de verificação, salvo `forcar=true` (evita "desautorizar" uma nota real).
- Exige `servidor` com uma única base.

## Planos e composição fiscal 🔧

A API de integração (`configuracao/servico`) só traz id, descrição e valor dos planos. A parte fiscal fica nas **rotas internas** da tela *Configurações › Geral › Serviços / Planos*, no mesmo host e com o mesmo token:

| Método | Rota (`/api/v1/…`) | Uso |
|---|---|---|
| GET | `configuracao/geral/servico/{id}` | plano completo com `servico_composicao[]` |
| GET | `configuracao/geral/servico/{id}/edit` | plano + listas de opções |
| PUT | `configuracao/geral/servico/{id}` | salvar: corpo = objeto `servico` do `/edit`, puro (confirmado no código da tela) |

- **Permissão:** o usuário do MCP precisa poder abrir *Configurações › Serviços* no Hubsoft. Sem isso as rotas dão 401/403 e a resposta explica.
- **Uma base por vez:** `servidor` é obrigatório nas quatro ferramentas (os ids de plano não valem entre bases).
- **Auditoria** (`hubsoft_plano_auditar_fiscal`, só leitura):

| Regra | Alerta | Sugestão |
|---|---|---|
| 1 | NFCom com PIS 3 / COFINS 0,65 | Cumulativo é PIS 0,65 / COFINS 3 |
| 2 | Tributo ICMS com base PIS/COFINS `valor_original` | `valor_original_menos_icms` |
| 3 | Item com ICMS/ISS e base IBS/CBS `valor_original` | `valor_original_menos_outros_impostos` (LC 214, art. 12, §2º) |
| 4 | Documento = Fatura de Serviços (id 7, sem DF-e) | Em 2027 toda operação precisa de DF-e com CBS (LC 214, art. 60): NFS-e ou NFCom |
| 5 | Item fora da NFCom sem `percentual_cbs` | Configurar CBS/IBS |
| 6 | Locação/aluguel com serviço NFS-e 1.07 (com ISS) | Serviço NFS-e 990101 LOCAÇÃO (ISS 0) |
| 7 | Soma de `representacao_percentual` ≠ 100 | Ajustar |
| 5 (NFS-e) | Item NFS-e cujo **serviço NFS-e** está sem alíquota CBS, CST IBS/CBS ou cClassTrib (a CBS da NFS-e vem do serviço, não da composição); NF-e 55: conferir no produto/regra fiscal | Configurar no serviço NFS-e |
| 9 | Serviço NFS-e sem cIndOp, ou com consumidor final = 1 numa base PJ | Revisar o serviço NFS-e |
| 8 | Mesmo tipo de item (pelo `tipo_servico`: SCM, SVA…; e locação, IP fixo, instalação pelo texto), da mesma empresa emissora, com PIS/COFINS diferentes entre planos | Revisar com a contabilidade |

  O documento fiscal é reconhecido pelo **código** (`62` NFCom, `0` Fatura de Serviços, `iss` NFS-e, `55` NF-e), porque os ids mudam de base para base (NFCom = 36 na base_pj e 27 na base_pf). Sem `ids_servico`, audita todos os planos ativos e grava `auditoria_planos_<base>_<data>.csv` em `HUBSOFT_EXPORT_DIR`. Com mais de 5 planos, a resposta traz só os `id_composicao` com alerta por plano e regra (o texto completo fica no CSV); `detalhar=true` lista tudo. Respeita o limite de requisições e para em ~50 s (limite da ponte do Cowork), devolvendo `retomar_a_partir_de`. As sugestões são pontos de revisão, não decisões tributárias.
- **Edição** (`hubsoft_plano_composicao_editar`, escrita): um plano e um item por chamada; só os campos `pis, cofins, tipo_bc_pis, tipo_bc_cofins, tipo_bc_ibs_cbs, percentual_cbs, percentual_ibs_uf, percentual_ibs_mun, id_cst_tributacao_ibs_cbs, id_cclass_tributacao, id_tipo_documento_fiscal, id_servico_nfse, tipo_tributo, icms, id_cst_pis, id_cst_cofins, id_cclass, incluir_nfcom, descricao_nota_fiscal, representacao_percentual`. Números vão como texto com ponto (`"0,65"` vira `"0.65"`); ids são conferidos nas listas do `/edit`; a soma dos percentuais precisa continuar 100. A simulação mostra o diff e os alertas que sobram. Na execução: backup `backup_plano_<base>_<id>_<data>.json` em `HUBSOFT_EXPORT_DIR`, PUT, releitura e diff real. Muda só as **próximas** notas/faturas.
- **Gravação (v0.16):** igual à tela (`ServicoController`): lê `GET {id}/edit`, aplica a alteração no item (ao mudar um `id_*`, troca também o objeto aninhado pela opção do `/edit`; `null` limpa os dois), salva o backup e envia `PUT {id}` com o objeto `servico` puro (sem chaves `$$`). Depois relê e compara o plano inteiro (ignorando `data_atualizacao`, `display`, `*_br`, `*_timestamp`, `pivot`, a ordem dos itens e os objetos aninhados dos itens). Se algo além do pedido mudou, ou o pedido não foi aplicado: **"gravação divergente"**, com o diff e o backup; nada é corrigido sozinho e nada é repetido.
  - **Normalizações conhecidas do Hubsoft** (não bloqueiam; voltam em `normalizado_pelo_hubsoft`, na auditoria e na coluna `normalizacoes` do CSV do lote): (1) `servico_historico.*` (entrada nova a cada gravação); (2) `id_cst_tributacao_ibs_cbs`, `cst_tributacao_ibs_cbs`, `id_cclass_tributacao`, `cclass_tributacao`, `percentual_cbs`, `percentual_ibs_uf`, `percentual_ibs_mun` zerados em itens que não são NFCom (62) e têm `incluir_nfcom=false`, desde que não sejam o item pedido; (3) `id_perfil_migracao_servico` (no plano e em `servico_contrato.*.servico`) zerado quando o id antigo não está em `perfis_migracao_servico` do `/edit`; (4) `id_isencao_base_calculo` 3 ("00 - Nenhum", igual nas três bases) → `null`, junto com o objeto `isencao_base_calculo` (só o id 3); (5) `servico_desconto.*.porcentagem` de desconto de **valor fixo** recalculado pelo Hubsoft, com diferença ≤ 0,01 p.p. e o mesmo valor em R$. Qualquer outra diferença continua bloqueando.
- **Lote** (`hubsoft_plano_composicao_editar_lote`): `itens` ou `usar_auditoria: {regra, ids_servico?}` (regras 1–7). Simula plano a plano; para gravar exige `confirmar=true` e `confirmar_planos` igual ao número de planos da chamada. Grava em sequência (`pausa_ms`, padrão 500), até `max_planos` (padrão 25) e ~50 s por chamada; para no primeiro erro ou divergência e devolve `retomar_a_partir_de`. Relatório `lote_<base>_<data>.csv` (`id_servico, plano, id_composicao, item, campo, antes, depois, status, normalizacoes, backup`).
- **Restaurar** (`hubsoft_plano_restaurar_backup`): só backups da mesma base e da pasta `HUBSOFT_EXPORT_DIR`; simula o diff atual → backup e, com `confirmar=true`, grava pelo mesmo fluxo (com novo backup do estado atual).

## VLAN das interfaces GPON 🔧

A API de integração (`rede/equipamento`) e o GraphQL só **leem** as interfaces. A troca de VLAN usa a rota interna da tela de equipamentos (Rede › Equipamentos de conexão › Interfaces), confirmada no código do frontend (componente `hubsoftInterfaceConexao`):

| Método | Rota (`/api/v1/…`) | Uso |
|---|---|---|
| GET | `rede/equipamento_conexao/{id}` | **leitura**: lista `interfaces_conexao[]` que a tela edita (o equipamento é descoberto por `integracao/rede/equipamento` se `id_equipamento` não vier) |
| GET | `rede/interface_conexao/{id}?with_clientes=true` | contagem de serviços ligados à interface (`servicos_na_interface`). Sem o parâmetro, a rota responde "Método não implementado (show)" |
| PUT | `rede/interface_conexao/{id}` | salvar: corpo = objeto da interface **puro** (como `rede.interface_conexao.update`); a VLAN fica em `interface_x.vlan` |

- **Ferramentas:** `hubsoft_interface_ler` (só leitura), `hubsoft_interface_vlan` e `hubsoft_interface_vlan_lote` (escrita, `HUBSOFT_PERMITIR_ESCRITA`). Todas exigem `servidor` com **uma** base.
- **Só a VLAN muda.** A ferramenta lê o objeto completo, troca apenas `interface_x.vlan` (mantendo o tipo: número ou texto) e devolve o resto como veio.
- **Travas:** só interfaces `tipo=gpon`; VLAN de 1 a 4094; **pula** se a VLAN atual for diferente da esperada (`vlan_esperada` / coluna `vlan_atual`) ou já for a nova. **Esperada vazia** (`vlan_esperada: null` ou coluna `vlan_atual` em branco) = a interface tem de estar **sem VLAN** para ser alterada; no lote, também pula se `id_equipamento` não bater com o da interface.
- **Simulação por padrão** (`simular=true`): mostra o diff, nada é enviado. Com `simular=false`: backup `backup_interface_<base>_<id>_<data>.json` em `HUBSOFT_EXPORT_DIR` → PUT **uma vez** (sem repetir; num 429 devolve `retry_after`) → releitura e conferência (VLAN relida = pedida e nenhum outro campo do registro ou de `interface_x` mudou; `data_atualizacao`, `display` e objetos de outras tabelas são ignorados). Divergência vira erro, com o backup; nada é corrigido sozinho. Cada PUT vai para a auditoria JSONL.
- **Não mexe na OLT:** a VLAN no Hubsoft precisa bater com a da OLT/roteamento.

### Lote (`hubsoft_interface_vlan_lote`)

1. **Arquivo:** CSV `;`, UTF-8 (com ou sem BOM), dentro de `HUBSOFT_EXPORT_DIR` (caminhos fora dela são recusados). Colunas: `servidor;id_equipamento;id_interface;olt;interface;vlan_atual;vlan_nova;nome_pon` (obrigatórias: `servidor`, `id_interface`, `vlan_atual`, `vlan_nova`; `olt`, `interface` e `nome_pon` são informativas). A coluna `vlan_atual` precisa existir, mas pode vir **em branco** na linha: significa "esperar a interface sem VLAN".
2. **Parâmetros:** `servidor` (só as linhas dessa base), `arquivo_csv`, `simular` (padrão `true`), `limite` (padrão 50, máx. 300), `a_partir_de` (linha do arquivo, 2 = primeira de dados), `pausa_ms` (padrão 300).
3. **Motivos de linha pulada:** `OUTRA_BASE`, `DADOS_INVALIDOS`, `DUPLICADO_NO_ARQUIVO`, `VLAN_ATUAL_DIFERENTE`, `JA_NA_VLAN_NOVA`, `EQUIPAMENTO_DIFERENTE`, `NAO_GPON`, `SEM_INTERFACE_X`, `INTERFACE_NAO_ENCONTRADA`, `ACIMA_DO_LIMITE`, `TEMPO_ESGOTADO`, `LOTE_INTERROMPIDO`.
4. **Para após 3 erros seguidos** (falha de leitura, recusa do Hubsoft ou divergência na releitura) e, para caber nos ~80 s do Cowork, entre linhas ao passar de `HUBSOFT_LOTE_TEMPO_MAX_S` (55 s); o resumo traz `retomar_a_partir_de`.
5. **Resultado:** `<arquivo>_simulacao_<data>.csv` ou `<arquivo>_resultado_<data>.csv` ao lado do arquivo de entrada, com `resultado` (`EXECUTARIA`/`OK`/`PULADO`/`ERRO`), `motivo`, `mensagem`, `nome_lido`, `vlan_lida`, `vlan_relida`, `http_status`, `backup`. Rodar o mesmo arquivo de novo é seguro: o que já foi feito vira `JA_NA_VLAN_NOVA`.

```
servidor;id_equipamento;id_interface;olt;interface;vlan_atual;vlan_nova;nome_pon
base_pf;7;1234;OLT-CENTRO;GPON - 1/1/1;100;1101;PON CENTRO 01
base_pf;7;1235;OLT-CENTRO;GPON - 1/1/2;;1102;PON CENTRO 02
```

## Configuração

| Variável | Padrão | Descrição |
|---|---|---|
| `HUBSOFT_NOME` | `principal` | Nome curto da base (com várias bases) |
| `HUBSOFT_DESCRICAO` | — | Descrição da base, ex.: "Clientes pessoa física" |
| `HUBSOFT_URL` | — | URL da API, ex.: `https://api.seuprovedor.hubsoft.com.br` |
| `HUBSOFT_CLIENT_ID` | — | Client ID do provedor |
| `HUBSOFT_CLIENT_SECRET` | — | Client secret do provedor |
| `HUBSOFT_USERNAME` | — | **Seu** usuário de API |
| `HUBSOFT_PASSWORD` | — | **Sua** senha |
| `HUBSOFT_OTP_SECRET` | — | Opcional: semente 2FA (base32 ou `otpauth://`) para gerar o código sozinho. Sem ela, use `hubsoft_conectar` |
| `HUBSOFT_2FA_DIALOGO` | `auto` | Como pedir o código 2FA: `auto` (comando → terminal → navegador → elicitation), `navegador`, `janela` (diálogo nativo; bloqueia até a resposta), `elicitation` ou `off` |
| `HUBSOFT_2FA_ESPERA_S` | `45` | Quanto a consulta espera pelo código digitado na página antes de responder "pendente" |
| `HUBSOFT_2FA_ABRIR` | `true` | `false` não abre o navegador sozinho (o link vem na resposta) |
| `HUBSOFT_2FA_COMANDO` | — | Comando que imprime o código, ex.: `op item get "Hubsoft" --otp` (1Password). Recebe `HUBSOFT_2FA_BASE`, `HUBSOFT_2FA_HOST` e `HUBSOFT_2FA_USUARIO` |
| `HUBSOFT_TOKENS` | `~/.config/hubsoft/tokens.json` | Onde os tokens OAuth ficam salvos; `off` guarda só em memória (o 2FA será pedido a cada reinício) |
| `HUBSOFT_PERMITIR_ESCRITA` | `false` | `true` habilita as ferramentas ✏️ em todas as bases. Por base: `HUBSOFT_2_PERMITIR_ESCRITA`… ou `"permitir_escrita"` no `servidores.json` (a configuração por base vence a global). O legado `HUBSOFT_READ_ONLY=false` continua aceito |
| `HUBSOFT_AUDITORIA` | `~/.config/hubsoft/auditoria.jsonl` | Log JSONL das escritas executadas; `off` desativa |
| `HUBSOFT_GRAPHQL_PATH` | `/graphql/v1` | `off` desativa o GraphQL |
| `HUBSOFT_EXPOR_SENHAS` | `false` | `true` mostra senhas (ex.: PPPoE) nas respostas |
| `HUBSOFT_MAX_RESPONSE_CHARS` | `60000` | Limite de tamanho das respostas |
| `HUBSOFT_EXPORT_DIR` | `~/hubsoft-exportacoes` | Pasta onde as ferramentas 📄 gravam os CSV; também é a única de onde `hubsoft_vincular_lote` e `hubsoft_interface_vlan_lote` leem o CSV (e onde gravam o resultado e os backups) |
| `HUBSOFT_EXPORT_REQ_S` | `20` | Limite de requisições por segundo por base nas exportações |
| `HUBSOFT_EXPORT_PARALELO` | `4` | Páginas buscadas ao mesmo tempo nas exportações (máx. 10) |
| `HUBSOFT_LOTE_TEMPO_MAX_S` | `55` | Tempo máximo de uma chamada do lote; depois disso para entre linhas e informa de onde retomar |
| `HUBSOFT_2_*` … `HUBSOFT_9_*` | — | Bases adicionais (mesmos sufixos: `NOME`, `DESCRICAO`, `URL`, `CLIENT_ID`, `CLIENT_SECRET`, `USERNAME`, `PASSWORD`, `OTP_SECRET`, `GRAPHQL_PATH`, `PERMITIR_ESCRITA`) |
| `HUBSOFT_CONFIG` | `~/.config/hubsoft/servidores.json` | Arquivo com a lista de bases |
| `HUBSOFT_SERVIDOR` | primeira | Base usada por `npm run probe` e `npm run schema` |

## Desenvolvimento

```bash
npm install
npm test          # build + bundles + testes ponta a ponta (MCP e CLI) com um Hubsoft simulado
npm run probe     # diagnóstico contra um Hubsoft real (sem exibir dados de clientes)
npm run schema    # exporta o esquema GraphQL para hubsoft-schema.json
npm run inspect   # MCP Inspector
```

O código-fonte fica em `src/`. Os arquivos `server/hubsoft-mcp.mjs` e `skills/hubsoft/scripts/hubsoft.mjs` são **gerados** pelo `npm run build` e versionados; o CI confere se estão em dia.

**Release:** altere `version` no `package.json`, no `manifest.json` e no `.claude-plugin/plugin.json`, rode `npm run build` e faça push na `main`. O GitHub Actions testa, cria a tag e publica `hubsoft-mcp.mcpb` e `hubsoft-skill.zip`.

## Privacidade

O projeto roda **no seu computador**, não tem servidor próprio e não coleta dados nem telemetria. Os dados trafegam só entre o seu computador, a API do Hubsoft do seu provedor e o agente de IA que você escolheu. Senhas retornadas pelo Hubsoft (ex.: PPPoE) são mascaradas por padrão. Veja a [Política de Privacidade](PRIVACY.md).

**CPF/CNPJ (LGPD).** Em **todas** as ferramentas, CPF/CNPJ saem mascarados nos resultados, nos diffs, nas mensagens de erro, nos CSV e no log de auditoria: só os **3 últimos dígitos** ficam visíveis, mantendo o tamanho (`98765432100` → `********100`; `11.222.333/0001-81` → `***********181`). Vale para campos como `cpf_cnpj`, `cpf`, `cnpj` e também para CPF/CNPJ dentro de textos (razão social de MEI, mensagens da API): formatos `000.000.000-00`, `00.000.000/0000-00` e sequências soltas de 11 ou 14 dígitos. Identificadores (`id_*`, `codigo*`), linha digitável, código de barras, PIX, `phy_addr` e `mac_addr` não são alterados. `HUBSOFT_EXPOR_SENHAS` não desliga essa máscara. A busca por CPF/CNPJ (ex.: `situacao_cliente`) continua funcionando: a máscara vale só para a saída.

## Suporte

Abra uma [issue](https://github.com/maxthetor/hubsoft_mcp/issues).

## Licença

[MIT](LICENSE)
