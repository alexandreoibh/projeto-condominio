'use strict';

const credentialCipher = require('../shared/credentialCipher');
const { obterAccessTokenSeguro } = require('../shared/tokenBancario');
const { mensagemSegura, codigoErroBancario } = require('../shared/erroBancario');
const { requisitarToken } = require('./bradescoHttpClient');

// Cache L1 por processo — mesmo padrão de interAuthClient.js/itauAuthClient.js:
// evita round-trip ao Postgres dentro da mesma invocação/instância quente. A
// fonte de verdade fica no banco (access_token_cifrado/access_token_expira_em
// de tb_fin_integracao_bancaria), porque em Vercel cada instância fria não
// compartilha este Map.
const cacheLocal = new Map(); // id_integracao -> { accessToken, expiraEm, cifrado, geracao }

/**
 * B2.2.1: lógica de concorrência ÚNICA em shared/tokenBancario.js — relê a
 * linha, exige integração ativa, credenciais completas e a MESMA geração de
 * credenciais; cache e token persistido só valem para essa geração; o token
 * novo só é gravado se a linha ainda estiver nela. Decifra sempre da linha
 * relida (nunca do objeto recebido).
 *
 * @param {object} credencial Linha de tb_fin_integracao_bancaria.
 * @returns {Promise<string>} access_token válido.
 */
async function obterAccessToken(credencial) {
  return obterAccessTokenSeguro({
    credencial,
    cache: cacheLocal,
    requisitar: (linha) => requisitarToken({
      ambiente: linha.ambiente,
      clientId: linha.client_id,
      clientSecret: credentialCipher.decrypt(linha.client_secret_cifrado),
      certificadoBase64: credentialCipher.decrypt(linha.certificado_cifrado),
      chavePrivadaBase64: credentialCipher.decrypt(linha.chave_privada_cifrada),
    }),
  });
}

/**
 * Faz só o passo de autenticação, sem persistir nada — usado no cadastro
 * da credencial para validar client_id/secret/certificado antes de salvar.
 * mTLS é sempre obrigatório no Bradesco (certificado exigido para gerar
 * qualquer credencial no portal).
 *
 * @param {object} params
 * @param {string} params.ambiente
 * @param {string} params.clientId
 * @param {string} params.clientSecret texto em claro (ainda não cifrado).
 * @param {string} params.certificadoBase64 texto em claro.
 * @param {string} params.chavePrivadaBase64 texto em claro.
 * @returns {Promise<{ok: boolean, erro?: string}>}
 */
async function testarConexao({ ambiente, clientId, clientSecret, certificadoBase64, chavePrivadaBase64 }) {
  try {
    await requisitarToken({ ambiente, clientId, clientSecret, certificadoBase64, chavePrivadaBase64 });
    return { ok: true };
  } catch (err) {
    return { ok: false, erro: mensagemSegura(err), codigo: codigoErroBancario(err) }; // B2.1.2: mensagem local + código estável
  }
}

/** B2.2: descarta o token em memória desta instância (revogação/desativação). */
function invalidarCache(idIntegracao) {
  cacheLocal.delete(idIntegracao);
  cacheLocal.delete(Number(idIntegracao));
  cacheLocal.delete(String(idIntegracao));
}

module.exports = { obterAccessToken, testarConexao, invalidarCache };
