# Cron: relatórios automáticos — contrato backend ↔ worker PHP

Situação: implementado só localmente, branch `feat/cron-relatorios-automaticos`. **Não publicado.** O cron segue pausado na VPS.

Divisão de responsabilidades:
- **Backend:** decide tudo: elegibilidade, competência, período, destinatários, dados, deduplicação, concorrência e histórico.
- **Worker PHP:** pede **um trabalho por vez**, gera PDF e CSV com o layout atual, envia ao destinatário do trabalho e confirma o resultado.
- **O PHP nunca informa:** condomínio, destinatário, período, filtros ou conteúdo do relatório.

## Autenticação
- **Endpoints:** os dois são `POST` com `Content-Type: application/json` e header `X-Cron-Key: <CRON_SERVICE_KEY_RELATORIOS>`.
- **Chave:** exclusiva desta rotina, com pelo menos 32 caracteres e comparação em tempo constante. Sem ela, a resposta é 401 (fail closed).
- **Rate limit:** chaves inválidas contam no escopo `relatorios`; acima de 20 em 15 minutos, a resposta é 429 com `Retry-After: 900`.
- `CRON_QUEUE_KEY`, `CRON_SECRET` e chaves de outras rotinas **não** valem aqui.

## 1. `POST /api/cron/relatorios-automaticos`
- **Corpo:** opcional, `{ "simular": false }`. Só o campo `simular` (boolean) é aceito; qualquer outro → 400.
- **Execução real:**
  1. expira reservas vencidas;
  2. materializa as ocorrências elegíveis nesta hora;
  3. reserva **um** trabalho e o devolve.
- **Para o worker:** repetir até `trabalho` vir `null`.

Resposta com trabalho (200):
```json
{
  "rotina": "relatorios",
  "simulacao": false,
  "agora_local": "2026-12-04T17:40:05",
  "competencia": "2026-12-01",
  "materializadas": 2,
  "expirados": 0,
  "pendentes": 2,
  "trabalho": {
    "id": 128,
    "token": "q3Zt…43 caracteres base64url…",
    "expira_em": "2026-12-04T20:55:05.123Z",
    "relatorio": "consumo",
    "rotulo": "Consumo",
    "competencia": "2026-12-01",
    "periodo_inicio": "2026-12-01",
    "periodo_fim": "2026-12-31",
    "assunto": "📊 Relatorio automatico - Consumo (12/2026)",
    "condominio": { "id": 3, "nome": "Ed. Exemplo" },
    "destinatario": { "nome": "Ana", "email": "ana@exemplo.com" },
    "executado_em": "2026-12-04T17:40:05",
    "total_registros": 18,
    "registros": [ { "id": 77, "nome_usuario": "Maria", "torre": "A", "apartamento": "101", "...": "..." } ]
  }
}
```

Sem trabalho:
```json
{ "rotina": "relatorios", "simulacao": false, "agora_local": "…", "competencia": "2026-12-01", "materializadas": 0, "expirados": 0, "pendentes": 0, "trabalho": null }
```

### Campos de `registros`
Os nomes são os mesmos que o cron legado recebia, para reaproveitar `apply_module_columns()` e o layout PDF/CSV atuais. Ordem e filtros são iguais aos do legado.

| relatorio | campos |
|---|---|
| `consumo` | `id, nome_usuario, torre, apartamento, email_condominio, nome_condominio, cnpj_condominio, nome_tipo_consumo, created_at, leitura_anterior, leitura_atual, competencia, valor_unitario, valor_total` |
| `reserva` | `id, nome, bloco, apartamento, espaco_nome, taxa_reserva, custo_limpeza, usuario_cadastro_nome_completo, created_at, data_agendamento, descricao_status, observacoes, periodo_manha, periodo_tarde, periodo_noite, nome_condominio` |

- **Reserva:** já vem filtrada pelo backend, só com as concluídas (`descricao_status = "Concluido"`). O PHP **não** deve refiltrar nem rederivar o status.
- **Valores:** numéricos chegam como string decimal (`"150.00"`) e datas em ISO 8601, como antes.
- **Limites:** até 500 registros e 2 MiB de JSON (UTF-8) por trabalho. Acima disso, nada é enviado (veja os estados). O teto de 500 vem da homologação: o Dompdf do worker (memory_limit 512M) morre com cerca de 1.000 linhas, e 500 usam ~256 MB e ~13 s de PDF. `CRON_RELATORIOS_MAX_REGISTROS` só reduz esse teto.

### Simulação (`"simular": true`)
É só leitura: não reserva, não grava histórico, não expira, não limpa. Não devolve token nem e-mails.
```json
{
  "rotina": "relatorios", "simulacao": true, "agora_local": "2026-12-04T17:40:05", "competencia": "2026-12-01",
  "competencia_permitida": true, "pendentes": 0,
  "elegiveis": [
    { "id_rel_config": 1, "id_condominio": 3, "relatorio": "consumo", "competencia": "2026-12-01",
      "periodo_inicio": "2026-12-01", "periodo_fim": "2026-12-31",
      "destinatarios_validos": 2, "destinatarios_inativos": 0, "destinatarios_divergentes": 0,
      "destinatarios_invalidos": 0, "destinatarios_duplicados": 0,
      "total_registros": 18, "ja_processada": false, "situacao": "aberta" }
  ]
}
```

## 2. `POST /api/cron/relatorios-automaticos/resultado`
```json
{ "id_trabalho": 128, "token": "<token do trabalho>", "status": "sucesso" }
{ "id_trabalho": 128, "token": "<token do trabalho>", "status": "falha", "codigo": "SMTP_REJEITADO" }
```
- **`status`:**
  - `sucesso`: o provedor aceitou;
  - `falha`: nada foi enviado;
  - `indeterminado`: pode ter sido enviado, por exemplo depois de um timeout do SMTP.
- **`codigo`:** opcional, `^[A-Z0-9_]{1,60}$`. Não aceita texto livre, e-mail nem campos extras.

| HTTP | Corpo | Quando |
|---|---|---|
| 200 | `{ "id_trabalho": 128, "status": "sucesso", "idempotente": false }` | Gravado |
| 200 | `{ …, "idempotente": true }` | Repetição idêntica (mesmo status e código) |
| 400 | `{ "codigo": "parametros_invalidos" }` | Corpo inválido |
| 401 / 429 | — | Chave |
| 403 | `{ "codigo": "token_invalido" }` | Token não é o deste trabalho |
| 404 | `{ "codigo": "trabalho_inexistente" }` | Trabalho inexistente |
| 409 | `{ "codigo": "resultado_conflitante" }` | Já finalizado com outro status |
| 409 | `{ "codigo": "reserva_expirada" }` | Prazo vencido: o trabalho ficou `indeterminado` |
| 500 | `{ "codigo": "erro_interno" }` | Nada foi alterado (transação desfeita); repita a mesma confirmação |

**Worker:** confirmar logo depois do envio. Em erro de rede ao confirmar, repetir **a mesma** confirmação, que é idempotente. **Nunca reenviar o e-mail.**

## Regras de calendário e competência
- **Fuso:** America/Sao_Paulo.
- **Elegível:** quando `dia_envio == dia atual` **e** `hora(horario_envio) == hora atual`. A tolerância é a hora inteira, e o cron roda no minuto 40.
  - Exemplo: `17:05`, `17:00` e `17:55` são todos atendidos às 17:40.
- **Dia inexistente:** `dia_envio` 29, 30 ou 31 num mês que não tem esse dia **não dispara**, como no legado.
- **Execução atrasada:** se o cron não rodar naquela hora, não há recuperação automática nem reenvio retroativo.
- **Competência:** é o 1º dia do mês do agendamento, a chave mensal de idempotência. Só competências ≥ `CRON_RELATORIOS_COMPETENCIA_INICIAL` são processadas (padrão `2026-12`; formato `YYYY-MM`).
- **Período dos dados:**
  - consumo: **mês corrente** (registros **cadastrados** no mês, como no legado);
  - reserva: **mês anterior** fechado (pela data do evento), também na virada de ano. Exemplo: agendamento em 01/2027 cobre dezembro de 2026.
- **Ignorados:** configurações e destinatários inativos e condomínios inativos.

## Estados
| Ocorrência (config + competência) | Significado | Histórico legado (`tb_sgw_rel_envio_log`) |
|---|---|---|
| `aberta` | Trabalhos por destinatário em andamento | — |
| `concluida` | Todos os trabalhos finalizados | `sucesso` se todos tiveram sucesso; senão `falha` com as contagens |
| `sem_dados` | Nada no período | `falha` — "Nao ha dados…" / "Nao ha reservas concluidas…" (igual ao legado) |
| `excede_limite` | Mais de 500 registros ou 2 MiB | `falha` — "…excede o limite…; nao enviado." |
| `sem_destinatario` | Nenhum destinatário válido | `falha` — "Nenhum e-mail destinatario valido no agendamento." |
| `nao_suportado` | Relatório fora de consumo/reserva | `falha` — "Relatorio nao suportado para execucao automatica." |

| Trabalho (destinatário) | Significado |
|---|---|
| `pendente` | Aguardando worker |
| `reservado` | Entregue a um worker (prazo `CRON_RELATORIOS_PRAZO_MIN`, padrão 15 min) |
| `sucesso` / `falha` / `indeterminado` | Confirmado pelo worker |
| `indeterminado` + `RESERVA_EXPIRADA` | Prazo vencido sem confirmação, **sem reenvio** |
| `falha` + `NAO_PROCESSADO_NO_PRAZO` | Não foi reservado em até 6 h |
| `falha` + `DESTINATARIO_INVALIDO` / `CONDOMINIO_INATIVO` / `SEM_DADOS` / `EXCEDE_LIMITE` | Detectado na reserva |
| `falha` + `ERRO_DADOS_RELATORIO` | Erro nos dados ao montar o pacote (SQLSTATE 22/23); nada enviado |

- O histórico legado é gravado **uma vez por ocorrência**, na mesma transação da conclusão.
- `data_envio` usa a hora local de São Paulo, como o legado.
- O histórico existente nunca é alterado.

### Isolamento de erro por configuração
- Um erro de **dados** (SQLSTATE classe 22 ou 23) atinge só a configuração ou o trabalho em que ocorreu:
  - na avaliação, a configuração é ignorada nesta chamada (nada é materializado) e as demais seguem; a próxima chamada da mesma hora tenta de novo;
  - na montagem do pacote, o trabalho vira `falha` + `ERRO_DADOS_RELATORIO` e o próximo é reservado.
- Qualquer outro erro (conexão, permissão, schema, recursos, código) continua devolvendo 500 para a chamada inteira.

## Idempotência e concorrência
- **Unicidade:**
  - `UNIQUE (id_condominio, id_rel_config, competencia)` na ocorrência;
  - `UNIQUE (id_ocorrencia, destinatario_digest)` no trabalho, com o digest HMAC do e-mail normalizado (o e-mail não é gravado).
- **Reserva:** `UPDATE … FOR UPDATE SKIP LOCKED`. Dois workers nunca recebem o mesmo trabalho.
- **Token:** 32 bytes aleatórios; só o SHA-256 é gravado. Uma execução não confirma o trabalho de outra.
- **Entrega exatamente uma vez não é garantida:** o e-mail sai fora da transação. Uma reserva vencida vira `indeterminado` e não é reenviada.
- **Retenção:** ocorrências com mais de 12 meses são apagadas em lotes de 500, com os trabalhos em cascata. O histórico legado não é tocado.

## Pendências do frontend (worker PHP)
1. Reescrever `enviar_relatorios_automaticos.php` como worker:
   - em laço, `POST /relatorios-automaticos` até `trabalho: null`;
   - gerar PDF e CSV a partir de `registros` com `apply_module_columns()` e os geradores atuais;
   - enviar **só** para `trabalho.destinatario.email`, com `trabalho.assunto`;
   - confirmar com `/resultado`.
   - Remover: `invite_token`, o estado JSON local, o `--force`, as chamadas às rotas administrativas e o POST de `envio-log` (o backend grava o histórico).
2. Envio individual: o legado mandava um único e-mail para todos os destinatários; agora cada destinatário recebe o seu.
3. Remetente e Reply-To atuais. Não adicionar BCC sem autorização.
4. Timeout do SMTP depois do `DATA` → `indeterminado`. Erro antes do envio → `falha`.
5. O worker deve terminar dentro do prazo de reserva (15 min por trabalho).
