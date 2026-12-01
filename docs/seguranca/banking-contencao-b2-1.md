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

---

# B2.1.1 — Ressalvas da revisão corrigidas

## Transporte (Inter, Itaú, Bradesco — negócio e OAuth)
- `redirect: 'error'` e `follow: 0` em todo `fetch` (`src/integrations/shared/transporteBancario.js`). Uma resposta 301/302/307/308 do banco **não** faz o cliente reenviar `Authorization`, `client_secret`, corpo ou certificado mTLS a outro destino.
- Teste com o `node-fetch` real e servidores locais: o destino do `Location` recebeu **0** requisições. O teste de controle, sem a proteção, mostra que o 307 reenviaria o `client_secret`.
- O agente HTTPS sempre tem `rejectUnauthorized: true` explícito, o que anula um `NODE_TLS_REJECT_UNAUTHORIZED=0`, e `minVersion: 'TLSv1.2'`, com ou sem mTLS. O Itaú sem certificado não usa mais o agente global.
- O destino é conferido antes do envio: `https`, sem porta, sem credenciais na URL e o host **exato** da base oficial do ambiente.
- Erros de rede, redirecionamento ou destino viram "Falha de comunicação com o banco." / "Destino bancário não autorizado.", sem URL nem mensagem do Node.

## Sanitização (`src/integrations/shared/erroBancario.js`)
- Mensagens de **negócio** do banco (4xx) são preservadas para o síndico, mas limpas: sem caracteres de controle, URLs, e-mails nem sequências numéricas longas (CPF, CNPJ, conta), e com no máximo 200 caracteres.
- 5xx, rede e redirecionamento → "Falha de comunicação com o banco.". Erros internos (decifragem, chave ausente, TLS, SQL, código) → "Falha interna na integração bancária.".
- Logs bancários (`logSeguro`) registram só tipo, status, código e contexto.
- O middleware global de `app.js` já retira `detail` das respostas 5xx, mas **registra o `detail` no log**. Antes, chegavam ao log da Vercel mensagens cruas (do banco, da chave ou do Node). Agora chega só a versão sanitizada.
- Pontos cobertos:
  - `integracaoBancariaController` (todos os `detail`, `erro` e `ultimo_erro`);
  - boleto (emitir, consultar, PDF, cancelar e falha registrada na emissão);
  - aviso do e-mail sem PDF;
  - `criarReceita` e `atualizarReceita` (emissão automática);
  - `gerarReceitasRotina`;
  - `/reconciliar`;
  - log do webhook;
  - tarefa de reconciliação;
  - `testarConexao` dos três provedores.
- **Fora do escopo:** `detail: error.message` de rotas financeiras **não bancárias**, que o middleware global já retira das respostas 5xx, mas ainda registra cru no log.

## Estados da integração
| Situação | Significado | Efeito |
|---|---|---|
| `sem_integracao` | nenhuma linha cadastrada | emissão: 422 "Nenhuma integração bancária ativa…" (mensagem anterior) |
| `inativa` | cadastrada, nenhuma com `ativo = true` | emissão: 422 "Integração bancária inativa."; saldo/extrato/testar/PDF/cancelamento: **409** `BANKING_INTEGRATION_INACTIVE` |
| `bloqueada` | ativa, interruptor desligado | 503 `BANKING_DISABLED`; emissão automática: falha local 503 |
| `operacional` | ativa e interruptor ligado | fluxo normal |

- `GET .../integracao-bancaria` → `{ data, situacao }`, e cada item ganha `estado`. É aditivo e não traz segredos.
- `GET /api/condominio/usuarios/me/baixar-boleto`:
  - `integracao_bancaria_ativa` passa a significar **operacional**, então fica `false` com o interruptor desligado e a tela do morador não oferece boleto bancário indisponível;
  - novo campo `integracao_bancaria_situacao`;
  - o frontend não mudou.
- A situação é lida só pela coluna `ativo`. A emissão automática decide **antes** de ler credenciais.
- A desativação administrativa local (`DELETE`) continua igual.

## Cache de token, rotação e corridas
- O cache L1 guarda o `access_token_cifrado` de origem e só é usado se esse valor for **igual** ao relido no banco a cada operação.
  - **Reconexão ou rotação** (`access_token_cifrado = NULL`, ou outro token gravado por outra instância) descarta o cache em todas as instâncias na próxima operação.
  - **Desativação** recusa a operação e limpa o cache.
- **Limites (não cobertos por nenhuma camada):**
  1. uma requisição **já enviada** ao banco não é cancelada (timeout de 15 s);
  2. a linha da credencial (certificado e segredo) é lida no **início** da operação. Uma rotação concorrente só vale para a operação seguinte, mas o token é sempre conferido no banco;
  3. o interruptor é uma variável de ambiente: mudá-lo exige novo deploy, e funções em execução terminam a operação corrente.

## E-mail de cobrança — comportamento atual (regra NÃO alterada) e alternativas para decisão
| Cenário | Comportamento atual |
|---|---|
| 1. Condomínio sem integração | o e-mail sai sem boleto ("Acesse o sistema para ver as formas de pagamento") |
| 2. Integração ativa + interruptor desligado, boleto ainda não emitido | **o e-mail não sai**; aguarda a reemissão manual. Não há retomada automática |
| 3. Boleto já emitido + interruptor desligado | o e-mail sai com linha digitável/Pix e **sem PDF** ("Você pode pagar pelo PIX ou pela linha digitável") |

Impacto do cenário 2: durante a pausa, os moradores desses condomínios não recebem a cobrança. Receitas cujo vencimento passar não poderão ter boleto emitido depois, porque o banco recusa vencimento retroativo.

Alternativas (decisão do produto):
- **A. Manter como está:** nada de cobrança por e-mail na pausa. Na reativação, reemitir manualmente, receita por receita.
- **B. Enviar o e-mail sem boleto durante a pausa**, como no cenário 1. Ao reativar, o boleto bancário não gera um segundo e-mail (`email_cobranca_enviado_em` já preenchido), a menos que se defina um reenvio.
- **C. Adiar e reprocessar:** manter sem e-mail na pausa e, na reativação, ter uma ferramenta de reemissão em lote (receitas em aberto, sem cobrança "emitida", vencimento futuro) que dispara os e-mails normais.
- **D. B + C:** e-mail sem boleto agora; boleto e segundo e-mail na reativação, com o texto "boleto disponível".

## Deployments antigos da Vercel (risco P1 — exige verificação na conta, não feita aqui)
**Não se deve presumir** que publicar um novo deployment invalida os anteriores:
- **URLs individuais:** todo deployment tem URL própria e imutável (`<projeto>-<hash>-<time>.vercel.app`). Ela continua respondendo depois de novos deploys, até o deployment ser removido ou protegido.
- **Aliases:** o domínio de produção aponta para **um** deployment. "Instant Rollback" e "Promote" só trocam esse apontamento: os outros deployments seguem acessíveis pela própria URL.
- **Previews:** cada push de branch (por exemplo `feat/*`, `security/*`) pode gerar um preview com variáveis do ambiente *Preview*. Se elas apontarem para o Neon de produção ou contiverem `INTEGRATION_ENCRYPTION_KEY`, o preview tem acesso real.
- **Variáveis presas ao deployment:** as variáveis valem para o deployment no momento do build. Remover ou alterar uma variável **não muda** deployments existentes. Um deployment antigo continua com a `INTEGRATION_ENCRYPTION_KEY` e o acesso ao banco que tinha.
- **Código anterior à B2.1:** sem interruptor. Respeita `ativo` em saldo, extrato, emissão e testar, mas **não** na reconciliação, no PDF e no cancelamento.

**Verificação e mitigação antes de publicar (pelo responsável pela conta):**
1. Listar os deployments do projeto (Production e Preview) e identificar os anteriores à B2.1.
2. Ativar a **Deployment Protection** para as URLs de deployment e previews (somente o domínio de produção público) ou excluir os deployments antigos.
3. Conferir as variáveis do ambiente *Preview*: nenhum preview com o Neon de produção nem com `INTEGRATION_ENCRYPTION_KEY`.
4. Confirmar que `BANKING_INTEGRATIONS_ENABLED` não existe em nenhum ambiente.
5. **Rollback:** só por "Instant Rollback" para outro deployment que já tenha a B2.1/B2.1.1. Voltar para antes da B2.1 está **proibido** sem análise específica de contenção.
6. A garantia definitiva contra deployments antigos é revogar ou rotacionar as credenciais no portal de cada banco antes de qualquer reativação. A remoção definitiva das credenciais cifradas fica para a B2.2.

## Testes da B2.1.1
- `tests/bankingRedirect.test.js`: 301/302/307/308 com o node-fetch real, opções de TLS, destino e erros neutros.
- `tests/bankingSanitizacaoEstados.test.js`: sanitização (respostas, banco e logs) e os quatro estados.
- `tests/bankingFinanceiroFluxos.test.js`: receitas via HTTP, rotina recorrente, os três cenários de e-mail e operações internas.
- `tests/pg/bankingContencao.pg.test.js`: PDF e cancelamento inativos em SQL real e rotação invalidando o cache.
