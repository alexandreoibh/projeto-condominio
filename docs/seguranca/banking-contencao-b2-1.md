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
> **Substituído na B2.1.2:** nenhum texto do banco é mais repassado (ver seção "Sigilo" da B2.1.2).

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

---

# B2.1.2 — Limite de senha, normalização, sigilo, cancelamento e códigos

## Limite de tentativas da `senha_atual` (`src/helpers/reautenticacao.js`, `reautenticacaoLimite.js`)
- **Motor:** reaproveita o do login (`helpers/loginBruteForce.js`, tabela `tb_login_tentativa`, migration `20261129000001`, já usada em produção pelo login). **Nenhuma migration nova.** As chaves usam o prefixo `rsa:` e ficam separadas das do login (`lbf:`).
  - Estado persistente e compartilhado entre instâncias.
  - Reserva atômica num único `INSERT … ON CONFLICT` por requisição.
  - Janela de 15 min por inatividade e bloqueio de 15 min **nunca renovado**.
  - As reservas negadas são devolvidas.
- **Usuário (`rsa:u:<id>`), 5 tentativas inválidas.** Vale para qualquer IP e qualquer condomínio. Soma PUT, DELETE e os três `conectar`. Senha correta zera a contagem; senha ausente não conta.
- **IP (`rsa:ip:<ip>`), 30 tentativas, complementar.** Só entra com IP confiável: cliente direto, ou proxy autenticado (`X-Proxy-Key` + `X-Client-IP`). IPv6 é agrupado no /64.
  - Com origem em proxy confiável **sem** chave, a dimensão é omitida. É o caso do proxy bancário atual do PHP, que não envia `X-Proxy-Key`. Sem isso, todos os síndicos atrás da VPS cairiam num único IP.
  - **Recomendação ao frontend:** enviar os cabeçalhos de proxy autenticado também nas rotas bancárias.
- **Ordem das etapas:**
  1. reserva **antes** do bcrypt;
  2. bloqueado → **429**, com `Retry-After` e `{ message, error_code: 'current_password_rate_limited', codigo: 'REAUTH_RATE_LIMITED', retry_after }`;
  3. a 5ª inválida já recebe 429, como no login.
- **Fail closed:** mecanismo indisponível → **503** `{ error_code: 'current_password_check_unavailable', codigo: 'REAUTH_UNAVAILABLE' }`, sem bcrypt e sem a operação. O log traz só a operação, o tipo e o SQLSTATE.
- **Dados guardados:** nada de senha, hash ou credencial nas chaves, nas linhas ou nos logs. As chaves contêm só o id numérico e o IP.
- **Contenção administrativa:**
  - o interruptor `BANKING_INTEGRATIONS_ENABLED` independe do limitador e do banco de dados;
  - o bloqueio é por usuário, então outro Admin ou Síndico continua podendo desativar;
  - desbloqueio manual (DBA, com registro): `DELETE FROM "condominio-bh".tb_login_tentativa WHERE chave = 'rsa:u:<id>';`.

## Saldo e extrato (`src/integrations/shared/normalizacaoBancaria.js`)
- Os services devolvem a resposta **bruta** só ao normalizador. A API responde com objetos novos e allowlist explícita.
- **Saldo:** `{ saldo: number (2 casas), atualizado_em }`.
  - Ausente, `null`, NaN, texto, mais de 2 casas, fora de ±1e13 ou estrutura desconhecida → **502** `BANKING_BALANCE_UNAVAILABLE`.
  - **Nunca vira zero.** Um zero real do banco continua válido.
- **Extrato:** `{ data: [{ dataEntrada 'AAAA-MM-DD', tipoOperacao 'C'|'D', valor '0.00', tipoTransacao?, titulo? (≤60), descricao? (≤120) }] }`.
  - `tipoTransacao` ∈ PIX, PAGAMENTO, DEPOSITO_BOLETO, BOLETO_COBRANCA, INVESTIMENTO, ESTORNO, JUROS, IMPOSTO.
  - **Qualquer** item inválido, estrutura desconhecida ou mais de 5000 itens → **502** `BANKING_STATEMENT_UNAVAILABLE`. Nunca se apresenta um extrato parcial.
  - Lista vazia válida → `data: []`.
- Período: `dataInicio`/`dataFim` em `AAAA-MM-DD`, com data válida e início ≤ fim. Caso contrário, **422** `EXTRATO_PERIODO_INVALIDO`, sem chamar o banco.
- **Formatos — nenhum homologado com resposta real de banco neste projeto:**

| Provider | Saldo | Extrato | Fonte |
|---|---|---|---|
| Inter | aceito (`referencia`): `disponivel` | aceito (`referencia`): `transacoes[]` com `dataEntrada`\|`dataLancamento`, `tipoOperacao`, `valor`, `tipoTransacao`\|`tipoLancamento`, `titulo`, `descricao` | clientes de referência citados em `interExtratoService.js` |
| Bradesco | **não homologado** → 502 | aceito (`referencia`): `extratoPorPeriodo.lstLancamentoMensal[]` (`DD/MM/AAAA`, `+`/`-`, `"1.234,56"`) | exemplo real da collection Postman do sandbox |
| Itaú | **não homologado** → 502 | **não homologado** → 502 | "TODO confirmar" no código |

  Formatos não homologados são recusados **antes** da rede e da decifragem. Quando um formato for homologado com resposta real, basta atualizar `FORMATOS` e os leitores, com testes.

## Sigilo (`src/integrations/shared/erroBancario.js`)
- **Nenhum texto externo** (banco, Node, SQL) chega a respostas, banco de dados ou logs. A classificação usa a natureza do erro (classe e status), não regex sobre o texto. Mensagens locais e códigos:
  - recusa 4xx → "O banco recusou a operação.", `BANKING_PROVIDER_REJECTED`;
  - 401/403 → "O banco recusou as credenciais.", `BANKING_PROVIDER_AUTH`;
  - rede, timeout, redirecionamento ou 5xx → "Falha de comunicação com o banco.", `BANKING_COMMUNICATION_ERROR`;
  - interno → "Falha interna na integração bancária.", `BANKING_INTERNAL_ERROR`.
- **Valores gravados antes da B2.1.2:** são exibidos por **allowlist de mensagens**. Qualquer outro valor vira mensagem genérica.
  - `ultimo_erro` → "Falha na última verificação com o banco.";
  - `erro_emissao_boleto.mensagem` → "Não foi possível emitir o boleto bancário.".
- Os 5xx bancários não trazem mais `detail`: trazem `codigo`. O `logSeguro` registra só a classe, o status, o código local e o contexto. O `codigoProvider` do banco não entra mais.
- **Textos do extrato** (`titulo` e `descricao`) passam por três barreiras:
  1. comparação **direta** com os valores conhecidos (`client_id`, colunas cifradas e o token usado na chamada): se houver correspondência, o texto inteiro vira `[oculto]`;
  2. palavra com 20 ou mais caracteres de alfabeto de token (base64, hex, JWT), misturando letras e dígitos → `[oculto]`;
  3. sequências com 6 ou mais dígitos → `[dado]`.

  Além disso, caracteres de controle e invisíveis são removidos e o texto é cortado no limite.
- **Risco residual:** nomes de pagadores, chaves Pix curtas (e-mail ou telefone) e textos livres de terceiros continuam em `descricao`. Esses dados são necessários para a conciliação e o frontend aplica a própria máscara.
- **Logs de** `gerarReceitasRotina` e `cobrancaBancariaRepository`: sem `err.message`.

## Cancelamento de boleto (`financeiroController.cancelarBoletoBancario`)
- **Seleção:** a receita precisa existir no condomínio do token. São consideradas só cobranças `emitida`, com a integração do **mesmo condomínio e mesmo provider**. Tentativas com `erro` nunca são escolhidas.
- **Resultados possíveis:**
  - mais de uma emitida → **409** `BOLETO_AMBIGUO` (nada é cancelado);
  - integração divergente → **409** `BOLETO_INTEGRACAO_DIVERGENTE`;
  - nenhuma emitida → 422 `BOLETO_JA_PAGO`/`BOLETO_JA_CANCELADO` (mensagens de antes) ou 404 `BOLETO_NAO_ENCONTRADO`.
- **Concorrência:** transação com `FOR UPDATE OF cb NOWAIT`. Outra operação simultânea → **409** `BOLETO_OPERACAO_EM_ANDAMENTO`. A marcação local só ocorre se a linha ainda estiver `emitida`. Repetir → 422.
- **Limite:** a transação fica aberta durante a chamada ao banco, até 15 s. Um webhook simultâneo sobre a mesma cobrança espera.

## Códigos nos erros da emissão
As mensagens são **inalteradas**, porque o F2.1.1 compara por igualdade. Os códigos:

| Situação | Código |
|---|---|
| Receita inexistente (404) | `BOLETO_RECEITA_NAO_ENCONTRADA` |
| Receita não está em aberto | `BOLETO_RECEITA_NAO_EM_ABERTO` |
| Unidade sem CPF | `BOLETO_UNIDADE_SEM_CPF` |
| Morador sem CPF | `BOLETO_MORADOR_SEM_CPF` |
| Condomínio sem endereço | `BOLETO_CONDOMINIO_SEM_ENDERECO` |
| Vencimento no passado | `BOLETO_VENCIMENTO_PASSADO` |
| Sem integração | `BOLETO_SEM_INTEGRACAO` |
| Integração inativa | `BOLETO_INTEGRACAO_INATIVA` |
| Multa/juros não configurados | `BOLETO_MULTA_JUROS_NAO_CONFIGURADOS` |
| Corrida com o interruptor (503) | `BANKING_DISABLED` |
| Recusa do banco (502) | códigos `BANKING_*` acima |

A recusa do banco devolve a mensagem fixa "Falha ao emitir boleto bancário.", sem sufixo.

## Testes da B2.1.2
- `tests/bankingReautenticacao.test.js`:
  - 429 com `Retry-After`;
  - simultâneas (só 5 chegam ao bcrypt);
  - expiração sem renovação;
  - isolamento entre usuários e entre condomínios;
  - senha ausente;
  - 503 fail closed;
  - dimensão de IP;
  - nada sensível persistido.
- `tests/pg/reautenticacaoLimite.pg.test.js`: SQL real.
  - 20 simultâneas → 5 avaliadas;
  - duas "instâncias" (pools separados) compartilhando o limite;
  - expiração;
  - isolamento;
  - tabela ausente → 503.
- `tests/bankingNormalizacao.test.js`:
  - saldo ausente ou inválido;
  - extratos com estruturas desconhecidas;
  - segredos (JWT, hex, base64, `client_id`, token usado);
  - período;
  - formatos não homologados sem rede;
  - bloqueio global.
- `tests/bankingCodigosSigilo.test.js`:
  - códigos dos 422 com as mensagens do F2.1.1;
  - 4xx do banco sem texto em resposta, banco de dados e log;
  - allowlist de `ultimo_erro` e `erro_emissao_boleto`.
- `tests/pg/bankingContencao.pg.test.js`: cancelamento em SQL real.
  - erro mais recente que a emitida;
  - duas emitidas;
  - só erros;
  - outro condomínio;
  - integração divergente;
  - linha travada;
  - repetição;
  - bloqueio global.

# B2.1.3 — Sinal `operacoes_bancarias_habilitadas` na listagem

## Problema
Com `BANKING_INTEGRATIONS_ENABLED` ausente ou diferente de `"true"` e sem integração cadastrada, `GET /api/condominio/financeiro/integracao-bancaria` devolvia só `situacao: "sem_integracao"`. O frontend tratava esse estado como permissão para exibir o botão **Conectar**, embora a conexão fosse recusada com 503.

## Correção (`integracaoBancariaController.listarIntegracoes`)
- A resposta 200 ganha o campo booleano `operacoes_bancarias_habilitadas`, obtido **exclusivamente** de `bankingGuard.habilitado()`.
- Formato: `{ data, situacao, operacoes_bancarias_habilitadas }`.
- Os estados `sem_integracao`, `inativa`, `bloqueada` e `operacional` não mudam, nem a semântica deles (`situacaoBancaria.js` não foi alterado).
- O 500 da listagem não traz o campo: em caso de falha não existe sinal positivo.
- O campo é só um booleano: não expõe o nome nem o valor da variável, nem credenciais. Com o interruptor ligado, a informação já era inferível por `bloqueada`/`operacional`.
- Nenhuma rota ou middleware foi alterado:
  - `bloquearSeDesabilitado` continua antes do multer, de `validarUploads`, de `exigirSenhaAtual` e do controller em `conectar` (Inter, Itaú, Bradesco), `testar`, `saldo` e `extrato`;
  - `GET /`, `PUT /:id` e `DELETE /:id` continuam locais.

## Regra para o frontend
- Exibir **Conectar** somente se `operacoes_bancarias_habilitadas === true` **e** `situacao` for `sem_integracao` ou `inativa`.
- Campo ausente (backend anterior) vale como `false`.
- A barreira real continua sendo o 503 `BANKING_DISABLED` no backend.

## Testes da B2.1.3 (`tests/bankingOperacoesHabilitadas.test.js`, 35 testes)
- Matriz GET com 4 cenários (nenhuma, só inativas, ativa, mista) × 5 valores do interruptor (`"true"`, ausente, `"false"`, `"TRUE"`, `" true"`). Cada caso verifica:
  - `situacao`;
  - `estado` dos itens;
  - booleano estrito;
  - conjunto exato de chaves;
  - ausência de vazamento;
  - nenhuma chamada de rede nem decifragem.
- Caso do incidente: `sem_integracao` com `false`.
- O campo vem do guard (spy).
- 500 sem o campo.
- Autorização 401/403 inalterada.
- Conectar Inter, Itaú e Bradesco com o interruptor desligado e arquivo inválido anexado:
  - resposta 503 `BANKING_DISABLED`, sem 400/415 do upload;
  - nenhum `bcrypt.compare`, `encrypt`, `decrypt` ou `fetch`;
  - nenhuma query em `tb_login_tentativa`, `senha_hash` ou `tb_fin_integracao_bancaria`.
- Controle: com o interruptor ligado, o mesmo envio chega à validação (não 503).
- Com o interruptor desligado: `PUT /:id` e `DELETE /:id` dão 200; testar, saldo e extrato continuam 503.

## Riscos residuais
- Frontend antigo ou em cache que ignore o campo continua exibindo o botão (o backend recusa com 503).
- O campo reflete o ambiente da instância que responde. Deployments antigos da Vercel ainda não auditados (P1) não têm o campo, e o frontend deve tratar a ausência como `false`.
- A tela de preferência de boleto do morador (`/usuarios/me/baixar-boleto`) não foi alterada (fora do escopo).
