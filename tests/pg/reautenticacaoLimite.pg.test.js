'use strict';

// B2.1.2 — limite de tentativas da senha_atual contra PostgreSQL REAL, local e
// descartável (migration real de tb_login_tentativa). Concorrência real entre
// conexões e entre "instâncias" (pools separados, como funções da Vercel).
// Só roda com TEST_PG_URL. NUNCA aponte para produção: o teste cria e apaga o schema.
//
//   TEST_PG_URL=postgres://postgres@127.0.0.1:55436/postgres npx jest --runInBand tests/pg/reautenticacaoLimite.pg.test.js

const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const bf = require('../../src/helpers/loginBruteForce');
const { dimensoesReautenticacao, LIMITES } = require('../../src/helpers/reautenticacaoLimite');
const migration = require('../../src/database/migrations/20261129000001-tb-login-tentativa');

const URL_PG = process.env.TEST_PG_URL;
const descrever = URL_PG ? describe : describe.skip;
const S = '"condominio-bh"';
const SENHA = 'Senha-Correta-123';

function criarExecutor(pool) {
  return async (sql, replacements = {}) => {
    const valores = [];
    const indices = new Map();
    const texto = sql.replace(/(?<!:):([a-z][a-z0-9_]*)/g, (_m, nome) => {
      if (!indices.has(nome)) {
        valores.push(replacements[nome]);
        indices.set(nome, valores.length);
      }
      return `$${indices.get(nome)}`;
    });
    return (await pool.query(texto, valores)).rows;
  };
}

descrever('limite da senha_atual em PostgreSQL real', () => {
  let sequelize;
  let poolA;
  let poolB;
  let exigirSenhaAtual;
  const ENV = { ...process.env };
  const linha = async (chave) => (await sequelize.query(`SELECT * FROM ${S}.tb_login_tentativa WHERE chave = :chave`, { replacements: { chave }, type: 'SELECT' }))[0];

  beforeAll(async () => {
    if (/neon\.tech|amazonaws|vercel|prod/i.test(URL_PG)) throw new Error('TEST_PG_URL parece remoto/produção. Abortado.');
    const { Sequelize } = jest.requireActual('sequelize');
    sequelize = new Sequelize(URL_PG, { dialect: 'postgres', logging: false, pool: { max: 25 } });
    await sequelize.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
    await sequelize.query(`CREATE SCHEMA ${S}`);
    process.env.USER_SQL_POSTGRE = 'postgres';
    await migration.up({ sequelize });
    await sequelize.query(`CREATE TABLE ${S}."tb-usuarios" (id INTEGER PRIMARY KEY, senha_hash TEXT)`);
    const hash = bcrypt.hashSync(SENHA, 4);
    await sequelize.query(`INSERT INTO ${S}."tb-usuarios" (id, senha_hash) VALUES (20, :h), (21, :h), (22, :h), (23, :h), (24, :h)`, { replacements: { h: hash } });
    require('../helpers/fakeDb')._fake.delegarPara(sequelize);
    ({ exigirSenhaAtual } = require('../../src/helpers/reautenticacao'));
    poolA = new Pool({ connectionString: URL_PG, max: 10 });
    poolB = new Pool({ connectionString: URL_PG, max: 10 });
  });

  afterAll(async () => {
    process.env = ENV;
    require('../helpers/fakeDb')._fake.delegarPara(null);
    if (poolA) await poolA.end();
    if (poolB) await poolB.end();
    if (sequelize) {
      await sequelize.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
      await sequelize.close();
    }
  });

  let logs;
  beforeEach(() => { logs = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {})); });
  afterEach(() => logs.forEach((s) => s.mockRestore()));

  // Chamada direta do middleware (sem HTTP): resolve com { status, body, headers, passou }.
  function chamar(idUsuario, senha, { ip = '203.0.113.50' } = {}) {
    return new Promise((resolve) => {
      const headers = {};
      const res = {
        statusCode: 200,
        set(k, v) { headers[k] = v; return this; },
        status(c) { this.statusCode = c; return this; },
        json(b) { resolve({ status: this.statusCode, body: b, headers, passou: false }); return this; }
      };
      const req = { idcliente: idUsuario, ip, headers: {}, body: { senha_atual: senha }, originalUrl: '/api/condominio/financeiro/integracao-bancaria/5' };
      exigirSenhaAtual('integracao_bancaria')(req, res, () => resolve({ status: 200, body: null, headers, passou: true }));
    });
  }

  test('20 tentativas simultâneas com senha errada: exatamente 5 avaliadas pelo bcrypt, nenhuma passa', async () => {
    const compare = jest.spyOn(bcrypt, 'compare');
    try {
      const r = await Promise.all(Array.from({ length: 20 }, () => chamar(20, 'errada')));
      expect(compare).toHaveBeenCalledTimes(LIMITES.LIMITE_USUARIO);
      expect(r.filter((x) => x.status === 422)).toHaveLength(4);
      expect(r.filter((x) => x.status === 429)).toHaveLength(16);
      expect(r.some((x) => x.passou)).toBe(false);
      for (const x of r.filter((y) => y.status === 429)) {
        expect(x.body.codigo).toBe('REAUTH_RATE_LIMITED');
        expect(Number(x.headers['Retry-After'])).toBeGreaterThan(0);
      }
      const l = await linha('rsa:u:20');
      expect(l.bloqueado_ate).not.toBeNull();
    } finally { compare.mockRestore(); }
  });

  test('tentativas distribuídas entre duas instâncias (pools separados) compartilham o limite', async () => {
    const execA = criarExecutor(poolA);
    const execB = criarExecutor(poolB);
    const dims = dimensoesReautenticacao({ idcliente: 21, ip: '203.0.113.51', headers: {} });
    const r = await Promise.all(Array.from({ length: 30 }, (_v, i) => bf.reservar(dims, { executor: i % 2 ? execA : execB })));
    expect(r.filter((x) => x.permitido)).toHaveLength(LIMITES.LIMITE_USUARIO);
    expect(r.filter((x) => x.bloqueouAgora)).toHaveLength(1);
    // O middleware (outra "instância", via Sequelize) já enxerga o bloqueio.
    expect((await chamar(21, SENHA, { ip: '198.51.100.99' })).status).toBe(429);
  });

  test('bloqueio não é prolongado por tentativas durante ele e expira sozinho', async () => {
    for (let i = 0; i < 5; i += 1) await chamar(22, 'errada');
    const fim = (await linha('rsa:u:22')).bloqueado_ate.getTime();
    for (let i = 0; i < 5; i += 1) expect((await chamar(22, SENHA)).status).toBe(429);
    expect((await linha('rsa:u:22')).bloqueado_ate.getTime()).toBe(fim);
    await sequelize.query(`UPDATE ${S}.tb_login_tentativa SET bloqueado_ate = now() - interval '1 second' WHERE chave = 'rsa:u:22'`);
    const depois = await chamar(22, SENHA);
    expect(depois.passou).toBe(true);
    expect(await linha('rsa:u:22')).toBeUndefined(); // sucesso zera o usuário
  });

  test('isolamento entre usuários; IP diferente não libera o usuário bloqueado', async () => {
    for (let i = 0; i < 5; i += 1) await chamar(23, 'errada', { ip: '203.0.113.60' });
    expect((await chamar(23, SENHA, { ip: '192.0.2.200' })).status).toBe(429);
    expect((await chamar(24, SENHA, { ip: '192.0.2.201' })).passou).toBe(true);
  });

  test('tabela indisponível → 503 REAUTH_UNAVAILABLE, sem bcrypt e sem prosseguir', async () => {
    const compare = jest.spyOn(bcrypt, 'compare');
    await sequelize.query(`ALTER TABLE ${S}.tb_login_tentativa RENAME TO tb_login_tentativa_off`);
    try {
      const r = await chamar(24, SENHA);
      expect(r.status).toBe(503);
      expect(r.body.codigo).toBe('REAUTH_UNAVAILABLE');
      expect(r.passou).toBe(false);
      expect(compare).not.toHaveBeenCalled();
    } finally {
      await sequelize.query(`ALTER TABLE ${S}.tb_login_tentativa_off RENAME TO tb_login_tentativa`);
      compare.mockRestore();
    }
  });

  test('linhas persistidas não contêm senha, hash nem IP do proxy; só id e IP do cliente', async () => {
    const linhas = await sequelize.query(`SELECT chave FROM ${S}.tb_login_tentativa`, { type: 'SELECT' });
    const hash = (await sequelize.query(`SELECT senha_hash FROM ${S}."tb-usuarios" WHERE id = 20`, { type: 'SELECT' }))[0].senha_hash;
    for (const { chave } of linhas) {
      expect(chave).toMatch(/^rsa:(u:\d+|ip:[0-9a-f.:/]+)$/);
      expect(chave).not.toContain(SENHA);
      expect(chave).not.toContain(hash);
    }
  });
});
