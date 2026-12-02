# Contrato da API bancária: estado após a B2.2.3

Público: equipe do frontend PHP (e-Morador), etapa F2.2.
Base: `/api/condominio/financeiro/integracao-bancaria`

## Mudanças da B2.2.3 em relação à B2.2.2

**Nenhuma mudança na API.** Requisições, status HTTP, corpos, códigos e mensagens são idênticos aos da B2.2.2 (e da B2.2.1).

A B2.2.3 só reforça procedimentos internos de banco de dados, sem efeito nas respostas:
- a migration aplica e verifica a estrutura numa única transação;
- a função do trigger é verificada integralmente;
- a limpeza de credenciais residuais valida o estado final e a auditoria antes de confirmar, e detecta mudanças de versão da linha.

Este documento consolida o contrato vigente das etapas B2.1.3, B2.2 e B2.2.1 que afetam o frontend.

## 1. GET `/` (listagem): B2.1.3, sem mudança

Resposta 200: `{ "data": [Integracao...], "situacao": "...", "operacoes_bancarias_habilitadas": true|false }`

- `data` traz só integrações **ativas**. Integrações revogadas (`ativo = false`) nunca aparecem.
- `situacao`: `sem_integracao`, `inativa`, `bloqueada` ou `operacional`.
- **Regra do botão Conectar:** mostrar somente se `operacoes_bancarias_habilitadas === true` e `situacao` for `sem_integracao` ou `inativa`. Campo ausente vale como `false`.

## 2. DELETE `/:id` (desativar = revogar): B2.2, sem mudança

Requisição: JSON `{ "senha_atual": "<senha do usuário>" }`. Perfil: Admin ou Síndico. Funciona com o interruptor bancário desligado.

**Efeito:** desativa a integração e elimina as credenciais armazenadas (Client ID, Client Secret, certificado, chave privada e token) numa única transação.
- Cobranças, boletos, pagamentos, receitas e auditoria são preservados.
- Para voltar a usar o banco, é preciso conectar de novo, enviando todas as credenciais.

| HTTP | Corpo | Quando |
|---|---|---|
| 200 | `{ "message": "Integração desativada.", "codigo": "BANKING_CREDENTIALS_REVOKED", "credenciais_eliminadas": true }` | revogada agora ou já revogada (idempotente) |
| 404 | `{ "message": "Integração não encontrada." }` | id inexistente, não numérico ou de outro condomínio |
| 409 | `{ "message": "Há uma operação em andamento nesta integração. Tente novamente em instantes.", "codigo": "BANKING_OPERACAO_EM_ANDAMENTO" }` | outra operação segura a integração; nada foi alterado |
| 422 | `{ "message": "Confirme a sua senha (senha_atual) para esta operação.", "error_code": "current_password_required" }` | senha não enviada |
| 422 | `{ "message": "Senha atual incorreta.", "error_code": "current_password_invalid" }` | senha errada |
| 429 | `{ "message": "...", "error_code": "current_password_rate_limited", "codigo": "REAUTH_RATE_LIMITED", "retry_after": 900 }` e header `Retry-After` | 5 senhas erradas (bloqueio de 15 min) |
| 503 | `{ "message": "Não foi possível confirmar a senha agora. Tente novamente.", "error_code": "current_password_check_unavailable", "codigo": "REAUTH_UNAVAILABLE" }` | limite de tentativas indisponível |
| 503 | `{ "message": "Não foi possível desativar a integração agora. Tente novamente mais tarde.", "codigo": "BANKING_REVOCATION_UNAVAILABLE" }` | banco ainda sem a migration (transição de deploy); nada foi alterado |
| 500 | `{ "message": "Falha ao desativar integração bancária.", "codigo": "BANKING_INTERNAL_ERROR" }` | erro inesperado; nada foi alterado |

Nenhuma resposta traz credenciais, ids externos ou texto do banco.

## 3. POST `/itau/conectar`: B2.2.1, sem mudança

Certificado e chave privada vão **juntos ou nenhum dos dois**. Só um deles resulta em 422 `{ "message": "Envie o certificado e a chave privada juntos, ou nenhum dos dois." }`, antes de qualquer comunicação com o banco. O Inter e o Bradesco continuam exigindo os dois arquivos.

## 4. Testar, saldo, extrato, boleto e PDF: sem mudança de formato

- Interruptor desligado: 503 `BANKING_DISABLED`.
- Integração inativa, revogada, com credenciais incompletas ou de uma "geração" de credenciais anterior (reconexão em andamento): **409** `{ "message": "Integração bancária inativa.", "codigo": "BANKING_INTEGRATION_INACTIVE" }`. A UI recarrega a listagem e permite tentar de novo.

## 5. Status `revogada`

`status_conexao = 'revogada'` não aparece em nenhuma resposta (linhas revogadas são inativas). Se um dia aparecer, a allowlist do proxy PHP já converte valores fora de `ativo`, `erro` e `pendente` em `null`.

## 6. Pendências da F2.2 (frontend)

1. Trocar a mensagem `BANKING_MSG_DESATIVADA` do proxy (`app/bootstrap/banking-proxy.php`): ela ainda diz que as credenciais "permanecem armazenadas". Texto sugerido, para usar quando `credenciais_eliminadas === true`:
   > "Integração desativada. As credenciais foram eliminadas. Para reconectar, informe novamente as credenciais e o certificado."
2. Incluir `BANKING_CREDENTIALS_REVOKED`, `BANKING_OPERACAO_EM_ANDAMENTO` e `BANKING_REVOCATION_UNAVAILABLE` na tabela de mensagens fixas do proxy.
3. No formulário do Itaú, exigir certificado e chave juntos (ou nenhum).
4. Antes de desativar, mostrar um texto de confirmação, por exemplo:
   > "Ao desativar, as credenciais bancárias (Client ID, Client Secret, certificado e chave) serão eliminadas do e-Morador. Boletos e pagamentos já registrados serão mantidos. Para voltar a usar, será necessário informar novamente todas as credenciais."

## 7. Ordem de deploy (informativo)

1. Pré-checagem somente leitura (`docs/seguranca/b2-2/precheck-producao-somente-leitura.sql`).
2. Migration `20261202000001`.
3. Deploy do backend.

Entre os passos 2 e 3, o backend em produção continua compatível. Até a migration ser aplicada, o backend novo responde 503 `BANKING_REVOCATION_UNAVAILABLE` no DELETE.
