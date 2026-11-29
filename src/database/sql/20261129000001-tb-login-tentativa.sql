-- =============================================================================
-- Proteção contra força bruta no login (29/11/2026)
-- Equivalente à migration 20261129000001-tb-login-tentativa.js. Idempotente e
-- não destrutiva (só CREATE ... IF NOT EXISTS).
--
-- NÃO EXECUTADO. Rodar no Neon ANTES do deploy do backend: sem a tabela, o
-- /api/login responde 503 (fail closed). O resto do sistema não é afetado.
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS "condominio-bh".tb_login_tentativa (
  chave          VARCHAR(200) PRIMARY KEY,       -- lbf:ui:<hmac>:<ip> | lbf:ip:<ip> | lbf:ac:<hmac>
  tentativas     INTEGER      NOT NULL DEFAULT 0 CHECK (tentativas >= 0),
  inicio_em      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),   -- 1ª tentativa da sequência (informativo)
  bloqueado_ate  TIMESTAMPTZ  NULL,                     -- fim do bloqueio (nunca renovado)
  atualizado_em  TIMESTAMPTZ  NOT NULL DEFAULT NOW()    -- última tentativa: 15 min sem tentativas zera
);

-- Limpeza (1 h sem atividade e sem bloqueio ativo) é feita por atualizado_em.
CREATE INDEX IF NOT EXISTS idx_login_tentativa_atualizado_em
    ON "condominio-bh".tb_login_tentativa (atualizado_em);

CREATE INDEX IF NOT EXISTS idx_login_tentativa_bloqueado_ate
    ON "condominio-bh".tb_login_tentativa (bloqueado_ate)
 WHERE bloqueado_ate IS NOT NULL;

-- Menor privilégio: nenhum acesso público; só o role EFETIVO da aplicação
-- recebe exatamente o que o backend usa (upsert, devolução, limpeza):
-- SELECT, INSERT, UPDATE, DELETE. Sem TRUNCATE/REFERENCES/TRIGGER e sem
-- conceder nada a outros roles.
--
-- >>> AJUSTE app_role para o valor de USER_SQL_POSTGRE configurado na Vercel
-- >>> (Production). Confira antes com:  SELECT current_user;  conectado com
-- >>> as mesmas credenciais da aplicação.
REVOKE ALL ON "condominio-bh".tb_login_tentativa FROM PUBLIC;

DO $$
DECLARE
  app_role CONSTANT text := 'app_emorador';
  dono text;
BEGIN
  SELECT tableowner INTO dono FROM pg_tables
   WHERE schemaname = 'condominio-bh' AND tablename = 'tb_login_tentativa';

  IF app_role = dono THEN
    -- A aplicação conecta como dona da tabela: já tem os privilégios.
    RAISE NOTICE 'Role % é dono de tb_login_tentativa; nenhum GRANT necessário.', app_role;
  ELSIF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_role) THEN
    -- Falha alto (desfaz a transação inteira) em vez de publicar um login
    -- que responderia 503 por falta de permissão.
    RAISE EXCEPTION 'Role "%" não existe. Ajuste app_role para o USER_SQL_POSTGRE da Vercel.', app_role;
  ELSIF NOT has_schema_privilege(app_role, 'condominio-bh', 'USAGE') THEN
    RAISE EXCEPTION 'Role "%" não tem USAGE no schema "condominio-bh": não é o usuário da aplicação.', app_role;
  ELSE
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON "condominio-bh".tb_login_tentativa TO %I', app_role);
  END IF;
END $$;

COMMIT;

-- Conferência
SELECT to_regclass('"condominio-bh".tb_login_tentativa') AS tabela;   -- não nulo
SELECT grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privilegios
  FROM information_schema.role_table_grants
 WHERE table_schema = 'condominio-bh' AND table_name = 'tb_login_tentativa'
 GROUP BY grantee;
-- Esperado: só o role da aplicação (USER_SQL_POSTGRE) com DELETE,INSERT,SELECT,UPDATE
-- (ou nenhuma linha, se a aplicação for a dona da tabela). Nenhum PUBLIC.
SELECT current_user AS quem_rodou, tableowner FROM pg_tables
 WHERE schemaname = 'condominio-bh' AND tablename = 'tb_login_tentativa';
-- Teste com as credenciais da aplicação (deve retornar true nas quatro):
-- SELECT has_table_privilege('"condominio-bh".tb_login_tentativa', p)
--   FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p;

-- Bloqueios ativos (sem dados pessoais):
-- SELECT split_part(chave, ':', 2) AS dimensao, count(*) FROM "condominio-bh".tb_login_tentativa
--  WHERE bloqueado_ate > now() GROUP BY 1;

-- Desbloqueio manual de emergência (todos):
-- UPDATE "condominio-bh".tb_login_tentativa SET bloqueado_ate = NULL, tentativas = 0 WHERE bloqueado_ate > now();

-- Limpeza manual (o backend já limpa sozinho, em lotes). Repita até "apagadas" = 0.
-- WITH apagadas AS (
--   DELETE FROM "condominio-bh".tb_login_tentativa
--    WHERE ctid IN (SELECT ctid FROM "condominio-bh".tb_login_tentativa
--                    WHERE atualizado_em < now() - interval '1 hour'
--                      AND (bloqueado_ate IS NULL OR bloqueado_ate < now()) LIMIT 1000
--                      FOR UPDATE SKIP LOCKED)
--   RETURNING 1)
-- SELECT count(*) AS apagadas FROM apagadas;

-- Rollback (só se necessário; reverter o deploy antes, senão o login responde 503):
-- DROP TABLE IF EXISTS "condominio-bh".tb_login_tentativa;
