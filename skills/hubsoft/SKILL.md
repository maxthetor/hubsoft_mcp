---
name: hubsoft
description: Consulta o ERP Hubsoft de provedores de internet — clientes, planos, status de serviço (bloqueados/suspensos), login PPPoE, ONU, sessão RADIUS, faturas, atendimentos, ordens de serviço, notas fiscais e POPs. Use quando o usuário perguntar sobre clientes, cobrança, inadimplência, bloqueios ou conexão de assinantes de um provedor que usa Hubsoft.
license: MIT
compatibility: Requer acesso de rede à API do Hubsoft do provedor e credenciais de API. Com MCP, usa as ferramentas hubsoft_*; sem MCP, usa a CLI em scripts/hubsoft.mjs (Node.js 18+).
metadata:
  repository: https://github.com/maxthetor/hubsoft_mcp
---

# Hubsoft

Guia para operar o ERP **Hubsoft** (provedores de internet) de forma correta e econômica.

## Como acessar

Escolha o primeiro modo disponível:

1. **Ferramentas MCP `hubsoft_*`** (servidor `hubsoft-mcp`). Use-as diretamente.
2. **CLI** (sem MCP): execute `node scripts/hubsoft.mjs <ferramenta> [--param valor]`. O caminho é relativo à pasta desta skill; use o caminho absoluto dela. A CLI tem as mesmas ferramentas, sem o prefixo `hubsoft_`:
   ```bash
   node scripts/hubsoft.mjs ferramentas                         # lista
   node scripts/hubsoft.mjs situacao_cliente --help             # parâmetros
   node scripts/hubsoft.mjs situacao_cliente --cpf_cnpj 12345678900
   node scripts/hubsoft.mjs servicos_por_status --status suspenso_debito --incluir_faturas_vencidas
   node scripts/hubsoft.mjs graphql --query '{ pops(first: 10) { data { id_pop } } }'
   node scripts/hubsoft.mjs situacao_cliente --cpf_cnpj 12345678900 --servidor base_pf
   ```
   A saída é JSON no stdout. Erros vão para o stderr, com código de saída 1.
   As credenciais vêm de variáveis `HUBSOFT_*`, de `./.env`, de `~/.config/hubsoft/.env` ou de `--env-file`. Se faltarem, peça ao usuário que configure (veja [referências/configuracao.md](references/configuracao.md)). **Nunca** peça a senha no chat nem a escreva em comandos.

## Várias bases (servidores)

Alguns provedores têm mais de uma base Hubsoft (ex.: `base_pf`, `base_pj`, `base_vtal`). Com 2 ou mais configuradas:

- `servidores` lista as bases, com nome e descrição. Use `testar=true` para checar o login em cada uma.
- Toda ferramenta aceita `servidor`: um nome, uma lista separada por vírgula ou `todos`.
- **Sem `servidor`**, a consulta roda em **todas** as bases e o resultado vem agrupado em `resultados.<base>`, com `nao_encontrado_em` e `erros` por base.
- Quando o usuário citar uma base ("na base pessoa física", "na PJ"), escolha pelo **nome ou pela descrição** e passe só ela.
- Ações que alteram dados exigem **uma** base: use a base onde o cliente foi encontrado, porque IDs e códigos não valem entre bases.
- Ao responder com dados de várias bases, diga de qual base veio cada cliente.

## Qual ferramenta usar

| Pergunta do usuário | Ferramenta |
|---|---|
| "Como está o cliente X?" (CPF/CNPJ ou código) | `situacao_cliente`: cadastro, serviços, PPPoE, ONU, RADIUS e resumo financeiro numa chamada |
| Buscar por nome, login, telefone… | `buscar_cliente` (`busca`: `nome_razaosocial`, `login_radius`, `telefone`, `cpf_cnpj`, `codigo_cliente`, `id_cliente_servico`) |
| "Quem está bloqueado/suspenso?", clientes por status | `servicos_por_status`. Filtra no servidor; **nunca** varra a base cliente a cliente |
| Faturamento, recebimentos ou inadimplência de um período ("quanto recebemos em outubro?", "faturado x pago por mês no ano") | `resumo_financeiro`: soma no servidor e devolve só os totais por dia/mês/ano (`data=pagamento` ou `vencimento`). **Nunca** pagine faturas para somar |
| "Clientes ativos sem serviço ativo", cadastros para inativar, ex-clientes para recuperar | `clientes_ativos_sem_servico_ativo`: varre a base no servidor e devolve só a lista final. `criterio=vigente` (padrão) ou `habilitado` |
| Faturas de um cliente | `faturas_cliente` (resumo enxuto; `detalhado=true` só se pedirem itens/descontos/NF) |
| Atendimentos / OS de um cliente | `atendimentos_cliente` / `ordens_servico_cliente` |
| Relatórios por período, POPs, CPEs/ONUs, NF-e/NFS-e, sessões RADIUS, logins | GraphQL: `graphql_consultas` → `graphql_tipo` → `graphql` ([referências/graphql.md](references/graphql.md)) |
| "Exporte/gere uma planilha dos serviços, CPEs/ONUs, equipamentos ou POPs" | `exportar_servicos`, `exportar_cpes`, `exportar_equipamentos`: gravam um CSV e devolvem só o resumo. Exigem `servidor` com **uma** base (pergunte qual se o usuário não disser). Se vier `completo=false`, repita com `pagina_inicial` = `retomar_de_pagina` |
| Rota REST sem ferramenta própria | `consulta` (GET em `/api/v1/integracao/<rota>`) |

## Regras de negócio (armadilhas reais)

- **Fatura vencida ≠ fatura em aberto.** Status `aguardando` com vencimento futuro (ex.: parcelas de carnê) **não** está vencida. As ferramentas já calculam `vencida` e `dias_atraso`; use esses campos e não recalcule.
- **Datas:** a API REST usa `dd/mm/aaaa`; o GraphQL usa `aaaa-mm-dd`. Nunca compare datas como texto sem normalizar.
- **Listas GraphQL não filtram** por cliente nem por status (só paginação, ordenação e intervalo de datas). Para "faturas do cliente" use a REST (`faturas_cliente`). Para status de serviço use `servicos_por_status`.
- **Status de serviço** (prefixos): veja [referências/status.md](references/status.md). "Bloqueado" costuma significar `suspenso_debito`; confirme se o usuário quer incluir `suspenso_parcialmente`, `suspenso_pedido_cliente` e `franquia_excedida`.
- **Totais de período:** use `resumo_financeiro`. Com `data=pagamento`, as faturas pagas no período. Com `data=vencimento`, as que vencem no período, com pago, em aberto e vencido. Com várias bases, `consolidado_todas_bases` traz a soma geral.
- **Tamanho:** peça só o necessário (`limit`, `first`, campos específicos no GraphQL). Respostas grandes são truncadas.

## Login com 2FA

Quando o login exige 2FA, o próprio MCP abre uma página no navegador (a CLI pergunta no terminal). Se a resposta disser "Login 2FA pendente", mostre o link ao usuário e repita a consulta depois que ele conectar. Só se isso falhar e a mensagem citar `hubsoft_conectar`, **peça ao usuário** o código de 6 dígitos do app autenticador (nunca invente) e chame `hubsoft_conectar` (ou `hubsoft conectar --servidor <base> --codigo_2fa <código>`). Depois disso o token fica salvo e o código não é mais pedido.

## Ações que alteram dados

Só existem com `HUBSOFT_PERMITIR_ESCRITA=true`: `desbloqueio_confianca`, `enviar_fatura_email` e as ferramentas de CPE (`configurar_autenticacao`, `vincular_cpe`, `desvincular_cpe`, `reiniciar_cpe`, `restaurar_cpe`, `cpe_gerenciar`), `vincular_lote`, `equipamento_inativar`/`equipamento_reativar`, `plano_composicao_editar`, `plano_composicao_editar_lote`, `plano_restaurar_backup`, `nota_emitir`, `nfse_atualizar`, `interface_vlan` e `interface_vlan_lote`. Fluxo obrigatório:

1. Passe `servidor` com **uma** base: a base onde o cliente foi encontrado.
2. Chame **sem** `confirmar`, que é a simulação. Mostre ao usuário o estado atual, a requisição, o efeito esperado e os avisos (CPE vinculada a outro serviço, `phy_addr` fora do inventário, serviço cancelado, rollback).
3. Só com aprovação explícita do usuário, repita com `confirmar=true` e mostre o `diff`.
4. Se der erro, mostre `http_status` e `resposta.msg` como vieram. Não tente de novo por conta própria; num 429, espere `retry_after`.

Vincular ONU já autorizada sem desprovisionar: `configurar_autenticacao` (phy_addr e, se preciso, `id_interface_conexao`), depois `vincular_cpe`. O Hubsoft preenche OLT, PON e roteamento sozinho; confira no diff. `restaurar_cpe` apaga PPPoE e Wi-Fi da CPE e exige `confirmar_phy_addr`. Para Wi-Fi, leia antes com `cpe_iniciar_gerenciamento` e use os mesmos prefixos em `cpe_gerenciar`.

Vínculo em lote: o usuário coloca o CSV (`base;id_cliente_servico;sn;aprovar;desvincular_antes`) na pasta das exportações CSV (`HUBSOFT_EXPORT_DIR`). Rode `vincular_lote` primeiro com `confirmar=false`, mostre a contagem por motivo e só depois `confirmar=true`. Se vier `retomar_a_partir_da_linha`, repita com `a_partir_da_linha`. Não abra os CSV de resultado na conversa; informe o caminho.

`equipamento_inativar`/`equipamento_reativar` usam rotas internas não documentadas (podem mudar): simule, confira a contagem de serviços ligados e peça ao usuário o nome exato para `confirmar_nome`. Não use `forcar=true` sem pedido explícito.

## Notas fiscais

Listar e conferir: `notas_listar` (por modelo, período, empresa e status) e `notas_cliente` (API oficial). Dados que a API oficial não tem: `consulta_tela` (só GET, rotas internas de nota fiscal).

Emitir: `nota_emitir` (rotas da tela, irreversível). Sempre `confirmar=false` primeiro; mostre ao usuário modelo, empresa, cliente, serviço, cobranças e valor total; só com OK explícito repita com `confirmar=true` e `confirmar_valor_total` igual ao total. Por padrão só entram cobranças **quitadas** (como na tela). Nunca emita em lote para vários clientes, nunca repita uma emissão sem antes conferir com `notas_listar`/`notas_cliente`, e não aumente `max_cobrancas` sem pedido.

Corrigir o registro de uma NFS-e: `nfse_atualizar` (API oficial; status, número, série, links, código de verificação, `id_externo`/`id_externo2`). Não transmite nada à prefeitura. Simule, mostre o diff antes → depois e só grave com OK explícito. Nunca use `forcar=true` em nota `autorizado` sem pedido explícito.

## Planos e composição fiscal

`plano_ler`, `plano_opcoes` e `plano_auditar_fiscal` (só leitura) e `plano_composicao_editar` (escrita) usam rotas internas não documentadas e exigem `servidor` com uma base. Se der 401/403, o usuário precisa da permissão *Configurações › Serviços* no Hubsoft.

1. `plano_ler` e mostre o estado atual (tabela por item: documento, percentual, PIS/COFINS e bases, base IBS/CBS, CBS/IBS, serviço NFS-e).
2. Proponha a mudança. Alíquota, regime (cumulativo × não cumulativo) e código de serviço são decisões do usuário/contabilidade: não decida sozinho.
3. Para ids (serviço NFS-e, documento, CST, cClass), consulte `plano_opcoes`.
4. `plano_composicao_editar` com `confirmar=false`; mostre o diff e os alertas que sobram; peça OK explícito.
5. Só então `confirmar=true`. Se vier "gravação divergente", mostre as divergências e ofereça `plano_restaurar_backup` com o arquivo indicado; não tente corrigir sozinho.

Em massa: `plano_composicao_editar_lote` (itens ou `usar_auditoria`), sempre simulando antes; mostre quantos planos/itens e os bloqueios; grave com `confirmar_planos` igual ao número da simulação e retome com `a_partir_de` se vier `retomar_a_partir_de`. Se parar num erro, mostre o motivo antes de retomar.

`plano_auditar_fiscal` sem `ids_servico` varre todos os planos ativos e grava um CSV; se vier `retomar_a_partir_de`, repita com `a_partir_de`. Com mais de 5 planos a resposta é compacta (ids por regra + `sugestoes`); não peça `detalhar=true` para muitos planos, aponte o CSV. Nunca edite planos de outra base sem pedido do usuário. Alterar a composição muda só as próximas notas/faturas.

## VLAN das interfaces GPON

`interface_ler` (só leitura), `interface_vlan` e `interface_vlan_lote` (escrita) usam a rota interna `rede/interface_conexao/{id}` (não documentada) e exigem `servidor` com uma base. A API de integração e o GraphQL só leem interfaces.

1. `interface_ler` (com `id_equipamento`, se souber) e mostre nome, equipamento, chassi/slot/PON, a VLAN atual e `servicos_na_interface`.
2. `interface_vlan` com `vlan_nova` e `vlan_esperada` (a VLAN atual que o usuário espera; `null` se a interface deve estar sem VLAN) e `simular=true` (padrão); mostre o diff (só `interface_x.vlan` muda).
3. Só com OK explícito, `simular=false`. Se vier `PULADO` (VLAN atual diferente ou já na nova), mostre o motivo; não troque `vlan_esperada` por conta própria. Se vier `DIVERGENTE`, mostre as divergências e o backup; não corrija sozinho.

Em massa: o usuário coloca o CSV (`servidor;id_equipamento;id_interface;olt;interface;vlan_atual;vlan_nova;nome_pon`; `vlan_atual` em branco = esperar sem VLAN) em `HUBSOFT_EXPORT_DIR`. Rode `interface_vlan_lote` com `simular=true`, mostre a contagem por motivo e só depois `simular=false`. O lote para após 3 erros seguidos; se vier `retomar_a_partir_de`, mostre o motivo e repita com `a_partir_de`. Lembre que a VLAN no Hubsoft não reconfigura a OLT. Não abra os CSV de resultado na conversa; informe o caminho.

## Privacidade (LGPD)

- Mostre só os dados pessoais necessários para a pergunta. Em listas, prefira nome, código e status.
- Senhas (ex.: PPPoE) vêm mascaradas (`***`). Não tente obtê-las por outro caminho.
- CPF/CNPJ vêm mascarados (só os 3 últimos dígitos). Não tente reconstruí-los nem pedir o número completo à API por outro caminho.
- Não copie dados de clientes para arquivos, planilhas ou mensagens sem pedido explícito do usuário.
- As exportações CSV só rodam com pedido explícito e já excluem CPF/CNPJ, RG, telefones, e-mails, endereços e senhas. Não abra o CSV para mostrar os dados na conversa; informe o caminho do arquivo.
