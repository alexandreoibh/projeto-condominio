-- =============================================================================
-- B2.2 / B2.2.1 / B2.2.2 — Credenciais RESIDUAIS
-- Tabela: "condominio-bh".tb_fin_integracao_bancaria
--
-- NÃO EXECUTAR EM PRODUÇÃO sem autorização explícita.
-- Pré-requisito: 20261202000001-b2-2-eliminacao-credenciais.sql aplicado (e a
-- verificação da seção 3 dele OK) e a tabela "condominio-bh".tb_auditoria_seguranca.
--
-- Equivalente ao script scripts/seguranca/b2-2-credenciais-residuais.js.
--
-- Resíduo = linha NÃO ativa (ativo false OU NULL) com qualquer dado de
-- autenticação ou metadado sensível: client_id, segredo, certificado, chave,
-- token, expiração/geração do token ou ultimo_erro (linhas anteriores à B2.1.1
-- podem guardar texto bruto do banco). O predicado aparece entre os marcadores
-- RESIDUO e FIM-RESIDUO com texto IDÊNTICO em todos os pontos (conferido em teste)
-- e igual a SQL_RESIDUO em src/integrations/shared/revogacaoCredenciais.js.
--
-- A eliminação atinge EXATAMENTE os ids e as versões (credenciais_geracao)
-- aprovados no inventário: a tabela é bloqueada para escrita (SHARE ROW
-- EXCLUSIVE) durante a transação, os conjuntos (id, geracao) são comparados
-- nos dois sentidos e qualquer divergência aborta TUDO (RAISE EXCEPTION → o
-- COMMIT vira ROLLBACK). A auditoria é gravada na MESMA transação.
-- Nunca selecionar as colunas de credencial em si: só flags booleanas.
--
-- Remoção LÓGICA: os valores antigos continuam em backups/PITR do Neon, no
-- WAL retido e em tuplas mortas até o VACUUM. Não equivale a destruição física.
-- Preserva cobranças, receitas e webhooks.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- 1. INVENTÁRIO (somente leitura) — guardar o resultado e o MANIFESTO
-- -----------------------------------------------------------------------------
SELECT id, id_condominio, provider, ambiente, credenciais_geracao AS geracao,
       (client_id IS NOT NULL)             AS client_id,
       (client_secret_cifrado IS NOT NULL) AS client_secret,
       (certificado_cifrado IS NOT NULL)   AS certificado,
       (chave_privada_cifrada IS NOT NULL) AS chave_privada,
       (access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL OR access_token_geracao IS NOT NULL) AS token,
       (ultimo_erro IS NOT NULL)           AS ultimo_erro,
       updated_at
  FROM "condominio-bh".tb_fin_integracao_bancaria
 WHERE /*RESIDUO*/ativo IS NOT TRUE
   AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
        OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL
        OR access_token_geracao IS NOT NULL OR ultimo_erro IS NOT NULL)/*FIM-RESIDUO*/
 ORDER BY id;

-- MANIFESTO (copiar o texto resultante para o bloco 2, no lugar de /*MANIFESTO*/):
-- [BLOCO:manifesto]
SELECT string_agg(format('(%s,%s)', id, credenciais_geracao), ',' ORDER BY id) AS manifesto
  FROM "condominio-bh".tb_fin_integracao_bancaria
 WHERE /*RESIDUO*/ativo IS NOT TRUE
   AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
        OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL
        OR access_token_geracao IS NOT NULL OR ultimo_erro IS NOT NULL)/*FIM-RESIDUO*/;
-- [FIM:manifesto]


-- -----------------------------------------------------------------------------
-- 2. ELIMINAÇÃO (transação manual, conjunto inteiro ou nada).
--    Substituir /*MANIFESTO*/ pelo texto do bloco 1, ex.: (12,3),(15,1)
--    Enquanto o placeholder estiver lá, o INSERT falha (proteção contra
--    execução acidental).
--    Durante a transação, gravações na tabela (ex.: conectar, persistir token)
--    ESPERAM o COMMIT; lock_timeout 5 s evita fila longa.
-- -----------------------------------------------------------------------------
-- -- [BLOCO:eliminacao]
-- BEGIN;
-- SET LOCAL lock_timeout = '5s';
-- SET LOCAL statement_timeout = '30s';
-- LOCK TABLE "condominio-bh".tb_fin_integracao_bancaria IN SHARE ROW EXCLUSIVE MODE;
-- CREATE TEMP TABLE manifesto_b22 (id INTEGER PRIMARY KEY, geracao BIGINT NOT NULL) ON COMMIT DROP;
-- INSERT INTO manifesto_b22 (id, geracao) VALUES /*MANIFESTO*/;
-- DO $$
-- DECLARE
--   fora      integer;
--   faltando  integer;
--   esperado  integer;
--   afetadas  integer;
--   auditadas integer;
--   marca     text;
-- BEGIN
--   -- Resíduos atuais que NÃO estão no manifesto (id + geração):
--   SELECT count(*) INTO fora FROM (
--     SELECT id, credenciais_geracao FROM "condominio-bh".tb_fin_integracao_bancaria
--      WHERE /*RESIDUO*/ativo IS NOT TRUE
--    AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
--         OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL
--         OR access_token_geracao IS NOT NULL OR ultimo_erro IS NOT NULL)/*FIM-RESIDUO*/
--     EXCEPT
--     SELECT id, geracao FROM manifesto_b22
--   ) d;
--   -- Itens do manifesto que NÃO são resíduos com a mesma geração:
--   SELECT count(*) INTO faltando FROM (
--     SELECT id, geracao FROM manifesto_b22
--     EXCEPT
--     SELECT id, credenciais_geracao FROM "condominio-bh".tb_fin_integracao_bancaria
--      WHERE /*RESIDUO*/ativo IS NOT TRUE
--    AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
--         OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL
--         OR access_token_geracao IS NOT NULL OR ultimo_erro IS NOT NULL)/*FIM-RESIDUO*/
--   ) d;
--   IF fora > 0 OR faltando > 0 THEN
--     RAISE EXCEPTION 'Manifesto divergente (fora do manifesto: %, ausentes/alterados: %). Nada foi alterado.', fora, faltando;
--   END IF;
--
--   UPDATE "condominio-bh".tb_fin_integracao_bancaria
--      SET ativo = false,
--          client_id = NULL,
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
--    WHERE tb_fin_integracao_bancaria.id = m.id
--      AND tb_fin_integracao_bancaria.credenciais_geracao = m.geracao
--      AND /*RESIDUO*/ativo IS NOT TRUE
--    AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
--         OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL
--         OR access_token_geracao IS NOT NULL OR ultimo_erro IS NOT NULL)/*FIM-RESIDUO*/;
--   GET DIAGNOSTICS afetadas = ROW_COUNT;
--   SELECT count(*) INTO esperado FROM manifesto_b22;
--   IF afetadas <> esperado THEN
--     RAISE EXCEPTION 'Eliminação atingiu % linha(s), manifesto tem %. Nada foi alterado.', afetadas, esperado;
--   END IF;
--
--   -- Auditoria NA MESMA transação; ator e IP NULL (nenhum usuário inventado).
--   SELECT 'md5:' || left(md5(string_agg(format('(%s,%s)', id, geracao), ',' ORDER BY id)), 16) INTO marca FROM manifesto_b22;
--   INSERT INTO "condominio-bh".tb_auditoria_seguranca
--          (id_usuario_ator, id_condominio, acao, entidade, entidade_id, detalhes, ip, created_at)
--   SELECT NULL, t.id_condominio, 'integracao_credenciais_residuais_eliminadas', 'integracao_bancaria', t.id::text,
--          json_build_object('provider', t.provider, 'ambiente', t.ambiente,
--                            'geracao_eliminada', m.geracao::text, 'manifesto', marca,
--                            'origem', 'procedimento_residuos_sql')::text,
--          NULL, NOW()
--     FROM "condominio-bh".tb_fin_integracao_bancaria t JOIN manifesto_b22 m ON m.id = t.id;
--   GET DIAGNOSTICS auditadas = ROW_COUNT;
--   IF auditadas <> esperado THEN
--     RAISE EXCEPTION 'Auditoria registrou % linha(s), manifesto tem %. Nada foi alterado.', auditadas, esperado;
--   END IF;
--   RAISE NOTICE 'Credenciais residuais eliminadas e auditadas: % linha(s).', afetadas;
-- END $$;
-- COMMIT;
-- -- [FIM:eliminacao]


-- -----------------------------------------------------------------------------
-- 3. VERIFICAÇÃO (somente leitura) — esperado: 0
-- -----------------------------------------------------------------------------
-- -- [BLOCO:verificacao]
-- SELECT count(*)::int AS residuos FROM "condominio-bh".tb_fin_integracao_bancaria
--  WHERE /*RESIDUO*/ativo IS NOT TRUE
--    AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
--         OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL
--         OR access_token_geracao IS NOT NULL OR ultimo_erro IS NOT NULL)/*FIM-RESIDUO*/;
-- -- [FIM:verificacao]
