'use strict';

// Reprodução do incidente de 29/11/2026 (login 503) com o executor REAL da
// aplicação: src/database/postgres (Sequelize 6 + pg, SSL obrigatório,
// replacements nomeados), sem mocks. Só roda com TEST_PG_URL (superusuário de
// um cluster LOCAL e descartável, com ssl=on) e TEST_PG_SEQUELIZE=1.
//
//   TEST_PG_URL=postgres://postgres@127.0.0.1:55432/postgres TEST_PG_SEQUELIZE=1 \
//     npx jest --runInBand tests/pg/loginBruteForce.sequelize.pg.test.js
//
// A aplicação conecta como app_emorador (como em produção); a tabela é criada
// pelo dono (como foi feita no DBeaver com neondb_owner).

jest.unmock('../../src/database/postgres');

const { Pool } = require('pg');

const URL_PG = process.env.TEST_PG_URL;
const descrever = URL_PG && process.env.TEST_PG_SEQUELIZE === '1' ? describe : describe.skip;
const ROLE = 'app_emorador';
const SENHA_ROLE = 'senha-local-de-teste';

const DDL = (comPk = true) => `
  CREATE TABLE "condominio-bh".tb_login_tentativa (
    chave          VARCHAR(200) ${comPk ? 'PRIMARY KEY' : 'NOT NULL'},
    tentativas     INTEGER      NOT NULL DEFAULT 0 CHECK (tentativas >= 0),
    inicio_em      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    bloqueado_ate  TIMESTAMPTZ  NULL,
    atualizado_em  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
  )`;

descrever('login com o Sequelize real (executor de produção)', () => {
  let admin;
  let postgres;
  let bf;
  const dims = (id) => [
    { tipo: 'ui', chave: `seq:ui:${id}`, limite: 3 },
    { tipo: 'ip', chave: `seq:ip:${id}`, limite: 20 },
    { tipo: 'ac', chave: `seq:ac:${id}`, limite: 15 }
  ];

  beforeAll(async () => {
    if (/neon\.tech|amazonaws|vercel|prod/i.test(URL_PG)) {
      throw new Error('TEST_PG_URL parece apontar para um banco remoto/produção. Abortado.');
    }
    admin = new Pool({ connectionString: URL_PG, max: 2 });
    await admin.query('DROP SCHEMA IF EXISTS "condominio-bh" CASCADE');
    await admin.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN EXECUTE 'DROP OWNED BY ${ROLE}'; DROP ROLE ${ROLE}; END IF; END $$`);
    await admin.query('CREATE SCHEMA "condominio-bh"');
    await admin.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${SENHA_ROLE}'`);
    await admin.query(`GRANT USAGE ON SCHEMA "condominio-bh" TO ${ROLE}`);

    // Mesmas variáveis que a Vercel usa; o config real exige SSL.
    const u = new URL(URL_PG);
    process.env.DB_HOST_SQL_POSTGRE = u.hostname;
    process.env.PORTA_SQL_POSTGRE = u.port || '5432';
    process.env.DATABASE_POSTGRE = u.pathname.replace(/^\//, '') || 'postgres';
    process.env.USER_SQL_POSTGRE = ROLE;
    process.env.PASSWORD_SQL_POSTGRE = SENHA_ROLE;
    process.env.DB_SSL_REJECT_UNAUTHORIZED = 'false'; // certificado autoassinado do cluster local
    postgres = require('../../src/database/postgres');
    bf = require('../../src/helpers/loginBruteForce');
    expect(postgres.constructor.name).toBe('Sequelize'); // não é o fakeDb
  });

  afterAll(async () => {
    if (postgres && postgres.close) await postgres.close();
    if (admin) {
      await admin.query('DROP SCHEMA IF EXISTS "condominio-bh" CASCADE');
      await admin.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN EXECUTE 'DROP OWNED BY ${ROLE}'; DROP ROLE ${ROLE}; END IF; END $$`);
      await admin.end();
    }
  });

  test('A) tabela criada pelo dono SEM GRANT (como em produção) → 42501, diagnosticado sem dados sensíveis', async () => {
    await admin.query(DDL(true));
    const erro = await bf.reservar(dims('a')).catch((e) => e);
    expect(erro.name).toBe('ErroRateLimitIndisponivel');
    expect(erro.status).toBe(503);
    expect(erro.diagnostico).toEqual({ operacao: 'reservar', tipo: 'SequelizeDatabaseError', sqlstate: '42501' });
    const texto = JSON.stringify(erro.diagnostico);
    expect(texto).not.toContain('seq:');
    expect(texto).not.toContain(SENHA_ROLE);
    expect(texto).not.toContain('INSERT');
  });

  test('B) depois do GRANT mínimo: replacements, 3 CTEs, ON CONFLICT e RETURNING funcionam via Sequelize', async () => {
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "condominio-bh".tb_login_tentativa TO ${ROLE}`);
    const r1 = await bf.reservar(dims('b'));
    const r2 = await bf.reservar(dims('b'));
    const r3 = await bf.reservar(dims('b'));
    expect([r1.permitido, r2.permitido, r3.permitido]).toEqual([true, true, true]);
    expect(r3.bloqueouAgora).toBe(true);
    expect(r3.retryAfterBloqueio).toBeGreaterThan(890);
    const r4 = await bf.reservar(dims('b'));
    expect(r4.permitido).toBe(false);
    expect(Number.isInteger(r4.retryAfter)).toBe(true);

    const ok = await bf.reservar(dims('ok'));
    await bf.sucesso(ok);
    const { rows } = await admin.query(`SELECT chave, tentativas FROM "condominio-bh".tb_login_tentativa WHERE chave LIKE 'seq:%:ok' ORDER BY chave`);
    expect(rows).toEqual([{ chave: 'seq:ac:ok', tentativas: 0 }, { chave: 'seq:ip:ok', tentativas: 0 }]);

    // Concorrência pelo pool do Sequelize.
    const par = await Promise.all(Array.from({ length: 20 }, () => bf.reservar(dims('conc'))));
    expect(par.filter((x) => x.permitido)).toHaveLength(3);

    await admin.query(`INSERT INTO "condominio-bh".tb_login_tentativa (chave, tentativas, atualizado_em) VALUES ('seq:velho', 1, now() - interval '2 hours')`);
    expect(await bf.limparExpirados()).toBeGreaterThanOrEqual(1);
    expect(await bf.limparOportunista({ sorteio: () => 0 })).toBeGreaterThanOrEqual(0);
  });

  test('C) tabela manual sem PRIMARY KEY em chave → 42P10 identificado', async () => {
    await admin.query('DROP TABLE "condominio-bh".tb_login_tentativa');
    await admin.query(DDL(false));
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "condominio-bh".tb_login_tentativa TO ${ROLE}`);
    const erro = await bf.reservar(dims('c')).catch((e) => e);
    expect(erro.diagnostico.sqlstate).toBe('42P10');
  });
});
