'use strict';

// B2.2 — eliminação das credenciais bancárias na desativação.
//
// EQUIVALENTE ao SQL manual por construção: o UP executa exatamente o bloco
// entre "BEGIN;" e "COMMIT;" de
// src/database/sql/20261202000001-b2-2-eliminacao-credenciais.sql (o mesmo
// arquivo usado na execução controlada pelo DBeaver). Um único comando de
// múltiplas instruções = uma transação no PostgreSQL.
//
// Não altera nem apaga dados. Rodar ANTES do deploy do código B2.2: sem ela, a
// desativação responde 503 BANKING_REVOCATION_UNAVAILABLE (fail closed).
//
// DOWN: remove o CHECK e a coluna e só restaura o NOT NULL se não houver NULL.
// Credenciais já eliminadas NÃO são recuperadas pelo rollback.

const fs = require('fs');
const path = require('path');

const ARQUIVO_SQL = path.join(__dirname, '..', 'sql', '20261202000001-b2-2-eliminacao-credenciais.sql');

function montarSqlUp() {
  const texto = fs.readFileSync(ARQUIVO_SQL, 'utf8');
  const marcador = texto.indexOf('-- 2. UP');
  const inicio = texto.indexOf('\nBEGIN;', marcador);
  const fim = texto.indexOf('\nCOMMIT;', inicio);
  if (marcador < 0 || inicio < 0 || fim < inicio) throw new Error(`Formato inesperado em ${ARQUIVO_SQL}.`);
  return texto.slice(inicio + '\nBEGIN;'.length, fim);
}

const SQL_DOWN = `
DO $$
BEGIN
  ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria DROP CONSTRAINT IF EXISTS ck_fin_integracao_ativa_credenciais;
  ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria DROP COLUMN IF EXISTS credenciais_eliminadas_em;
  IF NOT EXISTS (SELECT 1 FROM "condominio-bh".tb_fin_integracao_bancaria WHERE client_id IS NULL) THEN
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ALTER COLUMN client_id SET NOT NULL;
  ELSE
    RAISE NOTICE 'client_id mantido NULLABLE: existem integrações com credenciais eliminadas.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "condominio-bh".tb_fin_integracao_bancaria WHERE client_secret_cifrado IS NULL) THEN
    ALTER TABLE "condominio-bh".tb_fin_integracao_bancaria ALTER COLUMN client_secret_cifrado SET NOT NULL;
  ELSE
    RAISE NOTICE 'client_secret_cifrado mantido NULLABLE: existem integrações com credenciais eliminadas.';
  END IF;
END $$;`;

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(montarSqlUp());
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(`SET LOCAL lock_timeout = '5s';${SQL_DOWN}`);
  },

  _montarSqlUp: montarSqlUp,
  _SQL_DOWN: SQL_DOWN
};
