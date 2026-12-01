'use strict';

// Transporte HTTPS dos clientes bancários (B2.1.1).
//
// - Agente sempre com validação TLS explícita (rejectUnauthorized: true anula
//   um eventual NODE_TLS_REJECT_UNAUTHORIZED=0 no ambiente) e TLS >= 1.2,
//   com ou sem certificado mTLS do condomínio.
// - Redirecionamentos PROIBIDOS (redirect: 'error'): nenhuma resposta 3xx do
//   banco pode fazer o cliente reenviar Authorization, client_secret, corpo
//   ou o certificado mTLS para outro destino.
// - Destino conferido antes de qualquer envio: https, sem porta, e o host
//   exato da base oficial do ambiente.
// - Erro de rede/redirecionamento vira mensagem NEUTRA (sem URL, sem detalhe
//   do Node), marcada com `natureza` para a sanitização.

const https = require('https');
const BankingHttpError = require('./bankingHttpError');

const OPCOES_FETCH = Object.freeze({ redirect: 'error', follow: 0 });

function criarAgente(certificadoBase64, chavePrivadaBase64) {
  const opcoes = { rejectUnauthorized: true, minVersion: 'TLSv1.2' };
  if (certificadoBase64 && chavePrivadaBase64) {
    opcoes.cert = Buffer.from(certificadoBase64, 'base64');
    opcoes.key = Buffer.from(chavePrivadaBase64, 'base64');
  }
  return new https.Agent(opcoes);
}

function validarDestino(url, baseUrl) {
  let destino;
  let base;
  try {
    destino = new URL(String(url));
    base = new URL(String(baseUrl));
  } catch (_) {
    destino = null;
  }
  const ok = destino && base
    && destino.protocol === 'https:' && base.protocol === 'https:'
    && destino.hostname === base.hostname
    && destino.port === '' && base.port === ''
    && !destino.username && !destino.password;
  if (!ok) {
    const erro = new BankingHttpError('Destino bancário não autorizado.', { retryable: false });
    erro.natureza = 'destino';
    throw erro;
  }
}

function erroDeRede(err) {
  const redirecionamento = err && err.type === 'no-redirect';
  const erro = new BankingHttpError('Falha de comunicação com o banco.', { retryable: !redirecionamento });
  erro.natureza = redirecionamento ? 'redirecionamento' : 'rede';
  return erro;
}

module.exports = { OPCOES_FETCH, criarAgente, validarDestino, erroDeRede };
