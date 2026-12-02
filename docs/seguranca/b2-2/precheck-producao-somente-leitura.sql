-- =============================================================================
-- B2.2 (até B2.2.3) — PRÉ-CHECAGEM DE PRODUÇÃO (SOMENTE LEITURA)
-- Tabela: "condominio-bh".tb_fin_integracao_bancaria
--
-- Objetivo: conhecer o estado REAL do banco antes de aplicar
-- src/database/sql/20261202000001-b2-2-eliminacao-credenciais.sql e, depois, de
-- src/database/sql/20261202000002-b2-2-credenciais-residuais.sql.
--
-- GARANTIAS:
--   * transação READ ONLY: qualquer escrita acidental falha (SQLSTATE 25006);
--     o script termina com ROLLBACK;
--   * statement_timeout 30 s e lock_timeout 2 s: não segura nem espera locks;
--   * sem tabela temporária, sem DO, sem LOCK, sem função;
--   * NUNCA retorna valores de credencial, segredo, certificado, chave, token
--     ou ultimo_erro: só contagens, ids, provider, ambiente e flags booleanas;
--   * não referencia as colunas novas da B2.2 (que ainda não existem): a
--     existência delas é consultada em information_schema.
--
-- COMO EXECUTAR NO DBEAVER: abrir na conexão de produção e "Executar script"
-- (Alt+X). Cada SELECT gera uma aba de resultado, numerada como as seções.
-- Guardar todos os resultados para a revisão.
-- Ajuste opcional: o nome do role da aplicação na seção 8.4 ('app_emorador').
-- =============================================================================

BEGIN;
SET TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';


-- -----------------------------------------------------------------------------
-- 1. CONTEXTO
--    Esperado: server_version_num >= 110000 (ADD COLUMN com DEFAULT sem
--    reescrever a tabela); transacao_somente_leitura = on.
-- -----------------------------------------------------------------------------
SELECT current_setting('server_version')          AS versao,
       current_setting('server_version_num')::int AS server_version_num,
       current_database()                         AS banco,
       current_user                               AS usuario,
       current_setting('transaction_read_only')   AS transacao_somente_leitura,
       now()                                      AS executado_em;


-- -----------------------------------------------------------------------------
-- 2. ESTRUTURA DA TABELA
-- -----------------------------------------------------------------------------
-- 2.1 Colunas atuais (tipo, nulidade, default, tamanho).
--     Esperado hoje (antes da migration): client_id e client_secret_cifrado com
--     is_nullable = NO; ativo NO; provider NO.
SELECT ordinal_position, column_name, data_type, character_maximum_length, is_nullable, column_default
  FROM information_schema.columns
 WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
 ORDER BY ordinal_position;

-- 2.2 Colunas da B2.2 já existentes. Esperado: 0 linhas.
--     Se existir alguma, a migration confere tipo/nulidade/default e ABORTA se divergir.
SELECT column_name, data_type, is_nullable, column_default
  FROM information_schema.columns
 WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
   AND column_name IN ('credenciais_eliminadas_em', 'credenciais_eliminadas_por', 'credenciais_geracao', 'access_token_geracao')
 ORDER BY column_name;

-- 2.3 Tamanho, estimativa de linhas e RLS.
SELECT c.reltuples::bigint                          AS linhas_estimadas,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS tamanho_total,
       c.relrowsecurity                              AS rls_habilitado,
       c.relforcerowsecurity                         AS rls_forcado
  FROM pg_class c
 WHERE c.oid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass;


-- -----------------------------------------------------------------------------
-- 3. CONSTRAINTS, ÍNDICES, TRIGGERS, FUNÇÕES E DEPENDÊNCIAS
-- -----------------------------------------------------------------------------
-- 3.1 Constraints da tabela. Esperado: PK; sem ck_fin_integracao_ativa_credenciais.
SELECT conname, contype, convalidated, pg_get_constraintdef(oid) AS definicao,
       obj_description(oid, 'pg_constraint') AS comentario
  FROM pg_constraint
 WHERE conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass
 ORDER BY conname;

-- 3.2 CHECKs que mencionam status_conexao (recusariam 'revogada'?). Esperado: 0 linhas.
SELECT conname, pg_get_constraintdef(oid) AS definicao
  FROM pg_constraint
 WHERE conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass
   AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%status_conexao%';

-- 3.3 FKs de OUTRAS tabelas que referenciam a integração (histórico preservado).
SELECT conrelid::regclass AS tabela_origem, conname, pg_get_constraintdef(oid) AS definicao
  FROM pg_constraint
 WHERE confrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass
 ORDER BY 1, 2;

-- 3.4 Índices.
SELECT indexname, indexdef
  FROM pg_indexes
 WHERE schemaname = 'condominio-bh' AND tablename = 'tb_fin_integracao_bancaria'
 ORDER BY indexname;

-- 3.5 Triggers não internos da tabela. Esperado: 0 linhas (nenhum conflitante;
--     tgenabled: O = habilitado, D = desabilitado).
SELECT t.tgname, t.tgenabled, p.oid::regprocedure AS funcao, pg_get_triggerdef(t.oid) AS definicao
  FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
 WHERE t.tgrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND NOT t.tgisinternal
 ORDER BY t.tgname;

-- 3.6 Objetos da B2.2 já existentes (função do trigger). Esperado: 0 linhas.
SELECT p.oid::regprocedure AS funcao, pg_get_userbyid(p.proowner) AS dono
  FROM pg_proc p
 WHERE p.pronamespace = '"condominio-bh"'::regnamespace AND p.proname = 'fn_fin_integracao_geracao';

-- 3.7a Triggers não internos na tabela de AUDITORIA. Esperado: 0 linhas.
--      A eliminação de resíduos ABORTA se houver trigger habilitado aqui.
SELECT t.tgname, t.tgenabled, p.oid::regprocedure AS funcao, pg_get_triggerdef(t.oid) AS definicao
  FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
 WHERE t.tgrelid = to_regclass('"condominio-bh".tb_auditoria_seguranca') AND NOT t.tgisinternal
 ORDER BY t.tgname;

-- 3.7b RULEs na tabela de integração ou de auditoria. Esperado: 0 linhas.
--      A eliminação de resíduos ABORTA se houver RULE.
SELECT r.ev_class::regclass AS tabela, r.rulename, r.ev_type
  FROM pg_rewrite r
 WHERE r.ev_class IN ('"condominio-bh".tb_fin_integracao_bancaria'::regclass,
                      COALESCE(to_regclass('"condominio-bh".tb_auditoria_seguranca'), 0::oid))
   AND r.rulename <> '_RETURN';

-- 3.7c Modo de replicação da sessão. Esperado: origin (com replica, triggers
--      comuns não disparam — a eliminação de resíduos ABORTA).
SELECT current_setting('session_replication_role') AS session_replication_role;

-- 3.7 Views/regras que dependem da tabela (ALTER COLUMN DROP NOT NULL e ADD
--     COLUMN não as invalidam; listadas para conhecimento).
SELECT DISTINCT v.oid::regclass AS objeto_dependente, v.relkind
  FROM pg_depend d
  JOIN pg_rewrite r ON r.oid = d.objid
  JOIN pg_class v ON v.oid = r.ev_class
 WHERE d.refobjid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass
   AND v.oid <> d.refobjid
 ORDER BY 1;


-- -----------------------------------------------------------------------------
-- 4. DISTRIBUIÇÃO DOS REGISTROS
-- -----------------------------------------------------------------------------
-- 4.1 Ativas, inativas e ativo NULL. Esperado: ativo_nulo = 0 (coluna NOT NULL).
SELECT count(*)                              AS total,
       count(*) FILTER (WHERE ativo IS TRUE)  AS ativas,
       count(*) FILTER (WHERE ativo IS FALSE) AS inativas,
       count(*) FILTER (WHERE ativo IS NULL)  AS ativo_nulo
  FROM "condominio-bh".tb_fin_integracao_bancaria;

-- 4.2 Por provider, ambiente e ativo.
SELECT provider, ambiente, ativo, count(*) AS quantidade
  FROM "condominio-bh".tb_fin_integracao_bancaria
 GROUP BY provider, ambiente, ativo
 ORDER BY provider NULLS FIRST, ambiente, ativo;

-- 4.3 Por status_conexao e ativo (esperado: ativo/erro/pendente; 'revogada' só após a B2.2).
SELECT status_conexao, ativo, count(*) AS quantidade
  FROM "condominio-bh".tb_fin_integracao_bancaria
 GROUP BY status_conexao, ativo
 ORDER BY status_conexao, ativo;


-- -----------------------------------------------------------------------------
-- 5. PROVIDERS INVÁLIDOS (fora de inter/itau/bradesco, ou NULL)
--    Ativos aqui serão recusados pelo novo CHECK em qualquer UPDATE futuro.
-- -----------------------------------------------------------------------------
SELECT provider, ativo, count(*) AS quantidade, string_agg(id::text, ',' ORDER BY id) AS ids
  FROM "condominio-bh".tb_fin_integracao_bancaria
 WHERE provider IS NULL OR provider NOT IN ('inter', 'itau', 'bradesco')
 GROUP BY provider, ativo
 ORDER BY provider NULLS FIRST, ativo;


-- -----------------------------------------------------------------------------
-- 6. REGISTROS INCOMPATÍVEIS COM O NOVO CHECK (regra B2.2.2, texto idêntico ao
--    da migration). Só ids e motivos em booleano.
--    Com o CHECK NOT VALID, estas linhas continuam existindo, mas QUALQUER
--    UPDATE nelas passará a falhar (inclusive gravação de token pelo código
--    atual) até serem corrigidas, desativadas ou revogadas. O VALIDATE
--    (seção 4 da migration) só passa com 0 linhas aqui.
-- -----------------------------------------------------------------------------
-- 6.1 Contagem.
SELECT count(*)                             AS incompativeis,
       count(*) FILTER (WHERE ativo IS TRUE) AS incompativeis_ativas
  FROM "condominio-bh".tb_fin_integracao_bancaria
 WHERE NOT (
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
 );

-- 6.2 Detalhe por linha (motivos).
SELECT id, id_condominio, provider, ambiente, ativo, status_conexao,
       (ativo IS NULL)                                                      AS motivo_ativo_nulo,
       (provider IS NULL OR provider NOT IN ('inter', 'itau', 'bradesco')) AS motivo_provider_invalido,
       NOT COALESCE(client_id ~ '[^[:space:]]', false)                      AS motivo_client_id_sem_conteudo,
       NOT COALESCE(client_secret_cifrado ~ '[^[:space:]]', false)          AS motivo_segredo_sem_conteudo,
       (provider IS DISTINCT FROM 'itau'
        AND NOT COALESCE(certificado_cifrado ~ '[^[:space:]]' AND chave_privada_cifrada ~ '[^[:space:]]', false)) AS motivo_cert_ou_chave_faltando,
       (provider = 'itau'
        AND NOT ((certificado_cifrado IS NULL AND chave_privada_cifrada IS NULL)
                 OR COALESCE(certificado_cifrado ~ '[^[:space:]]' AND chave_privada_cifrada ~ '[^[:space:]]', false))) AS motivo_par_itau_invalido
  FROM "condominio-bh".tb_fin_integracao_bancaria
 WHERE NOT (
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
 )
 ORDER BY id;


-- -----------------------------------------------------------------------------
-- 7. CREDENCIAIS RESIDUAIS (linhas NÃO ativas com dado sensível) — sem valores.
--    Versão PRÉ-migration do predicado RESIDUO: sem access_token_geracao, que
--    ainda não existe. Após a migration, o inventário oficial (com manifesto
--    e geração) é o do arquivo 20261202000002-b2-2-credenciais-residuais.sql.
-- -----------------------------------------------------------------------------
-- 7.1 Contagem por provider/ambiente.
SELECT provider, ambiente, count(*) AS residuos
  FROM "condominio-bh".tb_fin_integracao_bancaria
 WHERE ativo IS NOT TRUE
   AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
        OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL
        OR ultimo_erro IS NOT NULL)
 GROUP BY provider, ambiente
 ORDER BY provider, ambiente;

-- 7.2 Detalhe por linha (só flags).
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


-- -----------------------------------------------------------------------------
-- 8. PERMISSÕES
-- -----------------------------------------------------------------------------
-- 8.1 Usuário que vai aplicar a migration (rodar esta seção COM ESSE usuário).
--     Necessário: ser dono (ou membro do dono) da tabela — ALTER TABLE, ADD
--     CONSTRAINT, COMMENT ON CONSTRAINT, CREATE TRIGGER; CREATE no schema
--     (função do trigger); TEMP no banco (verificação usa tabela temporária).
SELECT current_user                                                          AS usuario,
       pg_get_userbyid(c.relowner)                                           AS dono_da_tabela,
       pg_has_role(current_user, c.relowner, 'MEMBER')                       AS eh_dono_ou_membro,
       has_schema_privilege(current_user, 'condominio-bh', 'USAGE')          AS schema_usage,
       has_schema_privilege(current_user, 'condominio-bh', 'CREATE')         AS schema_create,
       has_database_privilege(current_user, current_database(), 'TEMP')     AS banco_temp,
       has_table_privilege(current_user, c.oid, 'SELECT')                    AS tabela_select,
       has_table_privilege(current_user, c.oid, 'INSERT')                    AS tabela_insert,
       has_table_privilege(current_user, c.oid, 'UPDATE')                    AS tabela_update,
       has_table_privilege(current_user, c.oid, 'TRIGGER')                   AS tabela_trigger
  FROM pg_class c
 WHERE c.oid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass;

-- 8.2 Auditoria (usada pela eliminação de resíduos, na mesma transação).
SELECT to_regclass('"condominio-bh".tb_auditoria_seguranca') IS NOT NULL AS auditoria_existe,
       CASE WHEN to_regclass('"condominio-bh".tb_auditoria_seguranca') IS NOT NULL
            THEN has_table_privilege(current_user, to_regclass('"condominio-bh".tb_auditoria_seguranca'), 'INSERT') END AS auditoria_insert,
       CASE WHEN to_regclass('"condominio-bh".tb_auditoria_seguranca') IS NOT NULL
            THEN has_sequence_privilege(current_user, pg_get_serial_sequence('"condominio-bh".tb_auditoria_seguranca', 'id'), 'USAGE') END AS auditoria_sequencia_usage;

-- 8.3 Colunas da auditoria (devem conferir com a migration 20261123000001).
SELECT column_name, data_type, is_nullable
  FROM information_schema.columns
 WHERE table_schema = 'condominio-bh' AND table_name = 'tb_auditoria_seguranca'
 ORDER BY ordinal_position;

-- 8.4 Privilégios concedidos na tabela e na auditoria (todos os roles).
--     O role da aplicação precisa de SELECT/INSERT/UPDATE na integração e
--     INSERT na auditoria. Trocar 'app_emorador' se o role tiver outro nome.
SELECT table_name, grantee, string_agg(privilege_type, ', ' ORDER BY privilege_type) AS privilegios,
       (grantee = 'app_emorador') AS eh_role_da_aplicacao
  FROM information_schema.role_table_grants
 WHERE table_schema = 'condominio-bh' AND table_name IN ('tb_fin_integracao_bancaria', 'tb_auditoria_seguranca')
 GROUP BY table_name, grantee
 ORDER BY table_name, grantee;


-- -----------------------------------------------------------------------------
-- 9. COMPATIBILIDADE COM O BACKEND EM PRODUÇÃO (95e7c7f) E RISCO OPERACIONAL
-- -----------------------------------------------------------------------------
-- 9.1 Premissas do schema atual.
SELECT (SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria' AND column_name = 'client_id')             AS client_id_nullable,
       (SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria' AND column_name = 'client_secret_cifrado') AS segredo_nullable,
       (SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria' AND column_name = 'ativo')                 AS ativo_nullable,
       (SELECT character_maximum_length FROM information_schema.columns
         WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria' AND column_name = 'status_conexao')        AS status_conexao_tamanho,
       to_regclass('"condominio-bh".tb_login_tentativa') IS NOT NULL                                                                     AS tb_login_tentativa_existe,
       to_regclass('public."SequelizeMeta"')                                                                                             AS sequelizemeta_public,
       to_regclass('"condominio-bh"."SequelizeMeta"')                                                                                    AS sequelizemeta_schema;

-- 9.2 Histórico financeiro ligado às integrações (preservado pela B2.2).
SELECT ib.ativo AS integracao_ativa, cb.situacao, count(*) AS cobrancas
  FROM "condominio-bh".tb_fin_cobranca_bancaria cb
  LEFT JOIN "condominio-bh".tb_fin_integracao_bancaria ib ON ib.id = cb.id_integracao_bancaria
 GROUP BY ib.ativo, cb.situacao
 ORDER BY ib.ativo, cb.situacao;

-- 9.3 Locks atuais na tabela (de outras sessões). Esperado: 0 linhas no
--     momento de aplicar a migration (lock_timeout dela: 5 s).
SELECT l.pid, l.mode, l.granted, a.usename, a.application_name, a.state,
       now() - a.xact_start AS transacao_aberta_ha
  FROM pg_locks l
  LEFT JOIN pg_stat_activity a ON a.pid = l.pid
 WHERE l.relation = '"condominio-bh".tb_fin_integracao_bancaria'::regclass
   AND l.pid <> pg_backend_pid()
 ORDER BY transacao_aberta_ha DESC NULLS LAST;

-- 9.4 Sessões com transação aberta há mais de 1 minuto no banco (podem
--     segurar locks e fazer a migration expirar por lock_timeout).
SELECT pid, usename, application_name, state, now() - xact_start AS transacao_aberta_ha
  FROM pg_stat_activity
 WHERE datname = current_database() AND pid <> pg_backend_pid()
   AND xact_start IS NOT NULL AND now() - xact_start > interval '1 minute'
 ORDER BY xact_start;


-- -----------------------------------------------------------------------------
-- 10. RESUMO (uma linha). Pronto para migrar quando:
--     versao_ok, eh_dono_ou_membro, schema_create, banco_temp, auditoria_existe
--     e replication_role_origin forem true; colunas_b22_existentes = 0;
--     checks_conflitantes = 0; triggers_existentes = 0 (ou conhecidos);
--     triggers_auditoria = 0 e regras = 0 (exigidos pela eliminação de resíduos). incompativeis_ativas > 0 ou
--     residuos > 0 NÃO impedem a migration, mas exigem decisão na revisão.
-- -----------------------------------------------------------------------------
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

ROLLBACK;
