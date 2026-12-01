'use strict';

// B2.2: obterAccessToken relê a linha COMPLETA (ativo + credenciais) e só
// persiste o token se a integração continuar ativa (UPDATE ... RETURNING id).
// Registra no fakeDb a releitura e a persistência para testes que exercitam
// o fluxo de token com uma integração ativa e completa.

const fakeDb = require('./fakeDb');

const RE_RELEITURA = /SELECT access_token_cifrado, access_token_expira_em, ativo/;
const RE_PERSISTE_TOKEN = /SET access_token_cifrado = :accessTokenCifrado/;

function simularReleitura(linha, { persiste = true } = {}) {
  const { on } = fakeDb._fake;
  on(RE_RELEITURA, () => (linha ? [{ access_token_cifrado: null, access_token_expira_em: null, ...linha }] : []));
  on(RE_PERSISTE_TOKEN, (r) => (persiste ? [[{ id: r.id }], 1] : [[], 0]));
}

module.exports = { simularReleitura, RE_RELEITURA, RE_PERSISTE_TOKEN };
