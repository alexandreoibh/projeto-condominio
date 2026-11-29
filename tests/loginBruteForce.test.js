'use strict';

// Força bruta no /api/login (29/11/2026): 3 tentativas por usuário+IP,
// limites por IP e por conta, bloqueio de 15 min sem renovação, fail closed.
// Banco falso (tests/helpers/fakeDb.js) com a mesma semântica do SQL real; a
// concorrência real no PostgreSQL fica em tests/pg/loginBruteForce.pg.test.js.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const bf = require('../src/helpers/loginBruteForce');

const { state, on, callsMatching } = fakeDb._fake;
const SQL_LOGIN = /tu\.senha_hash,[\s\S]*FROM "condominio-bh"\."tb-usuarios" tu/;
const SQL_TENT = /INSERT INTO "condominio-bh"\.tb_login_tentativa/;
const EMAIL = 'morador@teste.local';
const CPF = '52998224725';
const SENHA = 'senha-correta-123';
let HASH;

// Vários testes fazem dezenas de requisições com bcrypt real: folga além dos
// 5 s padrão, para um teste lento sob carga não vazar estado para o próximo.
jest.setTimeout(30000);

beforeAll(async () => { HASH = await bcrypt.hash(SENHA, 4); });

let sorteio;
beforeEach(() => {
  // Limpeza oportunista desligada por padrão (determinismo); testada à parte.
  sorteio = jest.spyOn(crypto, 'randomInt').mockReturnValue(99);
  state.relogio = Date.UTC(2026, 10, 29, 12, 0, 0);
  on(SQL_LOGIN, (r) => (r.loginEmail === EMAIL || r.loginCpf === CPF
    ? [{ id: 10, id_condominio: 1, email: EMAIL, cpf: CPF, senha_hash: HASH, status: 'ativo', tipo_perfil_id: 2 }]
    : []));
  fakeDb._fake.setUsuarioSessao(10, { token_version: 0 });
});
afterEach(() => sorteio.mockRestore());

const avancar = (seg) => { state.relogio += seg * 1000; };
const tentar = (login, password, ip = '203.0.113.10') =>
  request(app).post('/api/login').set('X-Forwarded-For', ip).send({ login, password });
const linhaUi = (login = EMAIL, ip = '203.0.113.10') =>
  state.loginTentativa.get(`lbf:ui:${bf.hmacIdentificador(login)}:${ip}`);

const esperarBloqueio = (res) => {
  expect(res.status).toBe(429);
  expect(res.body).toEqual(expect.objectContaining({ check: false, code: 'LOGIN_RATE_LIMITED' }));
  expect(Number.isInteger(res.body.retryAfter)).toBe(true);
  expect(res.headers['retry-after']).toBe(String(res.body.retryAfter));
  expect(res.body.token).toBeUndefined();
};

describe('usuário + IP: 3 tentativas', () => {
  test('1ª e 2ª erradas → inválido; 3ª errada → 429 com Retry-After de 15 min', async () => {
    expect((await tentar(EMAIL, 'errada')).body).toEqual({ check: false, message: 'Usuário ou senha inválidos.' });
    expect((await tentar(EMAIL, 'errada')).status).toBe(200);
    const terceira = await tentar(EMAIL, 'errada');
    esperarBloqueio(terceira);
    expect(terceira.body.retryAfter).toBe(900);
  });

  test('durante o bloqueio, senha correta → 429 sem consultar usuário nem rodar bcrypt; bloqueio não é renovado', async () => {
    for (let i = 0; i < 3; i += 1) await tentar(EMAIL, 'errada');
    const fim = linhaUi().bloqueado_ate;
    const consultas = callsMatching(SQL_LOGIN).length;
    const spy = jest.spyOn(bcrypt, 'compare');
    try {
      avancar(300);
      const res = await tentar(EMAIL, SENHA);
      esperarBloqueio(res);
      expect(res.body.retryAfter).toBe(600);
      for (let i = 0; i < 5; i += 1) await tentar(EMAIL, SENHA);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(callsMatching(SQL_LOGIN)).toHaveLength(consultas);
    expect(linhaUi().bloqueado_ate).toBe(fim);
  });

  test('expiração: após 15 min a senha correta autentica e zera usuário+IP', async () => {
    for (let i = 0; i < 3; i += 1) await tentar(EMAIL, 'errada');
    avancar(899);
    expect((await tentar(EMAIL, SENHA)).status).toBe(429);
    avancar(1);
    const res = await tentar(EMAIL, SENHA);
    expect(res.status).toBe(200);
    expect(res.body.check).toBe(true);
    expect(jwt.decode(res.body.token).id_condominio).toBe(1);
    expect(linhaUi()).toBeUndefined();
  });

  test('15 min sem tentativas zeram a contagem (falhas antigas não somam)', async () => {
    await tentar(EMAIL, 'errada');
    await tentar(EMAIL, 'errada');
    avancar(901);
    expect((await tentar(EMAIL, 'errada')).status).toBe(200);
    expect(linhaUi().tentativas).toBe(1);
  });

  test('janela por inatividade: erros em 0:00, 14:59 e 29:58 seguem consecutivos → bloqueia', async () => {
    expect((await tentar(EMAIL, 'errada')).status).toBe(200);
    avancar(14 * 60 + 59);
    expect((await tentar(EMAIL, 'errada')).status).toBe(200);
    avancar(14 * 60 + 59);
    esperarBloqueio(await tentar(EMAIL, 'errada'));
  });

  test('sem rajada na virada: 19 erros de IP perto dos 15 min + 2 depois → bloqueia no 20º', async () => {
    await tentar('a0@teste.local', 'errada');
    avancar(14 * 60 + 58);
    for (let i = 1; i < 19; i += 1) await tentar(`a${i}@teste.local`, 'errada');
    avancar(3); // passaria da "virada" de uma janela fixa iniciada em 0:00
    esperarBloqueio(await tentar('a19@teste.local', 'errada'));
    expect(state.loginTentativa.get('lbf:ip:203.0.113.10').tentativas).toBe(20);
  });

  test('login correto após 2 erros zera só usuário+IP; contador por IP preserva falhas de outras contas', async () => {
    await tentar('outro@teste.local', 'errada');
    await tentar(EMAIL, 'errada');
    await tentar(EMAIL, 'errada');
    const res = await tentar(EMAIL, SENHA);
    expect(res.body.check).toBe(true);
    expect(linhaUi()).toBeUndefined();
    expect(state.loginTentativa.get('lbf:ip:203.0.113.10').tentativas).toBe(3); // 4 reservas − 1 devolvida (sucesso)
    expect(state.loginTentativa.get(`lbf:ac:${bf.hmacIdentificador(EMAIL)}`).tentativas).toBe(2);
    // Depois do sucesso, o par recomeça: mais 2 erros ainda não bloqueiam.
    expect((await tentar(EMAIL, 'errada')).status).toBe(200);
    expect((await tentar(EMAIL, 'errada')).status).toBe(200);
  });

  test('3ª tentativa correta (após 2 erros) autentica e desfaz o bloqueio criado na reserva', async () => {
    await tentar(EMAIL, 'errada');
    await tentar(EMAIL, 'errada');
    expect((await tentar(EMAIL, SENHA)).body.check).toBe(true);
    expect((await tentar(EMAIL, SENHA)).body.check).toBe(true);
  });

  test('outro IP não é afetado pelo bloqueio do par', async () => {
    for (let i = 0; i < 3; i += 1) await tentar(EMAIL, 'errada');
    expect((await tentar(EMAIL, SENHA, '198.51.100.20')).body.check).toBe(true);
  });

  test('CPF e e-mail são identificadores distintos, cada um normalizado', async () => {
    await tentar('529.982.247-25', 'errada');
    await tentar(CPF, 'errada');
    esperarBloqueio(await tentar('529.982.247-25', 'errada'));
    expect(linhaUi(CPF).tentativas).toBe(3);
  });
});

describe('usuários inexistentes (sem enumeração)', () => {
  test('mesma sequência de status/corpo que um usuário existente com senha errada', async () => {
    const existente = [];
    const inexistente = [];
    for (let i = 0; i < 4; i += 1) {
      const a = await tentar(EMAIL, 'errada');
      const b = await tentar('ninguem@teste.local', 'errada');
      existente.push([a.status, a.body, a.headers['retry-after']]);
      inexistente.push([b.status, b.body, b.headers['retry-after']]);
    }
    expect(inexistente).toEqual(existente);
    expect(existente.map((x) => x[0])).toEqual([200, 200, 429, 429]);
  });

  test('mesmo custo de verificação: exatamente 1 bcrypt.compare com hash de custo 10 nos dois caminhos', async () => {
    const spy = jest.spyOn(bcrypt, 'compare');
    try {
      await tentar('ninguem@teste.local', 'errada');
      await tentar(EMAIL, 'errada');
      expect(spy).toHaveBeenCalledTimes(2);
      for (const [, hash] of spy.mock.calls) expect(String(hash)).toMatch(/^\$2[aby]\$(04|10)\$/);
      // O dummy de inexistente tem custo 10 (o mesmo de todo bcrypt.hash do sistema).
      expect(String(spy.mock.calls[0][1])).toMatch(/^\$2[aby]\$10\$/);
    } finally {
      spy.mockRestore();
    }
  });

  test('reserva acontece antes da consulta do usuário', async () => {
    await tentar('ninguem@teste.local', 'x');
    const ordem = state.calls.map((c) => (SQL_TENT.test(c.sql) ? 'reserva' : SQL_LOGIN.test(c.sql) ? 'usuario' : null)).filter(Boolean);
    expect(ordem).toEqual(['reserva', 'usuario']);
  });
});

describe('limites por IP e por conta', () => {
  test('IP: 20 tentativas erradas em contas distintas → 429 para qualquer conta desse IP', async () => {
    const statuses = [];
    for (let i = 0; i < 20; i += 1) statuses.push((await tentar(`alvo${i}@teste.local`, 'errada')).status);
    expect(statuses.slice(0, 19).every((s) => s === 200)).toBe(true);
    expect(statuses[19]).toBe(429);
    esperarBloqueio(await tentar(EMAIL, SENHA));
    expect((await tentar(EMAIL, SENHA, '198.51.100.30')).body.check).toBe(true);
  });

  test('conta: 15 falhas vindas de 5 IPs → 429 em qualquer IP, por tempo limitado', async () => {
    const statuses = [];
    for (let ip = 1; ip <= 5; ip += 1) {
      for (let i = 0; i < 3; i += 1) statuses.push((await tentar(EMAIL, 'errada', `198.51.100.${ip}`)).status);
    }
    expect(statuses[14]).toBe(429);
    esperarBloqueio(await tentar(EMAIL, SENHA, '192.0.2.99'));
    avancar(900);
    expect((await tentar(EMAIL, SENHA, '192.0.2.99')).body.check).toBe(true);
  });

  test('martelar um par já bloqueado não infla os contadores de conta e de IP', async () => {
    for (let i = 0; i < 3; i += 1) await tentar(EMAIL, 'errada');
    for (let i = 0; i < 50; i += 1) expect((await tentar(EMAIL, 'errada')).status).toBe(429);
    expect(state.loginTentativa.get(`lbf:ac:${bf.hmacIdentificador(EMAIL)}`).tentativas).toBe(3);
    expect(state.loginTentativa.get('lbf:ip:203.0.113.10').tentativas).toBe(3);
    expect((await tentar(EMAIL, SENHA, '198.51.100.40')).body.check).toBe(true);
  });
});

describe('concorrência', () => {
  test('10 requisições simultâneas com senha errada: só 3 chegam ao bcrypt', async () => {
    const spy = jest.spyOn(bcrypt, 'compare');
    let respostas;
    try {
      respostas = await Promise.all(Array.from({ length: 10 }, () => tentar(EMAIL, 'errada')));
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
    const status = respostas.map((r) => r.status).sort();
    expect(status.filter((s) => s === 429)).toHaveLength(8); // 3ª errada + 7 negadas
    expect(status.filter((s) => s === 200)).toHaveLength(2);
  });

  test('senha correta em paralelo com ataque ao mesmo par não emite mais de 3 avaliações', async () => {
    const spy = jest.spyOn(bcrypt, 'compare');
    try {
      await Promise.all([...Array.from({ length: 6 }, () => tentar(EMAIL, 'errada')), tentar(EMAIL, SENHA)]);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(3);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('origem confiável e acesso direto à API', () => {
  test('X-Client-IP forjado por cliente direto não muda a chave nem contorna o bloqueio', async () => {
    for (let i = 0; i < 3; i += 1) await tentar(EMAIL, 'errada');
    const res = await request(app).post('/api/login')
      .set('X-Forwarded-For', '203.0.113.10').set('X-Client-IP', '1.2.3.4')
      .send({ login: EMAIL, password: SENHA, ip: '5.6.7.8' });
    esperarBloqueio(res);
  });

  test('proxy confiável (loopback) com X-Client-IP: chave pelo IP do cliente', async () => {
    for (let i = 0; i < 3; i += 1) {
      await request(app).post('/api/login').set('X-Proxy-Key', process.env.PROXY_SHARED_SECRET).set('X-Client-IP', '198.51.100.77').send({ login: EMAIL, password: 'errada' });
    }
    expect(linhaUi(EMAIL, '198.51.100.77').tentativas).toBe(3);
    const outro = await request(app).post('/api/login').set('X-Proxy-Key', process.env.PROXY_SHARED_SECRET).set('X-Client-IP', '198.51.100.78').send({ login: EMAIL, password: SENHA });
    expect(outro.body.check).toBe(true);
  });

  describe('proxy PHP precisa se autenticar (X-Proxy-Key)', () => {
    const PHP = '192.0.2.50';
    const viaPhp = (headers, corpo = { login: EMAIL, password: 'errada' }) => {
      const r = request(app).post('/api/login').set('X-Forwarded-For', PHP);
      for (const [k, v] of Object.entries(headers)) r.set(k, v);
      return r.send(corpo);
    };
    beforeEach(() => { process.env.TRUSTED_PROXY_IPS = PHP; });
    afterEach(() => { delete process.env.TRUSTED_PROXY_IPS; });

    test.each([
      ['sem chave', { 'X-Client-IP': '198.51.100.8' }],
      ['chave errada', { 'X-Proxy-Key': 'errada', 'X-Client-IP': '198.51.100.8' }]
    ])('%s → 401 PROXY_NAO_AUTENTICADO, sem reservar, consultar usuário ou rodar bcrypt', async (_n, headers) => {
      const spy = jest.spyOn(bcrypt, 'compare');
      try {
        const res = await viaPhp(headers);
        expect(res.status).toBe(401);
        expect(res.body).toEqual(expect.objectContaining({ check: false, code: 'PROXY_NAO_AUTENTICADO' }));
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      expect(callsMatching(SQL_TENT)).toHaveLength(0);
      expect(callsMatching(SQL_LOGIN)).toHaveLength(0);
    });

    test('entrada inválida vinda do proxy sem chave → 401 (não 422)', async () => {
      const res = await viaPhp({ 'X-Client-IP': '198.51.100.8' }, { login: "x'--@x.com", password: 'x' });
      expect(res.status).toBe(401);
    });

    test('chave certa sem X-Client-IP → 400; sem PROXY_SHARED_SECRET → 503', async () => {
      expect((await viaPhp({ 'X-Proxy-Key': process.env.PROXY_SHARED_SECRET })).body.code).toBe('CLIENT_IP_INVALIDO');
      const original = process.env.PROXY_SHARED_SECRET;
      delete process.env.PROXY_SHARED_SECRET;
      try {
        const res = await viaPhp({ 'X-Proxy-Key': 'x', 'X-Client-IP': '198.51.100.8' });
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('PROXY_NAO_CONFIGURADO');
      } finally {
        process.env.PROXY_SHARED_SECRET = original;
      }
    });

    test('autenticado: limite por IP do morador; moradores atrás do mesmo proxy não se bloqueiam', async () => {
      const chave = { 'X-Proxy-Key': process.env.PROXY_SHARED_SECRET };
      for (let i = 0; i < 3; i += 1) await viaPhp({ ...chave, 'X-Client-IP': '198.51.100.8' });
      esperarBloqueio(await viaPhp({ ...chave, 'X-Client-IP': '198.51.100.8' }, { login: EMAIL, password: SENHA }));
      expect((await viaPhp({ ...chave, 'X-Client-IP': '198.51.100.9' }, { login: EMAIL, password: SENHA })).body.check).toBe(true);
      expect(linhaUi(EMAIL, '198.51.100.8').tentativas).toBe(3);
    });
  });

  test('cliente direto com X-Client-IP, X-IP, body.ip e X-Proxy-Key falsos não contorna o bloqueio', async () => {
    for (let i = 0; i < 3; i += 1) await tentar(EMAIL, 'errada');
    for (const ip of ['1.1.1.1', '1.1.1.2']) {
      const res = await request(app).post('/api/login').set('X-Forwarded-For', '203.0.113.10')
        .set('X-Client-IP', ip).set('X-IP', ip).set('X-Proxy-Key', 'chute')
        .send({ login: EMAIL, password: SENHA, ip });
      esperarBloqueio(res);
    }
  });

  test('X-Forwarded-For com prefixo forjado: vale o hop gravado pela borda (último)', async () => {
    for (let i = 0; i < 3; i += 1) {
      await request(app).post('/api/login').set('X-Forwarded-For', `10.0.0.${i}, 203.0.113.10`).send({ login: EMAIL, password: 'errada' });
    }
    expect(linhaUi().tentativas).toBe(3);
  });

  test('loopback em produção não é proxy, nem com chave: X-Client-IP ignorado', async () => {
    const original = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const res = await request(app).post('/api/login').set('X-Proxy-Key', process.env.PROXY_SHARED_SECRET).set('X-Client-IP', '198.51.100.8')
        .send({ login: EMAIL, password: 'errada' });
      expect(res.status).toBe(200);
      const chaves = callsMatching(SQL_TENT).map((c) => c.replacements.chave_b);
      expect(chaves[0]).not.toContain('198.51.100.8');
    } finally {
      process.env.NODE_ENV = original;
    }
  });

  test('ipEfetivo (log/auditoria): proxy sem chave válida vale como cliente direto', () => {
    const { ipEfetivo } = require('../src/helpers/ipCliente');
    process.env.TRUSTED_PROXY_IPS = '192.0.2.50';
    try {
      const base = { ip: '192.0.2.50', body: {}, headers: { 'x-client-ip': '198.51.100.8' } };
      expect(ipEfetivo(base)).toEqual({ ip: '192.0.2.50', viaProxy: null });
      expect(ipEfetivo({ ...base, headers: { ...base.headers, 'x-proxy-key': 'errada' } })).toEqual({ ip: '192.0.2.50', viaProxy: null });
      expect(ipEfetivo({ ...base, headers: { ...base.headers, 'x-proxy-key': process.env.PROXY_SHARED_SECRET } }))
        .toEqual({ ip: '198.51.100.8', viaProxy: '192.0.2.50' });
      expect(ipEfetivo({ ip: '203.0.113.5', body: { ip: '1.1.1.1' }, headers: { 'x-client-ip': '1.1.1.1', 'x-proxy-key': process.env.PROXY_SHARED_SECRET } }))
        .toEqual({ ip: '203.0.113.5', viaProxy: null });
    } finally {
      delete process.env.TRUSTED_PROXY_IPS;
    }
  });

  test('IPv6 agrupado por /64', async () => {
    await tentar(EMAIL, 'errada', '2001:db8:1:2::1');
    await tentar(EMAIL, 'errada', '2001:db8:1:2:ffff::9');
    esperarBloqueio(await tentar(EMAIL, 'errada', '2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd'));
    expect(bf._prefixoIpv6('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(bf._prefixoIpv6('::1')).toBe('0:0:0:0::/64');
  });

  test('entrada inválida (422) conta no limite por IP e recebe 429 ao bloquear', async () => {
    const statuses = [];
    for (let i = 0; i < 21; i += 1) statuses.push((await tentar("x'--@x.com", 'x')).status);
    expect(statuses.slice(0, 19).every((s) => s === 422)).toBe(true);
    expect(statuses.slice(19)).toEqual([429, 429]);
  });
});

describe('fail closed e privacidade', () => {
  test('controle indisponível → 503 LOGIN_UNAVAILABLE, sem token e sem consultar usuário', async () => {
    on(/tb_login_tentativa/, () => { throw new Error('relation "tb_login_tentativa" does not exist'); });
    const res = await tentar(EMAIL, SENHA);
    expect(res.status).toBe(503);
    expect(res.body).toEqual(expect.objectContaining({ check: false, code: 'LOGIN_UNAVAILABLE' }));
    expect(res.body.token).toBeUndefined();
    expect(callsMatching(SQL_LOGIN)).toHaveLength(0);
  });

  test('falha ao limpar após sucesso não derruba o login', async () => {
    on(/DELETE FROM "condominio-bh"\.tb_login_tentativa WHERE chave/, () => { throw new Error('db down'); });
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await tentar(EMAIL, SENHA)).body.check).toBe(true);
    } finally {
      erro.mockRestore();
    }
  });

  test('chaves, replacements e logs de console sem e-mail, CPF ou senha em claro', async () => {
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await tentar(EMAIL, 'senha-secreta-xyz');
      await tentar('529.982.247-25', 'senha-secreta-xyz');
      on(/tb_login_tentativa/, () => { throw new Error('db down'); });
      await tentar(EMAIL, 'senha-secreta-xyz');
      const tentativas = JSON.stringify(callsMatching(/tb_login_tentativa/).map((c) => c.replacements));
      const chaves = JSON.stringify([...state.loginTentativa.keys()]);
      const consoles = JSON.stringify([...erro.mock.calls, ...log.mock.calls]);
      for (const texto of [tentativas, chaves, consoles]) {
        expect(texto).not.toContain(EMAIL);
        expect(texto).not.toContain(CPF);
        expect(texto).not.toContain('529.982.247-25');
        expect(texto).not.toContain('senha-secreta-xyz');
      }
    } finally {
      erro.mockRestore();
      log.mockRestore();
    }
  });
});

describe('limites globais não são apagados por sucessos concorrentes', () => {
  const IPK = 'lbf:ip:203.0.113.10';
  const origem = { chave: '203.0.113.10' };

  test('falha alheia que bloqueou o IP sobrevive ao login correto concorrente', async () => {
    for (let i = 0; i < 18; i += 1) await tentar(`outro${i}@teste.local`, 'errada');
    const s = await bf.reservar(bf.dimensoesLogin(origem, EMAIL)); // IP 19 (senha correta, em andamento)
    const x = await bf.reservar(bf.dimensoesLogin(origem, 'atacante@teste.local')); // IP 20 → bloqueia
    expect(x.bloqueouAgora).toBe(true);
    await bf.sucesso(s);
    expect(state.loginTentativa.get(IPK).tentativas).toBe(19);
    expect(state.loginTentativa.get(IPK).bloqueado_ate).not.toBeNull();
    esperarBloqueio(await tentar(EMAIL, SENHA));
  });

  test('o sucesso que criou o próprio bloqueio (20ª reserva) o desfaz', async () => {
    for (let i = 0; i < 19; i += 1) await tentar(`outro${i}@teste.local`, 'errada');
    expect((await tentar(EMAIL, SENHA)).body.check).toBe(true);
    expect(state.loginTentativa.get(IPK).tentativas).toBe(19);
    expect(state.loginTentativa.get(IPK).bloqueado_ate).toBeNull();
  });

  test('muitos logins corretos em paralelo não reduzem as falhas de conta e IP', async () => {
    for (let ip = 1; ip <= 4; ip += 1) {
      for (let i = 0; i < 2; i += 1) await tentar(EMAIL, 'errada', `198.51.100.${ip}`);
    }
    const conta = `lbf:ac:${bf.hmacIdentificador(EMAIL)}`;
    expect(state.loginTentativa.get(conta).tentativas).toBe(8);
    const ok = await Promise.all(Array.from({ length: 6 }, (_, i) => tentar(EMAIL, SENHA, `192.0.2.${i + 10}`)));
    expect(ok.every((r) => r.body.check === true)).toBe(true);
    expect(state.loginTentativa.get(conta).tentativas).toBe(8);
  });
});

describe('limpeza oportunista na própria requisição', () => {
  const SQL_LIMPEZA = /DELETE FROM "condominio-bh"\.tb_login_tentativa\s+WHERE ctid IN/;

  test('sorteada: executa UM lote limitado (500, SKIP LOCKED) antes da resposta, sem waitUntil', async () => {
    sorteio.mockReturnValue(0);
    global.__pendentes.splice(0);
    await tentar(EMAIL, 'errada');
    const limpezas = callsMatching(SQL_LIMPEZA);
    expect(limpezas).toHaveLength(1);
    expect(limpezas[0].replacements.lote).toBe(500);
    expect(limpezas[0].sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(global.__pendentes).toHaveLength(0); // nada agendado para depois da resposta
  });

  test('não sorteada: nenhuma consulta de limpeza', async () => {
    await tentar(EMAIL, 'errada');
    expect(callsMatching(SQL_LIMPEZA)).toHaveLength(0);
  });

  test('falha na limpeza é registrada e não muda o resultado do login', async () => {
    sorteio.mockReturnValue(0);
    on(SQL_LIMPEZA, () => { throw new Error('lock timeout'); });
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await tentar(EMAIL, SENHA);
      expect(res.body.check).toBe(true);
      expect(erro.mock.calls.some((c) => String(c[0]).includes('limpeza de tentativas'))).toBe(true);
    } finally {
      erro.mockRestore();
    }
  });

  test('limparExpirados nunca passa de 10 lotes, mesmo se pedido', async () => {
    let chamadas = 0;
    const executor = async () => { chamadas += 1; return [{ apagadas: 500 }]; };
    await bf.limparExpirados({ executor, lotes: 999 });
    expect(chamadas).toBe(10);
    chamadas = 0;
    await bf.limparExpirados({ executor });
    expect(chamadas).toBe(1);
  });
});

describe('comparação da chave de proxy', () => {
  const ipCliente = require('../src/helpers/ipCliente');

  test('usa crypto.timingSafeEqual sobre SHA-256 (tamanho fixo) e recusa vazio/array', () => {
    const spy = jest.spyOn(crypto, 'timingSafeEqual');
    try {
      expect(ipCliente.chaveProxyConfere(process.env.PROXY_SHARED_SECRET)).toBe(true);
      expect(ipCliente.chaveProxyConfere('x')).toBe(false);
      expect(spy).toHaveBeenCalledTimes(2);
      for (const [a, b] of spy.mock.calls) expect([a.length, b.length]).toEqual([32, 32]);
    } finally {
      spy.mockRestore();
    }
    expect(ipCliente.chaveProxyConfere('')).toBe(false);
    expect(ipCliente.chaveProxyConfere([process.env.PROXY_SHARED_SECRET])).toBe(false);
    expect(ipCliente.chaveProxyConfere(undefined)).toBe(false);
  });

  test('segredo com menos de 32 caracteres conta como não configurado (login 503, log ignora o proxy)', async () => {
    const original = process.env.PROXY_SHARED_SECRET;
    process.env.PROXY_SHARED_SECRET = 'curto-demais-123';
    process.env.TRUSTED_PROXY_IPS = '192.0.2.50';
    try {
      expect(ipCliente.chaveProxyConfere('curto-demais-123')).toBe(false);
      const res = await request(app).post('/api/login').set('X-Forwarded-For', '192.0.2.50')
        .set('X-Proxy-Key', 'curto-demais-123').set('X-Client-IP', '198.51.100.8').send({ login: EMAIL, password: SENHA });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PROXY_NAO_CONFIGURADO');
    } finally {
      process.env.PROXY_SHARED_SECRET = original;
      delete process.env.TRUSTED_PROXY_IPS;
    }
  });
});

describe('limpeza controlada', () => {
  test('apaga só registros inativos há mais de 1 h e sem bloqueio ativo', async () => {
    await tentar('velho@teste.local', 'errada');
    for (let i = 0; i < 3; i += 1) await tentar(EMAIL, 'errada');
    avancar(3601);
    await tentar('novo@teste.local', 'errada');
    const ativo = state.loginTentativa.get('lbf:ip:203.0.113.10');
    state.loginTentativa.set('lbf:ip:bloqueado-longo', { ...ativo, chave: 'lbf:ip:bloqueado-longo', atualizado_em: 0, bloqueado_ate: state.relogio + 60000 });
    const apagadas = await bf.limparExpirados();
    expect(apagadas).toBeGreaterThan(0);
    expect(linhaUi('velho@teste.local')).toBeUndefined();
    expect(linhaUi('novo@teste.local')).toBeDefined();
    expect(state.loginTentativa.get('lbf:ip:bloqueado-longo')).toBeDefined();
  });
});

describe('diagnóstico sanitizado do controle de tentativas', () => {
  const { diagnosticoErro, ErroRateLimitIndisponivel } = require('../src/helpers/rateLimit');
  const CHAVE = 'lbf:ui:sZZkl33f-e9NctiBVgX0uILKEuha77qi8UgULTb50oc:203.0.113.77';
  const erroSequelize = (code, message, routine) => {
    const parent = Object.assign(new Error(message), { code, routine, detail: `Key (chave)=(${CHAVE}) already exists.` });
    return Object.assign(new Error(message), {
      name: 'SequelizeDatabaseError', parent, original: parent,
      sql: `INSERT ... VALUES ('${CHAVE}') -- morador@teste.local`, parameters: { chave: CHAVE }
    });
  };

  test('lista permitida: só operação, tipo e SQLSTATE; nenhuma mensagem, SQL, detail ou valor', () => {
    const msg = `duplicate key value (chave)=(${CHAVE}) for morador@teste.local`;
    const d = new ErroRateLimitIndisponivel(erroSequelize('23505', msg, '_bt_check_unique'), 'reservar').diagnostico;
    expect(d).toEqual({ operacao: 'reservar', tipo: 'SequelizeDatabaseError', sqlstate: '23505' });
    const texto = JSON.stringify(d);
    for (const proibido of [CHAVE, '203.0.113.77', 'morador@teste.local', 'INSERT', 'duplicate', '_bt_check_unique']) {
      expect(texto).not.toContain(proibido);
    }
  });

  test('42501 (sem GRANT), 42P10 (sem PK) e 42P01 (sem tabela) identificáveis pelo SQLSTATE', () => {
    for (const code of ['42501', '42P10', '42P01', '28P01']) {
      expect(diagnosticoErro(erroSequelize(code, 'qualquer'), 'reservar').sqlstate).toBe(code);
    }
  });

  test('formatos inválidos viram null (tipo, código e operação)', () => {
    const estranho = Object.assign(new Error('x'), { name: 'Erro <script>', code: "42501'; DROP" });
    expect(diagnosticoErro(estranho, 'operacao-inventada')).toEqual({ operacao: null, tipo: null, sqlstate: null });
    const rede = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { name: 'SequelizeConnectionRefusedError', parent: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 10.0.0.5:5432' } });
    expect(diagnosticoErro(rede)).toEqual({ operacao: null, tipo: 'SequelizeConnectionRefusedError', sqlstate: 'ECONNREFUSED' });
    expect(diagnosticoErro(null, 'limpeza')).toEqual({ operacao: 'limpeza', tipo: null, sqlstate: null });
  });

  test('o 503 do login loga o diagnóstico (SQLSTATE) e continua fail closed', async () => {
    on(/tb_login_tentativa/, () => { throw erroSequelize('42501', 'permission denied for table tb_login_tentativa', 'aclcheck_error'); });
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await tentar(EMAIL, SENHA);
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('LOGIN_UNAVAILABLE');
      const linha = erro.mock.calls.map((c) => c.join(' ')).find((l) => l.includes('Controle de tentativas indisponível'));
      expect(linha).toContain('"sqlstate":"42501"');
      expect(linha).toContain('"operacao":"reservar"');
      expect(linha).not.toContain(EMAIL);
      expect(linha).not.toContain('203.0.113.10');
      expect(linha).not.toContain('lbf:');
    } finally {
      erro.mockRestore();
    }
  });
});
