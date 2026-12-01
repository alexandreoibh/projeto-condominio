'use strict';

// Situação bancária do condomínio (B2.1.1), sem ler nem decifrar credenciais:
//   sem_integracao — nenhuma integração cadastrada;
//   inativa        — cadastrada, mas nenhuma com ativo = true;
//   bloqueada      — há integração ativa, mas o interruptor global está desligado;
//   operacional    — há integração ativa e o interruptor está ligado.
// Não revela configuração interna (só o estado resultante).

const { QueryTypes } = require('sequelize');
const postgres = require('../../database/postgres');
const bankingGuard = require('./bankingGuard');

const SITUACOES = Object.freeze(['sem_integracao', 'inativa', 'bloqueada', 'operacional']);

function situacaoDe(linhas) {
  if (!linhas || linhas.length === 0) return 'sem_integracao';
  if (!linhas.some((l) => l.ativo === true)) return 'inativa';
  return bankingGuard.habilitado() ? 'operacional' : 'bloqueada';
}

async function situacaoBancaria(idCondominio) {
  const linhas = await postgres.query(
    `SELECT ativo FROM "condominio-bh".tb_fin_integracao_bancaria WHERE id_condominio = :idCondominio`,
    { replacements: { idCondominio }, type: QueryTypes.SELECT }
  );
  return situacaoDe(linhas);
}

/** Estado de UMA integração (linha já lida). */
function estadoIntegracao(linha) {
  if (!linha || linha.ativo !== true) return 'inativa';
  return bankingGuard.habilitado() ? 'operacional' : 'bloqueada';
}

module.exports = { SITUACOES, situacaoBancaria, situacaoDe, estadoIntegracao };
