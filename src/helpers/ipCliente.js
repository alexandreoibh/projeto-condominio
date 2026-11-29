'use strict';

// IP do cliente para rate limit, log de acesso e auditoria.
//
// O back-cond.php chama este backend a partir do IP do servidor PHP; para o
// backend, todos os moradores teriam o mesmo IP. O IP do cliente informado
// pelo proxy (X-Client-IP / X-IP / body.ip) SÓ é aceito quando a origem é um
// proxy (TRUSTED_PROXY_IPS ou, fora de produção, loopback) E a requisição traz
// X-Proxy-Key == PROXY_SHARED_SECRET (29/11/2026: antes bastava o IP de
// origem). Fora disso o IP declarado é ignorado e vale req.ip: na Vercel,
// com trust proxy 1, o hop gravado pela borda da Vercel no X-Forwarded-For.
// O login usa a versão estrita (401/400/503) de helpers/ipRecuperacao.js.

const crypto = require('crypto');
const net = require('net');

const LOOPBACK_IPS = new Set(['127.0.0.1', '::1']);

const _normalizarIp = (valor) => String(valor || '').trim().replace(/^::ffff:/, '');

const _proxiesConfiaveis = () =>
  new Set(
    String(process.env.TRUSTED_PROXY_IPS || '')
      .split(',')
      .map(_normalizarIp)
      .filter(Boolean)
  );

function ipObservado(req) {
  const ip = _normalizarIp(req?.ip || req?.socket?.remoteAddress || '');
  return ip || null;
}

// Origem que PODE ser o proxy (ainda precisa da chave).
function ehProxyConfiavel(ip) {
  if (!ip) return false;
  if (_proxiesConfiaveis().has(ip)) return true;
  return LOOPBACK_IPS.has(ip) && process.env.NODE_ENV !== 'production';
}

// Segredo do proxy com tamanho mínimo; mais curto conta como não configurado.
const PROXY_SECRET_MIN = 32;
function segredoProxy() {
  const valor = String(process.env.PROXY_SHARED_SECRET || '');
  return valor.length >= PROXY_SECRET_MIN ? valor : null;
}

// X-Proxy-Key confere com PROXY_SHARED_SECRET. Os dois lados viram SHA-256
// (mesmo tamanho) e são comparados com crypto.timingSafeEqual: o tempo não
// revela prefixo nem tamanho da chave. Header repetido (array) ou vazio falha.
function chaveProxyConfere(recebida) {
  const esperada = segredoProxy();
  const texto = typeof recebida === 'string' ? recebida : '';
  if (!esperada || !texto) return false;
  const a = crypto.createHash('sha256').update(texto).digest();
  const b = crypto.createHash('sha256').update(esperada).digest();
  return crypto.timingSafeEqual(a, b);
}

// IP do cliente informado pelo proxy, só se for um IP válido.
function ipInformadoPeloProxy(req) {
  const headers = req?.headers && typeof req.headers === 'object' ? req.headers : {};
  const bruto = req?.body?.ip ?? headers['x-client-ip'] ?? headers['x-ip'];
  const ip = _normalizarIp(bruto);
  return ip && net.isIP(ip) ? ip : null;
}

// { ip, viaProxy }
// - requisição direta ou proxy sem chave válida: ip = req.ip, viaProxy = null;
// - proxy autenticado: ip = IP informado pelo proxy (ou null, se não veio ou
//   é inválido), viaProxy = IP do proxy.
function ipEfetivo(req) {
  const observado = ipObservado(req);
  if (!ehProxyConfiavel(observado) || !chaveProxyConfere(req?.headers?.['x-proxy-key'])) {
    return { ip: observado, viaProxy: null };
  }
  return { ip: ipInformadoPeloProxy(req), viaProxy: observado };
}

module.exports = { ipEfetivo, ipObservado, ehProxyConfiavel, ipInformadoPeloProxy, chaveProxyConfere, segredoProxy, PROXY_SECRET_MIN };
