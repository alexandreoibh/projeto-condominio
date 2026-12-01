-- =============================================================================
-- B2.2 — Eliminação das credenciais bancárias na desativação (02/12/2026)
-- Tabela: "condominio-bh".tb_fin_integracao_bancaria
--
-- EXECUÇÃO CONTROLADA (DBeaver / Neon). Rodar os blocos NA ORDEM, um por vez,
-- em modo de transação manual. Este arquivo é também a fonte da migration
-- src/database/migrations/20261202000001-b2-2-eliminacao-credenciais.js, que
-- executa exatamente o bloco entre "BEGIN;" e "COMMIT;" da seção 2 (UP).
--
-- O que muda:
--   * client_id e client_secret_cifrado passam a aceitar NULL (a desativação
--     zera as credenciais);
--   * nova coluna credenciais_eliminadas_em TIMESTAMPTZ;
--   * CHECK ck_fin_integracao_ativa_credenciais (NOT VALID): nenhuma linha
--     ativa sem credenciais completas, para INSERT/UPDATE a partir de agora.
-- Não altera nem apaga nenhum dado existente. Não toca em cobranças, receitas,
-- webhooks ou auditoria.
--
-- Compatibilidade durante a transição:
--   * código em produção (95e7c7f) + schema novo: compatível (a desativação
--     antiga só faz ativo = false; o CHECK aceita);
--   * código B2.2 + schema antigo: a desativação falha FECHADA (503
--     BANKING_REVOCATION_UNAVAILABLE, rollback, nada apagado).
--   ORDEM: aplicar este SQL ANTES do deploy do código B2.2.
--
-- Bloqueio: ALTER TABLE pega ACCESS EXCLUSIVE por instantes (sem reescrita da
-- tabela: DROP NOT NULL, ADD COLUMN NULL sem default e ADD CONSTRAINT NOT
-- VALID são operações só de catálogo). lock_timeout curto evita fila.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- 1. PRÉ-CHECAGEM (somente leitura) — guardar o resultado
-- -----------------------------------------------------------------------------
-- SELECT column_name, is_nullable, data_type
--   FROM information_schema.columns
--  WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
--  ORDER BY ordinal_position;
--
-- -- Linhas ATIVAS que violariam o CHECK (devem ser 0 antes do VALIDATE, seção 4):
-- SELECT id, id_condominio, provider, ambiente
--   FROM "condominio-bh".tb_fin_integracao_bancaria
--  WHERE ativo = true
--    AND NOT (client_id IS NOT NULL AND client_secret_cifrado IS NOT NULL
--             AND (provider = 'itau' OR (certificado_cifrado IS NOT NULL AND chave_privada_cifrada IS NOT NULL)));
--
-- -- Linhas INATIVAS que ainda guardam credenciais (resíduos — ver
-- -- 20261202000002-b2-2-credenciais-residuais.sql):
-- SELECT count(*) FROM "condominio-bh".tb_fin_integracao_bancaria
--  WHERE ativo = false
--    AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
--         OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL);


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

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'ck_fin_integracao_ativa_credenciais'
                    AND conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass) THEN
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria
      ADD CONSTRAINT ck_fin_integracao_ativa_credenciais CHECK (
        ativo = false
        OR (client_id IS NOT NULL AND client_secret_cifrado IS NOT NULL
            AND (provider = 'itau' OR (certificado_cifrado IS NOT NULL AND chave_privada_cifrada IS NOT NULL)))
      ) NOT VALID;
  END IF;
END $$;
COMMIT;


-- -----------------------------------------------------------------------------
-- 3. VERIFICAÇÃO (somente leitura)
-- -----------------------------------------------------------------------------
-- SELECT column_name, is_nullable, data_type FROM information_schema.columns
--  WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
--    AND column_name IN ('client_id', 'client_secret_cifrado', 'credenciais_eliminadas_em');
--   -- esperado: client_id YES, client_secret_cifrado YES, credenciais_eliminadas_em YES / timestamp with time zone
-- SELECT conname, convalidated, pg_get_constraintdef(oid) FROM pg_constraint
--  WHERE conname = 'ck_fin_integracao_ativa_credenciais';
--   -- esperado: 1 linha, convalidated = false


-- -----------------------------------------------------------------------------
-- 4. VALIDATE (OPCIONAL, separado) — só se a consulta de violações da seção 1
--    retornar 0 linhas. Não bloqueia escritas (SHARE UPDATE EXCLUSIVE).
-- -----------------------------------------------------------------------------
-- ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria VALIDATE CONSTRAINT ck_fin_integracao_ativa_credenciais;


-- -----------------------------------------------------------------------------
-- 5. ROLLBACK DO SCHEMA (somente se necessário)
--    ATENÇÃO: NÃO recupera credenciais eliminadas — elas não existem mais no
--    banco. Remove o CHECK e a coluna; só restaura o NOT NULL se não houver
--    NULL (linhas revogadas impedem — nesse caso o NULL é mantido).
--    Com o código B2.2 em execução, rodar o rollback faz a desativação
--    responder 503 (fail closed) até o código ser revertido também.
-- -----------------------------------------------------------------------------
-- BEGIN;
-- SET LOCAL lock_timeout = '5s';
-- DO $$
-- BEGIN
--   ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria DROP CONSTRAINT IF EXISTS ck_fin_integracao_ativa_credenciais;
--   ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria DROP COLUMN IF EXISTS credenciais_eliminadas_em;
--   IF NOT EXISTS (SELECT 1 FROM "condominio-bh".tb_fin_integracao_bancaria WHERE client_id IS NULL) THEN
--     ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ALTER COLUMN client_id SET NOT NULL;
--   ELSE
--     RAISE NOTICE 'client_id mantido NULLABLE: existem integrações com credenciais eliminadas.';
--   END IF;
--   IF NOT EXISTS (SELECT 1 FROM "condominio-bh".tb_fin_integracao_bancaria WHERE client_secret_cifrado IS NULL) THEN
--     ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ALTER COLUMN client_secret_cifrado SET NOT NULL;
--   ELSE
--     RAISE NOTICE 'client_secret_cifrado mantido NULLABLE: existem integrações com credenciais eliminadas.';
--   END IF;
-- END $$;
-- COMMIT;
