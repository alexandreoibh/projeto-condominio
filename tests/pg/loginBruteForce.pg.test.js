'use strict';

// Concorrência REAL da proteção de login contra um PostgreSQL isolado e
// descartável. Só roda com TEST_PG_URL. NUNCA aponte para produção: o teste
// cria e apaga o schema.
//
//   TEST_PG_URL=postgres://postgres@127.0.0.1:55432/postgres npx jest --runInBand tests/pg

const { Pool } = require('pg');
const bf = require('../../src/helpers/loginBruteForce');
const migration = require('../../src/database/migrations/20261129000001-tb-login-tentativa');

const URL_PG = process.env.TEST_PG_URL;
const descrever = URL_PG ? describe : describe.skip;

// Converte replacements nomeados (:nome) do Sequelize em parâmetros $n.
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
    const resultado = await pool.query(texto, valores);
    return resultado.rows;
  };
}

const L = bf.LIMITES;
const dims = (id) => [
  { tipo: 'ui', chave: `pg:ui:${id}`, limite: L.LIMITE_USUARIO_IP },
  { tipo: 'ip', chave: `pg:ip:${id}`, limite: L.LIMITE_IP },
  { tipo: 'ac', chave: `pg:ac:${id}`, limite: L.LIMITE_CONTA }
];

descrever('loginBruteForce em PostgreSQL real', () => {
  let pool;
  let executor;
  const linha = async (chave) => (await executor('SELECT * FROM "condominio-bh".tb_login_tentativa WHERE chave = :chave', { chave }))[0];

  beforeAll(async () => {
    if (/neon\.tech|amazonaws|vercel|prod/i.test(URL_PG)) {
      throw new Error('TEST_PG_URL parece apontar para um banco remoto/produção. Abortado.');
    }
    pool = new Pool({ connectionString: URL_PG, max: 30 });
    await pool.query('DROP SCHEMA IF EXISTS "condominio-bh" CASCADE');
    await pool.query('CREATE SCHEMA "condominio-bh"');
    // A aplicação de teste conecta como dona (postgres): ramo "dono, sem GRANT".
    process.env.USER_SQL_POSTGRE = 'postgres';
    await migration.up({ sequelize: { query: (sql) => pool.query(sql) } });
    await migration.up({ sequelize: { query: (sql) => pool.query(sql) } }); // idempotente
    executor = criarExecutor(pool);
  });

  afterAll(async () => {
    if (pool) {
      await pool.query('DROP SCHEMA IF EXISTS "condominio-bh" CASCADE');
      await pool.end();
    }
  });

  test('50 reservas paralelas no mesmo par: exatamente 3 permitidas e um único bloqueio', async () => {
    const r = await Promise.all(Array.from({ length: 50 }, () => bf.reservar(dims('conc'), { executor })));
    expect(r.filter((x) => x.permitido)).toHaveLength(3);
    expect(r.filter((x) => x.bloqueouAgora)).toHaveLength(1);
    const ui = await linha('pg:ui:conc');
    expect(ui.bloqueado_ate).not.toBeNull();
    // As negadas devolveram IP/conta: só as 3 permitidas contam.
    expect((await linha('pg:ip:conc')).tentativas).toBe(3);
    expect((await linha('pg:ac:conc')).tentativas).toBe(3);
  });

  test('bloqueio não é renovado por novas tentativas', async () => {
    for (let i = 0; i < 3; i += 1) await bf.reservar(dims('ren'), { executor });
    const antes = (await linha('pg:ui:ren')).bloqueado_ate.getTime();
    await new Promise((ok) => setTimeout(ok, 30));
    const negada = await bf.reservar(dims('ren'), { executor });
    expect(negada.permitido).toBe(false);
    expect(negada.retryAfter).toBeGreaterThan(890);
    expect((await linha('pg:ui:ren')).bloqueado_ate.getTime()).toBe(antes);
  });

  test('expiração do bloqueio e da janela recomeçam a contagem', async () => {
    for (let i = 0; i < 3; i += 1) await bf.reservar(dims('exp'), { executor });
    await executor(`UPDATE "condominio-bh".tb_login_tentativa SET bloqueado_ate = now() - interval '1 second' WHERE chave = :chave`, { chave: 'pg:ui:exp' });
    const r = await bf.reservar(dims('exp'), { executor });
    expect(r.permitido).toBe(true);
    expect((await linha('pg:ui:exp')).tentativas).toBe(1);
    expect((await linha('pg:ui:exp')).bloqueado_ate).toBeNull();

    await bf.reservar(dims('jan'), { executor });
    await bf.reservar(dims('jan'), { executor });
    await executor(`UPDATE "condominio-bh".tb_login_tentativa SET inicio_em = now() - interval '16 minutes', atualizado_em = now() - interval '16 minutes' WHERE chave = :chave`, { chave: 'pg:ui:jan' });
    expect((await bf.reservar(dims('jan'), { executor })).bloqueouAgora).toBe(false);
    expect((await linha('pg:ui:jan')).tentativas).toBe(1);
  });

  test('janela por inatividade: primeira tentativa antiga mas atividade recente não zera', async () => {
    await bf.reservar(dims('inat'), { executor });
    await bf.reservar(dims('inat'), { executor });
    await executor(`UPDATE "condominio-bh".tb_login_tentativa SET inicio_em = now() - interval '40 minutes', atualizado_em = now() - interval '14 minutes' WHERE chave = :chave`, { chave: 'pg:ui:inat' });
    expect((await bf.reservar(dims('inat'), { executor })).bloqueouAgora).toBe(true);
    expect((await linha('pg:ui:inat')).tentativas).toBe(3);
  });

  test('sucesso apaga usuário+IP e devolve só a própria reserva em IP/conta', async () => {
    await bf.reservar(dims('ok'), { executor });
    const r = await bf.reservar(dims('ok'), { executor });
    await bf.sucesso(r, { executor });
    expect(await linha('pg:ui:ok')).toBeUndefined();
    expect((await linha('pg:ip:ok')).tentativas).toBe(1);
    expect((await linha('pg:ac:ok')).tentativas).toBe(1);
  });

  test('3ª reserva com senha correta desfaz o bloqueio que ela criou', async () => {
    await bf.reservar(dims('3ok'), { executor });
    await bf.reservar(dims('3ok'), { executor });
    const r = await bf.reservar(dims('3ok'), { executor });
    expect(r.bloqueouAgora).toBe(true);
    await bf.sucesso(r, { executor });
    expect((await bf.reservar(dims('3ok'), { executor })).permitido).toBe(true);
  });

  test('CHECK impede tentativas negativas', async () => {
    await expect(executor(`INSERT INTO "condominio-bh".tb_login_tentativa (chave, tentativas) VALUES ('pg-neg', -1)`))
      .rejects.toThrow(/check/i);
  });

  test('limpeza remove só inativos há > 1 h sem bloqueio ativo', async () => {
    await executor(`INSERT INTO "condominio-bh".tb_login_tentativa (chave, tentativas, bloqueado_ate, atualizado_em) VALUES
      ('pg-velho', 1, NULL, now() - interval '61 minutes'),
      ('pg-velho-bloq-expirado', 3, now() - interval '30 minutes', now() - interval '2 hours'),
      ('pg-velho-bloq-ativo', 3, now() + interval '5 minutes', now() - interval '2 hours'),
      ('pg-novo', 1, NULL, now() - interval '30 minutes')`);
    await bf.limparExpirados({ executor });
    const restantes = await executor(`SELECT chave FROM "condominio-bh".tb_login_tentativa WHERE chave LIKE 'pg-%' AND chave <> 'pg-neg' ORDER BY chave`);
    expect(restantes.map((r) => r.chave)).toEqual(['pg-novo', 'pg-velho-bloq-ativo']);
  });

  test('limites de IP/conta: logins corretos concorrentes não apagam bloqueio nem falhas alheias', async () => {
    const L = bf.LIMITES;
    for (let rodada = 0; rodada < 5; rodada += 1) {
      const ip = { tipo: 'ip', chave: `pg:ipmix:${rodada}`, limite: L.LIMITE_IP };
      await executor(`INSERT INTO "condominio-bh".tb_login_tentativa (chave, tentativas) VALUES (:chave, 18)`, { chave: ip.chave });
      let falhasAvaliadas = 0;
      const fluxo = async (i) => {
        const dimsI = [{ tipo: 'ui', chave: `pg:uimix:${rodada}:${i}`, limite: L.LIMITE_USUARIO_IP }, ip];
        const r = await bf.reservar(dimsI, { executor });
        if (!r.permitido) return;
        if (i % 2 === 0) await bf.sucesso(r, { executor }); // senha correta
        else falhasAvaliadas += 1; // senha errada: a reserva fica
      };
      await Promise.all(Array.from({ length: 30 }, (_, i) => fluxo(i)));
      const l = await linha(ip.chave);
      // Sucessos só desfazem a própria reserva: as 18 iniciais + as falhas
      // avaliadas continuam contadas (durante bloqueio a contagem pode ficar acima).
      expect(l.tentativas).toBeGreaterThanOrEqual(18 + falhasAvaliadas);
      // Falhas que atingiram o limite → bloqueio existe (nenhum sucesso o apagou).
      if (18 + falhasAvaliadas >= L.LIMITE_IP) expect(l.bloqueado_ate).not.toBeNull();
      // Sem bloqueio, a contagem é exata.
      if (l.bloqueado_ate === null) expect(l.tentativas).toBe(18 + falhasAvaliadas);
      // E, bloqueado, nenhuma nova tentativa passa.
      if (l.bloqueado_ate !== null) {
        expect((await bf.reservar([{ tipo: 'ui', chave: `pg:uimix:${rodada}:novo`, limite: 3 }, ip], { executor })).permitido).toBe(false);
      }
    }
  });

  test('sucesso concorrente não remove bloqueio criado pela falha de outra requisição', async () => {
    const ip = { tipo: 'ip', chave: 'pg:ip:alheio', limite: bf.LIMITES.LIMITE_IP };
    await executor(`INSERT INTO "condominio-bh".tb_login_tentativa (chave, tentativas) VALUES (:chave, 18)`, { chave: ip.chave });
    const s = await bf.reservar([{ tipo: 'ui', chave: 'pg:ui:s', limite: 3 }, ip], { executor }); // 19
    await bf.reservar([{ tipo: 'ui', chave: 'pg:ui:x', limite: 3 }, ip], { executor }); // 20: falha bloqueia
    await bf.sucesso(s, { executor });
    const l = await linha(ip.chave);
    expect(l.tentativas).toBe(19);
    expect(l.bloqueado_ate).not.toBeNull();
  });

  describe('script .sql real (GRANT de menor privilégio)', () => {
    const fs = require('fs');
    const path = require('path');
    const sqlTexto = fs.readFileSync(path.join(__dirname, '../../src/database/sql/20261129000001-tb-login-tentativa.sql'), 'utf8');
    // Só o bloco transacional (até o COMMIT); o resto são consultas de conferência.
    const script = sqlTexto.slice(0, sqlTexto.indexOf('COMMIT;') + 'COMMIT;'.length);
    const rodar = async () => {
      const c = await pool.connect();
      try {
        await c.query(script);
      } catch (erro) {
        await c.query('ROLLBACK');
        throw erro;
      } finally {
        c.release();
      }
    };
    const privilegios = async (role) => (await executor(`SELECT privilege_type FROM information_schema.role_table_grants
       WHERE table_schema = 'condominio-bh' AND table_name = 'tb_login_tentativa' AND grantee = :role
       ORDER BY privilege_type`, { role })).map((g) => g.privilege_type);
    const criarRole = (nome) => pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${nome}') THEN CREATE ROLE ${nome}; END IF; END $$`);
    const removerRole = async (nome) => {
      await pool.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${nome}') THEN EXECUTE 'DROP OWNED BY ${nome}'; DROP ROLE ${nome}; END IF; END $$`);
    };

    beforeAll(async () => {
      await pool.query('CREATE TABLE IF NOT EXISTS "condominio-bh".tb_sgw_log_acesso (id serial PRIMARY KEY)');
    });
    afterAll(async () => {
      await rodar(); // garante a tabela para os testes seguintes (role ainda existe)
      await removerRole('app_emorador');
      await removerRole('outro_gravador');
    });

    test('role da aplicação ausente → erro e nada é criado (rollback)', async () => {
      await removerRole('app_emorador');
      await pool.query('DROP TABLE IF EXISTS "condominio-bh".tb_login_tentativa');
      await expect(rodar()).rejects.toThrow(/app_emorador.*não existe/);
      expect((await executor(`SELECT to_regclass('"condominio-bh".tb_login_tentativa') AS t`))[0].t).toBeNull();
    });

    test('role sem USAGE no schema não recebe nada → erro', async () => {
      await criarRole('app_emorador');
      await expect(rodar()).rejects.toThrow(/USAGE/);
    });

    test('só o role efetivo da aplicação recebe SELECT/INSERT/UPDATE/DELETE; idempotente', async () => {
      await criarRole('app_emorador');
      await criarRole('outro_gravador');
      await pool.query('GRANT USAGE ON SCHEMA "condominio-bh" TO app_emorador, outro_gravador');
      await pool.query('GRANT INSERT ON "condominio-bh".tb_sgw_log_acesso TO app_emorador, outro_gravador');
      await rodar();
      await rodar();
      expect(await privilegios('app_emorador')).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);
      expect(await privilegios('outro_gravador')).toEqual([]);
      expect(await privilegios('PUBLIC')).toEqual([]);
    });

    test('migração JS ≡ SQL manual: mesma estrutura, índices, CHECK e permissões', async () => {
      const retrato = async () => ({
        colunas: await executor(`SELECT column_name, data_type, is_nullable, column_default, character_maximum_length
            FROM information_schema.columns WHERE table_schema = 'condominio-bh' AND table_name = 'tb_login_tentativa'
            ORDER BY ordinal_position`),
        indices: await executor(`SELECT indexname, indexdef FROM pg_indexes
            WHERE schemaname = 'condominio-bh' AND tablename = 'tb_login_tentativa' ORDER BY indexname`),
        restricoes: await executor(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
            WHERE conrelid = '"condominio-bh".tb_login_tentativa'::regclass ORDER BY 1`),
        app: await privilegios('app_emorador'),
        outro: await privilegios('outro_gravador'),
        publico: await privilegios('PUBLIC')
      });
      const viaJs = { sequelize: { query: (sql) => pool.query(sql) } };

      await pool.query('DROP TABLE IF EXISTS "condominio-bh".tb_login_tentativa');
      await rodar();
      const doSql = await retrato();

      await pool.query('DROP TABLE IF EXISTS "condominio-bh".tb_login_tentativa');
      const original = process.env.USER_SQL_POSTGRE;
      process.env.USER_SQL_POSTGRE = 'app_emorador';
      try {
        await migration.up(viaJs);
        await migration.up(viaJs); // idempotente
        expect(await retrato()).toEqual(doSql);
        expect(doSql.app).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);

        // Role inexistente: a JS também falha e não cria nada (uma transação).
        await pool.query('DROP TABLE IF EXISTS "condominio-bh".tb_login_tentativa');
        process.env.USER_SQL_POSTGRE = 'role_que_nao_existe';
        await expect(migration.up(viaJs)).rejects.toThrow(/não existe/);
        expect((await executor(`SELECT to_regclass('"condominio-bh".tb_login_tentativa') AS t`))[0].t).toBeNull();

        // Sem USER_SQL_POSTGRE ou com valor que não é identificador: recusa antes do banco.
        process.env.USER_SQL_POSTGRE = "x'; DROP TABLE y; --";
        await expect(migration.up(viaJs)).rejects.toThrow(/USER_SQL_POSTGRE/);
        delete process.env.USER_SQL_POSTGRE;
        await expect(migration.up(viaJs)).rejects.toThrow(/USER_SQL_POSTGRE/);
      } finally {
        if (original === undefined) delete process.env.USER_SQL_POSTGRE;
        else process.env.USER_SQL_POSTGRE = original;
      }
    });
  });

  test('índices criados', async () => {
    const idx = await executor(`SELECT indexname FROM pg_indexes WHERE schemaname = 'condominio-bh' AND tablename = 'tb_login_tentativa' ORDER BY indexname`);
    expect(idx.map((i) => i.indexname)).toEqual(expect.arrayContaining(['idx_login_tentativa_atualizado_em', 'idx_login_tentativa_bloqueado_ate']));
  });
});
