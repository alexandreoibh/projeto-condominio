-- =============================================================================
-- B2.2 / B2.2.1 — Eliminação das credenciais bancárias na desativação
-- Tabela: "condominio-bh".tb_fin_integracao_bancaria
--
-- EXECUÇÃO CONTROLADA (DBeaver / Neon). Rodar as seções NA ORDEM, uma por vez,
-- em modo de transação manual. Este arquivo é a FONTE da migration
-- src/database/migrations/20261202000001-b2-2-eliminacao-credenciais.js, que
-- executa exatamente o bloco entre "BEGIN;" e "COMMIT;" da seção 2 (UP).
-- Blocos comentados marcados com [BLOCO:...] são executados nos testes
-- (tests/pg/bankingRevogacaoCredenciais.pg.test.js) removendo o prefixo "-- ".
--
-- O que muda (não altera nem apaga dado existente; não toca em cobranças,
-- receitas, webhooks ou auditoria):
--   * client_id e client_secret_cifrado passam a aceitar NULL;
--   * colunas novas: credenciais_eliminadas_em, credenciais_eliminadas_por,
--     credenciais_geracao (BIGINT NOT NULL DEFAULT 1) e access_token_geracao;
--   * CHECK ck_fin_integracao_ativa_credenciais (NOT VALID, versão 'b2.2.1'):
--     linha ativa exige credenciais completas, não vazias e não só espaços;
--     NULL em ativo/provider/credenciais nunca satisfaz o CHECK;
--   * trigger trg_fin_integracao_geracao: qualquer mudança de credencial ou de
--     ativo incrementa credenciais_geracao e zera o token persistido. Vale para
--     qualquer versão do código e qualquer instância.
--
-- Compatibilidade durante a transição:
--   * código em produção (95e7c7f) + schema novo: compatível (testado);
--   * código B2.2 + schema antigo: desativação responde 503 e nada é apagado;
--     operações bancárias recusam (409) por falta de credenciais_geracao.
--   ORDEM: aplicar este SQL ANTES do deploy do código B2.2.
--
-- Bloqueio: ALTER TABLE pega ACCESS EXCLUSIVE por instantes. DROP NOT NULL,
-- ADD COLUMN sem default e ADD CONSTRAINT NOT VALID são só de catálogo; ADD
-- COLUMN com DEFAULT constante não reescreve a tabela no PostgreSQL 11+.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- 1. PRÉ-CHECAGEM (somente leitura) — guardar o resultado
-- -----------------------------------------------------------------------------
-- -- Colunas atuais:
-- SELECT column_name, is_nullable, data_type, column_default
--   FROM information_schema.columns
--  WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
--  ORDER BY ordinal_position;
--
-- -- Constraints e triggers existentes (confirmar que NÃO há CHECK sobre
-- -- status_conexao que recuse 'revogada' e nenhum trigger conflitante):
-- SELECT conname, contype, convalidated, pg_get_constraintdef(oid)
--   FROM pg_constraint WHERE conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass;
-- SELECT tgname, pg_get_triggerdef(oid) FROM pg_trigger
--  WHERE tgrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND NOT tgisinternal;
--
-- -- Linhas que violariam o CHECK (MESMA regra; devem ser 0 antes do VALIDATE, seção 4):
-- -- [BLOCO:violacoes]
-- SELECT id, id_condominio, provider, ambiente, ativo
--   FROM "condominio-bh".tb_fin_integracao_bancaria
--  WHERE NOT (
-- /*REGRA*/ativo IS FALSE
--   OR COALESCE(
--        client_id ~ '[^[:space:]]'
--        AND client_secret_cifrado ~ '[^[:space:]]'
--        AND CASE WHEN provider = 'itau'
--                 THEN (certificado_cifrado IS NULL AND chave_privada_cifrada IS NULL)
--                      OR (certificado_cifrado ~ '[^[:space:]]' AND chave_privada_cifrada ~ '[^[:space:]]')
--                 ELSE certificado_cifrado ~ '[^[:space:]]' AND chave_privada_cifrada ~ '[^[:space:]]'
--            END,
--      false)/*FIM-REGRA*/
--  )
--  ORDER BY id;
-- -- [FIM:violacoes]
--
-- -- Linhas INATIVAS que ainda guardam credenciais (resíduos — ver
-- -- 20261202000002-b2-2-credenciais-residuais.sql):
-- SELECT count(*) FROM "condominio-bh".tb_fin_integracao_bancaria
--  WHERE ativo IS NOT TRUE
--    AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
--         OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL);


-- -----------------------------------------------------------------------------
-- 2. UP (migration)
-- -----------------------------------------------------------------------------
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
                AND column_name = 'client_id' AND is_nullable = 'NO') THEN
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ALTER COLUMN client_id DROP NOT NULL;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
                AND column_name = 'client_secret_cifrado' AND is_nullable = 'NO') THEN
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ALTER COLUMN client_secret_cifrado DROP NOT NULL;
  END IF;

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

  -- CHECK versionado: recria (DROP + ADD na MESMA transação, sem janela
  -- desprotegida) só se não estiver na versão b2.2.1 (ex.: versão de cd5406a).
  IF COALESCE((SELECT obj_description(oid, 'pg_constraint') FROM pg_constraint
                WHERE conname = 'ck_fin_integracao_ativa_credenciais'
                  AND conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass), '') <> 'b2.2.1' THEN
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria DROP CONSTRAINT IF EXISTS ck_fin_integracao_ativa_credenciais;
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria
      ADD CONSTRAINT ck_fin_integracao_ativa_credenciais CHECK (
/*REGRA*/ativo IS FALSE
  OR COALESCE(
       client_id ~ '[^[:space:]]'
       AND client_secret_cifrado ~ '[^[:space:]]'
       AND CASE WHEN provider = 'itau'
                THEN (certificado_cifrado IS NULL AND chave_privada_cifrada IS NULL)
                     OR (certificado_cifrado ~ '[^[:space:]]' AND chave_privada_cifrada ~ '[^[:space:]]')
                ELSE certificado_cifrado ~ '[^[:space:]]' AND chave_privada_cifrada ~ '[^[:space:]]'
           END,
     false)/*FIM-REGRA*/
      ) NOT VALID;
    COMMENT ON CONSTRAINT ck_fin_integracao_ativa_credenciais ON "condominio-bh".tb_fin_integracao_bancaria IS 'b2.2.1';
  END IF;
END $$;

-- Geração das credenciais: imposta pelo banco (o valor enviado pela aplicação
-- é sempre ignorado). Mudança de credencial ou de ativo → +1 e token zerado.
CREATE OR REPLACE FUNCTION "condominio-bh".fn_fin_integracao_geracao() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  NEW.credenciais_geracao := OLD.credenciais_geracao;
  IF NEW.client_id IS DISTINCT FROM OLD.client_id
     OR NEW.client_secret_cifrado IS DISTINCT FROM OLD.client_secret_cifrado
     OR NEW.certificado_cifrado IS DISTINCT FROM OLD.certificado_cifrado
     OR NEW.chave_privada_cifrada IS DISTINCT FROM OLD.chave_privada_cifrada
     OR NEW.ativo IS DISTINCT FROM OLD.ativo THEN
    NEW.credenciais_geracao := OLD.credenciais_geracao + 1;
    NEW.access_token_cifrado := NULL;
    NEW.access_token_expira_em := NULL;
    NEW.access_token_geracao := NULL;
  END IF;
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS trg_fin_integracao_geracao ON "condominio-bh".tb_fin_integracao_bancaria;
CREATE TRIGGER trg_fin_integracao_geracao
  BEFORE UPDATE ON "condominio-bh".tb_fin_integracao_bancaria
  FOR EACH ROW EXECUTE PROCEDURE "condominio-bh".fn_fin_integracao_geracao();
COMMIT;


-- -----------------------------------------------------------------------------
-- 3. VERIFICAÇÃO (somente leitura)
-- -----------------------------------------------------------------------------
-- SELECT column_name, is_nullable, data_type FROM information_schema.columns
--  WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
--    AND column_name IN ('client_id', 'client_secret_cifrado', 'credenciais_eliminadas_em',
--                        'credenciais_eliminadas_por', 'credenciais_geracao', 'access_token_geracao')
--  ORDER BY 1;
--   -- esperado: client_id YES; client_secret_cifrado YES; credenciais_eliminadas_em YES (timestamptz);
--   --           credenciais_eliminadas_por YES (integer); credenciais_geracao NO (bigint); access_token_geracao YES (bigint)
-- SELECT conname, convalidated, obj_description(oid, 'pg_constraint') AS versao
--   FROM pg_constraint WHERE conname = 'ck_fin_integracao_ativa_credenciais';
--   -- esperado: 1 linha, convalidated = false, versao = 'b2.2.1'
-- SELECT tgname FROM pg_trigger WHERE tgname = 'trg_fin_integracao_geracao';
--   -- esperado: 1 linha


-- -----------------------------------------------------------------------------
-- 4. VALIDATE (OPCIONAL, separado) — só se a consulta [BLOCO:violacoes] da
--    seção 1 retornar 0 linhas. Não bloqueia escritas (SHARE UPDATE EXCLUSIVE).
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
-- 6. RECONCILIAÇÃO DO SequelizeMeta (depois de aplicar a seção 2 manualmente)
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
