-- Fixture de teste: bloco UP da migration B2.2 na versão 32fad49 (não usar fora dos testes).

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
