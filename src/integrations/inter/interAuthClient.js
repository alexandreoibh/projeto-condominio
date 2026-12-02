'use strict';

const credentialCipher = require('../shared/credentialCipher');
const { obterAccessTokenSeguro } = require('../shared/tokenBancario');
const { mensagemSegura, codigoErroBancario } = require('../shared/erroBancario');
const { requisitarToken } = require('./interHttpClient');

// Sem escopo explícito, o Inter emite um access_token que não carrega
// permissão para os endpoints de negócio (ex: /banking/v2/saldo responde
// 401 mesmo com token "válido") — confirmado ao investigar um 401 em
// produção que só ocorria na chamada de saldo, nunca na autenticação em
// si. Lista de escopos abaixo é um SUBCONJUNTO deliberado da String oficial
// usada pela collection Postman publicada pelo Inter Developers
// (Gera-token-certificado PRD/SANDBOX) — note que "saldo.read" (usado numa
// versão anterior deste arquivo) NÃO existe na lista oficial; saldo é
// coberto por "extrato.read".
//
// RESTRIÇÃO DE SEGURANÇA DELIBERADA (exigência de produto, não do Inter):
// o e-Morador só pode RECEBER dinheiro (emitir/consultar/cancelar cobrança,
// ler saldo/extrato) — NUNCA mover dinheiro para fora da conta do
// condomínio. Por isso os escopos de pagamento/transferência de saída
// (pagamento-pix.write, pagamento-boleto.write, pagamento-darf.write,
// pagamento-lote.write, e "pix.write" — que no Inter cobre Pix avulso de
// saída, distinto de "cobv.write" que é cobrança a receber) são
// INTENCIONALMENTE omitidos daqui. Mesmo que o Inter algum dia aceite um
// escopo mais amplo por engano de configuração da credencial, o código
// deste projeto (interCobrancaService/interExtratoService) nunca deve
// implementar chamada a esses endpoints de pagamento/transferência.
const ESCOPO_PADRAO = [
  'cob.write', 'cob.read',       // Pix cobrança imediata (receber)
  'cobv.write', 'cobv.read',     // Pix cobrança com vencimento (receber)
  'lotecobv.read',               // consulta de lote de cobrança — sem .write de lote (não usado)
  'pix.read',                    // consultar Pix recebidos/devolução — sem pix.write (saída)
  'webhook.write', 'webhook.read',
  'payloadlocation.write', 'payloadlocation.read', // QR code de cobrança
  'boleto-cobranca.read', 'boleto-cobranca.write', // emitir/consultar boleto (receber)
  'extrato.read',
  'webhook-banking.read', 'webhook-banking.write',
].join(' ');

// Cache L1 por processo — evita round-trip ao Postgres dentro da mesma
// invocação/instância quente. A fonte de verdade fica no banco (colunas
// access_token_cifrado/access_token_expira_em de tb_fin_integracao_bancaria),
// porque em Vercel cada instância fria não compartilha este Map: um Map
// puro (como os já usados em condominioController) arriscaria múltiplas
// instâncias pedirem token simultaneamente após deploy/escala.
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
      escopo: ESCOPO_PADRAO,
    }),
  });
}

/**
 * Faz só o passo de autenticação, sem persistir nada — usado no cadastro
 * da credencial para validar client_id/secret/certificado antes de salvar.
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
    await requisitarToken({ ambiente, clientId, clientSecret, certificadoBase64, chavePrivadaBase64, escopo: ESCOPO_PADRAO });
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
