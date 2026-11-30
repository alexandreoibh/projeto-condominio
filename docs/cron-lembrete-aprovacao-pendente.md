# Cron: lembrete de aprovação pendente — contratos

Situação: implementado só localmente, branch `feat/cron-aprovacao-pendente`. **Não publicado.** O cron segue pausado na VPS.

Este documento descreve dois contratos:

1. o endpoint que o crontab da VPS chama no backend;
2. o payload que o backend envia ao `public-email-dispatch.php`, com o template de aprovação pendente.

---

## 1. Endpoint (backend)

`POST /api/cron/lembrete-aprovacao-pendente`

| Item | Valor |
|---|---|
| Autenticação | header `X-Cron-Key` = `CRON_SERVICE_KEY_LEMBRETE_APROVACAO` (mínimo de 32 caracteres) |
| Sem JWT | A chave não vale em nenhuma outra rota, e `CRON_QUEUE_KEY` não vale aqui |
| Agendamento (VPS) | diário às 19:00 (America/Sao_Paulo) |
| Corpo (JSON, opcional) | `{ "simular": false, "cursor": 0 }` |

Regras do corpo:
- Só os campos `simular` (boolean) e `cursor` (inteiro ≥ 0) são aceitos.
- Qualquer outro campo, como `force`, recebe 400.
- **Não existe forma de ignorar a deduplicação.**

### Respostas

| Status | Quando |
|---|---|
| 200 | Execução feita (ver corpo) |
| 400 | Corpo inválido |
| 401 | Chave ausente ou inválida, ou credencial não configurada no servidor (fail closed) |
| 429 | Chaves inválidas demais do mesmo IP nesta rotina (`Retry-After: 900`) |
| 500 | Falha ao consultar os condomínios (`{ message, rotina, cursor }`): é erro, **não** ausência de pendências |

Corpo de 200 (sem dados pessoais):

```json
{
  "rotina": "lembrete_aprovacao",
  "simulacao": false,
  "completo": true,
  "proximo_cursor": null,
  "condominios_avaliados": 12,
  "condominios_com_pendencia": 3,
  "condominios_sem_pendencia": 9,
  "mensagens_enfileiradas": 5,
  "mensagens_previstas": 0,
  "ignoradas_dedup": 1,
  "sem_destinatario": 0,
  "falhas": 0
}
```

- **`completo: false`**: o orçamento de tempo acabou (`CRON_TEMPO_MAX_MS`, padrão de 20 s). O cron deve chamar de novo com `{ "cursor": <proximo_cursor> }` até receber `completo: true`. Repetir é seguro por causa da deduplicação. Nenhum condomínio é pulado em silêncio.
  - **Progresso garantido:** cada chamada conclui pelo menos um condomínio antes de respeitar o orçamento. Com `completo: false`, `proximo_cursor` é sempre **maior** que o cursor enviado, então não há cursor repetido nem laço infinito.
  - O tempo pode passar do orçamento em no máximo um lote de consultas mais um condomínio.
- **`simular: true`**: só faz leitura. Não grava na fila, na deduplicação nem na retenção, e informa `mensagens_previstas`.
- **`falhas`**: soma condomínios cujo lote não pôde ser consultado e destinatários que não puderam ser enfileirados.

### Regras de negócio

- **Condomínios:** todos os com `ativo = true`, em lotes de 50 por id, sem truncamento.
- **Pendências:** todas as reservas de `tb_espaco_agenda` do condomínio, inclusive eventos passados, com `status` **1 (Em andamento) ou 2 (Em Reserva)**, como no cron original.
  - `tb_status_tratamento` confirmado no Neon em 30/11/2026: 1 Em andamento, 2 Em Reserva, 3 Reservado, 4 Reprovado, 5 Cancelado.
- **Datas** (tipos confirmados no Neon; sessão em GMT):
  - `created_at` (`timestamptz`) é convertido para America/Sao_Paulo, então a data da solicitação é a de São Paulo;
  - `data_agendamento` (`timestamp` sem fuso) usa `::date`, que só trunca a data gravada: a data civil do evento é preservada, sem conversão de fuso.
  - Teste com PostgreSQL real: o resultado é igual com a sessão em GMT e em America/Sao_Paulo.
- **Destinatários:** usuários do próprio condomínio com `tipo_perfil_id` 3 ou 4, `status` `ativo`/`Ativo` e e-mail válido.
  - E-mails duplicados, depois de normalizados, são removidos.
- **Envio:** um conteúdo consolidado por condomínio e uma mensagem por destinatário em `tb_mensagens_fila`, com `tipo = 'email'`, `modulo = 'cron_aprovacao_pendente'`, `assunto` e `payload`.
- **Quando não envia:** condomínio sem pendências ou sem destinatário válido não recebe nada.
- **Deduplicação:** `tb_cron_envio`, chave (rotina, condomínio, HMAC do e-mail, data local de São Paulo), gravada no mesmo comando que insere na fila. Consequências:
  - novas pendências no mesmo dia não geram reenvio ao mesmo destinatário;
  - se a inclusão na fila falhar, a deduplicação é desfeita junto.
- **Entrega:** fica com a fila existente (status 2, 3, 4 e 5). Não há garantia de entrega exatamente uma vez.

---

## 2. Payload para `public-email-dispatch.php` (frontend)

O backend continua usando a mesma URL e a mesma autenticação de hoje (`Authorization: Bearer` + `X-Public-Email-Key`). Envia `X-Idempotency-Key: fila_<id>`, e o PHP deve respeitá-lo, se possível. Requisição:

```json
{
  "_ref": "fila_123",
  "template": "aprovacao_pendente",
  "emails": ["sindico@exemplo.com"],
  "assunto": "⏳ 2 pedido(s) de reserva aguardando aprovação - Ed. Exemplo",
  "dados": {
    "versao": 1,
    "condominio_nome": "Ed. Exemplo",
    "total_pendentes": 2,
    "pedidos_omitidos": 0,
    "link": "https://emorador.com.br/aprovacao",
    "pedidos": [
      {
        "unidade_rotulo": "Bloco",
        "bloco": "A",
        "apartamento": "101",
        "morador_nome": "Maria Souza",
        "espaco_nome": "Salão de Festas",
        "taxa_reserva": "R$ 150,00",
        "custo_limpeza": "R$ 50,00",
        "data_solicitacao": "28/11/2026",
        "data_evento": "05/12/2026"
      }
    ]
  }
}
```

> O nome do template, **`aprovacao_pendente`**, é provisório: o frontend vai reaproveitar o template de aprovação pendente que já existe. Se o nome real for outro, só a constante em `src/helpers/templatesFila.js` muda.

### Campos de `dados`

O backend recusa qualquer campo a mais ou a menos.

| Campo | Tipo | Regra |
|---|---|---|
| `versao` | inteiro | sempre `1` |
| `condominio_nome` | string | 1–200 caracteres |
| `total_pendentes` | inteiro | ≥ 1 |
| `pedidos_omitidos` | inteiro | ≥ 0; `pedidos.length + pedidos_omitidos = total_pendentes` |
| `link` | string | exatamente `https://<host>/aprovacao`: host `emorador.com.br` ou o de `APP_BASE_URL` (https, sem porta e sem usuário/senha); sem porta, query, fragmento, credenciais ou barra final |
| `pedidos` | array | 1–300 itens, os mais antigos primeiro. O backend mantém o **maior prefixo** que faz `dados` caber em 128 KiB (bytes UTF-8 de `JSON.stringify`); o restante entra em `pedidos_omitidos` (ex.: 300 pedidos com nomes de 150 caracteres → 237 exibidos e 63 omitidos) |

| Campo do pedido | Tipo | Regra |
|---|---|---|
| `unidade_rotulo` | string | `tb-condominios.escrita_bloco` (ex.: "Bloco", "Torre"); padrão "Bloco" |
| `bloco` | string \| null | até 40 caracteres |
| `apartamento` | string \| null | até 40 caracteres |
| `morador_nome` | string | nome do **morador** (`tb-usuarios`), até 150 caracteres |
| `espaco_nome` | string | nome do **espaço** (`tb_espaco.nome`), até 150 caracteres |
| `taxa_reserva` | string \| null | BRL (`R$ 1.234,56`); `null` quando zero ou ausente |
| `custo_limpeza` | string \| null | BRL; `null` quando zero ou ausente |
| `data_solicitacao` | string \| null | `dd/mm/aaaa`, em America/Sao_Paulo |
| `data_evento` | string | `dd/mm/aaaa`, data civil do evento |

Garantias do backend para todas as strings:
- texto puro, sem `<`, `>` e sem caracteres de controle;
- **nunca** contêm HTML;
- payload com até 128 KB.

### Obrigações do PHP no template

- **Escapar** todos os valores com `htmlspecialchars(..., ENT_QUOTES, 'UTF-8')`, inclusive o assunto no cabeçalho.
- **Assunto:** usar o campo `assunto`, que já vem pronto.
- **Título:** "Pedidos de reserva aguardando sua aprovação".
- **Mensagem:** "Existem N pedido(s) de reserva de espaço comum ainda aguardando análise no seu condomínio. Confira a lista abaixo e acesse o sistema para aprovar ou recusar cada solicitação." (N = `total_pendentes`).
- **Tabela** "Pedidos pendentes (N)":
  - **Apartamento:** `unidade_rotulo` + `bloco`, apartamento e `morador_nome`;
  - **Sala / Taxa:** `espaco_nome`, `taxa_reserva` em verde e `custo_limpeza` em vermelho, cada um só quando não for `null`;
  - **Datas:** `data_solicitacao` e `data_evento`.
- **Omitidos:** se `pedidos_omitidos > 0`, exibir "e mais X pedido(s) — veja no sistema".
- **Botão** "Ver pedidos de aprovação", apontando para `link`.
- **Identidade visual:** manter a faixa roxa `#5f27cd`, a assinatura e o rodapé.
- **Remetente e Reply-To:** manter o comportamento atual do dispatcher. **Não** adicionar BCC ou destinatário oculto (`APP_MAIL_BCC`) sem autorização explícita.
- **Template desconhecido ou dados inválidos:** responder `success: false` com HTTP 4xx. A fila marca falha (status 3) e não reenvia.

### Classificação da resposta do PHP (template `aprovacao_pendente`)

| Resposta | Status na fila | Reenvio |
|---|---|---|
| 2xx com `{"success": true}` | 2: aceito (não é confirmação de entrega) | não |
| 2xx sem `success: true`; 4xx; 5xx exceto 500/502/503/504 | 3: falha definitiva, nada enviado | não |
| **500, 503**, 502, 504, timeout, erro de rede, 2xx com corpo ilegível | 5: indeterminado, pode ter sido enviado (revisão manual) | não |

O tratamento de 500 e 503 como indeterminado vale **só** para este template (`httpIndeterminado` em `src/helpers/templatesFila.js`). `mensagem_morador`, WhatsApp e Telegram continuam tratando só 502/504 como indeterminado.

Para o PHP:
- erro **antes** de chamar o provedor, por dados inválidos → **4xx** (falha definitiva);
- provedor aceitou → **sempre 2xx `success:true`**, mesmo que algo depois falhe;
- 500/503 nunca são tratados como "nada enviado" neste template.

---

## 3. Antes de publicar

1. ~~Status reais da agenda~~: confirmados no Neon em 30/11/2026 (seleção = 1 e 2).
2. ~~Tipos das datas~~: confirmados (`created_at` `timestamptz`; `data_agendamento` `timestamp` sem fuso).
3. Template PHP pronto e homologado nos dois projetos, **preservando integralmente o layout atual** do e-mail de aprovação pendente.
4. Migration `20261130000001-cron-envio-e-payload-fila`, com autorização, aplicada **antes** do deploy do backend.
5. Variável `CRON_SERVICE_KEY_LEMBRETE_APROVACAO` na Vercel e na VPS, com autorização.
6. Reativar o cron na VPS chamando o endpoint e repetindo enquanto `completo` for `false`.
