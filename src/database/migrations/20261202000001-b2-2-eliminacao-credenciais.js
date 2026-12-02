'use strict';

// B2.2 / B2.2.1 — eliminação das credenciais bancárias na desativação.
//
// EQUIVALENTE ao SQL manual por construção: o UP executa exatamente o bloco
// entre "BEGIN;" e "COMMIT;" da seção 2 de
// src/database/sql/20261202000001-b2-2-eliminacao-credenciais.sql (o mesmo
// arquivo usado na execução controlada pelo DBeaver) seguido do bloco
// [BLOCO:verificacao] da seção 3. Um único comando de múltiplas instruções =
// uma transação no PostgreSQL: se a verificação falhar, nada é aplicado.
//
// Idempotente; atualiza schemas das versões anteriores (cd5406a, 32fad49).
// B2.2.2: confere a definição REAL de colunas, CHECK e trigger (não só a
// existência ou o comentário de versão).
// Não altera nem apaga dados. Rodar ANTES do deploy do código B2.2.
//
// DOWN deliberadamente NÃO destrutivo (B2.2.1): o schema novo é compatível com
// o código anterior (95e7c7f), então reverter = voltar o código. Mantém o
// histórico de eliminação, o CHECK, a geração/trigger e a nulidade das colunas.
// Credenciais eliminadas não são recuperáveis por rollback.

const fs = require('fs');
const path = require('path');

const ARQUIVO_SQL = path.join(__dirname, '..', 'sql', '20261202000001-b2-2-eliminacao-credenciais.sql');

function _ler() {
  return fs.readFileSync(ARQUIVO_SQL, 'utf8').replace(/\r\n/g, '\n');
}

function montarSqlUp() {
  const texto = _ler();
  const marcador = texto.indexOf('-- 2. UP');
  const inicio = texto.indexOf('\nBEGIN;', marcador);
  const fim = texto.indexOf('\nCOMMIT;', inicio);
  if (marcador < 0 || inicio < 0 || fim < inicio) throw new Error(`Formato inesperado em ${ARQUIVO_SQL}.`);
  return texto.slice(inicio + '\nBEGIN;'.length, fim);
}

/** Bloco comentado "-- [BLOCO:nome]" ... "-- [FIM:nome]", sem o prefixo "-- " (usado nos testes). */
function blocoComentado(nome) {
  const texto = _ler();
  const ini = texto.indexOf(`-- [BLOCO:${nome}]`);
  const fim = texto.indexOf(`-- [FIM:${nome}]`, ini);
  if (ini < 0 || fim < 0) throw new Error(`Bloco ${nome} não encontrado em ${ARQUIVO_SQL}.`);
  return texto.slice(texto.indexOf('\n', ini) + 1, fim)
    .split('\n').map((l) => l.replace(/^-- ?/, '')).join('\n');
}

const SQL_DOWN = `
DO $$
BEGIN
  RAISE NOTICE 'B2.2: down não destrutivo — schema mantido (compatível com o código anterior). Reverter = voltar o código.';
END $$;`;

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`${montarSqlUp()}
${blocoComentado('verificacao')}`);
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(SQL_DOWN);
  },

  _montarSqlUp: montarSqlUp,
  _blocoComentado: blocoComentado,
  _SQL_DOWN: SQL_DOWN
};
