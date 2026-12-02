-- =============================================================================
-- B2.2 / B2.2.1 — Credenciais RESIDUAIS de integrações desativadas antes da B2.2
-- Tabela: "condominio-bh".tb_fin_integracao_bancaria
--
-- NÃO EXECUTAR EM PRODUÇÃO sem autorização explícita.
-- Pré-requisito: 20261202000001-b2-2-eliminacao-credenciais.sql aplicado.
--
-- Equivalente ao script scripts/seguranca/b2-2-credenciais-residuais.js.
-- A eliminação atinge EXATAMENTE os ids e as versões (credenciais_geracao)
-- aprovados no inventário. Não confia na contagem: compara os conjuntos
-- (id, geracao) nos dois sentidos e, em QUALQUER divergência, aborta a
-- transação inteira (RAISE EXCEPTION → o COMMIT vira ROLLBACK).
-- Nunca selecionar as colunas de credencial em si: só flags booleanas.
--
-- Remoção LÓGICA: os valores antigos continuam em backups/PITR do Neon, no
-- WAL retido e em tuplas mortas até o VACUUM. Não equivale a destruição física.
-- Preserva cobranças, receitas, webhooks e auditoria.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- 1. INVENTÁRIO (somente leitura) — guardar o resultado e o MANIFESTO
-- -----------------------------------------------------------------------------
SELECT id, id_condominio, provider, ambiente, credenciais_geracao AS geracao,
       (client_id IS NOT NULL)             AS client_id,
       (client_secret_cifrado IS NOT NULL) AS client_secret,
       (certificado_cifrado IS NOT NULL)   AS certificado,
       (chave_privada_cifrada IS NOT NULL) AS chave_privada,
       (access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL) AS token,
       updated_at
  FROM "condominio-bh".tb_fin_integracao_bancaria
 WHERE ativo IS NOT TRUE
   AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
        OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL)
 ORDER BY id;

-- MANIFESTO (copiar o texto resultante para o bloco 2, no lugar de /*MANIFESTO*/):
-- [BLOCO:manifesto]
SELECT string_agg(format('(%s,%s)', id, credenciais_geracao), ',' ORDER BY id) AS manifesto
  FROM "condominio-bh".tb_fin_integracao_bancaria
 WHERE ativo IS NOT TRUE
   AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
        OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL);
-- [FIM:manifesto]


-- -----------------------------------------------------------------------------
-- 2. ELIMINAÇÃO (transação manual, conjunto inteiro ou nada).
--    Substituir /*MANIFESTO*/ pelo texto do bloco 1, ex.: (12,3),(15,1)
--    Enquanto o placeholder estiver lá, o INSERT falha (proteção contra
--    execução acidental).
-- -----------------------------------------------------------------------------
-- -- [BLOCO:eliminacao]
-- BEGIN;
-- SET LOCAL lock_timeout = '5s';
-- CREATE TEMP TABLE manifesto_b22 (id INTEGER PRIMARY KEY, geracao BIGINT NOT NULL) ON COMMIT DROP;
-- INSERT INTO manifesto_b22 (id, geracao) VALUES /*MANIFESTO*/;
-- DO $$
-- DECLARE
--   fora      integer;
--   faltando  integer;
--   esperado  integer;
--   afetadas  integer;
-- BEGIN
--   -- Trava os resíduos atuais E as linhas do manifesto.
--   PERFORM 1 FROM "condominio-bh".tb_fin_integracao_bancaria t
--    WHERE (t.ativo IS NOT TRUE
--           AND (t.client_id IS NOT NULL OR t.client_secret_cifrado IS NOT NULL OR t.certificado_cifrado IS NOT NULL
--                OR t.chave_privada_cifrada IS NOT NULL OR t.access_token_cifrado IS NOT NULL OR t.access_token_expira_em IS NOT NULL))
--       OR t.id IN (SELECT id FROM manifesto_b22)
--   FOR UPDATE;
--
--   -- Resíduos atuais que NÃO estão no manifesto (id + geração):
--   SELECT count(*) INTO fora FROM (
--     SELECT id, credenciais_geracao FROM "condominio-bh".tb_fin_integracao_bancaria
--      WHERE ativo IS NOT TRUE
--        AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
--             OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL)
--     EXCEPT
--     SELECT id, geracao FROM manifesto_b22
--   ) d;
--   -- Itens do manifesto que NÃO são resíduos inativos com a mesma geração:
--   SELECT count(*) INTO faltando FROM (
--     SELECT id, geracao FROM manifesto_b22
--     EXCEPT
--     SELECT id, credenciais_geracao FROM "condominio-bh".tb_fin_integracao_bancaria
--      WHERE ativo = false
--        AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
--             OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL)
--   ) d;
--   IF fora > 0 OR faltando > 0 THEN
--     RAISE EXCEPTION 'Manifesto divergente (fora do manifesto: %, ausentes/alterados: %). Nada foi alterado.', fora, faltando;
--   END IF;
--
--   UPDATE "condominio-bh".tb_fin_integracao_bancaria t
--      SET client_id = NULL,
--          client_secret_cifrado = NULL,
--          certificado_cifrado = NULL,
--          chave_privada_cifrada = NULL,
--          access_token_cifrado = NULL,
--          access_token_expira_em = NULL,
--          access_token_geracao = NULL,
--          ultimo_erro = NULL,
--          status_conexao = 'revogada',
--          credenciais_eliminadas_em = NOW(),
--          credenciais_eliminadas_por = NULL,
--          updated_at = NOW()
--     FROM manifesto_b22 m
--    WHERE t.id = m.id AND t.credenciais_geracao = m.geracao AND t.ativo = false;
--   GET DIAGNOSTICS afetadas = ROW_COUNT;
--   SELECT count(*) INTO esperado FROM manifesto_b22;
--   IF afetadas <> esperado THEN
--     RAISE EXCEPTION 'Eliminação atingiu % linha(s), manifesto tem %. Nada foi alterado.', afetadas, esperado;
--   END IF;
--   RAISE NOTICE 'Credenciais residuais eliminadas: % linha(s).', afetadas;
-- END $$;
-- COMMIT;
-- -- [FIM:eliminacao]
--
-- Auditoria (manual, após o COMMIT): registrar a execução em
-- tb_auditoria_seguranca com acao = 'integracao_credenciais_residuais_eliminadas'
-- e o manifesto (ids/gerações) em detalhes.


-- -----------------------------------------------------------------------------
-- 3. VERIFICAÇÃO (somente leitura) — esperado: 0
-- -----------------------------------------------------------------------------
-- SELECT count(*) FROM "condominio-bh".tb_fin_integracao_bancaria
--  WHERE ativo IS NOT TRUE
--    AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
--         OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL);
