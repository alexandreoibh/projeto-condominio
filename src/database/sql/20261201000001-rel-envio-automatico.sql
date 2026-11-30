-- =============================================================================
-- Relatórios automáticos: controle operacional (01/12/2026)
-- Equivalente à migration 20261201000001-rel-envio-automatico.js.
-- Idempotente e NÃO destrutiva: só cria duas tabelas novas. Não altera
-- tb_sgw_rel_envio_config, tb_sgw_rel_destinatario nem tb_sgw_rel_envio_log.
--
-- NÃO EXECUTADO. Não rodar no Neon de produção sem autorização. Rodar ANTES do
-- deploy do backend que expõe /api/cron/relatorios-automaticos.
-- =============================================================================

BEGIN;

-- Uma linha por (condomínio, configuração, competência mensal do agendamento).
-- A competência é o mês do agendamento; o período dos dados pode ser outro
-- (reserva = mês anterior).
CREATE TABLE IF NOT EXISTS "condominio-bh".tb_rel_envio_ocorrencia (
  id               BIGSERIAL    PRIMARY KEY,
  id_condominio    INTEGER      NOT NULL,
  id_rel_config    INTEGER      NOT NULL,
  relatorio        VARCHAR(40)  NOT NULL,
  competencia      DATE         NOT NULL CHECK (EXTRACT(DAY FROM competencia) = 1),
  periodo_inicio   DATE         NULL,
  periodo_fim      DATE         NULL,
  total_registros  INTEGER      NULL CHECK (total_registros IS NULL OR total_registros >= 0),
  status           VARCHAR(20)  NOT NULL
                   CHECK (status IN ('aberta', 'concluida', 'sem_dados', 'excede_limite', 'sem_destinatario', 'nao_suportado')),
  historico_em     TIMESTAMPTZ  NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_rel_envio_ocorrencia UNIQUE (id_condominio, id_rel_config, competencia)
);

-- Um trabalho por destinatário normalizado (digest HMAC; o e-mail não é gravado).
CREATE TABLE IF NOT EXISTS "condominio-bh".tb_rel_envio_trabalho (
  id                   BIGSERIAL    PRIMARY KEY,
  id_ocorrencia        BIGINT       NOT NULL REFERENCES "condominio-bh".tb_rel_envio_ocorrencia (id) ON DELETE CASCADE,
  id_condominio        INTEGER      NOT NULL,
  id_destinatario      INTEGER      NOT NULL,
  destinatario_digest  VARCHAR(64)  NOT NULL,
  status               VARCHAR(20)  NOT NULL DEFAULT 'pendente'
                       CHECK (status IN ('pendente', 'reservado', 'sucesso', 'falha', 'indeterminado')),
  codigo               VARCHAR(60)  NULL,
  token_digest         CHAR(64)     NULL,
  reservado_em         TIMESTAMPTZ  NULL,
  expira_em            TIMESTAMPTZ  NULL,
  concluido_em         TIMESTAMPTZ  NULL,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_rel_envio_trabalho UNIQUE (id_ocorrencia, destinatario_digest)
);

CREATE INDEX IF NOT EXISTS idx_rel_envio_trabalho_status ON "condominio-bh".tb_rel_envio_trabalho (status, expira_em);
CREATE INDEX IF NOT EXISTS idx_rel_envio_trabalho_ocorrencia ON "condominio-bh".tb_rel_envio_trabalho (id_ocorrencia);
CREATE INDEX IF NOT EXISTS idx_rel_envio_ocorrencia_created_at ON "condominio-bh".tb_rel_envio_ocorrencia (created_at);

-- Menor privilégio: nada para PUBLIC; o role EFETIVO da aplicação recebe só o
-- que o backend usa nas duas tabelas novas (máquina de estados + retenção).
-- Nenhum privilégio é concedido em tabelas existentes; a migration só CONFERE
-- que o role já lê as tabelas de origem e grava no histórico legado.
--
-- >>> AJUSTE app_role para o valor de USER_SQL_POSTGRE configurado na Vercel.
REVOKE ALL ON "condominio-bh".tb_rel_envio_ocorrencia FROM PUBLIC;
REVOKE ALL ON "condominio-bh".tb_rel_envio_trabalho FROM PUBLIC;
REVOKE ALL ON SEQUENCE "condominio-bh".tb_rel_envio_ocorrencia_id_seq FROM PUBLIC;
REVOKE ALL ON SEQUENCE "condominio-bh".tb_rel_envio_trabalho_id_seq FROM PUBLIC;

DO $$
DECLARE
  app_role CONSTANT text := 'app_emorador';
  dono text;
  tabela text;
  seq_historico text;
BEGIN
  SELECT tableowner INTO dono FROM pg_tables
   WHERE schemaname = 'condominio-bh' AND tablename = 'tb_rel_envio_ocorrencia';

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_role) THEN
    RAISE EXCEPTION 'Role "%" não existe. Ajuste app_role para o USER_SQL_POSTGRE da Vercel.', app_role;
  END IF;
  IF NOT has_schema_privilege(app_role, 'condominio-bh', 'USAGE') THEN
    RAISE EXCEPTION 'Role "%" não tem USAGE no schema "condominio-bh": não é o usuário da aplicação.', app_role;
  END IF;

  IF app_role = dono THEN
    RAISE NOTICE 'Role % é dono das tabelas novas; nenhum GRANT necessário.', app_role;
  ELSE
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON "condominio-bh".tb_rel_envio_ocorrencia TO %I', app_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON "condominio-bh".tb_rel_envio_trabalho TO %I', app_role);
    EXECUTE format('GRANT USAGE ON SEQUENCE "condominio-bh".tb_rel_envio_ocorrencia_id_seq TO %I', app_role);
    EXECUTE format('GRANT USAGE ON SEQUENCE "condominio-bh".tb_rel_envio_trabalho_id_seq TO %I', app_role);
  END IF;

  -- Conferência (sem conceder): o backend precisa ler as origens e gravar o histórico.
  FOREACH tabela IN ARRAY ARRAY['tb_sgw_rel_envio_config', 'tb_sgw_rel_destinatario', 'tb-condominios',
                                'tb_consumo_registros', 'tb_consumo_tipo', 'tb_espaco_agenda', 'tb_espaco',
                                'tb-usuarios', 'tb_status_tratamento'] LOOP
    IF NOT has_table_privilege(app_role, format('"condominio-bh".%I', tabela), 'SELECT') THEN
      RAISE EXCEPTION 'Role "%" sem SELECT em "condominio-bh".% (necessário para os relatórios).', app_role, tabela;
    END IF;
  END LOOP;
  IF NOT has_table_privilege(app_role, '"condominio-bh".tb_sgw_rel_envio_log', 'INSERT') THEN
    RAISE EXCEPTION 'Role "%" sem INSERT em "condominio-bh".tb_sgw_rel_envio_log (histórico).', app_role;
  END IF;
  -- O id do histórico é serial/identity: sem USAGE na sequência o INSERT falha em execução.
  seq_historico := pg_get_serial_sequence('"condominio-bh".tb_sgw_rel_envio_log', 'id');
  IF seq_historico IS NOT NULL AND NOT has_sequence_privilege(app_role, seq_historico, 'USAGE') THEN
    RAISE EXCEPTION 'Role "%" sem USAGE na sequência % (id do histórico).', app_role, seq_historico;
  END IF;
END $$;

COMMIT;

-- Conferência
SELECT to_regclass('"condominio-bh".tb_rel_envio_ocorrencia') AS ocorrencia,
       to_regclass('"condominio-bh".tb_rel_envio_trabalho')   AS trabalho;   -- não nulos
SELECT table_name, grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privilegios
  FROM information_schema.role_table_grants
 WHERE table_schema = 'condominio-bh' AND table_name IN ('tb_rel_envio_ocorrencia', 'tb_rel_envio_trabalho')
 GROUP BY 1, 2;
-- Esperado: só o role da aplicação com DELETE,INSERT,SELECT,UPDATE. Nenhum PUBLIC.

-- Situação operacional (sem dados pessoais):
-- SELECT o.competencia, o.status AS ocorrencia, t.status AS trabalho, count(*)
--   FROM "condominio-bh".tb_rel_envio_ocorrencia o
--   LEFT JOIN "condominio-bh".tb_rel_envio_trabalho t ON t.id_ocorrencia = o.id
--  GROUP BY 1, 2, 3 ORDER BY 1 DESC;

-- Rollback (só se necessário; reverter o deploy antes). Recusa se já houver
-- registros operacionais — eles provam o que foi (ou pode ter sido) enviado:
-- BEGIN;
-- DO $$ BEGIN
--   IF EXISTS (SELECT 1 FROM "condominio-bh".tb_rel_envio_ocorrencia) THEN
--     RAISE EXCEPTION 'Há registros operacionais de relatórios automáticos; rollback recusado.';
--   END IF;
-- END $$;
-- DROP TABLE IF EXISTS "condominio-bh".tb_rel_envio_trabalho;
-- DROP TABLE IF EXISTS "condominio-bh".tb_rel_envio_ocorrencia;
-- COMMIT;
