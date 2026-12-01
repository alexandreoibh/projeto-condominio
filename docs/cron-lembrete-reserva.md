# Cron: lembrete de reserva — contratos

Situação: implementado só localmente, na branch `security/cron-lembrete-reserva`. **Não publicado.** O cron segue pausado na VPS.

Este cron substitui duas rotinas:
- o node-cron `src/task/lembreteReserva.js` (07:00, dia seguinte, envio direto), que foi **removido** junto com o `require` em `server.js`;
- o fluxo antigo do PHP `enviar_lembrete_reserva_amanha.php`, que buscava a agenda com JWT e mandava um único e-mail com cópia.

A VPS passa a ser a única origem do agendamento.

---

## 1. Endpoint (backend)

`POST /api/cron/lembrete-reserva`

| Item | Valor |
|---|---|
| Autenticação | header `X-Cron-Key` = `CRON_SERVICE_KEY_LEMBRETE_RESERVA` (32 caracteres ou mais) |
| Isolamento | Sem JWT. A chave não vale em nenhuma outra rota, inclusive `/api/condominio/espacos/agenda` e `/usuarios/por-perfis`, e nenhuma outra chave vale aqui |
| Agendamento (VPS) | diário às 11:30 (America/Sao_Paulo) |
| Corpo (JSON, opcional) | `{ "simular": false, "cursor": "0:0" }` |

Regras do corpo:
- `cursor` é uma string opaca `"idCondominio:idReserva"`, com inteiros de 0 a 2147483647 e no máximo 21 caracteres. Na primeira chamada, omita.
- Qualquer outro campo (`force`, `date`, `data`, `id_condominio`, `destinatario`, `emails`…) recebe 400.
- A data é sempre a de hoje em São Paulo. Não existe recuperação de dias anteriores.

### Respostas

| Status | Corpo |
|---|---|
| 200 | contadores (abaixo) |
| 400 | `{ message }`: corpo inválido |
| 401 | `{ message }`: chave ausente ou inválida, ou credencial não configurada (fail closed) |
| 429 | `{ message }` + `Retry-After: 900`: chaves inválidas demais do mesmo IP nesta rotina |
| 500 | `{ message, rotina: "lembrete_reserva", cursor }`: erro de infraestrutura, com o cursor **recebido** |

Num 500, o PHP repete o **mesmo** cursor no máximo 3 vezes, com espera crescente. A deduplicação evita duplicidade.

```json
{
  "rotina": "lembrete_reserva",
  "simulacao": false,
  "data_local": "2026-12-01",
  "data_reserva_alvo": "2026-12-04",
  "completo": true,
  "proximo_cursor": null,
  "reservas_avaliadas": 6,
  "reservas_sem_morador_email": 2,
  "reservas_sindicos_excedidos": 0,
  "mensagens_enfileiradas": 11,
  "mensagens_previstas": 0,
  "ignoradas_dedup": 0,
  "falhas": 0
}
```

| Campo | Significado |
|---|---|
| `completo` / `proximo_cursor` | Com `completo: false`, chame de novo com `cursor = proximo_cursor`, que sempre é maior que o recebido. O PHP deve recusar cursor repetido ou nulo e limitar a cerca de 200 chamadas |
| `reservas_avaliadas` | reservas elegíveis tratadas nesta chamada |
| `reservas_sem_morador_email` | o morador responsável não tem e-mail válido. A reserva é ignorada por inteiro, como no legado |
| `reservas_sindicos_excedidos` | o condomínio tem mais de 50 candidatos a síndico. Só o morador recebe (anomalia, registrada no log) |
| `mensagens_enfileiradas` / `mensagens_previstas` | execução real / simulação |
| `ignoradas_dedup` | a mensagem já tinha sido enfileirada hoje |
| `falhas` | erro de dados num envio (SQLSTATE 22/23). Os demais seguem. Uma nova passada no mesmo dia tenta só o que faltou |

- **Simulação:** só leitura. Não faz INSERT, UPDATE ou DELETE nem retenção.
- **Limites por chamada:** páginas de 50 reservas, até 500 mensagens e orçamento de 20 s. `CRON_TEMPO_MAX_MS` só reduz: o valor é limitado a 1000–20000 ms, e sem env, com 0 ou com valor inválido vale 20000.
  - O orçamento é verificado **entre reservas**: uma reserva nunca é dividida entre chamadas.
  - Não é um timeout rígido de banco. O limite final é o timeout da função na Vercel.

### Regras de negócio
- **Data alvo** = hoje em SP + 3 dias corridos, por aritmética de data civil (viradas de mês e ano e ano bissexto cobertas).
  - `data_agendamento` é `timestamp` sem fuso.
  - Entram as reservas com `data_agendamento` em `[alvo 00:00, alvo + 1 dia)`.
- **Status** (`tb_status_tratamento`):
  - entram **1 Em andamento**, **2 Em Reserva** (aguardando aprovação) e **3 Reservado** (confirmada), como nos crons legados;
  - 4 Reprovado, 5 Cancelado e qualquer outro valor ficam de fora.
- **Isolamento:**
  - condomínio ativo;
  - espaço com `id_condominio` igual ao da reserva;
  - morador (`id_usuario`) do mesmo condomínio e ativo.
- **Destinatários:**
  - o morador responsável;
  - os síndicos e subsíndicos (perfis 3/4) ativos do mesmo condomínio.
  - O e-mail é validado, normalizado (trim + minúsculas) e único. Se o morador também for síndico, recebe uma vez, como morador.
  - **Uma mensagem por e-mail**, sem CC nem BCC. Não existe síndico vindo de fallback do payload.
- **Não são lidos:** CPF, telefone, observações (`observacoes`, decisão de minimização) e dados financeiros.

### Deduplicação
- `tb_cron_envio` com `rotina = 'lembrete_reserva'` e `data_local` = hoje em SP.
- `destinatario_digest` = HMAC-SHA256, com chave derivada de `JWT_SECRET` e namespace `cron-reserva-dest:v1`, sobre `["v1", idReserva, idCondominio, "AAAA-MM-DD" (data da reserva), 3, emailNormalizado]`. Resultado em base64url com 43 caracteres. O e-mail não é gravado.
- A deduplicação e a fila são inseridas num **único comando** (CTE): em concorrência, só uma execução insere; se a fila falhar, a deduplicação é desfeita.
- Retenção: 30 dias, **só desta rotina**.
- Rotacionar `JWT_SECRET` entre duas execuções do mesmo dia pode gerar no máximo uma duplicata por destinatário naquele dia. Rotacione depois da execução diária.

### Revalidação antes do envio (processador da fila)
Só para `modulo = 'cron_lembrete_reserva'`. Os demais módulos não mudam.

1. Payload inválido → `PAYLOAD_INVALIDO`. Se a data da reserva no payload for igual ou anterior a hoje em São Paulo → `RESERVA_LEMBRETE_EXPIRADO`, antes de qualquer consulta.
2. A reserva é relida com os mesmos critérios da seleção, menos a data relativa a hoje: status 1/2/3, condomínio ativo, espaço e morador do mesmo condomínio, morador ativo e com e-mail válido. Se não passar → `RESERVA_NAO_ELEGIVEL` (cancelada, reprovada, excluída, condomínio inativo, morador inativo ou sem e-mail).
3. Papel `morador`: `id_usuario_destino` precisa ser o responsável atual. Papel `sindico`: perfil 3/4, ativo e do mesmo condomínio. Se não → `DESTINATARIO_NAO_AUTORIZADO`.
4. O payload é remontado com os dados atuais e comparado com o enfileirado. Qualquer diferença (data/reagendamento, período, espaço, situação, nomes) → `RESERVA_ALTERADA`. Nada desatualizado é enviado.
5. Se tudo confere, o envio usa o e-mail **atual** normalizado. Erro de banco → `ERRO_PREPARACAO`.

Todas as falhas acima são definitivas (status 3, sem reenvio). Quem mudou de condomínio ou foi excluído cai antes, em `DESTINATARIO_NAO_ENCONTRADO_NO_CONDOMINIO`.

**Bloco interno `_controle` (só backend).**
- A fila guarda os 14 campos externos e mais `"_controle": { "versao": 1, "id_espaco": <int>, "id_usuario": <int> }`, com os ids da reserva no enfileiramento.
- Na revalidação, logo depois de reler a reserva e antes de verificar o destinatário, os ids são comparados com os atuais. Espaço ou morador responsável diferente → `RESERVA_ALTERADA`, mesmo com nomes e unidade idênticos (também na mensagem do síndico).
- Bloco ausente ou inválido → `PAYLOAD_INVALIDO` (fail closed). Inválido inclui: chaves diferentes das três, `versao` ≠ 1, ids que não sejam inteiros de 1 a 2147483647.
- Tamanhos validados em separado:
  - armazenado: até 8 KiB + 512 bytes;
  - externo: até 8 KiB, pelo `validarReservaLembrete`.
- O bloco é **removido** antes de montar o envelope: o PHP recebe só os 14 campos do contrato da seção 2. Os ids não aparecem nos logs nem na resposta do endpoint.

---

## 2. Template `reserva_lembrete_cron` (payload da fila)

Linha em `tb_mensagens_fila`:
- `tipo = 'email'`, `modulo = 'cron_lembrete_reserva'`, `status = 1`;
- `id_usuario_destino`;
- `assunto` com até 150 caracteres;
- `mensagem_bruta` = `mensagem`;
- `payload` = objeto abaixo.

Requisição ao `public-email-dispatch.php`: `{ "_ref": "fila_<id>", "template": "reserva_lembrete_cron", "emails": ["<1 e-mail>"], "assunto": "...", "dados": { ... } }`. Ela leva os headers `Authorization`/`X-Public-Email-Key` e `X-Idempotency-Key: fila_<id>`.

Respostas do PHP:
- `{"success": true}` quando aceito;
- 422 vira falha definitiva;
- 500, 502 e 503 viram indeterminado, sem reenvio.

O template legado `reserva_lembrete` **não muda**.

```json
{
  "versao": 1,
  "papel": "morador",
  "situacao": "confirmada",
  "condominio_nome": "Ed. Alfa",
  "espaco_nome": "Salão de Festas",
  "data_reserva": "04/12/2026",
  "periodo": "Manhã, Noite",
  "morador_nome": "Maria Souza",
  "unidade": "Torre A Apto 101",
  "codigo_reserva": 77,
  "dias_restantes": 3,
  "titulo": "Sua reserva está próxima, dia 04/12/2026!",
  "mensagem": "Olá, Maria Souza! Passando para lembrar que sua reserva de Salão de Festas está marcada para 04/12/2026 (Manhã, Noite). Confira os detalhes e respeite as regras do espaço.",
  "link": "https://emorador.com.br/agenda/calendar-events"
}
```

| Campo | Tipo | Regra |
|---|---|---|
| `versao` | int | `1` |
| `papel` | string | `morador` \| `sindico` |
| `situacao` | string | `confirmada` (status 3) \| `aguardando_aprovacao` (1/2) |
| `condominio_nome` | string | 1 a 200 |
| `espaco_nome` | string | 1 a 150 |
| `data_reserva` | string | `DD/MM/AAAA` |
| `periodo` | string | 1 a 40. `Dia inteiro` quando `modo_sala = dia_inteiro`, os 3 períodos ou nenhum; senão a combinação de `Manhã`, `Tarde` e `Noite` |
| `morador_nome` | string | 1 a 150 |
| `unidade` | string \| null | até 60 (ex.: `Torre A Apto 101`) |
| `codigo_reserva` | int | 1 a 2147483647 |
| `dias_restantes` | int | `3` |
| `titulo` | string | 1 a 120 |
| `mensagem` | string | 1 a 600 |
| `link` | string | exatamente `https://<host>/agenda/calendar-events`, sem porta, query ou fragmento; host `emorador.com.br` ou o de `APP_BASE_URL` (https, confiável) |

Regras gerais:
- Todos os campos são obrigatórios e nenhum campo extra é aceito.
- Os limites são em **code points** (`mb_strlen($s, 'UTF-8')`). O texto não tem caracteres de controle nem `<` `>`, e o UTF-8 é válido.
- O payload tem no máximo **8 KiB**, medidos nos bytes UTF-8 do JSON sem escapes: `strlen` do corpo recebido ou `json_encode` com `JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES`.
- O PHP **deve escapar tudo** (`htmlspecialchars`).

Textos (gerados pelo backend; o PHP só exibe):

| papel / situação | título | mensagem |
|---|---|---|
| morador / confirmada | `Sua reserva está próxima, dia D!` | `Olá, M! Passando para lembrar que sua reserva de E está marcada para D (P). Confira os detalhes e respeite as regras do espaço.` |
| morador / aguardando | `Sua solicitação de reserva para D aguarda aprovação` | `Olá, M! Sua solicitação de reserva de E para D (P) ainda aguarda aprovação do síndico.` |
| síndico / confirmada | `Reserva confirmada para D` | `A reserva de E feita por M (U) está marcada para D (P).` |
| síndico / aguardando | `Reserva aguardando aprovação para D` | `A solicitação de reserva de E feita por M (U) para D (P) ainda aguarda aprovação.` |

Assunto:
- morador: `Lembrete de reserva D: sua data se aproxima - E`, o formato do legado;
- síndico: `Lembrete de reserva D - E`.

Detalhes sugeridos para o e-mail:

| Rótulo | Campo |
|---|---|
| Condomínio | `condominio_nome` |
| Morador | `morador_nome` |
| Unidade | `unidade`, ou `-` |
| Espaço reservado | `espaco_nome` |
| Data da reserva | `data_reserva` |
| Período | `periodo` |
| Situação | `situacao`: Confirmada ou Aguardando aprovação |
| Código da reserva | `codigo_reserva` |

Botão para `link`. Sem CC nem BCC, mesmo com `APP_MAIL_BCC` configurado.

---

## 3. Implantação (nada disto foi executado)

1. **Sem migration.** `tb_cron_envio` e `tb_mensagens_fila.payload` já existem (`20261130000001`).
2. **GRANTs** do role da aplicação:
   - SELECT em `tb_espaco_agenda`, `tb_espaco`, `tb-usuarios` e `tb-condominios`;
   - SELECT, INSERT e UPDATE em `tb_mensagens_fila`, mais USAGE em `tb_mensagens_fila_id_seq`;
   - SELECT, INSERT e DELETE em `tb_cron_envio`.
   - Os de fila e deduplicação já foram confirmados no Neon. Nenhum UPDATE nas tabelas de reserva.
3. **Env:** `CRON_SERVICE_KEY_LEMBRETE_RESERVA` com 32 ou mais caracteres e valor exclusivo, na Vercel e na VPS.
4. **Frontend:** template `reserva_lembrete_cron` e worker que só faz o POST com paginação, como o da manutenção.
5. **Ordem:** publicar o backend (a remoção do node-cron das 07:00 entra junto), depois o frontend; rodar `--dry-run` na VPS e só então reativar o crontab das 11:30.

**Rollback:** reverter o commit do backend restaura o node-cron legado das 07:00 e retira a rota. Não há nada a desfazer no banco; os registros `lembrete_reserva` em `tb_cron_envio` expiram em 30 dias. Pausar o crontab da VPS.
