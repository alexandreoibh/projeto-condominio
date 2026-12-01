'use strict';

const { QueryTypes } = require('sequelize');
const postgres = require('../../database/postgres');
const credentialCipher = require('../shared/credentialCipher');
const bankingGuard = require('../shared/bankingGuard');
const { mensagemSegura, codigoErroBancario } = require('../shared/erroBancario');
const { requisitarToken } = require('./bradescoHttpClient');

// Cache L1 por processo — mesmo padrão de interAuthClient.js/itauAuthClient.js:
// evita round-trip ao Postgres dentro da mesma invocação/instância quente. A
// fonte de verdade fica no banco (access_token_cifrado/access_token_expira_em
// de tb_fin_integracao_bancaria), porque em Vercel cada instância fria não
// compartilha este Map.
const cacheLocal = new Map(); // id_integracao -> { accessToken, expiraEm }

const MARGEM_EXPIRACAO_MS = 60 * 1000;

function _tokenValido(expiraEm) {
  return expiraEm && new Date(expiraEm).getTime() - MARGEM_EXPIRACAO_MS > Date.now();
}

/**
 * @param {object} credencial Linha de tb_fin_integracao_bancaria (com campos
 *   *_cifrado ainda cifrados — este módulo é quem decifra).
 * @returns {Promise<string>} access_token válido.
 */
async function obterAccessToken(credencial) {
  // Contenção B2.1: interruptor global + integração ativa antes do cache, da
  // decifragem e do OAuth.
  bankingGuard.exigirHabilitado();
  bankingGuard.exigirIntegracaoAtiva(credencial);
  // Relê a linha SEMPRE (antes do cache L1): desativada ou removida depois do
  // início da operação → não usa token em cache, não renova, não decifra.
  // Também serve para ver se outra instância já renovou o token.
  const [linhaAtual] = await postgres.query(
    `SELECT access_token_cifrado, access_token_expira_em, ativo, provider, ambiente,
            client_id, client_secret_cifrado, certificado_cifrado, chave_privada_cifrada
       FROM "condominio-bh".tb_fin_integracao_bancaria
      WHERE id = :id`,
    { replacements: { id: credencial.id }, type: QueryTypes.SELECT }
  );
  if (!linhaAtual || linhaAtual.ativo !== true) {
    cacheLocal.delete(credencial.id);
    throw new bankingGuard.BankingIntegrationInactiveError();
  }
  // B2.2: credenciais completas na linha RELIDA. Integração revogada
  // (credenciais eliminadas) ou incompleta → 409, sem cache, sem decifrar.
  if (!bankingGuard.credenciaisCompletas(linhaAtual)) {
    cacheLocal.delete(credencial.id);
    throw new bankingGuard.BankingIntegrationInactiveError();
  }

  // B2.1.1: o cache só vale para a MESMA versão do token gravada no banco.
  // Reconexão/rotação (access_token_cifrado = NULL ou outro valor) o invalida
  // em qualquer instância na próxima operação.
  const cacheado = cacheLocal.get(credencial.id);
  if (cacheado && linhaAtual.access_token_cifrado && cacheado.cifrado === linhaAtual.access_token_cifrado
    && _tokenValido(cacheado.expiraEm)) {
    return cacheado.accessToken;
  }

  if (linhaAtual?.access_token_cifrado && _tokenValido(linhaAtual.access_token_expira_em)) {
    const accessToken = credentialCipher.decrypt(linhaAtual.access_token_cifrado);
    cacheLocal.set(credencial.id, { accessToken, expiraEm: linhaAtual.access_token_expira_em, cifrado: linhaAtual.access_token_cifrado });
    return accessToken;
  }

  const certificadoBase64 = credentialCipher.decrypt(linhaAtual.certificado_cifrado);
  const chavePrivadaBase64 = credentialCipher.decrypt(linhaAtual.chave_privada_cifrada);
  const clientSecret = credentialCipher.decrypt(linhaAtual.client_secret_cifrado);

  const resultado = await requisitarToken({
    ambiente: linhaAtual.ambiente,
    clientId: linhaAtual.client_id,
    clientSecret,
    certificadoBase64,
    chavePrivadaBase64,
  });

  const expiraEm = new Date(Date.now() + resultado.expires_in * 1000);
  const accessTokenCifrado = credentialCipher.encrypt(resultado.access_token);

  // B2.2: só persiste se a integração continua ativa e com credenciais (a
  // revogação pode ter ocorrido durante o OAuth). 0 linhas → token descartado.
  const [persistidas] = await postgres.query(
    `UPDATE "condominio-bh".tb_fin_integracao_bancaria
        SET access_token_cifrado = :accessTokenCifrado,
            access_token_expira_em = :expiraEm,
            updated_at = NOW()
      WHERE id = :id AND ativo = true AND client_secret_cifrado IS NOT NULL
      RETURNING id`,
    {
      replacements: { id: credencial.id, accessTokenCifrado, expiraEm },
      type: QueryTypes.UPDATE,
    }
  );

  if (!Array.isArray(persistidas) || persistidas.length === 0) {
    cacheLocal.delete(credencial.id);
    throw new bankingGuard.BankingIntegrationInactiveError();
  }

  cacheLocal.set(credencial.id, { accessToken: resultado.access_token, expiraEm, cifrado: accessTokenCifrado });
  return resultado.access_token;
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
