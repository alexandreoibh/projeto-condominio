'use strict';

// B2.1.2 — Limite de tentativas da confirmação de senha (senha_atual) nas
// operações bancárias sensíveis. Reaproveita o motor persistente do login
// (helpers/loginBruteForce.js, tabela "condominio-bh".tb_login_tentativa):
// reserva atômica num único INSERT ... ON CONFLICT, compartilhada entre as
// instâncias da Vercel; bloqueio de 15 min nunca renovado por tentativas feitas
// durante ele; contagem zerada após 15 min sem tentativas; fail closed.
//
// Dimensões (prefixo "rsa:", separado das chaves do login "lbf:"):
//   rsa:u:<idUsuario> — usuário autenticado (5 tentativas inválidas), vale de
//                       qualquer IP e de qualquer condomínio;
//   rsa:ip:<ip>       — complementar (30), só com IP CONFIÁVEL: cliente direto
//                       ou proxy autenticado (X-Proxy-Key + X-Client-IP). Proxy
//                       confiável SEM chave (ex.: proxy bancário do PHP) não
//                       informa o IP do usuário: a dimensão é omitida para não
//                       somar todos os síndicos atrás da VPS num único IP.
// As chaves não contêm senha, hash, e-mail nem credencial bancária.

const net = require('net');
const bruteForce = require('./loginBruteForce');
const { resolverIpRecuperacao } = require('./ipRecuperacao');

const LIMITE_USUARIO = 5;
const LIMITE_IP = 30;

function dimensoesReautenticacao(req) {
  const idUsuario = Number.parseInt(req && req.idcliente, 10);
  if (!Number.isInteger(idUsuario) || idUsuario <= 0) return null;
  const dims = [{ tipo: 'ui', chave: `rsa:u:${idUsuario}`, limite: LIMITE_USUARIO }];
  const origem = resolverIpRecuperacao(req);
  const ip = origem && origem.ok ? String(origem.ip || '') : '';
  if (ip && net.isIP(ip)) {
    const chaveIp = net.isIPv6(ip) ? bruteForce._prefixoIpv6(ip) : ip.slice(0, 64);
    dims.push({ tipo: 'ip', chave: `rsa:ip:${chaveIp}`, limite: LIMITE_IP });
  }
  return dims;
}

module.exports = { dimensoesReautenticacao, LIMITES: { LIMITE_USUARIO, LIMITE_IP } };
