'use strict';

// Proteção contra força bruta no /api/login (29/11/2026).
//
// Estado persistente em "condominio-bh".tb_login_tentativa (migration
// 20261129000001), compartilhado entre instâncias da Vercel. Três dimensões:
//   ui = usuário + IP   (3 tentativas  → bloqueio de 15 min)
//   ip = IP              (20 tentativas → bloqueio de 15 min)
//   ac = conta           (15 tentativas → bloqueio de 15 min, de qualquer IP)
//
// A tentativa é RESERVADA (contada) antes de consultar o usuário e de rodar o
// bcrypt, num único INSERT ... ON CONFLICT por chave (lock de linha): com
// requisições concorrentes, só `limite` delas passam. Login correto apaga a
// chave usuário+IP e devolve a própria reserva nas dimensões IP/conta (as
// falhas anteriores continuam valendo). O bloqueio nunca é renovado por
// tentativas feitas durante ele e expira sozinho.
//
// Janela por INATIVIDADE: a contagem só zera após 15 min sem nenhuma tentativa
// na chave (ou ao fim do bloqueio). Não há "virada" de janela fixa que permita
// rajada nem que quebre a sequência de erros consecutivos.
//
// A chave não depende de o usuário existir (sem enumeração) e não contém dado
// pessoal: o login entra como HMAC. Fail closed: qualquer erro de banco vira
// ErroRateLimitIndisponivel (503).

const crypto = require('crypto');
const net = require('net');
const { QueryTypes } = require('sequelize');
const postgres = require('../database/postgres');
const { ErroRateLimitIndisponivel, diagnosticoErro } = require('./rateLimit');
const { normalizarLogin } = require('./recuperacaoCripto');
const { getJwtSecret } = require('./segredos');
const { resolverIpRecuperacao } = require('./ipRecuperacao');

const JANELA_SEG = 15 * 60;
const BLOQUEIO_SEG = 15 * 60;
const LIMITE_USUARIO_IP = 3;
const LIMITE_IP = 20;
const LIMITE_CONTA = 15;
const RETENCAO_HORAS = 1; // sem bloqueio ativo e 15 min sem tentativas, a linha já não tem efeito
const LOTE_LIMPEZA = 500;
const MAX_LOTES_LIMPEZA = 1;
const PROBABILIDADE_LIMPEZA = 2; // % dos logins que executam um lote de limpeza
const TABELA = '"condominio-bh".tb_login_tentativa';
const SUFIXOS = ['a', 'b', 'c', 'd'];

const MENSAGEM_BLOQUEIO = 'Muitas tentativas de login. Tente novamente em alguns minutos.';
const MENSAGEM_INDISPONIVEL = 'Não foi possível validar o login agora. Tente novamente em instantes.';

const executorPadrao = (sql, replacements) => postgres.query(sql, { replacements, type: QueryTypes.SELECT });

function hmacIdentificador(login) {
  const chave = crypto.createHmac('sha256', getJwtSecret()).update('login-bf:v1').digest();
  return crypto.createHmac('sha256', chave).update(normalizarLogin(login)).digest('base64url').slice(0, 43);
}

// IPv6 agrupado no /64 (um único cliente costuma controlar o /64 inteiro).
function _prefixoIpv6(ip) {
  const limpo = ip.split('%')[0].toLowerCase();
  const conta = (g) => g.reduce((n, x) => n + (x.includes('.') ? 2 : 1), 0);
  let grupos;
  if (limpo.includes('::')) {
    const [cabeca, cauda] = limpo.split('::');
    const a = cabeca ? cabeca.split(':') : [];
    const b = cauda ? cauda.split(':') : [];
    grupos = [...a, ...Array(Math.max(8 - conta(a) - conta(b), 0)).fill('0'), ...b];
  } else {
    grupos = limpo.split(':');
  }
  return `${grupos.slice(0, 4).map((g) => (Number.parseInt(g, 16) || 0).toString(16)).join(':')}::/64`;
}

// Origem da requisição, estrita (mesma regra da recuperação de senha):
// - proxy (TRUSTED_PROXY_IPS / loopback fora de produção com chave) precisa de
//   X-Proxy-Key válida e X-Client-IP válido; senão 401 / 400 (503 sem segredo);
// - qualquer outra origem: req.ip; X-Client-IP, X-IP e body.ip são ignorados.
// Retorna { ok: true, ip, viaProxy, chave } ou { ok: false, status, code, message }.
function resolverOrigem(req) {
  const r = resolverIpRecuperacao(req);
  if (!r.ok) return { ...r, code: String(r.code).toUpperCase() };
  const ip = String(r.ip || 'desconhecido');
  return { ...r, chave: net.isIPv6(ip) ? _prefixoIpv6(ip) : ip.slice(0, 64) };
}

function dimensaoIp(origem) {
  return { tipo: 'ip', chave: `lbf:ip:${origem.chave}`, limite: LIMITE_IP };
}

function dimensoesLogin(origem, login) {
  const id = hmacIdentificador(login);
  return [
    { tipo: 'ui', chave: `lbf:ui:${id}:${origem.chave}`, limite: LIMITE_USUARIO_IP },
    dimensaoIp(origem),
    { tipo: 'ac', chave: `lbf:ac:${id}`, limite: LIMITE_CONTA }
  ];
}

function _sqlUpsert(s) {
  const janela = `make_interval(secs => CAST(:janela_${s} AS double precision))`;
  const bloqueio = `make_interval(secs => CAST(:bloqueio_${s} AS double precision))`;
  const limite = `CAST(:limite_${s} AS integer)`;
  const expirou = `((t.bloqueado_ate IS NOT NULL AND t.bloqueado_ate <= now())
                 OR (t.bloqueado_ate IS NULL AND t.atualizado_em <= now() - ${janela}))`;
  return `u_${s} AS (
    INSERT INTO ${TABELA} AS t (chave, tentativas, inicio_em, bloqueado_ate, atualizado_em)
    VALUES (:chave_${s}, 1, now(), CASE WHEN ${limite} <= 1 THEN now() + ${bloqueio} END, now())
    ON CONFLICT (chave) DO UPDATE SET
      -- Bloqueio ativo: a reserva sempre fica acima do limite (negada), mesmo que
      -- devoluções concorrentes tenham deixado a contagem abaixo dele.
      tentativas = CASE
        WHEN ${expirou} THEN 1
        WHEN t.bloqueado_ate IS NOT NULL THEN GREATEST(t.tentativas + 1, ${limite} + 1)
        ELSE t.tentativas + 1
      END,
      inicio_em = CASE WHEN ${expirou} THEN now() ELSE t.inicio_em END,
      bloqueado_ate = CASE
        WHEN ${expirou} THEN (CASE WHEN ${limite} <= 1 THEN now() + ${bloqueio} END)
        WHEN t.bloqueado_ate IS NULL AND t.tentativas + 1 >= ${limite} THEN now() + ${bloqueio}
        ELSE t.bloqueado_ate
      END,
      atualizado_em = now()
    RETURNING chave, tentativas, bloqueado_ate, ${limite} AS limite,
      CAST(GREATEST(1, ceil(extract(epoch FROM bloqueado_ate - now()))) AS integer) AS retry_after
  )`;
}

function _replacements(dims, comJanela) {
  const r = {};
  dims.forEach((d, i) => {
    const s = SUFIXOS[i];
    r[`chave_${s}`] = d.chave;
    r[`limite_${s}`] = d.limite;
    if (comJanela) {
      r[`janela_${s}`] = JANELA_SEG;
      r[`bloqueio_${s}`] = BLOQUEIO_SEG;
    }
  });
  return r;
}

function _validar(dims) {
  if (!Array.isArray(dims) || dims.length === 0 || dims.length > SUFIXOS.length) {
    throw new ErroRateLimitIndisponivel(new Error('dimensões de login inválidas'));
  }
  for (const d of dims) {
    if (!d || !d.chave || String(d.chave).length > 200 || !(d.limite >= 1)) {
      throw new ErroRateLimitIndisponivel(new Error('chave de login inválida'));
    }
  }
}

// Desfaz a reserva desta requisição (−1). O bloqueio só é desfeito se foi
// criado por ESTA reserva (d.atingiu) e a contagem voltar abaixo do limite:
// um login correto concorrente nunca apaga o bloqueio criado pela falha de
// outra requisição.
async function devolver(dims, { executor = executorPadrao } = {}) {
  if (!dims || dims.length === 0) return;
  _validar(dims);
  // Uma linha por statement: nunca segura dois locks ao mesmo tempo (sem
  // deadlock entre devoluções concorrentes).
  for (const d of dims) {
    try {
      await executor(
        `UPDATE ${TABELA} AS t
            SET tentativas = GREATEST(t.tentativas - 1, 0),
                bloqueado_ate = CASE
                  WHEN CAST(:limpa_a AS boolean) AND t.tentativas - 1 < CAST(:limite_a AS integer) THEN NULL
                  ELSE t.bloqueado_ate
                END,
                atualizado_em = now()
          WHERE t.chave = :chave_a
          RETURNING t.chave`,
        { ..._replacements([d], false), limpa_a: d.atingiu === true }
      );
    } catch (error) {
      throw new ErroRateLimitIndisponivel(error, 'devolver');
    }
  }
}

// Reserva uma tentativa em todas as dimensões (um único statement).
// Retorna { permitido, retryAfter, bloqueouAgora, retryAfterBloqueio, dims }.
// Negado em alguma dimensão → devolve a reserva em TODAS: só tentativas
// realmente avaliadas ficam contadas. Martelar um par já bloqueado não infla
// conta nem IP, e um pico concorrente não deixa bloqueio "fantasma". Bloqueio
// real permanece (a contagem das permitidas continua >= limite).
async function reservar(dims, { executor = executorPadrao } = {}) {
  _validar(dims);
  let rows;
  try {
    const ctes = dims.map((_, i) => _sqlUpsert(SUFIXOS[i])).join(',\n');
    const selects = dims.map((_, i) => `SELECT * FROM u_${SUFIXOS[i]}`).join(' UNION ALL ');
    rows = await executor(`WITH ${ctes}\n${selects}`, _replacements(dims, true));
  } catch (error) {
    throw new ErroRateLimitIndisponivel(error, 'reservar');
  }
  if (!rows || rows.length !== dims.length) {
    throw new ErroRateLimitIndisponivel(new Error('reserva de login sem retorno'), 'reservar');
  }
  const porChave = new Map(rows.map((r) => [r.chave, r]));
  const resultado = dims.map((d) => {
    const row = porChave.get(d.chave);
    if (!row) throw new ErroRateLimitIndisponivel(new Error('reserva de login incompleta'), 'reservar');
    const tentativas = Number.parseInt(row.tentativas, 10);
    const retryAfter = Math.max(1, Number.parseInt(row.retry_after, 10) || BLOQUEIO_SEG);
    return { ...d, tentativas, retryAfter, permitido: tentativas <= d.limite, atingiu: tentativas === d.limite };
  });
  const negadas = resultado.filter((d) => !d.permitido);
  if (negadas.length > 0) {
    await devolver(resultado, { executor });
    return {
      permitido: false,
      retryAfter: Math.max(...negadas.map((d) => d.retryAfter)),
      bloqueouAgora: false,
      retryAfterBloqueio: null,
      dims: resultado
    };
  }
  const atingidas = resultado.filter((d) => d.atingiu);
  return {
    permitido: true,
    retryAfter: null,
    bloqueouAgora: atingidas.length > 0,
    retryAfterBloqueio: atingidas.length > 0 ? Math.max(...atingidas.map((d) => d.retryAfter)) : null,
    dims: resultado
  };
}

// Login correto: zera só usuário+IP; devolve a reserva nas demais dimensões.
async function sucesso(reserva, { executor = executorPadrao } = {}) {
  const dims = (reserva && reserva.dims) || [];
  const ui = dims.find((d) => d.tipo === 'ui');
  if (ui) {
    try {
      await executor(`DELETE FROM ${TABELA} WHERE chave = :chave RETURNING chave`, { chave: ui.chave });
    } catch (error) {
      throw new ErroRateLimitIndisponivel(error, 'sucesso');
    }
  }
  await devolver(dims.filter((d) => d.tipo !== 'ui'), { executor });
}

// Registros sem bloqueio ativo e sem atividade há mais de 1 h. Lote limitado
// (padrão: 1 lote de 500, chamado dentro da própria requisição de login);
// SKIP LOCKED: nunca espera linha travada por um login em andamento.
async function limparExpirados({ executor = executorPadrao, lotes = MAX_LOTES_LIMPEZA } = {}) {
  let total = 0;
  const maxLotes = Math.min(Math.max(Number.parseInt(lotes, 10) || 1, 1), 10);
  for (let lote = 0; lote < maxLotes; lote += 1) {
    const rows = await executor(
      `WITH apagadas AS (
         DELETE FROM ${TABELA}
          WHERE ctid IN (
            SELECT ctid FROM ${TABELA}
             WHERE atualizado_em < now() - make_interval(hours => CAST(:horas AS integer))
               AND (bloqueado_ate IS NULL OR bloqueado_ate < now())
             LIMIT CAST(:lote AS integer)
             FOR UPDATE SKIP LOCKED
          )
         RETURNING 1
       )
       SELECT count(*) AS apagadas FROM apagadas`,
      { horas: RETENCAO_HORAS, lote: LOTE_LIMPEZA }
    );
    const apagadas = Number.parseInt(rows && rows[0] ? rows[0].apagadas : 0, 10) || 0;
    total += apagadas;
    if (apagadas < LOTE_LIMPEZA) break;
  }
  return total;
}

// Limpeza oportunista SÍNCRONA: em ~2% dos logins, um único lote limitado é
// executado (e aguardado) dentro da própria requisição, antes da resposta. Não
// depende de trabalho assíncrono depois que a função da Vercel responde.
// Qualquer falha é registrada e ignorada: nunca altera o resultado do login.
async function limparOportunista({ executor = executorPadrao, sorteio = () => crypto.randomInt(0, 100) } = {}) {
  if (sorteio() >= PROBABILIDADE_LIMPEZA) return 0;
  try {
    return await limparExpirados({ executor, lotes: 1 });
  } catch (error) {
    console.error('[login] Falha na limpeza de tentativas expiradas:', JSON.stringify(diagnosticoErro(error, 'limpeza')));
    return 0;
  }
}

function responderBloqueado(res, retryAfter) {
  const segundos = Math.max(1, Number.parseInt(retryAfter, 10) || BLOQUEIO_SEG);
  res.set('Retry-After', String(segundos));
  return res.status(429).send({ check: false, code: 'LOGIN_RATE_LIMITED', message: MENSAGEM_BLOQUEIO, retryAfter: segundos });
}

function responderOrigemInvalida(res, origem) {
  return res.status(origem.status).send({ check: false, code: origem.code, message: origem.message });
}

function responderIndisponivel(res) {
  return res.status(503).send({ check: false, code: 'LOGIN_UNAVAILABLE', message: MENSAGEM_INDISPONIVEL });
}

module.exports = {
  reservar,
  devolver,
  sucesso,
  limparExpirados,
  limparOportunista,
  resolverOrigem,
  dimensoesLogin,
  dimensaoIp,
  hmacIdentificador,
  responderBloqueado,
  responderIndisponivel,
  responderOrigemInvalida,
  _prefixoIpv6,
  LIMITES: { JANELA_SEG, BLOQUEIO_SEG, LIMITE_USUARIO_IP, LIMITE_IP, LIMITE_CONTA, RETENCAO_HORAS }
};
