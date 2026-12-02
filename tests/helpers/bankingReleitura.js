'use strict';

// B2.2 / B2.2.1: obterAccessToken (shared/tokenBancario.js) relê a linha
// COMPLETA (ativo, credenciais e geração) e só persiste o token se a linha
// continuar ativa e na MESMA geração (UPDATE ... RETURNING id). Registra no
// fakeDb a releitura e a persistência para testes do fluxo de token.

const fakeDb = require('./fakeDb');

const RE_RELEITURA = /access_token_geracao, credenciais_geracao\s+FROM "condominio-bh"\.tb_fin_integracao_bancaria/;
const RE_PERSISTE_TOKEN = /SET access_token_cifrado = :accessTokenCifrado/;

function simularReleitura(linha, { persiste = true } = {}) {
  const { on } = fakeDb._fake;
  on(RE_RELEITURA, () => (linha ? [{
    access_token_cifrado: null, access_token_expira_em: null, access_token_geracao: null, credenciais_geracao: '1', ...linha
  }] : []));
  on(RE_PERSISTE_TOKEN, (r) => (persiste ? [[{ id: r.id }], 1] : [[], 0]));
}

module.exports = { simularReleitura, RE_RELEITURA, RE_PERSISTE_TOKEN };
