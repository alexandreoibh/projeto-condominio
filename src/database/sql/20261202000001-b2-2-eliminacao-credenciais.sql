-- =============================================================================
-- B2.2 / B2.2.1 / B2.2.2 / B2.2.3 — Eliminação das credenciais bancárias na desativação
-- Tabela: "condominio-bh".tb_fin_integracao_bancaria
--
-- EXECUÇÃO CONTROLADA (DBeaver / Neon). Rodar as seções NA ORDEM, uma por vez.
-- Este arquivo é a FONTE da migration
-- src/database/migrations/20261202000001-b2-2-eliminacao-credenciais.js, que
-- executa exatamente o trecho entre "BEGIN;" e "COMMIT;" da seção 2.
--
-- ATOMICIDADE (B2.2.3): a seção 2 é UM ÚNICO bloco DO que aplica o UP e, ANTES
-- de terminar, executa a verificação estrutural completa. Qualquer divergência
-- → RAISE EXCEPTION → o bloco inteiro é desfeito (nada aplicado), mesmo que o
-- DBeaver esteja em autocommit. Com BEGIN/COMMIT, um erro deixa a transação
-- abortada: executar ROLLBACK.
--
-- Textos repetidos de propósito e conferidos em teste (idênticos):
--   * regra do CHECK entre os marcadores REGRA e FIM-REGRA (pré-checagem, UP, verificação);
--   * corpo da função entre os marcadores CORPO e FIM-CORPO (UP, verificação avulsa);
--   * verificação entre os marcadores VERIFICACAO e FIM-VERIFICACAO (UP, seção 3).
-- Blocos comentados marcados com [BLOCO:...] são executados nos testes
-- (tests/pg/bankingRevogacaoCredenciais.pg.test.js) removendo o prefixo "-- ".
--
-- O que muda (não altera nem apaga dado existente; não toca em cobranças,
-- receitas, webhooks ou auditoria):
--   * client_id e client_secret_cifrado passam a aceitar NULL;
--   * colunas novas: credenciais_eliminadas_em, credenciais_eliminadas_por,
--     credenciais_geracao (BIGINT NOT NULL DEFAULT 1) e access_token_geracao;
--     se já existirem com definição diferente, nada é aplicado;
--   * CHECK ck_fin_integracao_ativa_credenciais (NOT VALID): ativo nunca NULL;
--     linha ativa exige provider conhecido e credenciais completas, não vazias
--     e não só espaços; a expressão nunca resulta em NULL. A definição REAL é
--     comparada com a esperada e recriada se diferir;
--   * função fn_fin_integracao_geracao + trigger trg_fin_integracao_geracao
--     (BEFORE INSERT OR UPDATE): no INSERT, geração 1 e nenhum token; no
--     UPDATE, mudança de credencial, ativo, provider ou ambiente incrementa a
--     geração e zera o token persistido. A função é verificada INTEGRALMENTE
--     (todos os tokens do corpo, com espaços normalizados — tolera descomentar
--     no DBeaver — e os atributos), não por fragmentos.
--
-- Compatibilidade durante a transição:
--   * código em produção (95e7c7f) + schema novo: compatível (testado);
--   * código B2.2 + schema antigo: desativação responde 503 e nada é apagado;
--     operações bancárias recusam (409) por falta de credenciais_geracao.
--   ORDEM: aplicar este SQL ANTES do deploy do código B2.2.
--   Antes: rodar docs/seguranca/b2-2/precheck-producao-somente-leitura.sql.
--
-- Bloqueio: ALTER TABLE pega ACCESS EXCLUSIVE por instantes. DROP NOT NULL,
-- ADD COLUMN sem default e ADD CONSTRAINT NOT VALID são só de catálogo; ADD
-- COLUMN com DEFAULT constante não reescreve a tabela no PostgreSQL 11+.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- 1. PRÉ-CHECAGEM (somente leitura) — guardar o resultado
--    Pré-checagem completa: docs/seguranca/b2-2/precheck-producao-somente-leitura.sql
-- -----------------------------------------------------------------------------
-- -- Linhas que violariam o CHECK (MESMA regra; devem ser 0 antes do VALIDATE, seção 4):
-- -- [BLOCO:violacoes]
-- SELECT id, id_condominio, provider, ambiente, ativo
--   FROM "condominio-bh".tb_fin_integracao_bancaria
--  WHERE NOT (
-- /*REGRA*/ativo IS NOT NULL
-- AND (ativo = false
--      OR COALESCE(
--           provider IN ('inter', 'itau', 'bradesco')
--           AND client_id ~ '[^[:space:]]'
--           AND client_secret_cifrado ~ '[^[:space:]]'
--           AND CASE WHEN provider = 'itau'
--                    THEN (certificado_cifrado IS NULL AND chave_privada_cifrada IS NULL)
--                         OR (certificado_cifrado ~ '[^[:space:]]' AND chave_privada_cifrada ~ '[^[:space:]]')
--                    ELSE certificado_cifrado ~ '[^[:space:]]' AND chave_privada_cifrada ~ '[^[:space:]]'
--               END,
--         false))/*FIM-REGRA*/
--  )
--  ORDER BY id;
-- -- [FIM:violacoes]


-- -----------------------------------------------------------------------------
-- 2. UP + VERIFICAÇÃO (migration) — um único bloco atômico
-- -----------------------------------------------------------------------------
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DO $up$
DECLARE
  rel      regclass := '"condominio-bh".tb_fin_integracao_bancaria'::regclass;
  regra    text := $r$/*REGRA*/ativo IS NOT NULL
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
        false))/*FIM-REGRA*/$r$;
  corpo    text := /*CORPO*/$c$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.credenciais_geracao := 1;
    NEW.access_token_cifrado := NULL;
    NEW.access_token_expira_em := NULL;
    NEW.access_token_geracao := NULL;
    RETURN NEW;
  END IF;
  NEW.credenciais_geracao := OLD.credenciais_geracao;
  IF NEW.client_id IS DISTINCT FROM OLD.client_id
     OR NEW.client_secret_cifrado IS DISTINCT FROM OLD.client_secret_cifrado
     OR NEW.certificado_cifrado IS DISTINCT FROM OLD.certificado_cifrado
     OR NEW.chave_privada_cifrada IS DISTINCT FROM OLD.chave_privada_cifrada
     OR NEW.ativo IS DISTINCT FROM OLD.ativo
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.ambiente IS DISTINCT FROM OLD.ambiente THEN
    NEW.credenciais_geracao := OLD.credenciais_geracao + 1;
    NEW.access_token_cifrado := NULL;
    NEW.access_token_expira_em := NULL;
    NEW.access_token_geracao := NULL;
  END IF;
  RETURN NEW;
END
$c$/*FIM-CORPO*/;
  def_real text;
  def_ref  text;
  n        integer;
  col      record;
  tg       record;
  fn       record;
BEGIN
  -- Vale também quando o DBeaver executa o bloco em autocommit (sem BEGIN).
  PERFORM set_config('lock_timeout', '5s', true);

  ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ALTER COLUMN client_id DROP NOT NULL;
  ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ALTER COLUMN client_secret_cifrado DROP NOT NULL;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
                    AND column_name = 'credenciais_eliminadas_em') THEN
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ADD COLUMN credenciais_eliminadas_em TIMESTAMPTZ NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
                    AND column_name = 'credenciais_eliminadas_por') THEN
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ADD COLUMN credenciais_eliminadas_por INTEGER NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
                    AND column_name = 'credenciais_geracao') THEN
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ADD COLUMN credenciais_geracao BIGINT NOT NULL DEFAULT 1;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
                    AND column_name = 'access_token_geracao') THEN
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ADD COLUMN access_token_geracao BIGINT NULL;
  END IF;

  -- CHECK: definição REAL comparada com a de referência (mesma regra numa
  -- tabela temporária com as mesmas colunas), ignorando o sufixo NOT VALID —
  -- um CHECK já validado manualmente e correto é mantido como está.
  DROP TABLE IF EXISTS pg_temp.b22_ref;
  CREATE TEMP TABLE b22_ref (LIKE "condominio-bh".tb_fin_integracao_bancaria);
  EXECUTE format('ALTER TABLE pg_temp.b22_ref ADD CONSTRAINT ck_ref CHECK (%s)', regra);
  SELECT pg_get_constraintdef(oid) INTO def_ref FROM pg_constraint
   WHERE conrelid = 'pg_temp.b22_ref'::regclass AND conname = 'ck_ref';
  DROP TABLE pg_temp.b22_ref;
  SELECT regexp_replace(pg_get_constraintdef(oid), ' NOT VALID$', '') INTO def_real FROM pg_constraint
   WHERE conrelid = rel AND conname = 'ck_fin_integracao_ativa_credenciais' AND contype = 'c';
  IF def_real IS DISTINCT FROM def_ref THEN
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria DROP CONSTRAINT IF EXISTS ck_fin_integracao_ativa_credenciais;
    EXECUTE format('ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ADD CONSTRAINT ck_fin_integracao_ativa_credenciais CHECK (%s) NOT VALID', regra);
  END IF;
  COMMENT ON CONSTRAINT ck_fin_integracao_ativa_credenciais ON "condominio-bh".tb_fin_integracao_bancaria IS 'b2.2.3';

  -- Função (CREATE OR REPLACE redefine corpo E atributos: SECURITY INVOKER,
  -- sem SET, VOLATILE, não STRICT) e trigger (sempre recriado).
  EXECUTE format('CREATE OR REPLACE FUNCTION "condominio-bh".fn_fin_integracao_geracao() RETURNS trigger LANGUAGE plpgsql AS %L', corpo);
  DROP TRIGGER IF EXISTS trg_fin_integracao_geracao ON "condominio-bh".tb_fin_integracao_bancaria;
  CREATE TRIGGER trg_fin_integracao_geracao
    BEFORE INSERT OR UPDATE ON "condominio-bh".tb_fin_integracao_bancaria
    FOR EACH ROW EXECUTE PROCEDURE "condominio-bh".fn_fin_integracao_geracao();

  -- Verificação estrutural ANTES do fim do bloco (divergência → nada aplicado).
  /*VERIFICACAO*/
  FOR col IN SELECT * FROM (VALUES
      ('client_id', 'character varying', 'YES', NULL),
      ('client_secret_cifrado', 'text', 'YES', NULL),
      ('credenciais_eliminadas_em', 'timestamp with time zone', 'YES', NULL),
      ('credenciais_eliminadas_por', 'integer', 'YES', NULL),
      ('credenciais_geracao', 'bigint', 'NO', '1'),
      ('access_token_geracao', 'bigint', 'YES', NULL)) AS v(nome, tipo, nulo, padrao)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
                      AND column_name = col.nome AND data_type = col.tipo AND is_nullable = col.nulo
                      AND column_default IS NOT DISTINCT FROM col.padrao) THEN
      RAISE EXCEPTION 'B2.2 verificação: coluna % com definição inesperada (esperado: %, nullable %, default %).',
        col.nome, col.tipo, col.nulo, COALESCE(col.padrao, 'nenhum');
    END IF;
  END LOOP;

  DROP TABLE IF EXISTS pg_temp.b22_ref;
  CREATE TEMP TABLE b22_ref (LIKE "condominio-bh".tb_fin_integracao_bancaria);
  EXECUTE format('ALTER TABLE pg_temp.b22_ref ADD CONSTRAINT ck_ref CHECK (%s)', regra);
  SELECT pg_get_constraintdef(oid) INTO def_ref FROM pg_constraint
   WHERE conrelid = 'pg_temp.b22_ref'::regclass AND conname = 'ck_ref';
  DROP TABLE pg_temp.b22_ref;
  SELECT regexp_replace(pg_get_constraintdef(oid), ' NOT VALID$', '') INTO def_real FROM pg_constraint
   WHERE conrelid = rel AND conname = 'ck_fin_integracao_ativa_credenciais' AND contype = 'c';
  IF def_real IS DISTINCT FROM def_ref THEN
    RAISE EXCEPTION 'B2.2 verificação: CHECK ck_fin_integracao_ativa_credenciais ausente ou com definição divergente.';
  END IF;

  SELECT count(*) INTO n FROM pg_proc p
   WHERE p.pronamespace = '"condominio-bh"'::regnamespace AND p.proname = 'fn_fin_integracao_geracao';
  IF n <> 1 THEN
    RAISE EXCEPTION 'B2.2 verificação: esperada 1 função fn_fin_integracao_geracao no schema, encontrada(s) %.', n;
  END IF;
  SELECT p.* INTO fn FROM pg_proc p
   WHERE p.pronamespace = '"condominio-bh"'::regnamespace AND p.proname = 'fn_fin_integracao_geracao';
  IF regexp_replace(btrim(fn.prosrc), '[[:space:]]+', ' ', 'g') IS DISTINCT FROM regexp_replace(btrim(corpo), '[[:space:]]+', ' ', 'g')
     OR fn.prolang IS DISTINCT FROM (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
     OR fn.prorettype IS DISTINCT FROM 'trigger'::regtype
     OR fn.pronargs <> 0
     OR fn.prosecdef
     OR fn.proconfig IS NOT NULL
     OR fn.provolatile <> 'v'
     OR fn.proisstrict
     OR fn.prokind <> 'f' THEN
    RAISE EXCEPTION 'B2.2 verificação: função fn_fin_integracao_geracao com corpo ou atributos divergentes.';
  END IF;

  SELECT count(*) INTO n FROM pg_trigger t
   WHERE t.tgrelid = rel AND NOT t.tgisinternal AND t.tgfoid = fn.oid;
  IF n <> 1 THEN
    RAISE EXCEPTION 'B2.2 verificação: esperado 1 trigger usando fn_fin_integracao_geracao na tabela, encontrado %.', n;
  END IF;
  SELECT t.tgenabled, pg_get_triggerdef(t.oid) AS def INTO tg FROM pg_trigger t
   WHERE t.tgrelid = rel AND t.tgname = 'trg_fin_integracao_geracao' AND t.tgfoid = fn.oid;
  IF tg IS NULL OR tg.tgenabled <> 'O'
     OR tg.def !~ '^CREATE TRIGGER trg_fin_integracao_geracao BEFORE INSERT OR UPDATE ON "condominio-bh"\.tb_fin_integracao_bancaria FOR EACH ROW EXECUTE (FUNCTION|PROCEDURE) "condominio-bh"\.fn_fin_integracao_geracao\(\)$' THEN
    RAISE EXCEPTION 'B2.2 verificação: trigger trg_fin_integracao_geracao ausente, desabilitado ou com definição divergente.';
  END IF;

  RAISE NOTICE 'B2.2 verificação: OK (colunas, CHECK, função e trigger conferem).';
  /*FIM-VERIFICACAO*/
END
$up$;
COMMIT;


-- -----------------------------------------------------------------------------
-- 3. VERIFICAÇÃO AVULSA (para repetir depois; não altera dados — usa só uma
--    tabela temporária). Mesmo texto entre os marcadores VERIFICACAO da seção
--    2. Qualquer divergência → RAISE EXCEPTION com o motivo; sucesso → NOTICE.
-- -----------------------------------------------------------------------------
-- -- [BLOCO:verificacao]
-- DO $v$
-- DECLARE
--   rel      regclass := '"condominio-bh".tb_fin_integracao_bancaria'::regclass;
--   regra    text := $r$/*REGRA*/ativo IS NOT NULL
-- AND (ativo = false
--      OR COALESCE(
--           provider IN ('inter', 'itau', 'bradesco')
--           AND client_id ~ '[^[:space:]]'
--           AND client_secret_cifrado ~ '[^[:space:]]'
--           AND CASE WHEN provider = 'itau'
--                    THEN (certificado_cifrado IS NULL AND chave_privada_cifrada IS NULL)
--                         OR (certificado_cifrado ~ '[^[:space:]]' AND chave_privada_cifrada ~ '[^[:space:]]')
--                    ELSE certificado_cifrado ~ '[^[:space:]]' AND chave_privada_cifrada ~ '[^[:space:]]'
--               END,
--         false))/*FIM-REGRA*/$r$;
--   corpo    text := /*CORPO*/$c$
-- BEGIN
--   IF TG_OP = 'INSERT' THEN
--     NEW.credenciais_geracao := 1;
--     NEW.access_token_cifrado := NULL;
--     NEW.access_token_expira_em := NULL;
--     NEW.access_token_geracao := NULL;
--     RETURN NEW;
--   END IF;
--   NEW.credenciais_geracao := OLD.credenciais_geracao;
--   IF NEW.client_id IS DISTINCT FROM OLD.client_id
--      OR NEW.client_secret_cifrado IS DISTINCT FROM OLD.client_secret_cifrado
--      OR NEW.certificado_cifrado IS DISTINCT FROM OLD.certificado_cifrado
--      OR NEW.chave_privada_cifrada IS DISTINCT FROM OLD.chave_privada_cifrada
--      OR NEW.ativo IS DISTINCT FROM OLD.ativo
--      OR NEW.provider IS DISTINCT FROM OLD.provider
--      OR NEW.ambiente IS DISTINCT FROM OLD.ambiente THEN
--     NEW.credenciais_geracao := OLD.credenciais_geracao + 1;
--     NEW.access_token_cifrado := NULL;
--     NEW.access_token_expira_em := NULL;
--     NEW.access_token_geracao := NULL;
--   END IF;
--   RETURN NEW;
-- END
-- $c$/*FIM-CORPO*/;
--   def_real text;
--   def_ref  text;
--   n        integer;
--   col      record;
--   tg       record;
--   fn       record;
-- BEGIN
--   /*VERIFICACAO*/
--   FOR col IN SELECT * FROM (VALUES
--       ('client_id', 'character varying', 'YES', NULL),
--       ('client_secret_cifrado', 'text', 'YES', NULL),
--       ('credenciais_eliminadas_em', 'timestamp with time zone', 'YES', NULL),
--       ('credenciais_eliminadas_por', 'integer', 'YES', NULL),
--       ('credenciais_geracao', 'bigint', 'NO', '1'),
--       ('access_token_geracao', 'bigint', 'YES', NULL)) AS v(nome, tipo, nulo, padrao)
--   LOOP
--     IF NOT EXISTS (SELECT 1 FROM information_schema.columns
--                     WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
--                       AND column_name = col.nome AND data_type = col.tipo AND is_nullable = col.nulo
--                       AND column_default IS NOT DISTINCT FROM col.padrao) THEN
--       RAISE EXCEPTION 'B2.2 verificação: coluna % com definição inesperada (esperado: %, nullable %, default %).',
--         col.nome, col.tipo, col.nulo, COALESCE(col.padrao, 'nenhum');
--     END IF;
--   END LOOP;
--
--   DROP TABLE IF EXISTS pg_temp.b22_ref;
--   CREATE TEMP TABLE b22_ref (LIKE "condominio-bh".tb_fin_integracao_bancaria);
--   EXECUTE format('ALTER TABLE pg_temp.b22_ref ADD CONSTRAINT ck_ref CHECK (%s)', regra);
--   SELECT pg_get_constraintdef(oid) INTO def_ref FROM pg_constraint
--    WHERE conrelid = 'pg_temp.b22_ref'::regclass AND conname = 'ck_ref';
--   DROP TABLE pg_temp.b22_ref;
--   SELECT regexp_replace(pg_get_constraintdef(oid), ' NOT VALID$', '') INTO def_real FROM pg_constraint
--    WHERE conrelid = rel AND conname = 'ck_fin_integracao_ativa_credenciais' AND contype = 'c';
--   IF def_real IS DISTINCT FROM def_ref THEN
--     RAISE EXCEPTION 'B2.2 verificação: CHECK ck_fin_integracao_ativa_credenciais ausente ou com definição divergente.';
--   END IF;
--
--   SELECT count(*) INTO n FROM pg_proc p
--    WHERE p.pronamespace = '"condominio-bh"'::regnamespace AND p.proname = 'fn_fin_integracao_geracao';
--   IF n <> 1 THEN
--     RAISE EXCEPTION 'B2.2 verificação: esperada 1 função fn_fin_integracao_geracao no schema, encontrada(s) %.', n;
--   END IF;
--   SELECT p.* INTO fn FROM pg_proc p
--    WHERE p.pronamespace = '"condominio-bh"'::regnamespace AND p.proname = 'fn_fin_integracao_geracao';
--   IF regexp_replace(btrim(fn.prosrc), '[[:space:]]+', ' ', 'g') IS DISTINCT FROM regexp_replace(btrim(corpo), '[[:space:]]+', ' ', 'g')
--      OR fn.prolang IS DISTINCT FROM (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
--      OR fn.prorettype IS DISTINCT FROM 'trigger'::regtype
--      OR fn.pronargs <> 0
--      OR fn.prosecdef
--      OR fn.proconfig IS NOT NULL
--      OR fn.provolatile <> 'v'
--      OR fn.proisstrict
--      OR fn.prokind <> 'f' THEN
--     RAISE EXCEPTION 'B2.2 verificação: função fn_fin_integracao_geracao com corpo ou atributos divergentes.';
--   END IF;
--
--   SELECT count(*) INTO n FROM pg_trigger t
--    WHERE t.tgrelid = rel AND NOT t.tgisinternal AND t.tgfoid = fn.oid;
--   IF n <> 1 THEN
--     RAISE EXCEPTION 'B2.2 verificação: esperado 1 trigger usando fn_fin_integracao_geracao na tabela, encontrado %.', n;
--   END IF;
--   SELECT t.tgenabled, pg_get_triggerdef(t.oid) AS def INTO tg FROM pg_trigger t
--    WHERE t.tgrelid = rel AND t.tgname = 'trg_fin_integracao_geracao' AND t.tgfoid = fn.oid;
--   IF tg IS NULL OR tg.tgenabled <> 'O'
--      OR tg.def !~ '^CREATE TRIGGER trg_fin_integracao_geracao BEFORE INSERT OR UPDATE ON "condominio-bh"\.tb_fin_integracao_bancaria FOR EACH ROW EXECUTE (FUNCTION|PROCEDURE) "condominio-bh"\.fn_fin_integracao_geracao\(\)$' THEN
--     RAISE EXCEPTION 'B2.2 verificação: trigger trg_fin_integracao_geracao ausente, desabilitado ou com definição divergente.';
--   END IF;
--
--   RAISE NOTICE 'B2.2 verificação: OK (colunas, CHECK, função e trigger conferem).';
--   /*FIM-VERIFICACAO*/
-- END
-- $v$;
-- -- [FIM:verificacao]
--
-- -- Informativo:
-- SELECT conname, convalidated, obj_description(oid, 'pg_constraint') AS versao
--   FROM pg_constraint
--  WHERE conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass
--    AND conname = 'ck_fin_integracao_ativa_credenciais';


-- -----------------------------------------------------------------------------
-- 4. VALIDATE (OPCIONAL, separado) — só se a consulta [BLOCO:violacoes] da
--    seção 1 retornar 0 linhas. Não bloqueia escritas (SHARE UPDATE EXCLUSIVE).
--    Reaplicar a migration depois do VALIDATE mantém o CHECK validado.
-- -----------------------------------------------------------------------------
-- ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria VALIDATE CONSTRAINT ck_fin_integracao_ativa_credenciais;


-- -----------------------------------------------------------------------------
-- 5. ROLLBACK
--    Não há rollback de schema: as alterações acima são compatíveis com o
--    código anterior (95e7c7f — testado). Reverter = voltar o CÓDIGO.
--    O down da migration é deliberadamente NÃO destrutivo: mantém o histórico
--    de eliminação (credenciais_eliminadas_em/_por), o CHECK, a geração e o
--    trigger e a nulidade das colunas. Credenciais eliminadas NÃO são
--    recuperáveis por nenhum rollback.
-- -----------------------------------------------------------------------------


-- -----------------------------------------------------------------------------
-- 6. RECONCILIAÇÃO DO SequelizeMeta (depois de a seção 2 terminar com COMMIT)
--    O sequelize-cli deste projeto aponta para a configuração MySQL legada
--    (src/database/config.js); as migrations do PostgreSQL vêm sendo aplicadas
--    manualmente. Se existir uma tabela SequelizeMeta no banco, registrar a
--    migration como aplicada (idempotente). Se não existir, nada a fazer além
--    de registrar a aplicação manual no controle de mudanças.
--    Rodar a migration depois da aplicação manual também é seguro (idempotente).
-- -----------------------------------------------------------------------------
-- -- [BLOCO:sequelizemeta]
-- DO $$
-- DECLARE
--   tabela regclass;
--   nome   text := '20261202000001-b2-2-eliminacao-credenciais.js';
-- BEGIN
--   tabela := COALESCE(to_regclass('public."SequelizeMeta"'), to_regclass('"condominio-bh"."SequelizeMeta"'));
--   IF tabela IS NULL THEN
--     RAISE NOTICE 'SequelizeMeta inexistente: registrar a aplicação manual no controle de mudanças.';
--   ELSE
--     EXECUTE format('INSERT INTO %s (name) SELECT $1 WHERE NOT EXISTS (SELECT 1 FROM %s WHERE name = $1)', tabela, tabela) USING nome;
--     RAISE NOTICE 'SequelizeMeta reconciliado em %', tabela;
--   END IF;
-- END $$;
-- -- [FIM:sequelizemeta]
