# B2.1 — Contenção das integrações bancárias

Branch: `security/banking-hardening`. Etapa B2.1 da auditoria pós-incidente de 22/11/2026.

Escopo da etapa:
- **Faz:** bloqueia comunicação bancária e o uso de integrações inativas.
- **Não faz:** não apaga credenciais, não altera o schema, não rotaciona chave nem mexe em dados financeiros. A destruição definitiva das credenciais é a etapa B2.2.

## Interruptor global
| `BANKING_INTEGRATIONS_ENABLED` | Efeito |
|---|---|
| ausente, vazio, `false`, `TRUE`, `True`, `1`, `yes`, `on`, `" true"`, `"true "`… | **desabilitado** (fail-closed) |
| exatamente `true` | habilitado |

- Só a variável de ambiente controla o interruptor. Nenhum parâmetro HTTP, valor de banco ou configuração do condomínio consegue ativá-lo.
- Habilitar o interruptor **não** reativa integração inativa: toda operação também exige `ativo = true`.

## Camadas de bloqueio (cada uma impede sozinha a chamada e a decifragem)
1. **Rotas**, sempre depois da autenticação e do perfil, para que 401/403 continuem iguais:

   | Rota | Middleware |
   |---|---|
   | `POST /api/condominio/financeiro/integracao-bancaria/{inter,itau,bradesco}/conectar` | `bloquearSeDesabilitado`, antes do multer e da senha: nenhum upload é processado |
   | `POST .../:id/testar`, `GET .../:id/saldo`, `GET .../:id/extrato` | `bloquearSeDesabilitado` |
   | `POST /api/webhook/bancario/reconciliar` | depois do `cronQueueKeyGuard` |
   | `POST /api/webhook/bancario/:provider` | depois do `_webhookGuard` (webhook desabilitado continua 404); nada é gravado nem processado |

2. **Controllers** (`financeiroController`), depois da autorização:
   - emissão HTTP, PDF e cancelamento → 503 com o interruptor desligado;
   - PDF e cancelamento com integração inativa → 409;
   - emissão automática (`criarReceita`, `atualizarReceita`, `gerarReceitasRotina`): com o interruptor desligado, registra falha local (`tb_fin_cobranca_bancaria`, `situacao='erro'`, mensagem neutra), sem ler credenciais. A receita é criada normalmente;
   - e-mail de cobrança: o PDF não é buscado e o e-mail segue sem anexo, fluxo que já existia.
3. **Tarefa** `reconciliarCobrancasBancarias`, que roda pelo node-cron e pela rota manual:
   - com o interruptor desligado, retorna `{ bloqueado: true, codigo: 'BANKING_DISABLED' }` sem nenhuma consulta;
   - o join agora exige `ib.ativo = true`.
4. **Barreira central** (`bankingProviderRegistry.getProvider`):
   - todo método de Inter, Itaú e Bradesco passa pelo interruptor;
   - os métodos que recebem a linha da integração exigem `ativo === true`;
   - os objetos são congelados.

   Isso vale para qualquer controller ou worker futuro.
5. **Camada final:**
   - `requisitar` e `requisitarToken` dos três `*HttpClient.js` checam o interruptor antes da rede;
   - `obterAccessToken` dos três `*AuthClient.js` checam o interruptor e `ativo`, e **sempre** releem a linha antes do cache do token (desativada → limpa o cache e recusa);
   - `credentialCipher.decrypt` recusa com o interruptor desligado.

**Continua disponível com o interruptor desligado (local, sem comunicação externa):**
- `GET .../integracao-bancaria`: listagem sanitizada, sem colunas cifradas;
- `PUT .../:id`: só multa e juros;
- `DELETE .../:id`: desativação administrativa;
- `GET /receitas/:id/boleto-bancario`: histórico local da cobrança.

## Contrato HTTP
| Situação | Status | Corpo |
|---|---|---|
| Interruptor desligado | **503** | `{"message":"Integração bancária temporariamente indisponível.","codigo":"BANKING_DISABLED"}` |
| Integração inativa (PDF, cancelamento ou barreira central) | **409** | `{"message":"Integração bancária inativa.","codigo":"BANKING_INTEGRATION_INACTIVE"}` |
| Saldo, extrato ou testar com integração inativa | 404 | inalterado (a consulta já exigia `ativo = true`) |
| Sem token / perfil sem permissão | 401 / 403 | inalterado (a autorização vem antes do interruptor) |

As respostas não expõem configuração interna, nomes de variáveis nem segredos.

## Concorrência (desativação × operação em andamento)
- Uma operação que **já passou** pela releitura de `obterAccessToken` e está na chamada HTTP não é cancelada. Uma requisição ao banco já enviada não pode ser desfeita, e o `fetch` em curso termina (timeout de 15 s).
- A janela é a chamada HTTP corrente: qualquer **nova** obtenção de token, inclusive pelo cache, relê `ativo` no banco e recusa.
- Mudar o interruptor (env da Vercel) só vale para novas instâncias e invocações. Funções já em execução terminam a operação corrente.

## Publicação futura (não executada)
1. Publicar com `BANKING_INTEGRATIONS_ENABLED` **ausente**, que é o padrão seguro: tudo bloqueado.
2. Conferir na Vercel que a variável não existe, ou que não é `true`.
3. Reabilitar só depois da aprovação da auditoria, das etapas B2.2 e B3 e da rotação das credenciais no portal de cada banco. Para isso, definir exatamente `true`.

## Rollback seguro
- **Para uma versão ≥ B2.1:** mantém o interruptor. Nada muda.
- **Para uma versão anterior à B2.1**, que não tem interruptor, as chamadas voltariam se houvesse integração ativa. Antes de qualquer rollback desse tipo:
  1. remover `INTEGRATION_ENCRYPTION_KEY` do ambiente da Vercel (o código antigo não consegue decifrar nada nem chamar banco);
  2. garantir `ativo = false` em todas as linhas de `tb_fin_integracao_bancaria`, pela desativação administrativa local ou por SQL aprovado;
  3. pausar os agendadores que chamam `/api/webhook/bancario/reconciliar`.
- Sem esses passos, o rollback para antes da B2.1 **não é permitido**.

## Testes
- `tests/bankingGuard.test.js`: valores do interruptor, barreira central dos três provedores, clients HTTP e OAuth, `decrypt`, fluxo liberado com `true`.
- `tests/bankingContencao.test.js`: 11 rotas → 503 para 6 valores desligados; 401/403 preservados; inativa → 404/409; reconciliação; emissão automática; o que é local é preservado; sem segredos em respostas e logs.
- `tests/pg/bankingContencao.pg.test.js`: SQL real da reconciliação (só ativas), interruptor desligado sem consulta, desativação durante a operação.
- Todos rodam sem rede (`fetch` mockado), com credenciais fictícias e PostgreSQL local.
