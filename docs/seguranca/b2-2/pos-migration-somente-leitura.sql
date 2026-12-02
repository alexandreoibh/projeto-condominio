-- =============================================================================
-- B2.2.3 — CONFERÊNCIA PÓS-MIGRATION (SOMENTE LEITURA)
-- Executar na conexão de produção SOMENTE LEITURA, Auto-commit, Alt+X, logo
-- depois da migration 20261202000001 e da verificação estrutural avulsa.
-- Não altera nada: transação READ ONLY encerrada com ROLLBACK.
-- Resultados: P1 estrutura | P2 dados | P3 veredito (migracao_aprovada).
-- Valores esperados de dados = linha de base do backup e do portão final
-- (02/12/2026): 1 integração (id 2, inativa, erro); 48 cobranças
-- (emitida 7, erro 11, paga 30); 1 resíduo (id 2).
-- =============================================================================

BEGIN;
SET TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';

-- P1. Estrutura criada pela migration (detalhe).
SELECT column_name, data_type, is_nullable, column_default
  FROM information_schema.columns
 WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
   AND column_name IN ('client_id', 'client_secret_cifrado', 'credenciais_eliminadas_em', 'credenciais_eliminadas_por',
                       'credenciais_geracao', 'access_token_geracao')
 ORDER BY column_name;

SELECT conname, convalidated, obj_description(oid, 'pg_constraint') AS versao
  FROM pg_constraint
 WHERE conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND conname = 'ck_fin_integracao_ativa_credenciais';

SELECT t.tgname, t.tgenabled, p.oid::regprocedure AS funcao
  FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
 WHERE t.tgrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND NOT t.tgisinternal;

-- P2. Dados (nenhum valor sensível: só ids, estados, contagens e flags).
SELECT id, ativo, status_conexao, credenciais_geracao AS geracao,
       (access_token_geracao IS NOT NULL)      AS tem_geracao_token,
       (credenciais_eliminadas_em IS NOT NULL) AS eliminada,
       updated_at
  FROM "condominio-bh".tb_fin_integracao_bancaria
 ORDER BY id;

SELECT situacao, count(*) AS cobrancas
  FROM "condominio-bh".tb_fin_cobranca_bancaria
 GROUP BY situacao
 ORDER BY situacao;

-- P3. Veredito (uma linha). Esperado: migracao_aprovada = true.
WITH v AS (
  SELECT
    current_setting('transaction_read_only') = 'on' AS somente_leitura,
    (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
        AND ((column_name = 'client_id' AND is_nullable = 'YES')
          OR (column_name = 'client_secret_cifrado' AND is_nullable = 'YES')
          OR (column_name = 'credenciais_eliminadas_em' AND data_type = 'timestamp with time zone' AND is_nullable = 'YES')
          OR (column_name = 'credenciais_eliminadas_por' AND data_type = 'integer' AND is_nullable = 'YES')
          OR (column_name = 'credenciais_geracao' AND data_type = 'bigint' AND is_nullable = 'NO' AND column_default = '1')
          OR (column_name = 'access_token_geracao' AND data_type = 'bigint' AND is_nullable = 'YES'))) = 6 AS colunas_ok,
    EXISTS (SELECT 1 FROM pg_constraint
             WHERE conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass
               AND conname = 'ck_fin_integracao_ativa_credenciais' AND contype = 'c'
               AND obj_description(oid, 'pg_constraint') = 'b2.2.3') AS check_ok,
    (SELECT count(*) FROM pg_proc
      WHERE pronamespace = '"condominio-bh"'::regnamespace AND proname = 'fn_fin_integracao_geracao') = 1
      AND (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
            WHERE t.tgrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND NOT t.tgisinternal
              AND t.tgname = 'trg_fin_integracao_geracao' AND t.tgenabled = 'O'
              AND p.proname = 'fn_fin_integracao_geracao') = 1
      AND (SELECT count(*) FROM pg_trigger
            WHERE tgrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND NOT tgisinternal) = 1 AS trigger_ok,
    (SELECT count(*) FROM "condominio-bh".tb_fin_integracao_bancaria
      WHERE credenciais_geracao IS DISTINCT FROM 1 OR access_token_geracao IS NOT NULL
         OR credenciais_eliminadas_em IS NOT NULL OR credenciais_eliminadas_por IS NOT NULL) = 0 AS geracoes_iniciais_ok,
    (SELECT count(*) FROM "condominio-bh".tb_fin_integracao_bancaria) = 1
      AND EXISTS (SELECT 1 FROM "condominio-bh".tb_fin_integracao_bancaria
                   WHERE id = 2 AND ativo IS FALSE AND status_conexao = 'erro'
                     AND date_trunc('second', updated_at) = timestamptz '2026-11-25 11:47:54-03') AS integracoes_inalteradas,
    (SELECT count(*) FROM "condominio-bh".tb_fin_cobranca_bancaria) = 48
      AND (SELECT count(*) FROM "condominio-bh".tb_fin_cobranca_bancaria WHERE situacao = 'emitida') = 7
      AND (SELECT count(*) FROM "condominio-bh".tb_fin_cobranca_bancaria WHERE situacao = 'erro') = 11
      AND (SELECT count(*) FROM "condominio-bh".tb_fin_cobranca_bancaria WHERE situacao = 'paga') = 30 AS cobrancas_inalteradas,
    (SELECT count(*) FROM "condominio-bh".tb_fin_integracao_bancaria
      WHERE ativo IS NOT TRUE
        AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
             OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL
             OR access_token_geracao IS NOT NULL OR ultimo_erro IS NOT NULL)) = 1 AS residuo_unico_preservado,
    (SELECT count(*) FROM pg_locks WHERE relation = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND pid <> pg_backend_pid()) = 0
      AND (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
            AND xact_start IS NOT NULL AND now() - xact_start > interval '1 minute') = 0 AS sem_locks_nem_transacoes_longas
)
SELECT v.*,
       (somente_leitura AND colunas_ok AND check_ok AND trigger_ok AND geracoes_iniciais_ok
        AND integracoes_inalteradas AND cobrancas_inalteradas AND residuo_unico_preservado
        AND sem_locks_nem_transacoes_longas) AS migracao_aprovada
  FROM v;

ROLLBACK;
