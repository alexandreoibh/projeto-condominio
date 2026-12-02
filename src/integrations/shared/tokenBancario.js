'use strict';

// B2.2.1 — obtenção do access_token com controle de GERAÇÃO das credenciais,
// lógica ÚNICA para Inter, Itaú e Bradesco (cada AuthClient só fornece
// `requisitar(linha)`, que decifra da linha relida e faz o OAuth do provider).
//
// credenciais_geracao é imposta pelo banco (trigger trg_fin_integracao_geracao):
// qualquer mudança de credencial ou de ativo (revogação, reconexão, desativação
// por código antigo) incrementa a geração e zera o token persistido. Por isso
// a validade do token NÃO depende só de ativo = true:
//   - token em cache (L1, por instância) só vale para a MESMA geração e a
//     mesma versão cifrada gravada no banco;
//   - token do banco só vale se access_token_geracao = credenciais_geracao
//     (um token gravado por código antigo, sem geração, é ignorado);
//   - um token obtido com a geração G só é gravado se a linha AINDA estiver na
//     geração G (UPDATE condicional) — revogar e reconectar durante o OAuth
//     descarta o token antigo, mesmo com ativo = true de novo;
//   - objeto de credencial antigo (geração diferente da relida) é recusado.
// Seguro entre instâncias da Vercel: a decisão é sempre do banco.

const { QueryTypes } = require('sequelize');
const postgres = require('../../database/postgres');
const credentialCipher = require('./credentialCipher');
const bankingGuard = require('./bankingGuard');

const MARGEM_EXPIRACAO_MS = 60 * 1000;

function _tokenValido(expiraEm) {
  return Boolean(expiraEm) && new Date(expiraEm).getTime() - MARGEM_EXPIRACAO_MS > Date.now();
}

const _mesmo = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b);

function _recusar(cache, id) {
  cache.delete(id);
  throw new bankingGuard.BankingIntegrationInactiveError();
}

/**
 * @param {object} p
 * @param {object} p.credencial linha de tb_fin_integracao_bancaria lida pelo chamador
 * @param {Map} p.cache cache L1 do AuthClient (id → { accessToken, expiraEm, cifrado, geracao })
 * @param {(linha: object) => Promise<{access_token: string, expires_in: number}>} p.requisitar
 *   OAuth do provider usando as credenciais da LINHA RELIDA.
 * @returns {Promise<string>}
 */
async function obterAccessTokenSeguro({ credencial, cache, requisitar }) {
  bankingGuard.exigirHabilitado();
  bankingGuard.exigirIntegracaoAtiva(credencial);

  const [linha] = await postgres.query(
    `SELECT id, ativo, provider, ambiente, client_id, client_secret_cifrado, certificado_cifrado, chave_privada_cifrada,
            access_token_cifrado, access_token_expira_em, access_token_geracao, credenciais_geracao
       FROM "condominio-bh".tb_fin_integracao_bancaria
      WHERE id = :id`,
    { replacements: { id: credencial.id }, type: QueryTypes.SELECT }
  );

  // Inexistente, inativa, revogada ou incompleta → 409 sem decifrar nada.
  if (!linha || linha.ativo !== true || !bankingGuard.credenciaisCompletas(linha)) _recusar(cache, credencial.id);
  // Schema sem a migration B2.2 (sem geração): fail closed.
  const geracao = linha.credenciais_geracao;
  if (geracao === null || geracao === undefined) _recusar(cache, credencial.id);
  // Objeto lido antes de uma revogação/reconexão: credenciais de outra geração.
  if (credencial.credenciais_geracao !== undefined && !_mesmo(credencial.credenciais_geracao, geracao)) _recusar(cache, credencial.id);

  const cacheado = cache.get(credencial.id);
  if (cacheado && _mesmo(cacheado.geracao, geracao) && _mesmo(cacheado.cifrado, linha.access_token_cifrado)
    && _tokenValido(cacheado.expiraEm)) {
    return cacheado.accessToken;
  }
  cache.delete(credencial.id);

  if (linha.access_token_cifrado && _mesmo(linha.access_token_geracao, geracao) && _tokenValido(linha.access_token_expira_em)) {
    const accessToken = credentialCipher.decrypt(linha.access_token_cifrado);
    cache.set(credencial.id, { accessToken, expiraEm: linha.access_token_expira_em, cifrado: linha.access_token_cifrado, geracao: String(geracao) });
    return accessToken;
  }

  const resultado = await requisitar(linha);
  const expiraEm = new Date(Date.now() + resultado.expires_in * 1000);
  const accessTokenCifrado = credentialCipher.encrypt(resultado.access_token);

  const [persistidas] = await postgres.query(
    `UPDATE "condominio-bh".tb_fin_integracao_bancaria
        SET access_token_cifrado = :accessTokenCifrado,
            access_token_expira_em = :expiraEm,
            access_token_geracao = :geracao,
            updated_at = NOW()
      WHERE id = :id AND ativo = true AND credenciais_geracao = :geracao
      RETURNING id`,
    { replacements: { id: credencial.id, accessTokenCifrado, expiraEm, geracao: String(geracao) }, type: QueryTypes.UPDATE }
  );
  // Revogada/reconectada durante o OAuth (outra geração): o token é descartado.
  if (!Array.isArray(persistidas) || persistidas.length === 0) _recusar(cache, credencial.id);

  cache.set(credencial.id, { accessToken: resultado.access_token, expiraEm, cifrado: accessTokenCifrado, geracao: String(geracao) });
  return resultado.access_token;
}

module.exports = { obterAccessTokenSeguro, MARGEM_EXPIRACAO_MS };
