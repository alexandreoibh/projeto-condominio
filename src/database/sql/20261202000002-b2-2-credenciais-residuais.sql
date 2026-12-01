-- =============================================================================
-- B2.2 — Credenciais RESIDUAIS de integrações desativadas antes da B2.2
-- Tabela: "condominio-bh".tb_fin_integracao_bancaria
--
-- NÃO EXECUTAR EM PRODUÇÃO sem autorização explícita.
-- Pré-requisito: 20261202000001-b2-2-eliminacao-credenciais.sql aplicado
-- (client_id/client_secret_cifrado NULLABLE e coluna credenciais_eliminadas_em).
--
-- Equivalente ao script scripts/seguranca/b2-2-credenciais-residuais.js.
-- Nunca selecionar as colunas de credencial em si: só flags booleanas.
--
-- Remoção LÓGICA: os valores antigos continuam em backups/PITR do Neon, no
-- WAL retido e em tuplas mortas até o VACUUM. Não equivale a destruição física.
-- Preserva cobranças, receitas, webhooks e auditoria (nenhuma outra tabela é tocada).
-- =============================================================================


-- -----------------------------------------------------------------------------
-- 1. INVENTÁRIO (somente leitura) — guardar o resultado antes de eliminar
-- -----------------------------------------------------------------------------
SELECT id, id_condominio, provider, ambiente,
       (client_id IS NOT NULL)             AS client_id,
       (client_secret_cifrado IS NOT NULL) AS client_secret,
       (certificado_cifrado IS NOT NULL)   AS certificado,
       (chave_privada_cifrada IS NOT NULL) AS chave_privada,
       (access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL) AS token,
       updated_at
  FROM "condominio-bh".tb_fin_integracao_bancaria
 WHERE ativo = false
   AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
        OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL)
 ORDER BY id;

-- Resumo por provider/ambiente:
-- SELECT provider, ambiente, count(*) FROM "condominio-bh".tb_fin_integracao_bancaria
--  WHERE ativo = false AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
--        OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL)
--  GROUP BY provider, ambiente ORDER BY 1, 2;


-- -----------------------------------------------------------------------------
-- 2. ELIMINAÇÃO (transação manual). Conferir a contagem do UPDATE com o
--    inventário ANTES do COMMIT; se divergir, ROLLBACK.
--    "ativo = false" no WHERE: integração reconectada nunca é afetada.
-- -----------------------------------------------------------------------------
-- BEGIN;
-- SET LOCAL lock_timeout = '5s';
-- UPDATE "condominio-bh".tb_fin_integracao_bancaria
--    SET client_id = NULL,
--        client_secret_cifrado = NULL,
--        certificado_cifrado = NULL,
--        chave_privada_cifrada = NULL,
--        access_token_cifrado = NULL,
--        access_token_expira_em = NULL,
--        ultimo_erro = NULL,
--        status_conexao = 'revogada',
--        credenciais_eliminadas_em = NOW(),
--        updated_at = NOW()
--  WHERE ativo = false
--    AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
--         OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL)
-- RETURNING id, id_condominio, provider, ambiente;
-- -- conferir: número de linhas = total do inventário
-- COMMIT;   -- ou ROLLBACK;


-- -----------------------------------------------------------------------------
-- 3. VERIFICAÇÃO (somente leitura) — esperado: 0
-- -----------------------------------------------------------------------------
-- SELECT count(*) FROM "condominio-bh".tb_fin_integracao_bancaria
--  WHERE ativo = false
--    AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
--         OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL);
--
-- Auditoria (opcional, manual): registrar a execução em tb_auditoria_seguranca
-- com acao = 'integracao_credenciais_residuais_eliminadas' e os ids no campo detalhes.
