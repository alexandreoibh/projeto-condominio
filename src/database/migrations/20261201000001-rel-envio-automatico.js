'use strict';

// Relatórios automáticos (01/12/2026): tb_rel_envio_ocorrencia e
// tb_rel_envio_trabalho (controle operacional, idempotência e concorrência).
// Não destrutiva; não altera as tabelas existentes de relatórios.
//
// EQUIVALENTE ao SQL manual por construção: executa o mesmo bloco de
// src/database/sql/20261201000001-rel-envio-automatico.sql. A única diferença
// é o role do GRANT: aqui vem de USER_SQL_POSTGRE; no .sql é a constante
// app_role, ajustada à mão. O bloco roda como UMA transação.

const fs = require('fs');
const path = require('path');

const ARQUIVO_SQL = path.join(__dirname, '..', 'sql', '20261201000001-rel-envio-automatico.sql');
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

  // Rollback recusado se já houver registros operacionais.
  async down(queryInterface) {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('"condominio-bh".tb_rel_envio_ocorrencia') IS NOT NULL
           AND EXISTS (SELECT 1 FROM "condominio-bh".tb_rel_envio_ocorrencia) THEN
          RAISE EXCEPTION 'Há registros operacionais de relatórios automáticos; rollback recusado.';
        END IF;
      END $$;
      DROP TABLE IF EXISTS "condominio-bh".tb_rel_envio_trabalho;
      DROP TABLE IF EXISTS "condominio-bh".tb_rel_envio_ocorrencia;
    `);
  },

  _montarSql: montarSql
};
