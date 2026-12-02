-- Fixture de teste: bloco UP da migration B2.2 na versão cd5406a (não usar fora dos testes).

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
