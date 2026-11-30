# Cron: lembrete de manutenção preventiva — contratos

Situação: implementado só localmente, branch `security/cron-lembrete-manutencao`. **Não publicado.** O cron segue pausado na VPS.

Este documento descreve dois contratos:

1. o endpoint que o crontab da VPS chama no backend;
2. o payload que a fila envia ao `public-email-dispatch.php`, com o template `manutencao_lembrete`.

---

## 1. Endpoint (backend)

`POST /api/cron/lembrete-manutencao-rotina`

| Item | Valor |
|---|---|
| Autenticação | header `X-Cron-Key` = `CRON_SERVICE_KEY_LEMBRETE_MANUTENCAO` (mínimo de 32 caracteres) |
| Sem JWT | A chave não vale em nenhuma outra rota. As chaves de aprovação, de relatórios e `CRON_QUEUE_KEY` não valem aqui |
| Agendamento (VPS) | diário às 06:00 (America/Sao_Paulo) |
| Corpo (JSON, opcional) | `{ "simular": false, "cursor": "0:0" }` |

Regras do corpo:
- Só os campos `simular` (boolean) e `cursor` são aceitos.
- `cursor` é uma string opaca no formato `"idCondominio:idRotina"`, com inteiros de 0 a 2147483647 e no máximo 21 caracteres. Na primeira chamada, omita o cursor.
- Qualquer outro campo (`force`, `data`, `date`, `id_condominio`, `destinatarios`…) recebe 400.
- A data é sempre a data civil de **hoje em São Paulo**. Não existe forma de escolher a data nem de ignorar a deduplicação.

### Respostas

| Status | Quando |
|---|---|
| 200 | Execução feita (ver o corpo abaixo) |
| 400 | Corpo inválido |
| 401 | Chave ausente ou inválida, ou credencial não configurada no servidor (fail closed) |
| 429 | Chaves inválidas demais do mesmo IP nesta rotina (`Retry-After: 900`) |
| 500 | Falha de infraestrutura (conexão, permissão, schema): `{ message, rotina: "lembrete_manutencao", cursor }`, com o cursor **recebido**. É erro, **não** ausência de lembretes. Repetir a chamada com o mesmo cursor é seguro, porque a deduplicação impede duplicidade |

Corpo de 200 (só contadores, sem dados pessoais):

```json
{
  "rotina": "lembrete_manutencao",
  "simulacao": false,
  "data_local": "2026-12-01",
  "completo": true,
  "proximo_cursor": null,
  "manutencoes_avaliadas": 5,
  "manutencoes_sem_destinatario": 0,
  "manutencoes_destinatarios_excedidos": 0,
  "mensagens_enfileiradas": 8,
  "mensagens_previstas": 0,
  "ignoradas_dedup": 0,
  "falhas": 0
}
```

| Campo | Significado |
|---|---|
| `completo` | `true`: todas as manutenções elegíveis do dia foram tratadas. `false`: chame de novo com `cursor = proximo_cursor` |
| `proximo_cursor` | string quando `completo` é `false`; `null` quando é `true`. É sempre maior que o cursor recebido (progresso garantido) |
| `manutencoes_avaliadas` | manutenções elegíveis tratadas nesta chamada |
| `manutencoes_sem_destinatario` | o condomínio não tem síndico nem subsíndico ativo com e-mail válido |
| `manutencoes_destinatarios_excedidos` | o condomínio tem mais de 50 candidatos a destinatário. **Nada é enviado** para essa manutenção (anomalia, registrada no log). Não há envio parcial |
| `mensagens_enfileiradas` | mensagens inseridas em `tb_mensagens_fila` (só na execução real) |
| `mensagens_previstas` | só na simulação: mensagens que seriam enfileiradas |
| `ignoradas_dedup` | a mensagem já tinha sido enfileirada hoje |
| `falhas` | erro de dados num envio (SQLSTATE 22/23) ou payload inválido. Os demais envios seguem |

### Paginação e limites

- A ordem é determinística, por `(id_condominio, id_rotina_manutencao)`, com paginação por chave (sem OFFSET), em páginas de 50 manutenções.
- Uma chamada termina quando acontece uma destas condições:
  - acabaram as manutenções (`completo: true`);
  - chegou ao orçamento de tempo (`CRON_TEMPO_MAX_MS`, padrão 20 s);
  - chegou a 500 mensagens.
- O cursor só avança sobre manutenções já tratadas, então nenhuma elegível é pulada. Cada chamada conclui ao menos uma manutenção.
- **Os 20 s são um orçamento de processamento, não um timeout rígido.** O tempo só é verificado *entre* manutenções, e nenhuma consulta é interrompida.
  - Não há `statement_timeout` configurado.
  - Depois de estourar o orçamento, ainda podem rodar uma consulta de página, uma de destinatários e até 50 INSERTs.
  - Uma consulta lenta pode, portanto, passar dos 20 s. O limite final é o timeout da função na Vercel: o PHP recebe erro, repete o cursor, e a deduplicação evita duplicidade.
- O PHP deve:
  - repetir a chamada enquanto `completo` for `false`;
  - recusar um `proximo_cursor` repetido ou nulo com `completo: false`;
  - limitar o número de chamadas (sugestão: 200);
  - num **500**, repetir o **mesmo** cursor no máximo 3 vezes, com espera crescente, e então encerrar com erro no log. A deduplicação ignora quem já foi enfileirado e envia só o restante.
- Quando `falhas` for maior que 0: o envio que falhou teve a deduplicação desfeita. Uma nova passada **desde o início** (sem cursor), no mesmo dia, tenta só os que faltaram. Repetir ao fim da execução é opcional.

### Simulação (`"simular": true`)

É só leitura: não faz INSERT, UPDATE ou DELETE, não limpa a retenção e não enfileira nada. Responde `mensagens_previstas` e `ignoradas_dedup`.

### Regras de negócio

- **Elegível:**
  - `tb_manutencao_rotina.ativo = 'S'`;
  - `status_rotina` diferente de `CONCLUIDA` e `CANCELADA`;
  - condomínio com `ativo = true`;
  - `proxima_execucao` (DATE) exatamente 30, 15 ou 3 dias depois de hoje em São Paulo.
- **Fornecedor:** só entra quando é do **mesmo** condomínio (`id` e `id_condominio`). Se não houver fornecedor, ou se ele não tiver condomínio ou for de outro, `fornecedor_nome` vai `null` e o lembrete é enviado assim mesmo.
- **Destinatários:**
  - `tb-usuarios` do **próprio** condomínio, com `tipo_perfil_id` 3 ou 4 e `status` igual a `ativo` ou `Ativo`;
  - e-mail válido, normalizado (trim + minúsculas) e único. Esse é o mesmo critério do lembrete de aprovação.
- É **uma mensagem por (manutenção elegível × e-mail normalizado)**. Duas manutenções do mesmo condomínio geram duas mensagens para o mesmo destinatário.
- A rotina **não altera** nenhuma manutenção: periodicidade, status e próxima execução ficam intactos.
- Não lê CPF, CNPJ, telefone, dados bancários nem Pix.

### Deduplicação e concorrência

- Tabela `tb_cron_envio`, com `rotina = 'lembrete_manutencao'`, `id_condominio`, `destinatario_digest` e `data_local` (hoje em São Paulo).
- O `destinatario_digest` é calculado assim:
  - chave = HMAC-SHA256 do segredo JWT com o namespace `cron-manutencao-dest:v1`;
  - valor = HMAC-SHA256 dessa chave sobre o JSON canônico `["v1", idRotina, idCondominio, "AAAA-MM-DD" (data prevista), marco, emailNormalizado]`;
  - resultado em base64url, com 43 caracteres. O e-mail não é gravado.
- A deduplicação e a fila são inseridas num **único comando** (CTE com `ON CONFLICT DO NOTHING`):
  - em execuções concorrentes, só uma insere;
  - se a fila falhar, a deduplicação é desfeita junto.
- A entrega SMTP **não** é exatamente uma vez: reenvio e indeterminação seguem as regras da fila.
- Retenção: o backend apaga os registros **desta rotina** com mais de 30 dias, em lotes de 500. Isso é seguro porque a tupla (manutenção, data prevista, marco) só é elegível num único dia.
- **Risco ao rotacionar `JWT_SECRET`:** a chave do HMAC deriva dele.
  - Se a rotação acontecer **entre duas execuções do mesmo dia**, os digests mudam e a segunda execução pode enfileirar **de novo** os lembretes daquele dia: no máximo uma duplicata por (manutenção × e-mail).
  - Não há efeito em outros dias, porque cada marco vale num único dia.
  - Mitigação: rotacionar depois que a execução diária terminar (após as 06:00, com `completo: true`) e não repetir o cron manualmente no mesmo dia depois da rotação. O lembrete de aprovação tem o mesmo comportamento.

---

## 2. Payload da fila → template `manutencao_lembrete`

A linha em `tb_mensagens_fila` fica assim:
- `tipo = 'email'`, `modulo = 'cron_lembrete_manutencao'`, `status = 1`;
- `id_usuario_destino` = síndico ou subsíndico;
- `assunto` com até 150 caracteres;
- `mensagem_bruta` = texto da mensagem;
- `payload` (JSONB) = objeto abaixo.

**Revalidação no envio** (`src/helpers/destinatarioCron.js`, só para `cron_lembrete_manutencao` e `cron_aprovacao_pendente`):
- Antes de enviar, o processador confere de novo, com os critérios da seleção, se o destinatário:
  - continua no mesmo condomínio, e o condomínio continua ativo;
  - tem perfil 3 ou 4 e status ativo;
  - tem e-mail válido.
- O e-mail **atual** (normalizado) só é usado se tudo isso se confirmar. Caso contrário, a mensagem não é enviada e vira falha definitiva (status 3, sem reenvio):
  - `DESTINATARIO_NAO_AUTORIZADO`: desativado, perfil perdido, condomínio inativo ou e-mail inválido;
  - `DESTINATARIO_NAO_ENCONTRADO_NO_CONDOMINIO`: mudou de condomínio ou foi excluído.
- Erro de banco na revalidação resulta em `ERRO_PREPARACAO` (status 3), sem envio.
- Os demais módulos da fila não são afetados.

O processador da fila valida o payload (`validarManutencaoLembrete`) e chama o `public-email-dispatch.php` com `template: "manutencao_lembrete"`, `emails: [e-mail atual do usuário]`, `assunto` e `dados` (o payload). Payload inválido vira falha `PAYLOAD_INVALIDO`, sem envio. Respostas HTTP 500/503 do PHP viram **indeterminado** (sem reenvio).

```json
{
  "versao": 1,
  "condominio_nome": "Ed. Alfa",
  "rotina_nome": "Caixa d'água",
  "tipo_nome": "Hidráulica",
  "local": "Cobertura",
  "fornecedor_nome": "Hidro Alfa",
  "data_prevista": "31/12/2026",
  "dias_restantes": 30,
  "titulo": "Manutenção programada se aproxima",
  "mensagem": "A manutenção \"Caixa d'água\" está programada para 31/12/2026. Você tem 30 dias para planejar e acionar Hidro Alfa.",
  "link": "https://emorador.com.br/manutencao/lista"
}
```

| Campo | Tipo | Obrigatório | Regra |
|---|---|---|---|
| `versao` | integer | sim | sempre `1` |
| `condominio_nome` | string | sim | 1 a 200 caracteres |
| `rotina_nome` | string | sim | 1 a 150 caracteres |
| `tipo_nome` | string \| null | sim (pode ser null) | até 100 caracteres |
| `local` | string \| null | sim (pode ser null) | até 150 caracteres |
| `fornecedor_nome` | string \| null | sim (pode ser null) | até 200 caracteres |
| `data_prevista` | string | sim | `DD/MM/AAAA` |
| `dias_restantes` | integer | sim | `30`, `15` ou `3` |
| `titulo` | string | sim | 1 a 100 caracteres |
| `mensagem` | string | sim | 1 a 600 caracteres |
| `link` | string | sim | `https://<host>/manutencao/lista`, sem porta, query ou fragmento. O host é `emorador.com.br` ou o host de `APP_BASE_URL`, quando esta é https e confiável |

Regras gerais:
- Todos os campos são obrigatórios e nenhum campo extra é aceito.
- Os textos não têm caracteres de controle nem `<` `>`: são texto puro, e o PHP **deve escapar tudo** (`htmlspecialchars`).
- **Os limites de texto são em code points**, ou seja, `mb_strlen($s, 'UTF-8')` no PHP, e não em bytes nem em unidades UTF-16. Um emoji conta 1.
- O backend corta sem quebrar caracteres e recusa UTF-8 inválido (surrogate órfão).
- O payload tem no máximo 8 KiB em **bytes UTF-8 do JSON sem escapes**.
  - O pior caso real (todos os campos no máximo com caracteres de 4 bytes) fica abaixo disso.
  - No PHP, meça `strlen()` do corpo recebido ou use `json_encode($dados, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)`.
  - **Não** use o `json_encode` padrão, que expande `\uXXXX` e pode passar de 8 KiB num payload válido.

### Envelope completo

Linha em `tb_mensagens_fila` (criada pelo cron):

```json
{
  "id": 123,
  "id_condominio": 1,
  "id_usuario_criacao": null,
  "id_usuario_destino": 10,
  "tipo": "email",
  "modulo": "cron_lembrete_manutencao",
  "assunto": "🔧 Manutenção \"Caixa d'água\" em 30 dias",
  "mensagem_bruta": "A manutenção \"Caixa d'água\" está programada para 31/12/2026. Você tem 30 dias para planejar e acionar Hidro Alfa.",
  "payload": { "versao": 1, "...": "objeto acima" },
  "status": 1
}
```

Requisição que o processador da fila envia a `EMAIL_DISPATCH_URL` (`public-email-dispatch.php`):
- headers `Authorization: Bearer <PUBLIC_EMAIL_DISPATCH_KEY>`, `X-Public-Email-Key: <mesma chave>` e `X-Idempotency-Key: fila_123`;
- uma única tentativa.

```json
{
  "_ref": "fila_123",
  "template": "manutencao_lembrete",
  "emails": ["sindico@exemplo.com.br"],
  "assunto": "🔧 Manutenção \"Caixa d'água\" em 30 dias",
  "dados": {
    "versao": 1,
    "condominio_nome": "Ed. Alfa",
    "rotina_nome": "Caixa d'água",
    "tipo_nome": "Hidráulica",
    "local": "Cobertura",
    "fornecedor_nome": "Hidro Alfa",
    "data_prevista": "31/12/2026",
    "dias_restantes": 30,
    "titulo": "Manutenção programada se aproxima",
    "mensagem": "A manutenção \"Caixa d'água\" está programada para 31/12/2026. Você tem 30 dias para planejar e acionar Hidro Alfa.",
    "link": "https://emorador.com.br/manutencao/lista"
  }
}
```

Origem de cada parte:
- `emails`: o e-mail **atual** de `id_usuario_destino` no próprio condomínio, lido na hora do envio;
- `template`: vem do mapeamento `modulo → template` em `templatesFila.js`;
- `dados`: é o `payload`, revalidado antes do envio.

O PHP deve responder `{"success": true}` quando aceitar o e-mail.

Textos por marco (iguais ao cron legado). O fornecedor ausente vira "o fornecedor responsável".

| Marco | Assunto | Título |
|---|---|---|
| 30 | `🔧 Manutenção "<rotina>" em 30 dias` | Manutenção programada se aproxima |
| 15 | `🔧 Manutenção "<rotina>" em 15 dias` | Faltam 15 dias para a manutenção |
| 3 | `🔧 Manutenção "<rotina>" em 3 dias - Ação necessária` | Atenção: manutenção em 3 dias |

O template deve exibir os detalhes do legado:

| Rótulo | Campo do payload |
|---|---|
| Condomínio | `condominio_nome` |
| Rotina | `rotina_nome` |
| Tipo | `tipo_nome` (`-` se null) |
| Local | `local` (`-` se null) |
| Fornecedor | `fornecedor_nome` (`-` se null) |
| Data prevista | `data_prevista` |
| Dias restantes | `dias_restantes` |

O botão do e-mail aponta para `link`.

---

## 3. Implantação (nada disto foi executado)

1. Migration `20261130000001` (`tb_cron_envio` + `payload`): já é pré-requisito da aprovação pendente. Nenhuma migration nova.
2. Privilégios do role da aplicação (**confirmados no Neon em 30/11/2026**, por consulta somente leitura; nenhum GRANT necessário; `tb_fin_fornecedor.nome` é VARCHAR(150)):
   - SELECT em `tb_manutencao_rotina`, `tb_manutencao_tipo_rotina`, `tb_fin_fornecedor`, `tb-condominios` e `tb-usuarios`;
   - SELECT e INSERT em `tb_mensagens_fila`, mais USAGE na sequência do id;
   - SELECT, INSERT e DELETE em `tb_cron_envio`.
   - Nenhum UPDATE é necessário.
3. Env na Vercel: `CRON_SERVICE_KEY_LEMBRETE_MANUTENCAO`, com 32 ou mais caracteres e valor exclusivo.
4. No frontend:
   - template `manutencao_lembrete` no `public-email-dispatch.php`;
   - worker do cron que só faz o POST com paginação.
5. Homologar, publicar e só então reativar o crontab.
