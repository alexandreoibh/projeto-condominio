-- =============================================================================
-- Crons centralizados no backend (30/11/2026)
-- Equivalente à migration 20261130000001-cron-envio-e-payload-fila.js.
-- Idempotente e NÃO destrutiva:
--   1) cria tb_cron_envio (deduplicação persistente dos crons de serviço);
--   2) adiciona tb_mensagens_fila.payload (JSONB, NULL) — mensagens existentes
--      ficam com NULL e continuam no caminho original do processador.
--
-- NÃO EXECUTADO. Não rodar no Neon de produção sem autorização. Rodar ANTES do
-- deploy do backend que usa /api/cron/lembrete-aprovacao-pendente.
-- =============================================================================

BEGIN;

-- Uma linha por (rotina, condomínio, destinatário, data local de São Paulo).
-- destinatario_digest = HMAC do e-mail normalizado (o e-mail não é gravado).
-- Gravada no MESMO comando que insere em tb_mensagens_fila (CTE): se a fila
-- falhar, a deduplicação é desfeita junto. Nunca é atualizada (sem UPDATE).
CREATE TABLE IF NOT EXISTS "condominio-bh".tb_cron_envio (
  rotina               VARCHAR(60)  NOT NULL,
  id_condominio        INTEGER      NOT NULL,
  destinatario_digest  VARCHAR(64)  NOT NULL,
  data_local           DATE         NOT NULL,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT pk_cron_envio PRIMARY KEY (rotina, id_condominio, destinatario_digest, data_local)
);

-- Retenção (30 dias) é feita por created_at, em lotes, pelo backend.
CREATE INDEX IF NOT EXISTS idx_cron_envio_created_at
    ON "condominio-bh".tb_cron_envio (created_at);

-- Payload estruturado para templates de e-mail da allowlist (texto puro,
-- validado no backend; o HTML é gerado e escapado no PHP).
ALTER TABLE "condominio-bh".tb_mensagens_fila
  ADD COLUMN IF NOT EXISTS payload JSONB NULL;

-- Menor privilégio: nada para PUBLIC; o role EFETIVO da aplicação recebe só o
-- que o backend usa em tb_cron_envio: SELECT, INSERT (deduplicação) e DELETE
-- (retenção). Sem UPDATE/TRUNCATE/REFERENCES/TRIGGER. Em tb_mensagens_fila
-- nada muda: a coluna nova herda os privilégios de tabela já existentes.
--
-- >>> AJUSTE app_role para o valor de USER_SQL_POSTGRE configurado na Vercel.
REVOKE ALL ON "condominio-bh".tb_cron_envio FROM PUBLIC;

DO $$
DECLARE
  app_role CONSTANT text := 'app_emorador';
  dono text;
BEGIN
  SELECT tableowner INTO dono FROM pg_tables
   WHERE schemaname = 'condominio-bh' AND tablename = 'tb_cron_envio';

  IF app_role = dono THEN
    RAISE NOTICE 'Role % é dono de tb_cron_envio; nenhum GRANT necessário.', app_role;
  ELSIF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_role) THEN
    RAISE EXCEPTION 'Role "%" não existe. Ajuste app_role para o USER_SQL_POSTGRE da Vercel.', app_role;
  ELSIF NOT has_schema_privilege(app_role, 'condominio-bh', 'USAGE') THEN
    RAISE EXCEPTION 'Role "%" não tem USAGE no schema "condominio-bh": não é o usuário da aplicação.', app_role;
  ELSE
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON "condominio-bh".tb_cron_envio TO %I', app_role);
  END IF;
END $$;

COMMIT;

-- Conferência
SELECT to_regclass('"condominio-bh".tb_cron_envio') AS tabela;   -- não nulo
SELECT column_name, data_type, is_nullable FROM information_schema.columns
 WHERE table_schema = 'condominio-bh' AND table_name = 'tb_mensagens_fila' AND column_name = 'payload';
-- Esperado: payload | jsonb | YES
SELECT grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privilegios
  FROM information_schema.role_table_grants
 WHERE table_schema = 'condominio-bh' AND table_name = 'tb_cron_envio'
 GROUP BY grantee;
-- Esperado: só o role da aplicação com DELETE,INSERT,SELECT (ou nenhuma linha,
-- se a aplicação for a dona). Nenhum PUBLIC.

-- Envios por rotina/dia (sem dados pessoais):
-- SELECT rotina, data_local, count(*) FROM "condominio-bh".tb_cron_envio GROUP BY 1, 2 ORDER BY 2 DESC;

-- Rollback (só se necessário; reverter o deploy antes). Falha se já houver
-- mensagens com payload na fila — trate-as antes:
-- BEGIN;
-- DO $$ BEGIN
--   IF EXISTS (SELECT 1 FROM "condominio-bh".tb_mensagens_fila WHERE payload IS NOT NULL) THEN
--     RAISE EXCEPTION 'Há mensagens com payload na fila.';
--   END IF;
-- END $$;
-- ALTER TABLE "condominio-bh".tb_mensagens_fila DROP COLUMN IF EXISTS payload;
-- DROP TABLE IF EXISTS "condominio-bh".tb_cron_envio;
-- COMMIT;
