'use strict';

// Proteção contra força bruta no login (29/11/2026). Usado por
// src/helpers/loginBruteForce.js. Não destrutiva: só cria tabela e índices.
// Sem dados pessoais: chaves com HMAC do login e IP normalizado.
//
// EQUIVALENTE ao SQL manual por construção: executa o mesmo bloco de
// src/database/sql/20261129000001-tb-login-tentativa.sql (estrutura, índices,
// REVOKE de PUBLIC e GRANT de menor privilégio). A única diferença é o role:
// aqui vem de USER_SQL_POSTGRE (o usuário com que a aplicação conecta); no
// .sql é a constante app_role, ajustada à mão.
//
// Atomicidade: o bloco vai num único comando de múltiplas instruções, sem
// BEGIN/COMMIT explícitos, que o PostgreSQL executa como UMA transação. Se o
// role não existir ou não tiver USAGE no schema, nada é criado.
//
// Rodar ANTES do deploy: sem a tabela, o /api/login responde 503 (fail closed).

const fs = require('fs');
const path = require('path');

const ARQUIVO_SQL = path.join(__dirname, '..', 'sql', '20261129000001-tb-login-tentativa.sql');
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
    await queryInterface.sequelize.query(`DROP TABLE IF EXISTS "condominio-bh".tb_login_tentativa;`);
  },

  _montarSql: montarSql
};
