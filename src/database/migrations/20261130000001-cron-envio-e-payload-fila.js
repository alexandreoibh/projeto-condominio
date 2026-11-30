'use strict';

// Crons centralizados (30/11/2026): tb_cron_envio (deduplicação) e
// tb_mensagens_fila.payload (JSONB, NULL). Não destrutiva.
//
// EQUIVALENTE ao SQL manual por construção: executa o mesmo bloco de
// src/database/sql/20261130000001-cron-envio-e-payload-fila.sql. A única
// diferença é o role do GRANT: aqui vem de USER_SQL_POSTGRE; no .sql é a
// constante app_role, ajustada à mão.
//
// Atomicidade: o bloco vai num único comando de múltiplas instruções, que o
// PostgreSQL executa como UMA transação.

const fs = require('fs');
const path = require('path');

const ARQUIVO_SQL = path.join(__dirname, '..', 'sql', '20261130000001-cron-envio-e-payload-fila.sql');
const ROLE_PADRAO = "app_role CONSTANT text := 'app_emorador';";
const ROLE_VALIDO = /^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/;

function montarSql(role) {
  const texto = fs.readFileSync(ARQUIVO_SQL, 'utf8');
  const inicio = texto.indexOf('BEGIN;');
  const fim = texto.indexOf('COMMIT;');
  if (inicio < 0 || fim < inicio || !texto.includes(ROLE_PADRAO)) {
    throw new Error(`Formato inesperado em ${ARQUIVO_SQL}.`);
  }
  const bloco = texto.slice(inicio + 'BEGIN;'.length, fim);
  return bloco.replace(ROLE_PADRAO, () => `app_role CONSTANT text := '${role}';`);
}

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    const role = String(process.env.USER_SQL_POSTGRE || '').trim();
    if (!ROLE_VALIDO.test(role)) {
      throw new Error('USER_SQL_POSTGRE ausente ou inválido: defina o usuário com que a aplicação conecta ao banco.');
    }
    await queryInterface.sequelize.query(montarSql(role));
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM "condominio-bh".tb_mensagens_fila WHERE payload IS NOT NULL) THEN
          RAISE EXCEPTION 'Há mensagens com payload na fila; trate-as antes de reverter.';
        END IF;
      END $$;
      ALTER TABLE "condominio-bh".tb_mensagens_fila DROP COLUMN IF EXISTS payload;
      DROP TABLE IF EXISTS "condominio-bh".tb_cron_envio;
    `);
  },

  _montarSql: montarSql
};
