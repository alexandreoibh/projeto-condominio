-- Fixture de teste: bloco UP da migration B2.2 na versão f16ee8d (não usar fora dos testes).

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DO $$
DECLARE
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
  def_real text;
  def_ref  text;
  col      record;
BEGIN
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

  -- Definição REAL das colunas (uma coluna pré-existente com outro tipo,
  -- nulidade ou default aborta a migração inteira).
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
      RAISE EXCEPTION 'B2.2: coluna % com definição inesperada (esperado: %, nullable %, default %). Nada foi aplicado.',
        col.nome, col.tipo, col.nulo, COALESCE(col.padrao, 'nenhum');
    END IF;
  END LOOP;

  -- CHECK: compara a definição REAL com a de referência (mesma regra numa
  -- tabela temporária com as mesmas colunas), ignorando o sufixo NOT VALID —
  -- um CHECK já validado manualmente e correto é mantido como está.
  DROP TABLE IF EXISTS pg_temp.b22_ref;
  CREATE TEMP TABLE b22_ref (LIKE "condominio-bh".tb_fin_integracao_bancaria);
  EXECUTE format('ALTER TABLE pg_temp.b22_ref ADD CONSTRAINT ck_ref CHECK (%s)', regra);
  SELECT pg_get_constraintdef(oid) INTO def_ref FROM pg_constraint
   WHERE conrelid = 'pg_temp.b22_ref'::regclass AND conname = 'ck_ref';
  SELECT regexp_replace(pg_get_constraintdef(oid), ' NOT VALID$', '') INTO def_real FROM pg_constraint
   WHERE conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND conname = 'ck_fin_integracao_ativa_credenciais';
  IF def_real IS DISTINCT FROM def_ref THEN
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria DROP CONSTRAINT IF EXISTS ck_fin_integracao_ativa_credenciais;
    EXECUTE format('ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ADD CONSTRAINT ck_fin_integracao_ativa_credenciais CHECK (%s) NOT VALID', regra);
  END IF;
  COMMENT ON CONSTRAINT ck_fin_integracao_ativa_credenciais ON "condominio-bh".tb_fin_integracao_bancaria IS 'b2.2.2';
  DROP TABLE pg_temp.b22_ref;
END $$;

-- Geração das credenciais: imposta pelo banco (o valor enviado é ignorado).
CREATE OR REPLACE FUNCTION "condominio-bh".fn_fin_integracao_geracao() RETURNS trigger
LANGUAGE plpgsql AS $fn$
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
$fn$;

DROP TRIGGER IF EXISTS trg_fin_integracao_geracao ON "condominio-bh".tb_fin_integracao_bancaria;
CREATE TRIGGER trg_fin_integracao_geracao
  BEFORE INSERT OR UPDATE ON "condominio-bh".tb_fin_integracao_bancaria
  FOR EACH ROW EXECUTE PROCEDURE "condominio-bh".fn_fin_integracao_geracao();
