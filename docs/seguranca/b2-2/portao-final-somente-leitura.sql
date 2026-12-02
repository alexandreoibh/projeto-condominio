-- =============================================================================
-- B2.2.3 — PORTÃO FINAL ANTES DA MIGRATION (SOMENTE LEITURA)
-- Executar na conexão "NEON PROD (somente leitura)", Auto-commit, Alt+X.
-- Não altera nada: transação READ ONLY encerrada com ROLLBACK.
-- Resultados: G0 contexto | G1 seção 10 | G2 seção 7.2 | G3 locks | G4 transações longas | G5 veredito.
-- =============================================================================

BEGIN;
SET TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';

-- G0. Contexto. Esperado: transacao_somente_leitura = on.
SELECT current_setting('server_version') AS versao,
       current_user                      AS usuario,
       current_setting('transaction_read_only') AS transacao_somente_leitura,
       now()                             AS executado_em;

-- G1. Seção 10 (15 indicadores). Esperado: 6 booleanos true; 8 contadores = 0; residuos = 1.
SELECT current_setting('server_version_num')::int >= 110000 AS versao_ok,
       pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass), 'MEMBER') AS eh_dono_ou_membro,
       has_schema_privilege(current_user, 'condominio-bh', 'CREATE') AS schema_create,
       has_database_privilege(current_user, current_database(), 'TEMP') AS banco_temp,
       to_regclass('"condominio-bh".tb_auditoria_seguranca') IS NOT NULL AS auditoria_existe,
       current_setting('session_replication_role') = 'origin' AS replication_role_origin,
       (SELECT count(*) FROM pg_trigger
         WHERE tgrelid = to_regclass('"condominio-bh".tb_auditoria_seguranca') AND NOT tgisinternal AND tgenabled <> 'D') AS triggers_auditoria,
       (SELECT count(*) FROM pg_rewrite
         WHERE ev_class IN ('"condominio-bh".tb_fin_integracao_bancaria'::regclass,
                            COALESCE(to_regclass('"condominio-bh".tb_auditoria_seguranca'), 0::oid))
           AND rulename <> '_RETURN') AS regras,
       (SELECT count(*) FROM information_schema.columns
         WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
           AND column_name IN ('credenciais_eliminadas_em', 'credenciais_eliminadas_por', 'credenciais_geracao', 'access_token_geracao')) AS colunas_b22_existentes,
       (SELECT count(*) FROM pg_constraint
         WHERE conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass
           AND (conname = 'ck_fin_integracao_ativa_credenciais'
                OR (contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%status_conexao%'))) AS checks_conflitantes,
       (SELECT count(*) FROM pg_trigger
         WHERE tgrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND NOT tgisinternal) AS triggers_existentes,
       (SELECT count(*) FROM "condominio-bh".tb_fin_integracao_bancaria WHERE ativo IS NULL) AS ativo_nulo,
       (SELECT count(*) FROM "condominio-bh".tb_fin_integracao_bancaria
         WHERE provider IS NULL OR provider NOT IN ('inter', 'itau', 'bradesco')) AS providers_invalidos,
       (SELECT count(*) FROM "condominio-bh".tb_fin_integracao_bancaria
         WHERE ativo IS TRUE AND NOT (
ativo IS NOT NULL
AND (ativo = false
     OR COALESCE(
          provider IN ('inter', 'itau', 'bradesco')
          AND client_id ~ '[^[:space:]]'
          AND client_secret_cifrado ~ '[^[:space:]]'
          AND CASE WHEN provider = 'itau'
                   THEN (certificado_cifrado IS NULL AND chave_privada_cifrada IS NULL)
                        OR (certificado_cifrado ~ '[^[:space:]]' AND chave_privada_cifrada ~ '[^[:space:]]')
                   ELSE certificado_cifrado ~ '[^[:space:]]' AND chave_privada_cifrada ~ '[^[:space:]]'
              END,
        false))
         )) AS incompativeis_ativas,
       (SELECT count(*) FROM "condominio-bh".tb_fin_integracao_bancaria
         WHERE ativo IS NOT TRUE
           AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
                OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL
                OR ultimo_erro IS NOT NULL)) AS residuos;

-- G2. Seção 7.2 (resíduo). Esperado: 1 linha, id 2, seis flags true,
--     updated_at = 2026-11-25 11:47:54-03 (igual ao backup). Só flags, nenhum valor.
SELECT id, id_condominio, provider, ambiente, ativo, status_conexao,
       (client_id IS NOT NULL)             AS tem_client_id,
       (client_secret_cifrado IS NOT NULL) AS tem_segredo,
       (certificado_cifrado IS NOT NULL)   AS tem_certificado,
       (chave_privada_cifrada IS NOT NULL) AS tem_chave_privada,
       (access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL) AS tem_token,
       (ultimo_erro IS NOT NULL)           AS tem_ultimo_erro,
       updated_at
  FROM "condominio-bh".tb_fin_integracao_bancaria
 WHERE ativo IS NOT TRUE
   AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
        OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL
        OR ultimo_erro IS NOT NULL)
 ORDER BY id;

-- G3. Seção 9.3: locks de outras sessões na tabela. Esperado: 0 linhas.
SELECT l.pid, l.mode, l.granted, a.state, now() - a.xact_start AS transacao_aberta_ha
  FROM pg_locks l
  LEFT JOIN pg_stat_activity a ON a.pid = l.pid
 WHERE l.relation = '"condominio-bh".tb_fin_integracao_bancaria'::regclass
   AND l.pid <> pg_backend_pid()
 ORDER BY transacao_aberta_ha DESC NULLS LAST;

-- G4. Seção 9.4: transações abertas há mais de 1 minuto. Esperado: 0 linhas.
SELECT pid, state, now() - xact_start AS transacao_aberta_ha
  FROM pg_stat_activity
 WHERE datname = current_database() AND pid <> pg_backend_pid()
   AND xact_start IS NOT NULL AND now() - xact_start > interval '1 minute'
 ORDER BY xact_start;

-- G5. Veredito (uma linha). Esperado: portao_aprovado = true.
WITH r AS (
  SELECT id, updated_at,
         (client_id IS NOT NULL AND client_secret_cifrado IS NOT NULL AND certificado_cifrado IS NOT NULL
          AND chave_privada_cifrada IS NOT NULL
          AND (access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL)
          AND ultimo_erro IS NOT NULL) AS seis_flags
    FROM "condominio-bh".tb_fin_integracao_bancaria
   WHERE ativo IS NOT TRUE
     AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
          OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL
          OR ultimo_erro IS NOT NULL)
), v AS (
  SELECT
    current_setting('transaction_read_only') = 'on' AS somente_leitura,
    pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass), 'MEMBER')
      AND has_schema_privilege(current_user, 'condominio-bh', 'CREATE')
      AND has_database_privilege(current_user, current_database(), 'TEMP')
      AND current_setting('server_version_num')::int >= 110000 AS permissoes_e_versao_ok,
    current_setting('session_replication_role') = 'origin' AS replication_role_origin,
    (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
        AND column_name IN ('credenciais_eliminadas_em', 'credenciais_eliminadas_por', 'credenciais_geracao', 'access_token_geracao')) = 0
      AND (SELECT count(*) FROM pg_constraint WHERE conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass
            AND (conname = 'ck_fin_integracao_ativa_credenciais' OR (contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%status_conexao%'))) = 0
      AND (SELECT count(*) FROM pg_trigger WHERE tgrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND NOT tgisinternal) = 0
      AND (SELECT count(*) FROM pg_proc WHERE pronamespace = '"condominio-bh"'::regnamespace AND proname = 'fn_fin_integracao_geracao') = 0
      AS sem_objetos_b22,
    (SELECT count(*) FROM "condominio-bh".tb_fin_integracao_bancaria WHERE ativo IS TRUE) = 0 AS sem_integracao_ativa,
    (SELECT count(*) FROM r) = 1
      AND (SELECT bool_and(id = 2 AND seis_flags AND date_trunc('second', updated_at) = timestamptz '2026-11-25 11:47:54-03') FROM r)
      AS residuo_id2_inalterado,
    (SELECT count(*) FROM pg_locks WHERE relation = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND pid <> pg_backend_pid()) = 0 AS sem_locks,
    (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND xact_start IS NOT NULL AND now() - xact_start > interval '1 minute') = 0 AS sem_transacoes_longas
)
SELECT v.*,
       (somente_leitura AND permissoes_e_versao_ok AND replication_role_origin AND sem_objetos_b22
        AND sem_integracao_ativa AND residuo_id2_inalterado AND sem_locks AND sem_transacoes_longas) AS portao_aprovado
  FROM v;

ROLLBACK;
