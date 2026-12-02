# Runbook: implantação controlada da B2.2.3 (eliminação de credenciais bancárias)

**Regra geral:** cada etapa que altere produção (migration, deploy, eliminação) depende de **autorização expressa e separada**. As operações bancárias permanecem **desabilitadas** (`BANKING_INTEGRATIONS_ENABLED` ausente ou diferente de `true`) durante toda a implantação.

| Item | Valor |
|---|---|
| Branch do backend | `security/banking-b2-2` |
| Código a implantar | idêntico ao commit `6913bfe527eb5dca4eb1cc91d3ee7487d2c3cfa9`. O commit de deploy é o HEAD da branch: inclui este runbook e não altera `src/` nem `scripts/` |
| Backend em produção | `95e7c7f87e29d62e6092714722b03c5ccc3725c5` (`main` e `origin/main`) |
| Frontend F2.2 | commit `e328de9a` (repositório PHP, branch `security/banking-f2-2`) |
| Snapshot Neon | `emorador-pre-b223-20261202`, branch production, 02/12/2026 00:29:44 BRT, sem expiração, 45,27 MB; PITR de 6 h |
| Backup externo | gerado com pg_dump 18.7; `pg_restore --list` com 738 entradas (validação completa na etapa 2) |

## Ordem segura de implantação
1. Conferir o repositório (etapa 1).
2. Validar o backup (etapa 2) e o snapshot (etapa 2B).
3. Pré-checagem somente leitura e análise dos resultados (etapas 3 e 4).
4. **Ensaio da migration numa branch temporária do Neon** (etapa 4B). Sem backend e sem APIs bancárias.
5. **Migration em produção** (etapa 5). O backend `95e7c7f` continua no ar e é compatível.
5. Verificações pós-migration (etapa 6).
6. **Deploy do backend** (etapa 7) e publicação do frontend F2.2.
7. Smoke tests e homologação (etapas 7 e 10).
8. **Outra janela, com autorização própria:** credenciais residuais (etapa 9).

> **Nunca** faça o deploy do backend B2.2 antes da migration. Sem o schema novo, a desativação responde 503 `BANKING_REVOCATION_UNAVAILABLE` e as operações bancárias respondem 409, por falta de `credenciais_geracao`.

### Compatibilidade código × banco

| Backend | Banco | Resultado |
|---|---|---|
| `95e7c7f` (atual) | sem a migration | estado de hoje |
| `95e7c7f` (atual) | **com a migration** | **compatível**, testado em PostgreSQL real (detalhes abaixo) |
| B2.2.3 | sem a migration | **não usar**: DELETE dá 503 (nada é apagado); operações dão 409 |
| B2.2.3 | com a migration | estado final desejado |

Detalhes da linha "`95e7c7f` com a migration":
- **Funciona:** listagem, conectar (INSERT/UPDATE), PUT de multa e juros, desativar (só `ativo = false`) e gravação de token.
- **Não vaza:** o serializador do `95e7c7f` usa uma lista fixa de campos, então as colunas novas não aparecem nas respostas.
- **Ressalva:** um UPDATE numa linha **ativa** que já viole o CHECK novo falha (23514). A seção 6 da pré-checagem mostra essas linhas.

---

## 1. Confirmar branch, commit e árvore limpa
Executar no diretório do backend. O `git fetch` é operação remota e quem executa é o operador.

```bash
git fetch origin
git status --porcelain                          # esperado: nenhuma linha
git branch --show-current                       # esperado: security/banking-b2-2
git rev-parse origin/main                       # esperado: 95e7c7f87e29d62e6092714722b03c5ccc3725c5
git log --oneline origin/main..HEAD             # esperado: 5 linhas (runbook + 6913bfe, f16ee8d, 32fad49, cd5406a)
git merge-base --is-ancestor origin/main HEAD && echo "fast-forward OK"
git log --oneline HEAD..origin/main             # esperado: nenhuma linha (main não andou)
git diff --stat 6913bfe HEAD                    # esperado: só docs/seguranca/b2-2/ e tests/docsSegurancaB22.test.js
git diff --quiet 6913bfe HEAD -- src scripts && echo "código idêntico ao 6913bfe"
```

**Arquivos operacionais:** extraia-os exatamente como estão no commit e confira o SHA-256 antes de abrir no DBeaver.

```bash
mkdir -p ../b223-implantacao
for f in src/database/sql/20261202000001-b2-2-eliminacao-credenciais.sql \
         src/database/sql/20261202000002-b2-2-credenciais-residuais.sql \
         docs/seguranca/b2-2/precheck-producao-somente-leitura.sql; do
  git show HEAD:"$f" > "../b223-implantacao/$(basename "$f")"
done
sha256sum ../b223-implantacao/*.sql
```
No PowerShell: `Get-FileHash ..\b223-implantacao\*.sql -Algorithm SHA256`.

| Arquivo | SHA-256 esperado |
|---|---|
| `20261202000001-b2-2-eliminacao-credenciais.sql` | `2534097efd74da091fbc6c91e9303beb0b34e527bed4f01cd59c9a5d61004684` |
| `20261202000002-b2-2-credenciais-residuais.sql` | `2e084f9ad02f31a0e0f9ba22aa3fb7769eb3bfaf3824538baca79466bd29de09` |
| `precheck-producao-somente-leitura.sql` | `dce5aa124b7f2ba649204bebd0157fcfd5c5535bafac25f34cffe4d3f21e669a` |
| `src/database/migrations/20261202000001-b2-2-eliminacao-credenciais.js` | `726e6303894d401da6afede6f403be9f726b360af2d7d7bf3b01a8b2525c2a4b` |

**PARE** se algum valor divergir.

---

## 2. Validar o backup externo em ambiente isolado
O backup contém dados pessoais e credenciais cifradas. Guarde-o em local protegido e com acesso restrito, e nunca o anexe em chamados ou chats.

**Pré-requisito: PostgreSQL 18.** O arquivo foi gerado pelo **pg_dump 18.7**. Um `pg_restore` mais antigo (ex.: 15) não lê o arquivo ("unsupported version in file header"). Um servidor mais antigo pode recusar parâmetros emitidos pelo dump 18 (ex.: `transaction_timeout`). Por isso, use os **binários portáteis do PostgreSQL 18** (pacote zip oficial para Windows, sem instalar serviço) num cluster **temporário**, ouvindo só em `localhost`, numa porta exclusiva (ex.: 55438).

1. **Integridade do arquivo:** anote nome, tamanho, data e SHA-256 (`Get-FileHash <arquivo> -Algorithm SHA256`). Faça uma segunda cópia protegida, offline.
2. **Catálogo** (já feito: 738 entradas). Confira também que existem as entradas de dados das tabelas críticas e anote as entradas de extensões, roles e permissões:
   ```bash
   <pg18>/bin/pg_restore --list <arquivo> > catalogo.txt
   grep -c ";" catalogo.txt
   grep -E "TABLE DATA \"condominio-bh\" (tb_fin_integracao_bancaria|tb_fin_cobranca_bancaria|tb_fin_receitas|tb_webhook_bancario_log|tb_auditoria_seguranca|\"tb-usuarios\")" catalogo.txt
   grep -Ei "EXTENSION|ROLE|ACL" catalogo.txt
   ```
   O cabeçalho do catálogo mostra `Dumped from database version` (versão do Neon) e `Dumped by pg_dump version` (18.7).
3. **Cluster temporário e isolado:**
   ```bash
   <pg18>/bin/initdb -D <pasta_temporaria>/pgdata18 -U postgres -A trust -E UTF8
   <pg18>/bin/pg_ctl -D <pasta_temporaria>/pgdata18 -o "-p 55438 -c listen_addresses=localhost" -l <pasta_temporaria>/pg18.log start
   <pg18>/bin/createdb -h localhost -p 55438 -U postgres b223_verificacao_backup
   ```
4. **Restauração** com log completo, sem parar no primeiro erro, para inventariar tudo:
   ```bash
   <pg18>/bin/pg_restore -h localhost -p 55438 -U postgres -d b223_verificacao_backup \
     --no-owner --no-privileges --verbose <arquivo> 2> restauracao.log
   grep -n "error" restauracao.log
   ```
   - **Aceitável:** erros só de extensões ou objetos específicos do Neon que não existem num PostgreSQL comum (ex.: extensões da plataforma), e nenhum erro em tabelas, dados, índices ou constraints do schema `"condominio-bh"`.
   - **PARE:** qualquer erro de `TABLE`, `TABLE DATA`, `INDEX`, `CONSTRAINT` ou `FK CONSTRAINT` das tabelas da aplicação.
5. **Comparar contagens.** Rode a consulta no banco restaurado e em produção (é só leitura), e compare:
   ```sql
   SELECT 'tb_fin_integracao_bancaria' AS tabela, count(*) FROM "condominio-bh".tb_fin_integracao_bancaria
   UNION ALL SELECT 'tb_fin_cobranca_bancaria', count(*) FROM "condominio-bh".tb_fin_cobranca_bancaria
   UNION ALL SELECT 'tb_fin_receitas', count(*) FROM "condominio-bh".tb_fin_receitas
   UNION ALL SELECT 'tb_webhook_bancario_log', count(*) FROM "condominio-bh".tb_webhook_bancario_log
   UNION ALL SELECT 'tb_auditoria_seguranca', count(*) FROM "condominio-bh".tb_auditoria_seguranca
   UNION ALL SELECT 'tb-usuarios', count(*) FROM "condominio-bh"."tb-usuarios";
   ```
   - **Integrações e cobranças:** devem ser iguais (há pouca escrita com o interruptor desligado).
   - **Auditoria e usuários:** podem ter crescido em produção depois do backup. Um número **menor** em produção é anomalia e exige investigação.
6. **Estrutura:** a de `tb_fin_integracao_bancaria` no banco restaurado deve ser igual à da seção 2.1 da pré-checagem, sem as colunas da B2.2 (o backup é anterior à migration).
7. **Desmontar:**
   ```bash
   <pg18>/bin/pg_ctl -D <pasta_temporaria>/pgdata18 -m fast stop
   ```
   Depois, apague `<pasta_temporaria>/pgdata18`, `catalogo.txt` e `restauracao.log` (os logs podem conter nomes de objetos e dados).

**Aprovação:** restauração sem erro nas tabelas da aplicação, contagens coerentes e SHA-256 registrado.

---

## 2B. Conferir o snapshot Neon (somente consulta, pelo console)
No console do Neon, projeto de produção → **Backup & Restore** (ou Snapshots), conferir:

| Campo | Esperado |
|---|---|
| Nome | `emorador-pre-b223-20261202` |
| Branch de origem | production |
| Criado em | 02/12/2026 00:29:44 BRT |
| Expiração | nunca |
| Status | disponível (pronto) |
| Tamanho | cerca de 45,27 MB |

Conferir também, nas configurações do projeto, a **janela de PITR** (histórico de restauração): 6 horas.

- **Nunca** use "restaurar" apontando para o branch de produção: isso substitui os dados atuais.
- **Teste opcional e recomendado:** restaurar o snapshot num **branch novo** (ex.: `ensaio-b223`). Isso prova que o snapshot é utilizável e cria o ambiente de ensaio da etapa 10 sem tocar em produção. Esse branch tem custo e dados reais: proteja o acesso e apague-o depois da homologação.

---

## 3. Pré-checagem de produção (somente leitura) pelo DBeaver
Arquivo: `precheck-producao-somente-leitura.sql`, com o hash conferido na etapa 1.

1. **Conexão dedicada:**
   - no DBeaver, clique com o botão direito na conexão de produção → **Copy**/**Paste**, e renomeie a cópia para **"NEON PROD (somente leitura)"**;
   - use **o mesmo usuário que vai aplicar a migration**, porque a seção 8 mede as permissões dele;
   - em **Edit Connection → General**, marque **"Read-only connection"**;
   - na barra de ferramentas, deixe o modo de transação em **Auto-commit**. O script abre a própria transação com `BEGIN; SET TRANSACTION READ ONLY;`, que precisa ser o primeiro comando dela.
2. **Preferências** (Window → Preferences → Editors → SQL Editor → SQL Processing):
   - "Blank line is statement delimiter" = **Never**;
   - "Error handling" = parar a execução;
   - em **Parameters**, desmarque "Enable parameters processing" (o SQL só usa `::tipo` e `:=`).
3. **Abrir o arquivo:** File → Open File → `precheck-producao-somente-leitura.sql`. Associe o editor à conexão **"NEON PROD (somente leitura)"**.
4. **Ajuste:** na seção 8.4, troque `'app_emorador'` pelo nome real do role da aplicação, se for outro.
5. **Executar:** **Execute SQL Script** (Alt+X). Cada SELECT abre uma aba de resultado, numerada como as seções.
6. **Conferir:**
   - seção 1: `transacao_somente_leitura = on`;
   - a última instrução executada (aba Output ou log) foi `ROLLBACK`.
7. **Exportar:** em cada aba, Export Data → CSV (ou Ctrl+A e copiar). Guarde com data e hora. Os resultados não contêm valores de credencial, só contagens, ids, provider, ambiente, flags e nomes de objetos.
8. Envie os resultados para análise (veja o **Anexo A**). **Nenhuma etapa seguinte começa antes da análise.**

---

## 4. Critérios de aprovação e interrupção da pré-checagem
Resumo na seção 10 (última aba) e nas seções de detalhe.

**SIGA** (todos obrigatórios):

| Verificação | Esperado |
|---|---|
| `versao_ok` | true (`server_version_num` ≥ 110000) |
| `eh_dono_ou_membro` | true (exigido por ALTER TABLE, COMMENT e CREATE TRIGGER) |
| `schema_create` | true (criação da função) |
| `banco_temp` | true (a verificação usa tabela temporária) |
| `auditoria_existe` | true |
| `replication_role_origin` | true |
| `colunas_b22_existentes` | 0 |
| `checks_conflitantes` | 0 |
| `triggers_existentes` | 0 (ou conhecidos e analisados antes) |
| `ativo_nulo` | 0 |
| Seção 2.1 | `client_id`, `client_secret_cifrado` e `ativo` com `is_nullable = NO` |
| Seções 3.2 e 3.6 | sem linhas |
| Seções 9.3 e 9.4 | sem locks de outras sessões na tabela; sem transação aberta há mais de 1 min |

**PARE** (não executar a migration) se:
- qualquer item SIGA falhar;
- alguma consulta der erro;
- a transação não estiver somente leitura;
- houver objetos da B2.2 já existentes (colunas, CHECK, função ou trigger). Isso indica aplicação parcial anterior e exige análise.

**DECISÃO registrada antes de seguir:**
- `incompativeis_ativas` > 0 (seção 6.2 lista ids e motivos):
  - depois da migration, qualquer UPDATE nessas linhas falha, inclusive o PUT de multa e juros;
  - opções: aceitar e desativar ou revogar essas integrações depois do deploy, ou adiar.
- `providers_invalidos` > 0: as linhas ativas entram no item anterior; as inativas não bloqueiam.
- `residuos` > 0: não bloqueia a migration; é tratado na etapa 9.

**Bloqueiam só a etapa 9 (resíduos), não a migration:**
- `triggers_auditoria` > 0;
- `regras` > 0;
- `auditoria_insert` diferente de true (seção 8.2).

---

## 4B. Ensaio da migration numa branch temporária do Neon

> **DISPENSADO por decisão do responsável pela implantação (02/12/2026).** A decisão e os riscos estão registrados no **Anexo D**. O procedimento fica abaixo como referência e para uso futuro.
**Objetivo:** executar a migration exatamente como será feita em produção, sobre uma cópia dos dados de produção de agora, e medir o resultado.
- **Escopo:** só banco de dados. Nenhum backend é conectado à branch, então não há comunicação com APIs bancárias.
- **Riscos:** a branch contém dados reais (incluindo credenciais cifradas). Restrinja o acesso e apague-a ao final.

**1. Criar a branch** (console Neon → projeto → Branches → **Create branch**):
- nome `ensaio-b223`;
- parent `production`;
- ponto: **Current point in time**, para refletir o estado da pré-checagem;
- com compute (read-write);
- se a opção de expiração automática existir, defina 24 h.

Anote o **endpoint** da branch (ex.: `ep-…`) mostrado em Connection Details com a branch `ensaio-b223` selecionada. Ele precisa ser diferente do endpoint de produção.

**2. Conexão DBeaver exclusiva:**
- nova conexão **"NEON ENSAIO b223"** com o host do endpoint da branch (credenciais da branch, que o console mostra);
- em General → Connection type: **Test** (cor verde). Recomendado: deixe a conexão de produção como **Production** (vermelha), com confirmação de execução;
- **antes de qualquer comando**, confira em Edit Connection → Main que o host é o endpoint `ensaio-b223`, e não o de produção. **PARE** se houver dúvida.
- Preferências iguais às da etapa 3: blank line = Never, parar em erro, parâmetros desativados.

**3. Linha de base na branch:** execute a pré-checagem (Alt+X). A seção 10 deve ser **idêntica** à de produção. Se divergir, **PARE**: a branch não é cópia fiel.

**4. Migration** (igual à etapa 5, só que na conexão de ensaio):
- abra `20261202000001-b2-2-eliminacao-credenciais.sql` (hash conferido);
- selecione de `DO $up$` (linha 85) até `$up$;` (linha 249) e execute com **Ctrl+Enter**;
- registre a **duração** (painel de estatísticas) e o NOTICE `B2.2 verificação: OK …` na aba Output.

**5. Verificação avulsa:** seção 3 do arquivo (linhas 258–371). Descomente numa aba nova, execute o `DO $v$ … $v$;` com Ctrl+Enter e confirme o NOTICE OK.

**6. Idempotência:** execute de novo **o mesmo** bloco `DO $up$` (passo 4). O esperado é o NOTICE OK, sem erro.

**7. Pré-checagem depois da migration.** Esperado:
- seção 10: `colunas_b22_existentes = 4`, `checks_conflitantes = 1`, `triggers_existentes = 1`, `incompativeis_ativas = 0`, `residuos = 1`;
- seções 4.1 a 4.3 e 9.2 **iguais** às do passo 3 (nenhum dado alterado);
- seção 3.1: `ck_fin_integracao_ativa_credenciais` com `convalidated = false` e comentário `b2.2.3`.

**8. Teste rápido do trigger, desfeito em seguida:**
```sql
BEGIN;
SELECT id, credenciais_geracao FROM "condominio-bh".tb_fin_integracao_bancaria;   -- esperado: geração 1
UPDATE "condominio-bh".tb_fin_integracao_bancaria SET multa_percentual = multa_percentual;  -- campo não sensível
SELECT id, credenciais_geracao FROM "condominio-bh".tb_fin_integracao_bancaria;   -- esperado: continua 1
UPDATE "condominio-bh".tb_fin_integracao_bancaria SET ambiente = ambiente || '';  -- não muda o valor
SELECT id, credenciais_geracao FROM "condominio-bh".tb_fin_integracao_bancaria;   -- esperado: continua 1
ROLLBACK;
```
Execute como script (Alt+X) na conexão de ensaio. Nada é gravado (termina em ROLLBACK).

**9. SequelizeMeta:** execute o bloco da seção 6 do arquivo (linhas 408–422) na branch e anote o NOTICE (tabela existente ou não). Isso antecipa o que acontecerá em produção.

**10. Encerramento:**
- registre as evidências na tabela abaixo;
- **apague a branch** `ensaio-b223` no console (Branches → … → Delete);
- remova a conexão "NEON ENSAIO b223" do DBeaver.

O ensaio integrado com backend e frontend (etapa 10) usa outra branch, criada na hora e com autorização própria.

**Critérios do ensaio:**
- **SIGA** (todos obrigatórios): passos 3 a 7 conforme o esperado; duração da migration de poucos segundos; nenhum erro.
- **PARE:**
  - qualquer erro ou NOTICE diferente de OK;
  - seção 10 da branch diferente da de produção antes da migration;
  - contagens alteradas pela migration;
  - segunda execução com erro.

| Evidência do ensaio | Valor |
|---|---|
| Endpoint da branch diferente do de produção (sim/não) | |
| Seção 10 antes (15 valores) = produção | |
| Duração da migration | |
| NOTICE da migration | |
| NOTICE da verificação avulsa | |
| Segunda execução (idempotência) | |
| Seção 10 depois (15 valores) | |
| Seções 4.x e 9.2 iguais antes e depois | |
| Teste do trigger (gerações) | |
| NOTICE do SequelizeMeta | |
| Branch apagada (data e hora) | |

---

## 5. Executar a migration pelo DBeaver (exige autorização expressa)
**Pré-requisitos:**
- etapas 1 a 4 aprovadas, com a análise dos resultados concluída;
- snapshot confirmado (etapa 2B);
- janela combinada;
- nenhum deploy em andamento;
- `BANKING_INTEGRATIONS_ENABLED` desligado.

1. Abra `20261202000001-b2-2-eliminacao-credenciais.sql` (hash conferido na etapa 1).
2. **Conexão:** a conexão de produção **gravável** (não a read-only), com o mesmo usuário, em **Auto-commit**.
3. **Execute somente a seção 2, o bloco `DO`:**
   - selecione da linha `DO $up$` (linha 85) até a linha `$up$;` (linha 249), inclusive;
   - **não** inclua as linhas `BEGIN;`, `SET LOCAL …` nem `COMMIT;` (82–84 e 250);
   - execute a seleção como um único comando: **Ctrl+Enter** (Execute SQL Statement).

   O bloco `DO` é atômico: aplica e verifica numa única execução. Se falhar, nada é aplicado e não sobra transação aberta.
   > Não execute o arquivo inteiro (Alt+X).
   > Se o DBeaver abrir a janela "Bind parameters", **cancele** e confira que o processamento de parâmetros está desativado (etapa 3, item 2).
4. **Resultado esperado:**
   - sucesso sem erro;
   - na aba **Output** (Ctrl+Shift+O, "Show server output"), o NOTICE `B2.2 verificação: OK (colunas, CHECK, função e trigger conferem).`
5. **Se der erro:**
   - nada foi aplicado; copie a mensagem completa e **pare**, sem repetir às cegas;
   - `55P03` (lock): outra sessão segurava a tabela. Confira as seções 9.3 e 9.4 da pré-checagem e tente de novo mais tarde;
   - mensagem `B2.2 verificação: …`: o banco tem algo diferente do esperado. Envie para análise.

---

## 6. Verificações posteriores à migration
1. **Verificação avulsa** (seção 3 do arquivo, linhas 258–371):
   - selecione as linhas entre `[BLOCO:verificacao]` e `[FIM:verificacao]`;
   - descomente com Ctrl+/. A verificação tolera diferenças de espaço;
   - execute o bloco `DO $v$ … $v$;` com Ctrl+Enter. Esperado: NOTICE `B2.2 verificação: OK …`;
   - não salve o arquivo com as linhas descomentadas.
2. **Reexecutar a pré-checagem** (etapa 3). Esperado:
   - `colunas_b22_existentes = 4`, `checks_conflitantes = 1` (o próprio CHECK), `triggers_existentes = 1`;
   - seção 3.1: `ck_fin_integracao_ativa_credenciais` com `convalidated = false` e comentário `b2.2.3`;
   - seção 2.1: `client_id` e `client_secret_cifrado` agora com `is_nullable = YES`;
   - **seções 4.1 a 4.3 idênticas às da pré-checagem anterior** (nenhum dado alterado);
   - seção 6.2: as mesmas linhas de antes.
3. **Gerações iniciais.** Esperado: uma única linha, `geracao = 1`.
   ```sql
   SELECT credenciais_geracao AS geracao, count(*) FROM "condominio-bh".tb_fin_integracao_bancaria GROUP BY 1;
   ```
4. **Reconciliação do SequelizeMeta** (seção 6, linhas 408–422): descomente o bloco `DO`, execute com Ctrl+Enter e anote o NOTICE (registrado ou inexistente).
5. **Smoke do backend atual (`95e7c7f`)** com o schema novo:
   - login;
   - tela de integrações (listagem 200, sem campos novos);
   - telas financeiras e boletos já emitidos;
   - **não** executar DELETE de integração nesta fase.
6. **Logs da Vercel por 15 a 30 minutos:** nenhum erro com SQLSTATE `23514`, `23502` ou `42703`.

**Aprovação:** itens 1 a 6 conformes. Divergência → etapa 8.

---

## 7. Deploy do backend e do frontend (exige autorização expressa)
**Pré-requisitos:** etapa 6 aprovada e autorização para merge, push e deploy.

1. **Variáveis na Vercel** (projeto do backend → Settings → Environment Variables → Production), conferindo só a presença, sem exibir valores:
   - `BANKING_INTEGRATIONS_ENABLED`: ausente ou diferente de `true`;
   - `INTEGRATION_ENCRYPTION_KEY`: presente, inalterada;
   - a B2.2 **não exige** variável nova.
2. **Branch de produção:** confirme em Settings → Git → Production Branch que é `main`.
3. **Regressão local no HEAD da branch:**
   ```bash
   npx jest
   TEST_PG_URL="<url do PostgreSQL local de teste>" npx jest --runInBand tests/pg
   ```
   Referência: 993 e 303 aprovados. Nunca aponte `TEST_PG_URL` para o Neon.
4. **Publicar:**
   ```bash
   git checkout main
   git merge --ff-only security/banking-b2-2     # sem commit de merge
   git diff --quiet 6913bfe HEAD -- src scripts && echo "código = 6913bfe"
   git push origin main
   ```
   Se a produção for publicada manualmente pela CLI, use `vercel --prod` a partir desse commit.
5. **Na Vercel:** o deployment de produção mostra o commit publicado com status Ready. Anote o id do deployment anterior (`95e7c7f`), para um eventual rollback.
6. **Frontend F2.2 (`e328de9a`):** publique o pacote preparado na VPS **depois** que o backend B2.2.3 estiver no ar e validado no item 7. Isso segue o procedimento do frontend e exige autorização própria.
7. **Smoke em produção** (com o interruptor desligado):
   - `GET /api/condominio/financeiro/integracao-bancaria` → 200 com `operacoes_bancarias_habilitadas: false`, sem campos `credenciais_*` nem `access_token_*`;
   - conectar (Inter, Itaú e Bradesco), testar, saldo e extrato → 503 `BANKING_DISABLED`;
   - login, telas financeiras e boletos existentes funcionando;
   - logs sem erros novos por 30 minutos.
   - **O DELETE não é testado em produção** sem decisão explícita: ele elimina credenciais reais. Veja a etapa 10.

---

## 8. Rollback por etapa

| Etapa | Situação | Ação |
|---|---|---|
| 1–4 | qualquer | nada a desfazer (nada foi alterado) |
| 5 | migration falhou | nada a desfazer: o bloco `DO` é atômico. Confirmar pela pré-checagem (`colunas_b22_existentes = 0`) |
| 5–6 | migration aplicada, mas há problema | **não reverter o schema**: ele é compatível com o `95e7c7f`, e o `down` da migration é deliberadamente não destrutivo. Corrigir para a frente. O snapshot só deve ser usado em desastre (abaixo) |
| 7 | problema no backend novo | Vercel → Deployments → deployment do **`95e7c7f`** → *Instant Rollback* / *Promote to Production*. Compatível com o banco migrado. Depois, alinhar o git com um `git revert` dos commits num novo commit em `main` (**sem** force push) |
| 7 | problema no frontend novo | voltar o pacote anterior do frontend na VPS. O backend B2.2.3 mantém o contrato compatível; os códigos novos que o frontend antigo não mapeia caem na mensagem genérica do proxy |
| 7 | revogações já feitas pelo backend novo | não voltam, por desenho (credenciais eliminadas). O `95e7c7f` funciona com linhas revogadas (não aparecem na listagem) |
| 9 | erro durante a eliminação de resíduos | `ROLLBACK` (o bloco aborta tudo em qualquer divergência) |
| 9 | depois do COMMIT | irreversível, por desenho |

**Regras:**
- O rollback do backend é **só** para o deployment do `95e7c7f`. **Nunca** para versões anteriores à B2.1 sem análise específica de contenção. A auditoria dos deployments antigos da Vercel continua pendente.
- **Restaurar o snapshot é só para desastre** (ex.: corrupção), e é uma decisão separada:
  - restaurar o snapshot `emorador-pre-b223-20261202` num **branch novo** do Neon, validar e só então trocar a conexão;
  - perdem-se **todas** as escritas posteriores a 00:29:44 de 02/12/2026;
  - credenciais eliminadas depois disso voltariam a existir;
  - o PITR cobre só 6 horas.

---

## 9. Credenciais residuais: inventário e eliminação (janela e autorização separadas)
Pré-requisitos: migration aplicada e verificada (etapa 6). Arquivo: `20261202000002-b2-2-credenciais-residuais.sql` (hash conferido).

**A. Inventário (somente leitura):**
1. Conexão read-only.
2. Execute a consulta da seção 1 (linha 47) e o bloco `[BLOCO:manifesto]` (linhas 61–72). Exporte o resultado.
3. O manifesto tem o formato `(id,geracao,'versao','sinais'),…`. Não contém valores nem hashes de credencial.
4. Revise os ids, providers e bits de presença, e **decida formalmente** quais eliminar. O manifesto é aceito inteiro ou refeito.
5. Recomendação: revogar ou trocar também as credenciais desses ids no portal de cada banco (a eliminação no e-Morador não as invalida no banco).

**B. Condições** (logo antes da eliminação):
- verificação avulsa da migration (etapa 6, item 1) com NOTICE OK;
- pré-checagem com `replication_role_origin = true`, `triggers_auditoria = 0` e `regras = 0`.

**C. Eliminação:**
1. Conexão **gravável** em **Auto-commit**, com as preferências da etapa 3.
2. Copie o bloco `[BLOCO:eliminacao]` (linhas 83–286) para um editor novo e descomente-o (Ctrl+/).
3. Substitua `/*MANIFESTO*/` pelo texto **exato** do manifesto aprovado.
4. Execute o script inteiro (Alt+X), de `BEGIN;` a `COMMIT;`.
5. Esperado: NOTICE `Credenciais residuais eliminadas, auditadas e conferidas: N linha(s).`, com N igual ao número de itens do manifesto.
6. **Qualquer erro:** execute `ROLLBACK;` imediatamente. Nada foi alterado.
   - `Manifesto divergente`: algo mudou depois do inventário (inclusive só `ultimo_erro` ou a expiração do token). Refaça o inventário e a decisão.
   - `Efeito colateral possível`: há trigger, regra ou modo de replicação inesperado. Analise antes de qualquer nova tentativa.
   - `Estado final divergente`: algo alterou o resultado dentro da transação. Investigue.
   - `55P03`: tabela em uso. Tente de novo em outro momento.
7. Durante a eliminação (milissegundos), gravações na tabela esperam o COMMIT.

**D. Verificação:**
- bloco `[BLOCO:verificacao]` (linhas 292–298) → `residuos = 0`;
- `SELECT count(*) FROM "condominio-bh".tb_auditoria_seguranca WHERE acao = 'integracao_credenciais_residuais_eliminadas' AND created_at > now() - interval '1 hour';` → N;
- pré-checagem → `residuos = 0`.

**Alternativa** ao DBeaver: o script `scripts/seguranca/b2-2-credenciais-residuais.js` faz o mesmo processo (inventário com manifesto assinado, depois `--eliminar` com frase de confirmação e host). Ele exige variáveis de conexão de produção na máquina que o executa, por isso o DBeaver é o caminho recomendado.

---

## 10. Checklist de homologação integrada com o frontend (F2.2, `e328de9a`)
**Onde:** o DELETE elimina credenciais reais e o par certificado/chave do Itaú só é validado com o interruptor ligado. Por isso, a homologação deve rodar num **ambiente de ensaio**:
- o branch Neon restaurado do snapshot (etapa 2B), com a migration da etapa 5 aplicada nele (serve também de **ensaio da migration**);
- um Preview da Vercel do backend B2.2.3 apontando para esse branch;
- o frontend F2.2 de homologação apontando para esse Preview;
- dados de teste e credenciais fictícias.

Em produção, valide só os itens marcados com (P).

- [ ] (P) Listagem: integrações ativas, `situacao` correta, `operacoes_bancarias_habilitadas: false`, botão **Conectar oculto**.
- [ ] (P) Conectar, testar, saldo e extrato com o interruptor desligado: mensagem do 503 `BANKING_DISABLED` exibida.
- [ ] Desativar: texto de confirmação **aprovado na F2.2** (neutro, sem prometer eliminação imediata); pedido de `senha_atual`.
- [ ] Desativar, senha correta: 200 com `codigo: BANKING_CREDENTIALS_REVOKED` e `credenciais_eliminadas: true`; mensagem do proxy conforme a F2.2 (não diz que as credenciais "permanecem armazenadas"); a integração some da listagem.
- [ ] Desativar de novo (idempotente): 200 com a mesma mensagem.
- [ ] Senha ausente ou errada: 422 com a mensagem correta. Cinco erros: 429 com o tempo de espera (`Retry-After`).
- [ ] Id de outro condomínio: 404 "Integração não encontrada."
- [ ] 409 `BANKING_OPERACAO_EM_ANDAMENTO` e 503 `BANKING_REVOCATION_UNAVAILABLE`: mensagens fixas mapeadas no proxy.
- [ ] Reconectar depois de revogar: exige todas as credenciais de novo (no ensaio, com o interruptor ligado e credenciais fictícias de sandbox).
- [ ] Itaú: só certificado ou só chave → 422 "Envie o certificado e a chave privada juntos, ou nenhum dos dois." (no ensaio, com o interruptor ligado); a UI exige os dois juntos.
- [ ] (P) `status_conexao` `revogada` nunca exibido; integração revogada não aparece.
- [ ] (P) Nenhuma credencial, token, id externo ou texto bruto do banco em telas, respostas do proxy ou logs do PHP.
- [ ] (P) Boletos e cobranças já emitidos continuam consultáveis (histórico preservado).
- [ ] Pendências F2.2 de `contrato-api-bancaria-b2-2-3.md`, seção 6, todas concluídas no `e328de9a`.

---

## Anexo A: resultados da pré-checagem para análise
Envie, em texto ou CSV, **todas** as abas, na numeração do arquivo:

| Seção | Conteúdo | Observação |
|---|---|---|
| 1 | versão, banco, usuário, somente leitura | o nome do usuário pode ser substituído por `<usuario>` |
| 2.1–2.3 | colunas, colunas B2.2, tamanho, RLS | — |
| 3.1–3.7c | constraints, FKs, índices, triggers, função, triggers e regras da auditoria, `session_replication_role`, dependências | — |
| 4.1–4.3 | distribuição por ativo, provider, ambiente e status | — |
| 5 | providers inválidos (ids) | — |
| 6.1–6.2 | incompatíveis com o CHECK (ids e motivos) | — |
| 7.1–7.2 | resíduos (ids e flags de presença) | sem valores |
| 8.1–8.4 | permissões e privilégios | nomes de roles podem ser substituídos por apelidos consistentes |
| 9.1–9.4 | premissas, histórico financeiro, locks, transações longas | o `application_name` pode ser omitido |
| 10 | resumo (uma linha) | **obrigatório** |

Nenhuma dessas consultas retorna credenciais, tokens, certificados ou `ultimo_erro`. Não envie o backup nem o arquivo de log da restauração.

---

## Anexo B: resultado da validação do backup e cópias de referência (02/12/2026)

### Backup externo (`dump-neondb-202612020056`)
| Item | Resultado |
|---|---|
| SHA-256 (antes e depois da validação) | `83235ce1eb5691a99edacce033f7f2610d225c4f3e4b3bd916deea485f16f07e` (inalterado) |
| Formato e versões | CUSTOM, gzip (extensão `.sql` enganosa); pg_dump 18.7, servidor 18.7 |
| TOC | 738 entradas: 733 listáveis mais 5 internas. Inclui 80 TABLE e 80 TABLE DATA, 69 SEQUENCE, 95 CONSTRAINT, 36 INDEX, 13 FK, 150 ACL, 2 SCHEMA (`condominio-bh`, `s-sitios`) e 1 TYPE. Nenhuma extensão, função, trigger, policy ou role |
| Ambiente | cluster PostgreSQL 18.7 portátil e temporário, só em localhost, porta exclusiva; removido ao final |
| Restauração | `--no-owner --no-privileges`: **6 erros**, todos por falta do schema `public` no arquivo (detalhes abaixo) |
| Estrutura | 80 tabelas, 69 sequências, 95 PK/UNIQUE e 12 de 13 FKs, todas validadas; 131 índices válidos e aprovados no `amcheck` (`bt_index_check` com `heapallindexed`); nenhuma sequência atrás do maior id |
| Estado anterior à B2.2.3 | confirmado: `client_id`, segredo, `ativo` e `provider` NOT NULL; sem colunas, CHECK, função ou trigger da B2.2 |

Os 6 erros:
1. **`"condominio-bh".tb_consumo_tipo`:** a coluna `tipo_cobranca` usa **`public.tipo_cobranca_enum`**, ausente do arquivo. Isso gerou 5 erros em cascata: tabela, sequência, default, dados e PK. Num diagnóstico local, com um enum de mesmos rótulos, as **7 linhas foram restauradas íntegras**.
2. **FK `fk_fin_inadimplencia_receita`:** aponta para **`public.tb_fin_receitas`**, ausente do arquivo. `tb_fin_inadimplencia` tem 0 linhas, então nenhum dado é afetado.

**Limitação formal registrada:** o backup externo é **parcial** (sem o schema `public`).
- **A cópia completa de referência é o snapshot Neon `emorador-pre-b223-20261202`.** O operador o conferiu: 45,27 MB, sem expiração, branch production.
- O backup externo cobre integralmente as tabelas alteradas pela B2.2.3 (`tb_fin_integracao_bancaria`, cobranças, receitas e auditoria).
- Uma tentativa posterior de backup completo não gerou arquivo.
- Itens no backlog (`docs/seguranca/backlog-seguranca.md`).

### Linha de base (pré-checagem executada no banco restaurado)
| Medida | Valor |
|---|---|
| Integrações | 1 no total; 0 ativas; 1 inativa (id 2, `inter`/`sandbox`, `status_conexao = erro`) |
| Incompatíveis com o novo CHECK | 0 (ativas: 0) |
| Providers inválidos / `ativo` nulo | 0 / 0 |
| Resíduos | 1: id 2, com client_id, segredo, certificado, chave, token e `ultimo_erro` presentes |
| Cobranças (`tb_fin_cobranca_bancaria`) | 48 = integração inativa (1 emitida, 4 erro, 4 paga) + sem integração vinculada (6 emitida, 7 erro, 26 paga) |
| `tb_fin_receitas` | 281 |
| `tb_auditoria_seguranca` | 1 |
| `tb-usuarios` | 90 |
| `tb_login_tentativa` | 8 |
| `tb_webhook_bancario_log` | 0 |
| `tb_fin_inadimplencia` | 0 |
| Totais | `condominio-bh`: 70 tabelas / 4.387 linhas; `s-sitios`: 10 tabelas / 64 linhas |
| Resumo da seção 10 | colunas B2.2 0, CHECK 0, triggers 0, `triggers_auditoria` 0, `regras` 0 |

Na pré-checagem de produção, **as permissões (seção 8) são as que valem**. No banco local o usuário era superusuário, então a seção 8 local não serve de referência.

### Critérios da etapa 2
- [x] SHA-256 registrado e inalterado.
- [x] Catálogo íntegro (738 entradas).
- [x] Restauração das tabelas que a B2.2.3 altera, sem erro.
- [x] Índices e constraints validados (`amcheck`).
- [x] Cópia completa de referência: snapshot Neon.
- [ ] Backup externo completo, com `public`: **pendente (backlog)**. Aceito como limitação pelo responsável pela implantação.

---

## Anexo C: pré-checagem de produção (02/12/2026, 11h24)
Executada pelo operador no DBeaver, em conexão somente leitura, com o arquivo `precheck-producao-somente-leitura.sql` (SHA-256 `dce5aa124b7f2ba649204bebd0157fcfd5c5535bafac25f34cffe4d3f21e669a`).

**Resultados informados pelo operador (resumo):**

| Item | Informado | Linha de base do backup | Situação |
|---|---|---|---|
| Versão / usuário | PostgreSQL 18.7 / dono da tabela | 18.7 / dono da tabela | conforme |
| Transação somente leitura | on | — | conforme |
| Execução | 36 comandos, 0 registros alterados | — | conforme |
| Seção 10 (15 indicadores) | "todos conforme o esperado" | — | **valores pendentes** |
| Integrações | 1: Inter sandbox, inativa, `erro` | id 2, Inter sandbox, inativa, `erro` | conforme (id não informado) |
| Resíduos | 1 registro | 1 (id 2) | conforme (id e flags não informados) |
| Cobranças | 48, distribuição idêntica | 48 | conforme |
| Providers inválidos / incompatíveis ativas | 0 / 0 | 0 / 0 | conforme |
| Objetos da B2.2 | nenhum | nenhum | conforme |
| Locks na tabela / transações longas | 0 / 0 | — | conforme no momento (repetir antes da migration em produção) |

**Evidências indispensáveis ainda não apresentadas** (sem elas, os itens correspondentes não estão validados):
1. **A linha completa da seção 10**, com os 15 valores: `versao_ok`, `eh_dono_ou_membro`, `schema_create`, `banco_temp`, `auditoria_existe`, `replication_role_origin`, `triggers_auditoria`, `regras`, `colunas_b22_existentes`, `checks_conflitantes`, `triggers_existentes`, `ativo_nulo`, `providers_invalidos`, `incompativeis_ativas` e `residuos`.
2. **A seção 7.2** (uma linha): `id` (esperado 2), as seis flags de presença e `updated_at` (esperado igual ao do backup, 2026-11-25 11:47:54-03). Isso confirma que o resíduo é o mesmo e não mudou desde o backup.

**Dispensáveis nesta fase** (já cobertas pela seção 10 ou relevantes só para etapas posteriores):
- seções 2.1, 3.x e 9.1 (cobertas por `colunas_b22_existentes`, `checks_conflitantes` e `triggers_existentes`);
- seções 8.2 e 8.4: exigidas **antes da etapa 9** (resíduos) e da etapa 7, não da migration.

---

## Anexo D: decisão de dispensar o ensaio (etapa 4B) e portão final antes da migration

### Decisão (02/12/2026)
O responsável pela implantação **dispensou o ensaio isolado da migration** numa branch temporária do Neon e decidiu seguir diretamente para a preparação da migration em produção. A decisão se apoia em:
- snapshot completo do Neon `emorador-pre-b223-20261202`, sem expiração;
- backup externo validado em ambiente isolado (parcial, sem o schema `public`; ver Anexo B);
- pré-checagem de produção favorável (Anexo C);
- migration testada em PostgreSQL 18 real nas suítes automatizadas (instalação do zero, atualização de versões anteriores, adulterações, idempotência e atomicidade).

### Riscos aceitos e mitigação
| Risco | Mitigação |
|---|---|
| Primeira execução da migration no ambiente Neon real (comportamento específico da plataforma, como permissão para tabela temporária ou criar função) | a pré-checagem mede `eh_dono_ou_membro`, `schema_create` e `banco_temp`; o bloco `DO` é **atômico**: qualquer erro desfaz tudo, sem estado parcial |
| Interpretação do script pelo DBeaver (divisão por linhas em branco, parâmetros) | executar **só a seleção** do bloco `DO` com Ctrl+Enter; preferências da etapa 3; um erro de sintaxe não aplica nada |
| Espera por lock na tabela de integração | `lock_timeout` de 5 s dentro do bloco; reavaliar locks e transações longas imediatamente antes |
| Diferença entre o estado real e o testado | a verificação estrutural roda **dentro** do bloco antes de concluir; divergência = nada aplicado |
| Necessidade de voltar ao estado anterior | o schema novo é compatível com o backend `95e7c7f` (não é preciso reverter); restaurar o snapshot é só para desastre, num branch novo (ver etapa 8) |
| Sem ensaio da reconciliação do `SequelizeMeta` | o bloco é idempotente e só registra (ou informa a ausência); executado depois da migration |

### Portão final (imediatamente antes da migration)
Executar a pré-checagem **uma vez** (conexão somente leitura, Alt+X) e enviar só:
1. **Seção 10** (linha completa, 15 valores). Esperado:
   - `versao_ok`, `eh_dono_ou_membro`, `schema_create`, `banco_temp`, `auditoria_existe` e `replication_role_origin` = true;
   - `triggers_auditoria`, `regras`, `colunas_b22_existentes`, `checks_conflitantes`, `triggers_existentes`, `ativo_nulo`, `providers_invalidos` e `incompativeis_ativas` = 0;
   - `residuos` = 1.
2. **Seção 7.2** (uma linha): id 2, as seis flags presentes e `updated_at` = 2026-11-25 11:47:54-03.
3. **Seções 9.3 e 9.4:** 0 linhas (sem locks na tabela e sem transação aberta há mais de 1 min).

Conferências do operador:
- **snapshot** `emorador-pre-b223-20261202` disponível no console Neon (status pronto, sem expiração);
- **SHA-256** do arquivo da migration extraído do commit = `2534097efd74da091fbc6c91e9303beb0b34e527bed4f01cd59c9a5d61004684`.

**SIGA** somente com os itens 1 a 3 conforme, as duas conferências feitas e a **autorização final expressa** para alterar produção.

### Resultado do portão final (02/12/2026, 11:57): APROVADO
Executado pelo operador com `portao-final-somente-leitura.sql` (versionado nesta pasta), em conexão somente leitura.

| Item | Resultado | Esperado |
|---|---|---|
| G1 (seção 10) | true, true, true, true, true, true, 0, 0, 0, 0, 0, 0, 0, 0, 1 | idem |
| G2 (seção 7.2) | resíduo id 2, Inter sandbox, inativo, `erro`; inalterado (confirmado em G5) | id 2, `updated_at` 2026-11-25 11:47:54-03 |
| G3 / G4 | 0 / 0 linhas | 0 / 0 |
| G5 | 9 indicadores true, incluindo `portao_aprovado` | todos true |
| Execução | 11 comandos, 0 registros alterados | somente leitura |
| SHA-256 da migration | OK (`2534097e…d61004684`); linhas 85 e 249 conferidas | idem |
| Snapshot | `emorador-pre-b223-20261202` conferido antes (45,27 MB, sem expiração); rever no console imediatamente antes da execução | disponível |

**Pendências indispensáveis para a migration:** nenhuma técnica. Falta só a **autorização final expressa** para alterar produção. Se passar mais de 15 minutos entre o portão e a execução, rode de novo só a G5.

### Execução definitiva e conferências (depois da autorização)
1. Migration: etapa 5 (seleção das linhas 85–249, Ctrl+Enter, conexão gravável, Auto-commit).
   - Esperado: NOTICE `B2.2 verificação: OK …`.
   - Um NOTICE `schema "pg_temp" does not exist, skipping` antes dele é benigno.
2. Verificação estrutural avulsa, extraída sem edição manual (Git Bash, na pasta dos arquivos extraídos):
   ```bash
   sed -n '259,370p' 20261202000001-b2-2-eliminacao-credenciais.sql | sed 's/^-- \{0,1\}//' > verificacao-pos-migration.sql
   ```
   Abrir na conexão **gravável** (usa tabela temporária de sessão), Ctrl+A e Ctrl+Enter. Esperado: NOTICE OK.
3. Conferência de dados: `pos-migration-somente-leitura.sql` (conexão somente leitura, Alt+X). Esperado: **`migracao_aprovada = true`**. Antes da migration essa consulta falha, porque as colunas ainda não existem.
4. SequelizeMeta:
   ```bash
   sed -n '409,421p' 20261202000001-b2-2-eliminacao-credenciais.sql | sed 's/^-- \{0,1\}//' > sequelizemeta.sql
   ```
   Conexão gravável, Ctrl+A e Ctrl+Enter; anotar o NOTICE.
5. Smoke do backend `95e7c7f` e logs da Vercel por 15 a 30 minutos (23514, 23502, 42703).

### Recuperação em caso de falha
| Situação | Ação |
|---|---|
| Erro na execução do bloco `DO` | nada foi aplicado (atômico). Conferir com a pré-checagem (`colunas_b22_existentes = 0`), registrar a mensagem e **parar** para análise. Não repetir às cegas |
| `55P03` (lock) | nada foi aplicado. Reavaliar as seções 9.3 e 9.4 e tentar de novo em outro momento |
| Migration aplicada, mas a verificação posterior diverge | **não reverter o schema** (compatível com o `95e7c7f`; o `down` é não destrutivo). Registrar e analisar |
| Problema grave na aplicação depois da migration | o backend em produção (`95e7c7f`) continua compatível. Avaliar logs (23514, 23502, 42703) |
| Desastre (corrupção ou perda de dados) | restaurar o snapshot `emorador-pre-b223-20261202` num **branch novo**, validar e só então trocar a conexão. Perde as escritas posteriores à criação do snapshot e exige decisão própria |

---

## Anexo E: migration em produção e portão do deploy do backend (02/12/2026)

### E.1 Evidências da migration (informadas pelo operador)
| Item | Resultado | Esperado | Situação |
|---|---|---|---|
| Execução do bloco `DO $up$` (linhas 85–249) | sucesso; NOTICE `B2.2 verificação: OK (colunas, CHECK, função e trigger conferem).` | NOTICE `B2.2 verificação: OK …` | **conforme** (duração não aferida: exceção E.2-1) |
| Verificação estrutural avulsa | OK | NOTICE OK | conforme |
| SequelizeMeta | NOTICE `SequelizeMeta reconciliado em "SequelizeMeta"`; tabela `public."SequelizeMeta"` (confirmado pelo operador) | NOTICE de registro ou de inexistência | **conforme** |
| `pos-migration-somente-leitura.sql` | 10 indicadores true, incluindo `migracao_aprovada` | todos true | **conforme** |
| Cobranças | 48 (7 emitidas, 11 com erro, 30 pagas) | 48 (7/11/30) | conforme |
| Integração id 2 | inativa, `erro`, geração 1, resíduo preservado | idem | conforme |
| CHECK `ck_fin_integracao_ativa_credenciais` | criado, `NOT VALID`, versão `b2.2.3` | idem | conforme |
| Trigger `trg_fin_integracao_geracao` | habilitado (`O`) | `O` | conforme |

Nota sobre o schema da SequelizeMeta: `sequelizemeta.sql` resolve
`COALESCE(to_regclass('public."SequelizeMeta"'), to_regclass('"condominio-bh"."SequelizeMeta"'))`,
e o `regclass` sai sem schema quando a tabela está num schema do `search_path`. O operador confirmou
`public` com esta consulta (somente leitura):

```sql
SELECT to_regclass('public."SequelizeMeta"') IS NOT NULL          AS em_public,
       to_regclass('"condominio-bh"."SequelizeMeta"') IS NOT NULL AS em_condominio_bh,
       current_setting('search_path')                             AS search_path;
```

Estado de produção logo depois da migration: **schema B2.2.3 aplicado**, backend `95e7c7f` (compatível), interruptor bancário **desligado** e resíduo id 2 **preservado** (eliminação não autorizada). O estado depois do deploy está em E.3.

### E.2 Portão do deploy do backend (todos obrigatórios)
| # | Item | Situação |
|---|---|---|
| 1 | Texto do NOTICE da migration e duração | **exceção aceita** pelo operador: NOTICE conforme; duração **não aferida** (não há reexecução para medir) |
| 2 | NOTICE do SequelizeMeta (tabela usada) | **conforme**: `public."SequelizeMeta"` |
| 3 | Testes funcionais do backend atual (`95e7c7f`) sobre o schema novo: login; tela de integrações (listagem 200, situação `inativa`, sem campos novos, Conectar oculto); telas financeiras e boletos existentes | **conforme** (homologação funcional aprovada pelo operador) |
| 4 | Logs da Vercel por pelo menos 30 min depois da migration: nenhum erro com SQLSTATE `23514`, `23502` ou `42703` e nenhum 500 novo | **exceção aceita** pelo operador: requisições financeiras HTTP 200; há um HTTP 500 na foto do usuário, problema de arquitetura conhecido, fora do escopo da B2.2.3 e a tratar depois. Os detalhes desse 500 **não foram analisados** (risco aceito). A B2.2 (`95e7c7f..6913bfe`) não altera código de foto ou avatar |
| 5 | Vercel, sem exibir valores: `BANKING_INTEGRATIONS_ENABLED` ausente ou diferente de `true`; `INTEGRATION_ENCRYPTION_KEY` presente; nenhuma variável nova | **conforme**: `BANKING_INTEGRATIONS_ENABLED` inexistente; `INTEGRATION_ENCRYPTION_KEY` presente em Production, sem alteração. Ausente = desligado: `habilitado()` em `src/integrations/shared/bankingGuard.js` só aceita o valor exato `'true'` (coberto em `tests/bankingGuard.test.js`) |
| 6 | Vercel: Production Branch = `main`; id do deployment atual (`95e7c7f`) anotado para o rollback | deployment atual `95e7c7f`, branch `main`, Ready (rollback); Production Branch = `main` **conforme** (conferido pelo operador no painel, Settings → Git) |
| 7 | `git fetch origin` e `git log --oneline HEAD..origin/main` vazio (main remota não andou) | **conforme** em 02/12/2026 14:40: `origin/main` = `main` = `95e7c7f`, ancestral do HEAD (fast-forward possível). Repetido imediatamente antes do E.3, às 14:54: sem avanço, **conforme**. |
| 8 | Regressão local no HEAD da branch: **998 aprovados** (`npx jest`) e **303 aprovados** (`tests/pg`, PostgreSQL local), 0 falhas | **conforme** (executado em 02/12/2026 no `3d9093e` e reexecutado no `4cefbcf` depois da recuperação abaixo; o código é idêntico ao `6913bfe`) |
| 9 | Autorização expressa para merge, push e deploy | **recebida** em 02/12/2026 (merge fast-forward, push para `main` e deploy do backend; sem frontend, sem etapa 9, sem reativação bancária) |

Outros pontos conferidos para a publicação: o deploy não aplica migrations (sem script de build nem
migração no boot; `vercel.json` usa `@vercel/node` em `server.js`) e não altera o banco.

Ocorrência (02/12/2026, 14:24:39): um *restore* acionado por engano no editor regravou 60 arquivos do
working tree com uma versão antiga (próxima de `b115f92`). O git não foi afetado: o índice estava
inalterado desde 12:19 e o reflog estava íntegro. O estado foi preservado em `stash@{0}` ("worktree 14:24
regredido (restore acidental)") e no patch `worktree-1424-regredido.patch` (pasta local de implantação, fora do repositório)
(SHA-256 `70d9fd9d…c559`, idêntico ao stash). Depois o working tree foi restaurado para o `4cefbcf`:
`git fsck` sem erros, árvore limpa, `src` e `scripts` = `6913bfe`. Stash e patch ficam mantidos até
autorização para descartá-los.

### E.3 Publicação (depois do portão E.2)
```bash
git checkout main
git merge --ff-only security/banking-b2-2
git diff --quiet 6913bfe HEAD -- src scripts && echo "codigo = 6913bfe"
git push origin main
```
Na Vercel: confirme o deployment de produção **Ready** no commit do HEAD publicado. Se a produção for publicada manualmente, use `vercel --prod` a partir desse commit.

#### Resultado da publicação (02/12/2026)
| Item | Resultado |
|---|---|
| Pré-publicação (14:54) | `origin/main` = `main` = `95e7c7f` sem avanço; fast-forward possível; `npx jest` 998 aprovados; árvore limpa |
| Fast-forward | `main` `95e7c7f..5526a03` (12 commits); `src` e `scripts` = `6913bfe` |
| Push | feito pelo **operador**. O push desta estação travou sem enviar nada, porque o `credential.helper` vazio no gitconfig do usuário anula o gerenciador de credenciais. O processo foi encerrado e o remoto conferido inalterado antes do push do operador |
| `origin/main` (15:14, `git ls-remote` e `git fetch`) | `5526a03947039a042b3cfeadbfb6947bb3254f5c` = `main` local; código = `6913bfe` |
| Vercel (operador) | deployment do `5526a03`, branch `main`, ambiente **Production**, status **Ready** |
| Rollback disponível | deployment do `95e7c7f` (E.5) |
| Fora desta publicação | frontend F2.2, etapa 9 (resíduos), novas migrations, `BANKING_INTEGRATIONS_ENABLED` |
| Push de documentação (operador) | `main` `5526a03..c242a02`, só o runbook. Às 15:22: `origin/main` = `main` = `c242a02fc979ae4561e68ec88f818c87db6c2b86`, sem divergência; `src` e `scripts` = `6913bfe`; `git fsck` sem erros. O redeploy da Vercel publica o mesmo código |
| Vercel (operador), redeploy da documentação | deployment do `c242a02`, branch `main`, ambiente **Production**, status **Ready**, build de 22 s. É o deployment atual de produção, com o mesmo código do `5526a03` (`6913bfe`) |

Estado atual de produção: backend B2.2.3 (deployment do **`c242a02`**, mesmo código do `5526a03`, `6913bfe`),
schema B2.2.3, interruptor bancário **desligado** (`BANKING_INTEGRATIONS_ENABLED` inexistente) e resíduo id 2
**preservado**. Homologação do backend **concluída** (E.6.1). Frontend F2.2 (`e328de9a`) **publicado e
homologado** em 02/12/2026 às 16:35:14 BRT (E.6.3).

### E.4 Smoke pós-deploy (interruptor desligado)
Sondagem HTTP não destrutiva (02/12/2026 15:14, só GET, sem credenciais, sem POST/DELETE e sem acesso ao banco):

| Rota | Resposta |
|---|---|
| `GET /api/condominio/financeiro/integracao-bancaria` | 403 `Forbidden` (≈0,36 s) |
| `GET …/integracao-bancaria/2/saldo` | 403 `Forbidden` (≈0,26 s) |
| `GET …/integracao-bancaria/2/extrato` | 403 `Forbidden` (≈0,28 s) |
| `GET /api/rota-inexistente-smoke` | 403 `Forbidden` (≈0,25 s) |

Todas vieram com `server: Vercel` e `x-vercel-mitigated: deny`, ou seja, o **Firewall da Vercel** barra o
acesso direto desta estação antes da função, como já fazia antes do deploy. A sondagem prova só que a
borda está no ar e que o firewall está ativo. **Não** prova o comportamento do backend, e o firewall não foi
contornado. A validação funcional fica com os itens abaixo, pelo frontend/proxy autorizado.

- [x] Login e telas financeiras normais. **Conforme**: homologação funcional do e-Morador sobre o backend
  `5526a03` concluída pelo operador em 02/12/2026; todas as funcionalidades testadas na aplicação funcionaram.
- [x] GET de integrações: 200 com `operacoes_bancarias_habilitadas: false`, sem campos sensíveis; Conectar oculto. **Conforme**: H1 (para o condomínio 282, `situacao` correta é `sem_integracao`).
- [x] Conectar (Inter, Itaú e Bradesco), testar, saldo e extrato: 503 `BANKING_DISABLED`. **Conforme**: H2 (UI + testes automatizados) e o 503 real no PDF do boleto (H4).
- [x] `pos-migration-somente-leitura.sql`: continua `migracao_aprovada = true`. **Conforme**: H3 (15:23) e H5 (15:52).
- [x] Logs da Vercel sem erros novos (o 500 conhecido da foto do usuário é exceção, E.2-4). **Conforme com ressalva temporal**: H4.
- [ ] **Não** testar desativação (DELETE) em produção: ela elimina credenciais.

### E.5 Rollback do deploy
- Vercel → Deployments → deployment do **`95e7c7f`** → *Instant Rollback* / *Promote to Production*. É compatível com o schema B2.2.3 (testado).
- Depois, alinhar o git com um `git revert` em `main`, **sem** force push.
- **Nunca** voltar para deployments anteriores à B2.1.

### E.6 Etapas seguintes (cada uma com autorização própria)

#### E.6.1 Concluir a homologação do backend `5526a03` (fecha o E.4)
Tudo em produção, com o interruptor desligado e **sem** DELETE. O acesso é pelo e-Morador e pelo proxy
autorizado: o Firewall da Vercel bloqueia o acesso direto, e isso não deve ser contornado.

| # | Verificação | Como obter a evidência (sem exibir segredos) |
|---|---|---|
| H1 | GET de integrações | Tela de integrações aberta com as DevTools (aba Rede) ou log do proxy PHP: status 200, `operacoes_bancarias_habilitadas: false`, integração id 2 ausente ou `inativa`, **nenhuma** chave `credenciais_*`, `access_token_*`, `client_secret*`, `certificado*` ou `chave_privada*`; botão Conectar oculto |
| H2 | Interruptor desligado | Se a tela permitir (ou por chamada do proxy com sessão de síndico ou admin): Conectar, testar, saldo e extrato → 503 `BANKING_DISABLED`, com a mensagem fixa do proxy. Se o botão estiver oculto e não houver caminho pela UI, registrar "não exercitável pela UI" e anexar o teste automatizado `tests/bankingGuard.test.js` como evidência |
| H3 | Dados intactos | `pos-migration-somente-leitura.sql` (DBeaver, conexão SOMENTE LEITURA, Alt+X) → `migracao_aprovada = true`, ainda 48 cobranças (7/11/30) e id 2 inativa com resíduo preservado |
| H4 | Logs | Vercel → Logs, do horário do deploy do `5526a03` em diante, por ≥ 30 min de uso: nenhum 500 além do conhecido da foto; nenhuma ocorrência de `23514`, `23502`, `42703`, `BANKING_` com status 5xx inesperado ou `FUNCTION_INVOCATION_FAILED` |
| H5 | Histórico preservado | Boletos e cobranças já emitidos continuam consultáveis (item (P) da etapa 10) |

Resultado esperado de H1 em produção: a listagem filtra `ativo = true` e a única integração (id 2) está
inativa, então a resposta deve ser `data: []`, com `situacao` `inativa` e
`operacoes_bancarias_habilitadas: false`. Os campos de cada item vêm de uma lista fixa
(`_serializar` no controller `integracaoBancariaController.js`), sem colunas cifradas nem
`credenciais_*`/`access_token_*`.

Evidência automatizada (02/12/2026 15:2x, código = `6913bfe`, idêntico ao publicado): `npx jest`
`tests/bankingGuard.test.js`, `bankingOperacoesHabilitadas`, `bankingSanitizacaoEstados`,
`bankingContencao` e `bankingCodigosSigilo` → **130 aprovados, 0 falhas**. Cobrem:
- o interruptor fail-closed, inclusive com a variável ausente;
- o sinal `operacoes_bancarias_habilitadas` vindo só de `habilitado()`;
- conectar, testar, saldo e extrato → 503 `BANKING_DISABLED` antes de qualquer processamento;
- mensagens neutras, sem texto do banco;
- listagem sem token → 401 e morador → 403.

Isso sustenta H1 e H2 **no código**, mas não dispensa a evidência de produção de H1, H3, H4 e H5.

Execução de H3 (operador, 02/12/2026 15:23): `pos-migration-somente-leitura.sql` reexecutado em produção,
**11 instruções** (bate com o script: BEGIN, SET TRANSACTION, 2 SET LOCAL, 3 consultas P1, 2 consultas P2,
veredito P3 e ROLLBACK), **0 registros alterados** e **295 ms**. **Veredito ainda não conferido**: falta
registrar a linha P3 (`migracao_aprovada` e os 9 indicadores) e os números de P2 (48 cobranças 7/11/30; id 2
inativa, `erro`, geração 1). H3 segue **pendente** até essa conferência.

#### Resultados de H1–H5 (operador, 02/12/2026)
| # | Resultado | Situação |
|---|---|---|
| H1 | Chrome DevTools, requisição `integracoes-financeiras.php` (proxy): HTTP 200 `{"data":[],"situacao":"sem_integracao","operacoes_bancarias_habilitadas":false}`; nenhum campo sensível | **conforme, sem ressalva**. `sem_integracao` é o valor do contrato para um condomínio **sem nenhuma linha** em `tb_fin_integracao_bancaria` (`situacaoBancaria.js`). O teste usou o condomínio **282**; a única integração (id 2, inativa) pertence ao condomínio **277** (ambiente de desenvolvimento), conferido pelo operador com a consulta abaixo. Logo, 282 não tem integração e o retorno está correto |
| H2 | Botão Conectar oculto; mensagem "A integração bancária está temporariamente desativada" exibida. O 503 não é exercitável pela UI | **conforme**: UI em produção + 130 testes automatizados sobre o código publicado (acima) |
| H3 | Execução das 15:23: `somente_leitura`, `colunas_ok`, `check_ok`, `trigger_ok`, `geracoes_iniciais_ok`, `integracoes_inalteradas`, `cobrancas_inalteradas`, `residuo_unico_preservado`, `sem_locks_nem_transacoes_longas` e **`migracao_aprovada` = true** | **aprovado**. O veredito embute os critérios de P2: 48 cobranças (7/11/30), uma única integração (id 2, inativa, `erro`, `updated_at` original), geração 1 e resíduo único preservado |
| H4 | Runtime Logs da Vercel (Production): 7× HTTP 500 entre 15:35:27 e 15:39:30, todos na rota de avatar do usuário; 1× HTTP 503 às 15:39:40.47 em `GET …/financeiro/receitas/448/boleto-bancario/pdf` (prefixo `/api/condominio`) (Production, `main`, 8 ms, nenhuma chamada a API externa); 501, 502 e 504: zero; `23514`, `23502`, `42703`, `FUNCTION_INVOCATION_FAILED` e `BANKING_`: zero. Escopo e filtros confirmados pelo operador | **conforme, com ressalva temporal**. Os 500 são a exceção conhecida E.2-4 (avatar; a B2.2 não toca esse código). O 503 é o bloqueio esperado do PDF com o interruptor desligado, coerente com o teste do H5. O `bankingGuard` não grava log, então `BANKING_` zero é coerente. **Ressalva:** os horários exatos de início e fim da cobertura **não foram transcritos**, e não há evidência documental do mínimo de 30 min a partir do deploy do `5526a03`. Limitação registrada e aceita pelo operador. Não se registra aqui nenhum horário além dos informados |
| H5 | Consulta de boletos no e-Morador funcionando normalmente. O operador declara que **não** emitiu nem cancelou boletos durante a validação | **conforme**, confirmado pelos dados: `pos-migration-somente-leitura.sql` reexecutado **depois** do teste (02/12/2026 15:52), os 10 indicadores true (incluindo `cobrancas_inalteradas`, `integracoes_inalteradas`, `residuo_unico_preservado` e `migracao_aprovada`); 48 cobranças (7 emitidas, 11 com erro preexistente, 30 pagas); zero linhas atualizadas. Não houve emissão nem cancelamento |

**Homologação do backend B2.2.3 concluída em 02/12/2026**: H1, H2, H3 e H5 conformes; H4 conforme com a
ressalva temporal acima. Exceções aceitas pelo operador: E.2-1 (duração da migration não aferida),
E.2-4 (500 conhecido do avatar) e H4 (janela de logs sem horários transcritos). O frontend F2.2 ficou
congelado até autorização expressa (E.6.2) e foi publicado depois, às 16:35 (E.6.3).

Consulta usada para fechar a ressalva de H1 (somente leitura, sem dados sensíveis):

```sql
BEGIN; SET TRANSACTION READ ONLY;
SELECT id, id_condominio, ativo FROM "condominio-bh".tb_fin_integracao_bancaria ORDER BY id;
ROLLBACK;
```
Resultado: id 2 → condomínio 277, inativa; condomínio do teste = 282. H1 conforme sem ressalva.

Com H1–H5 conformes, o backend está **homologado**: marcar o E.4 e a etapa 7 do Registro da janela.
Se algo falhar: Instant Rollback para o `95e7c7f` (E.5).

#### E.6.2 Portão do frontend F2.2 (`e328de9a`), todos obrigatórios

Pacotes (pasta local de implantação, fora do repositório), conferidos em 02/12/2026 nesta estação:

| Pacote | SHA-256 do `.tar.gz` | Conteúdo |
|---|---|---|
| `emorador-f22-e328de9a.tar.gz` (publicar) | `f3c161980cdade9ee455654e021c6bb137f513aa79f58d880203cc429ea75b28` | 3 arquivos (abaixo) |
| `emorador-rollback-f430fdbb.tar.gz` (rollback) | `cebb65b52430ca2e413ab4b669128b1ed059aa0deb15d36f33fbbc58871a5c8b` | os mesmos 3 caminhos |
| `OBSOLETO-emorador-f22-ef413ec6` | — | **não publicar** (substituído pelo `e328de9a`) |

| Arquivo | SHA-256 no `e328de9a` | SHA-256 no `f430fdbb` |
|---|---|---|
| `app/bootstrap/banking-proxy.php` | `d57f823f6c894f352013648df67b0fba2604620d38d8abfebd1421d7a93056ae` | `fdcc9573f5ca51f9661770e4e7fc7e6cc66cb99752136eca4d71ae82f6c353b6` |
| `service/banco-inter.php` | `a53d2ad55b153ce327a3946111316a8b1ea4c9a41799b4646f9990245aaebf15` | `104569b15bb32d8d96a3c7c2ee7514713e1eea051f52c0555b3c937a403f1905` |
| `app/views/financeiro-integracoes/financeiro-integracoes-content.php` | `e2c02334d655e67bae53a448d28d11835d8209d53bb878915f5af1708259295e` | `c8e6888c161d89bdc176d7719f8df7c7c40f82dbb4ee705a9b97174bf4aa1829` |

**A. Pré-requisitos**
| # | Item | Situação |
|---|---|---|
| A1 | Backend B2.2.3 homologado (E.6.1) | **conforme** |
| A2 | Pacote `e328de9a`: hash do `.tar.gz` = `.sha256`; os 3 arquivos conferem com `SHA256SUMS`; `php -l` sem erros (PHP 8.2 local) | **conforme** (02/12/2026) |
| A3 | Seção 6 do contrato presente no pacote: sem "permanecem armazenadas"; `BANKING_MSG_CREDENCIAIS_ELIMINADAS` com o texto do contrato; `BANKING_CREDENTIALS_REVOKED`, `BANKING_OPERACAO_EM_ANDAMENTO` e `BANKING_REVOCATION_UNAVAILABLE` mapeados; Itaú exige certificado e chave juntos (`MSG_PAR_CERTIFICADO`); confirmação neutra antes de desativar (`MSG_CONFIRMA_DESATIVACAO`); Conectar só com `operacoes_bancarias_habilitadas === true`; mensagem `BANKING_DISABLED` igual à vista no H2 | **conforme** (inspeção do pacote) |
| A4 | Pacote de rollback `f430fdbb`: hash do `.tar.gz` e dos 3 arquivos conferidos; `php -l` sem erros | **conforme** (02/12/2026) |
| A5 | No repositório do frontend (branch `security/banking-f2-2`): o commit `e328de9a` gera exatamente os 3 arquivos do pacote (`git show e328de9a:<arquivo> \| sha256sum`) | **conforme** (02/12/2026): o tar contém exatamente 3 entradas, sem prefixo; os 3 arquivos extraídos são idênticos byte a byte ao `git show e328de9a:<arquivo>`, e os 3 do rollback ao `git show f430fdbb:<arquivo>`; só LF; `php -l` sem erros |
| A6 | Janela de publicação definida, backend estável (sem rollback pendente) | **conforme**: janela de 02/12/2026, 16:34 a 16:35 BRT; backend `c242a02` estável |
| A7 | Autorização expressa para publicar o frontend | **recebida**; publicação executada pelo operador |

**B. Na VPS, antes de publicar (sem alterar nada além do backup)**
1. Enviar os dois `.tar.gz` e os dois `.sha256` para uma pasta de trabalho fora da raiz pública e rodar
   `sha256sum -c` nos dois.
2. **Rollback fiel:** calcular o `sha256sum` dos 3 arquivos **hoje publicados** e comparar com a coluna
   `f430fdbb` acima. Iguais: o `f430fdbb` restaura exatamente o estado atual. **Diferentes: parar** e
   reavaliar, porque a produção não está no `f430fdbb`.
3. Backup dos 3 arquivos atuais (`tar czf` com data e hora no nome, preservando dono e permissões) e
   anotação do SHA-256 do backup.
4. `php -l` dos 3 arquivos do pacote com o PHP **da VPS**.
5. Confirmar que só esses 3 caminhos mudam (`tar -tzf`): nenhum arquivo novo, nenhuma remoção.

**C. Publicação (só com A1–A7 e B1–B5 conformes)**
1. Extrair o `e328de9a` sobre a raiz do frontend, mantendo dono, grupo e permissões dos arquivos atuais.
2. `sha256sum` dos 3 destinos, comparado com a coluna `e328de9a`.
3. Se o servidor usa OPcache, recarregar o PHP (PHP-FPM ou Apache, conforme o servidor) para não servir a
   versão em cache.

**D. Smoke em produção** (só itens (P) da etapa 10; interruptor desligado; **sem DELETE**)
- [ ] Tela de integrações do condomínio 282: `sem_integracao`, Conectar oculto, mensagem "A integração bancária está temporariamente desativada".
- [ ] Nenhuma credencial, token, id externo ou texto bruto do banco na tela, nas respostas do proxy (DevTools) ou nos logs do PHP.
- [ ] `revogada` nunca exibido.
- [ ] Boletos e cobranças consultáveis; o PDF do boleto mostra a mensagem do 503 `BANKING_DISABLED`.
- [ ] Log de erros do PHP sem erros novos por 30 min (anotar início e fim da janela).
- [ ] Runtime Logs da Vercel sem 5xx novos além dos conhecidos (anotar início e fim da janela).

**E. Rollback do frontend**
- Gatilhos: erro PHP, tela de integrações ou de financeiro quebrada, ou qualquer vazamento de dado sensível.
- Ação: extrair o `f430fdbb` (ou o backup do B3) sobre os 3 caminhos, conferir com `sha256sum` e repetir o smoke.
- O backend B2.2.3 continua compatível com o frontend anterior (etapa 8).

**F. Fora desta publicação:** etapa 10 completa (só no ambiente de ensaio), etapa 9 (resíduos) e
`BANKING_INTEGRATIONS_ENABLED`.

#### E.6.3 Publicação e homologação do frontend F2.2 (02/12/2026): CONCLUÍDA
Executada pelo operador na VPS, sobre a raiz pública do frontend (`public_html` da conta). Resultados
informados pelo operador:

| Item | Resultado |
|---|---|
| Commit publicado | `e328de9a` (branch `security/banking-f2-2`); versão anterior e rollback: `f430fdbb` |
| Conclusão | 02/12/2026, **16:35:14 BRT**; código de saída 0 |
| Backup (B3) | pasta `backup-f22-20261202-163423`, na pasta da conta, **fora** da raiz pública; backup independente e teste de recuperação OK |
| B1: SHA-256 dos dois pacotes | OK |
| SHA-256 dos 6 arquivos extraídos (3 de publicação e 3 de rollback) | OK |
| B4: `php -l` com o PHP 8.3 da VPS | OK |
| C1: publicação dos 3 arquivos | OK; permissões `0644`, dono `root` e grupo da conta preservados |
| C2: SHA-256 pós-publicação | OK, igual à coluna `e328de9a` |
| D: homologação funcional | **13/13 aprovados**: suspensão bancária, controle de acesso, consultas locais, multa e juros, histórico financeiro, cobranças, aba Network, exposição de credenciais e erros PHP |

**Evidências complementares** (informadas pelo operador depois do relatório):

| Item | Resultado |
|---|---|
| B2: produção anterior × `f430fdbb` | **conforme** em 02/12/2026, **16:34:23 BRT**: `banking-proxy.php` = `fdcc9573f5ca51f9661770e4e7fc7e6cc66cb99752136eca4d71ae82f6c353b6`; `banco-inter.php` = `104569b15bb32d8d96a3c7c2ee7514713e1eea051f52c0555b3c937a403f1905`; view de integrações = `c8e6888c161d89bdc176d7719f8df7c7c40f82dbb4ee705a9b97174bf4aa1829`, iguais à coluna `f430fdbb`. Conferência **repetida** imediatamente antes da publicação (16:35:14), também conforme |
| B3: backup | os 3 arquivos recuperados do backup passaram na validação SHA-256 |
| C3: OPcache | **nenhuma** recarga manual do PHP ou do OPcache e nenhuma reinicialização de serviço durante a publicação. A homologação funcional (13/13) foi feita depois da publicação. **Versão servida validada** em 02/12/2026, **17:56 BRT**: o código-fonte da tela de integrações em produção traz, na linha 771, o trecho exclusivo do `e328de9a` "Se o servidor eliminar as credenciais, isso será confirmado após a desativação." (ausente no `f430fdbb` e no `ef413ec6`). A página serve a versão nova; **não é necessária** recarga preventiva do PHP ou do OPcache |
| D: janelas de log | **ressalva mantida**: início e fim das janelas de 30 min do log do PHP e dos Runtime Logs da Vercel **não foram transcritos**. Nenhum horário é registrado além dos informados |

Observação sobre o C3: os 13 testes cobrem o estado bloqueado, em que a versão anterior e a nova se comportam
de forma igual na tela. Por isso, a versão servida foi conferida à parte pelo código-fonte da página (Ctrl+U),
sem recarga, sem DELETE e sem acesso à VPS: **conforme** às 17:56 (linha C3 acima).

**Rollback disponível:** o backup `backup-f22-20261202-163423` (estado exato anterior) ou o pacote
`emorador-rollback-f430fdbb.tar.gz`, pelo procedimento E. Os pacotes de publicação e rollback ficam
preservados na pasta local de implantação.

**Estado de produção depois do E.6.3:** backend B2.2.3 (`c242a02`), frontend F2.2 (`e328de9a`), schema
B2.2.3, interruptor bancário **desligado**, resíduo id 2 **preservado**, crons inalterados. Nenhuma
desativação (DELETE) foi executada.

#### E.6.4 Depois, também com autorizações próprias
1. Homologação integrada completa (etapa 10, itens sem (P)) no **ambiente de ensaio** (branch Neon + Preview
   da Vercel + frontend de homologação), nunca em produção: DELETE, idempotência, 422/429, 404 de outro
   condomínio, reconexão e Itaú.
2. Credenciais residuais, id 2 (etapa 9).
3. Reativação das operações bancárias (`BANKING_INTEGRATIONS_ENABLED`): decisão separada, fora da B2.2.3.

---

## Registro da janela (preencher)
| Etapa | Responsável | Início | Fim | Resultado | Evidência |
|---|---|---|---|---|---|
| 1 Repositório | | | | | |
| 2 Backup | | | | | |
| 2B Snapshot | operador | 02/12 | 02/12 | conferido (45,27 MB, sem expiração) | console Neon |
| 3–4 Pré-checagem e portão | operador | 02/12 11:24 | 02/12 11:57 | aprovado (Anexos C e D) | seção 10, G1–G5 |
| 5 Migration | operador | 02/12 | 02/12 | sucesso; verificação embutida OK | Anexo E.1 |
| 6 Pós-migration | operador | 02/12 | 02/12 | `migracao_aprovada = true`; SequelizeMeta reconciliado | Anexo E.1 |
| 7 Deploy | operador | 02/12 14:54 | 02/12 | `5526a03` Ready em Production; redeploy `c242a02` (docs); **homologado** (H1–H5; ressalva temporal em H4) | E.3, E.4, E.6.1 |
| 7 Frontend F2.2 | operador | 02/12 16:34 | 02/12 16:35:14 | `e328de9a` publicado na VPS; hashes pós-publicação OK; **homologado** (13/13) | E.6.2, E.6.3 |
| 9 Resíduos | | | | | |
| 10 Homologação | | | | | |
