'use strict';

// B2.2 — revogação de credenciais contra PostgreSQL REAL, local e descartável:
// migration (up/idempotência/down), CHECK, atomicidade e rollback, locks e
// concorrência, corrida com renovação de token, schema antigo e o procedimento
// de credenciais residuais. Credenciais FICTÍCIAS; rede mockada.
// Só roda com TEST_PG_URL. NUNCA aponte para produção: o teste apaga o schema.
//
//   TEST_PG_URL=postgres://postgres@127.0.0.1:55436/postgres npx jest --runInBand tests/pg/bankingRevogacaoCredenciais.pg.test.js

const crypto = require('crypto');
const { Pool } = require('pg');

const URL_PG = process.env.TEST_PG_URL;
const descrever = URL_PG ? describe : describe.skip;
const S = '"condominio-bh"';
const T = `${S}.tb_fin_integracao_bancaria`;
const MIGRATIONS_BASE = [
  '20260914000001-create-tb-fin-integracao-bancaria', '20260914000002-create-tb-webhook-bancario-log',
  '20260914000003-create-tb-fin-cobranca-bancaria', '20260915000002-alter-tb-fin-cobranca-bancaria-id-integracao-nullable',
  '20260929000001-alter-tb-fin-cobranca-bancaria-add-pagador', '20260929000002-alter-tb-fin-integracao-bancaria-add-multa-juros'
];
const B22 = '20261202000001-b2-2-eliminacao-credenciais';
const CREDENCIAIS = ['client_id', 'client_secret_cifrado', 'certificado_cifrado', 'chave_privada_cifrada', 'access_token_cifrado', 'access_token_expira_em'];

descrever('B2.2 — revogação de credenciais em PostgreSQL real', () => {
  let sequelize;
  let pool;
  let cipher;
  let revogacao;
  let residuais;
  let migracao;
  const ENV = { ...process.env };
  const q = async (sql, replacements) => sequelize.query(sql, { replacements, type: 'SELECT' });
  const linha = async (id) => (await q(`SELECT * FROM ${T} WHERE id = :id`, { id }))[0];
  const c = (v) => cipher.encrypt(v);

  async function recriarSchema({ comB22 = true } = {}) {
    await sequelize.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
    await sequelize.query(`CREATE SCHEMA ${S}`);
    for (const m of MIGRATIONS_BASE) await require(`../../src/database/migrations/${m}`).up({ sequelize });
    await sequelize.query(`CREATE TABLE ${S}.tb_fin_receitas (id INTEGER PRIMARY KEY, id_condominio INTEGER NOT NULL, valor NUMERIC(12,2))`);
    if (comB22) await migracao.up({ sequelize });
  }

  async function inserir({ id, condominio = 1, provider = 'inter', ativo = true, semCert = false, token = true }) {
    await sequelize.query(
      `INSERT INTO ${T} (id, id_condominio, provider, ambiente, client_id, client_secret_cifrado, certificado_cifrado, chave_privada_cifrada,
                         access_token_cifrado, access_token_expira_em, conta_corrente, agencia, chave_pix, status_conexao, ativo, multa_percentual)
       VALUES (:id, :condominio, :provider, 'sandbox', :cid, :s, :cert, :key, :tok, :exp, '12345', '0001', 'pix@exemplo.test', 'ativo', :ativo, 2.00)`,
      { replacements: { id, condominio, provider, ativo, cid: `client-id-${id}`, s: c(`segredo-${id}`),
        cert: semCert ? null : c('Y2VydA=='), key: semCert ? null : c('a2V5'),
        tok: token ? c(`token-${id}`) : null, exp: token ? new Date(Date.now() + 3600e3) : null } }
    );
  }

  async function historico(idIntegracao) {
    await sequelize.query(`INSERT INTO ${S}.tb_fin_receitas (id, id_condominio, valor) VALUES (:r, 1, 100.00) ON CONFLICT DO NOTHING`, { replacements: { r: idIntegracao * 10 } });
    await sequelize.query(
      `INSERT INTO ${S}.tb_fin_cobranca_bancaria (id_condominio, id_receita, id_integracao_bancaria, provider, tipo_cobranca, situacao, id_externo, valor, data_vencimento)
       VALUES (1, :r, :i, 'inter', 'boleto', 'emitida', :e1, 100, '2099-12-10'),
              (1, :r, :i, 'inter', 'boleto', 'paga', :e2, 100, '2099-11-10')`,
      { replacements: { r: idIntegracao * 10, i: idIntegracao, e1: `ext-${idIntegracao}-a`, e2: `ext-${idIntegracao}-b` } }
    );
  }
  const fotoHistorico = async () => JSON.stringify([
    await q(`SELECT * FROM ${S}.tb_fin_cobranca_bancaria ORDER BY id`),
    await q(`SELECT * FROM ${S}.tb_fin_receitas ORDER BY id`),
    await q(`SELECT * FROM ${S}.tb_webhook_bancario_log ORDER BY id`)
  ]);

  beforeAll(async () => {
    if (/neon\.tech|amazonaws|vercel|prod/i.test(URL_PG)) throw new Error('TEST_PG_URL parece remoto/produção. Abortado.');
    const { Sequelize } = jest.requireActual('sequelize');
    sequelize = new Sequelize(URL_PG, { dialect: 'postgres', logging: false, pool: { max: 20 } });
    pool = new Pool({ connectionString: URL_PG, max: 5 });
    require('../helpers/fakeDb')._fake.delegarPara(sequelize);
    process.env.INTEGRATION_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    process.env.BANKING_INTEGRATIONS_ENABLED = 'true'; // só para cifrar os fictícios e testar a corrida do token
    cipher = require('../../src/integrations/shared/credentialCipher');
    revogacao = require('../../src/integrations/shared/revogacaoCredenciais');
    residuais = require('../../scripts/seguranca/b2-2-credenciais-residuais');
    migracao = require(`../../src/database/migrations/${B22}`);
  });

  afterAll(async () => {
    process.env = ENV;
    require('../helpers/fakeDb')._fake.delegarPara(null);
    if (pool) await pool.end();
    if (sequelize) {
      await sequelize.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
      await sequelize.close();
    }
  });

  let logs;
  beforeEach(() => { logs = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {})); });
  afterEach(() => { logs.forEach((s) => s.mockRestore()); global.fetch = undefined; });

  describe('migration', () => {
    beforeAll(() => recriarSchema({ comB22: false }));

    test('linha legada inconsistente não impede a migration (CHECK NOT VALID); up é idempotente', async () => {
      await inserir({ id: 1 });
      await inserir({ id: 2, provider: 'bradesco', semCert: true }); // legado: Bradesco ativo sem certificado
      await migracao.up({ sequelize });
      await migracao.up({ sequelize }); // segunda vez: nada muda, sem erro
      const cols = await q(`SELECT column_name, is_nullable, data_type FROM information_schema.columns
                             WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
                               AND column_name IN ('client_id', 'client_secret_cifrado', 'credenciais_eliminadas_em') ORDER BY 1`);
      expect(cols).toEqual([
        { column_name: 'client_id', is_nullable: 'YES', data_type: 'character varying' },
        { column_name: 'client_secret_cifrado', is_nullable: 'YES', data_type: 'text' },
        { column_name: 'credenciais_eliminadas_em', is_nullable: 'YES', data_type: 'timestamp with time zone' }
      ]);
      const [ck] = await q(`SELECT convalidated FROM pg_constraint WHERE conname = 'ck_fin_integracao_ativa_credenciais'`);
      expect(ck.convalidated).toBe(false);
      expect(await q(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'ck_fin_integracao_ativa_credenciais'`)).toEqual([{ n: 1 }]);
      // Dados existentes intocados.
      expect((await linha(1)).client_id).toBe('client-id-1');
    });

    test('CHECK: nenhuma linha ativa sem credenciais completas (INSERT e UPDATE)', async () => {
      await expect(sequelize.query(`UPDATE ${T} SET client_secret_cifrado = NULL WHERE id = 1`)).rejects.toThrow(/ck_fin_integracao_ativa_credenciais/);
      await expect(sequelize.query(`INSERT INTO ${T} (id, id_condominio, provider, ambiente, ativo) VALUES (9, 1, 'itau', 'sandbox', true)`))
        .rejects.toThrow(/ck_fin_integracao_ativa_credenciais/);
      await expect(sequelize.query(`INSERT INTO ${T} (id, id_condominio, provider, ambiente, client_id, client_secret_cifrado, ativo)
                                    VALUES (10, 1, 'inter', 'sandbox', 'x', 'y', true)`)).rejects.toThrow(/ck_fin_integracao_ativa_credenciais/);
      // Itaú sem certificado é válido; inativa sem credenciais também.
      await sequelize.query(`INSERT INTO ${T} (id, id_condominio, provider, ambiente, client_id, client_secret_cifrado, ativo) VALUES (11, 1, 'itau', 'sandbox', 'x', 'y', true)`);
      await sequelize.query(`INSERT INTO ${T} (id, id_condominio, provider, ambiente, ativo) VALUES (12, 1, 'inter', 'sandbox', false)`);
      // VALIDATE falha enquanto o legado inconsistente (id 2) existir — por isso é passo separado.
      await expect(sequelize.query(`ALTER TABLE ${T} VALIDATE CONSTRAINT ck_fin_integracao_ativa_credenciais`)).rejects.toThrow();
    });

    test('código antigo (95e7c7f) convive com o schema novo: desativação antiga e conexão antiga', async () => {
      await sequelize.query(`UPDATE ${T} SET ativo = false, updated_at = NOW() WHERE id = 2 AND id_condominio = 1`);
      await sequelize.query(`UPDATE ${T} SET client_id = 'novo', client_secret_cifrado = 'novo', certificado_cifrado = 'c', chave_privada_cifrada = 'k',
                              access_token_cifrado = NULL, access_token_expira_em = NULL, ativo = true, updated_at = NOW() WHERE id = 2`);
      expect((await linha(2)).ativo).toBe(true);
    });

    test('down com credenciais já eliminadas: NOT NULL não volta e nada é recuperado; up de novo funciona', async () => {
      await revogacao.revogarIntegracao({ id: 1, idCondominio: 1 });
      const antes = await linha(1);
      expect(antes.client_secret_cifrado).toBeNull();
      await migracao.down({ sequelize });
      const cols = await q(`SELECT column_name, is_nullable FROM information_schema.columns
                             WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
                               AND column_name IN ('client_id', 'client_secret_cifrado', 'credenciais_eliminadas_em') ORDER BY 1`);
      expect(cols).toEqual([{ column_name: 'client_id', is_nullable: 'YES' }, { column_name: 'client_secret_cifrado', is_nullable: 'YES' }]);
      expect(await q(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'ck_fin_integracao_ativa_credenciais'`)).toEqual([{ n: 0 }]);
      const depois = await linha(1);
      for (const col of CREDENCIAIS) expect(depois[col]).toBeNull(); // irrecuperáveis pelo rollback
      await migracao.up({ sequelize });
      expect(Object.keys(await linha(1))).toContain('credenciais_eliminadas_em');
    });

    test('down sem nenhuma credencial eliminada restaura o NOT NULL', async () => {
      await recriarSchema();
      await inserir({ id: 1 });
      await migracao.down({ sequelize });
      const cols = await q(`SELECT column_name, is_nullable FROM information_schema.columns
                             WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
                               AND column_name IN ('client_id', 'client_secret_cifrado') ORDER BY 1`);
      expect(cols.map((x) => x.is_nullable)).toEqual(['NO', 'NO']);
    });

    test('SQL do DBeaver e migration são o mesmo bloco', () => {
      const fs = require('fs');
      const path = require('path');
      const sql = fs.readFileSync(path.join(__dirname, '../../src/database/sql/20261202000001-b2-2-eliminacao-credenciais.sql'), 'utf8');
      expect(sql).toContain(migracao._montarSqlUp());
      expect(migracao._montarSqlUp()).toMatch(/NOT VALID/);
    });
  });

  describe('revogação', () => {
    beforeEach(async () => {
      await recriarSchema();
      await inserir({ id: 1, provider: 'inter' });
      await inserir({ id: 2, provider: 'itau', semCert: true });
      await inserir({ id: 3, provider: 'bradesco' });
      await inserir({ id: 4, provider: 'inter', condominio: 2 });
      for (const i of [1, 2, 3]) await historico(i);
    });

    test('cada provedor: credenciais NULL, dados de conciliação e histórico intactos', async () => {
      const hist = await fotoHistorico();
      for (const id of [1, 2, 3]) {
        const antes = await linha(id);
        const r = await revogacao.revogarIntegracao({ id, idCondominio: 1 });
        expect(r).toEqual({ encontrada: true, efeito: 'revogada', provider: antes.provider });
        const depois = await linha(id);
        for (const col of CREDENCIAIS) expect(depois[col]).toBeNull();
        expect(depois).toMatchObject({ ativo: false, status_conexao: 'revogada', ultimo_erro: null });
        expect(depois.credenciais_eliminadas_em).toBeInstanceOf(Date);
        for (const col of ['id', 'id_condominio', 'provider', 'ambiente', 'conta_corrente', 'agencia', 'chave_pix', 'multa_percentual', 'created_at']) {
          expect(depois[col]).toEqual(antes[col]);
        }
      }
      expect(await fotoHistorico()).toBe(hist);
      expect((await linha(4)).client_id).toBe('client-id-4'); // outro condomínio intocado
    });

    test('idempotente: repetir não altera a linha', async () => {
      await revogacao.revogarIntegracao({ id: 1, idCondominio: 1 });
      const primeira = await linha(1);
      const r = await revogacao.revogarIntegracao({ id: 1, idCondominio: 1 });
      expect(r.efeito).toBe('ja_revogada');
      expect(await linha(1)).toEqual(primeira);
    });

    test('outro condomínio: não encontrada, nada alterado', async () => {
      const antes = await linha(4);
      expect(await revogacao.revogarIntegracao({ id: 4, idCondominio: 1 })).toEqual({ encontrada: false });
      expect(await linha(4)).toEqual(antes);
    });

    test('reativar com credenciais antigas é impossível no banco (CHECK)', async () => {
      await revogacao.revogarIntegracao({ id: 1, idCondominio: 1 });
      await expect(sequelize.query(`UPDATE ${T} SET ativo = true WHERE id = 1`)).rejects.toThrow(/ck_fin_integracao_ativa_credenciais/);
      expect((await linha(1)).ativo).toBe(false);
    });

    test('falha no meio da transação → rollback total (linha idêntica)', async () => {
      await sequelize.query(`CREATE FUNCTION ${S}.falhar() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falha simulada'; END $$`);
      await sequelize.query(`CREATE TRIGGER trg_falhar BEFORE UPDATE ON ${T} FOR EACH ROW EXECUTE FUNCTION ${S}.falhar()`);
      const antes = await linha(1);
      await expect(revogacao.revogarIntegracao({ id: 1, idCondominio: 1 })).rejects.toMatchObject({ status: 500, codigo: 'BANKING_INTERNAL_ERROR' });
      expect(await linha(1)).toEqual(antes);
      // Nenhuma transação ficou aberta segurando a linha.
      expect(await q(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'tb_fin_integracao_bancaria' AND l.mode = 'RowShareLock'`)).toEqual([{ n: 0 }]);
    });

    test('linha travada por outra operação → 409 após lock_timeout; liberada → conclui', async () => {
      const cli = await pool.connect();
      try {
        await cli.query('BEGIN');
        await cli.query(`SELECT 1 FROM ${T} WHERE id = 1 FOR UPDATE`);
        const antes = await linha(1);
        await expect(revogacao.revogarIntegracao({ id: 1, idCondominio: 1, lockTimeoutMs: 200 }))
          .rejects.toMatchObject({ status: 409, codigo: 'BANKING_OPERACAO_EM_ANDAMENTO', sqlstate: '55P03' });
        expect(await linha(1)).toEqual(antes);
        const pendente = revogacao.revogarIntegracao({ id: 1, idCondominio: 1, lockTimeoutMs: 5000 });
        setTimeout(() => { cli.query('COMMIT'); }, 200);
        expect((await pendente).efeito).toBe('revogada');
      } finally { cli.release(); }
    });

    test('10 revogações simultâneas: exatamente 1 revoga, 9 idempotentes', async () => {
      const r = await Promise.all(Array.from({ length: 10 }, () => revogacao.revogarIntegracao({ id: 3, idCondominio: 1 })));
      expect(r.filter((x) => x.efeito === 'revogada')).toHaveLength(1);
      expect(r.filter((x) => x.efeito === 'ja_revogada')).toHaveLength(9);
    });

    test('renovação de token que termina depois da revogação não grava o token', async () => {
      const { obterAccessToken } = require('../../src/integrations/inter/interAuthClient');
      await sequelize.query(`UPDATE ${T} SET access_token_cifrado = NULL, access_token_expira_em = NULL WHERE id = 1`);
      const credencial = await linha(1);
      global.fetch = jest.fn(async () => {
        // Revogação acontece enquanto o banco "responde" o OAuth.
        await revogacao.revogarIntegracao({ id: 1, idCondominio: 1 });
        return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'token-ficticio-corrida', expires_in: 3600 }) };
      });
      await expect(obterAccessToken(credencial)).rejects.toMatchObject({ codigo: 'BANKING_INTEGRATION_INACTIVE' });
      const depois = await linha(1);
      expect(depois.access_token_cifrado).toBeNull();
      expect(depois.status_conexao).toBe('revogada');
    });

    test('objeto antigo em memória após revogação: não usa nem decifra as credenciais', async () => {
      const { obterAccessToken } = require('../../src/integrations/bradesco/bradescoAuthClient');
      const credencial = await linha(3);
      await revogacao.revogarIntegracao({ id: 3, idCondominio: 1 });
      const decrypt = jest.spyOn(cipher, 'decrypt');
      global.fetch = jest.fn();
      try {
        await expect(obterAccessToken(credencial)).rejects.toMatchObject({ codigo: 'BANKING_INTEGRATION_INACTIVE' });
        expect(global.fetch).not.toHaveBeenCalled();
        expect(decrypt).not.toHaveBeenCalled();
      } finally { decrypt.mockRestore(); }
    });

    test('schema sem a migration B2.2 → 503 fail closed, nada alterado', async () => {
      await recriarSchema({ comB22: false });
      await inserir({ id: 1 });
      const antes = await linha(1);
      await expect(revogacao.revogarIntegracao({ id: 1, idCondominio: 1 }))
        .rejects.toMatchObject({ status: 503, codigo: 'BANKING_REVOCATION_UNAVAILABLE' });
      expect(await linha(1)).toEqual(antes);
    });
  });

  describe('procedimento de credenciais residuais', () => {
    beforeAll(async () => {
      await recriarSchema();
      await inserir({ id: 1, ativo: false });                    // resíduo (desativada antes da B2.2)
      await inserir({ id: 2, ativo: false, provider: 'itau', semCert: true, token: false }); // resíduo
      await inserir({ id: 3, ativo: true });                     // ativa: nunca tocada
      await sequelize.query(`INSERT INTO ${T} (id, id_condominio, provider, ambiente, ativo) VALUES (4, 1, 'inter', 'sandbox', false)`); // já limpa
      await historico(1);
    });

    test('inventário: só ids e flags, sem valores; não altera nada', async () => {
      const antes = JSON.stringify(await q(`SELECT * FROM ${T} ORDER BY id`));
      const inv = await residuais.inventariar();
      expect(inv.total).toBe(2);
      expect(inv.porProvider).toEqual({ 'inter/sandbox': 1, 'itau/sandbox': 1 });
      expect(inv.linhas.map((l) => l.id)).toEqual([1, 2]);
      expect(inv.linhas[1]).toMatchObject({ client_id: true, client_secret: true, certificado: false, chave_privada: false, token: false });
      expect(JSON.stringify(inv)).not.toMatch(/client-id-|segredo-|:[0-9a-f]{20,}/);
      expect(JSON.stringify(await q(`SELECT * FROM ${T} ORDER BY id`))).toBe(antes);
    });

    test('eliminação recusada sem a frase exata ou sem o alvo confirmado', async () => {
      await expect(residuais.eliminarResiduos({ confirmacao: 'sim', alvoConfirmado: 'h', hostAtual: 'h' })).rejects.toThrow(/Confirmação/);
      await expect(residuais.eliminarResiduos({ confirmacao: residuais.FRASE_CONFIRMACAO, alvoConfirmado: 'outro', hostAtual: 'h' })).rejects.toThrow(/Alvo/);
      expect((await residuais.inventariar()).total).toBe(2);
    });

    test('eliminação confirmada: só as inativas; ativa e histórico intactos; repetir não faz nada', async () => {
      const hist = await fotoHistorico();
      const ativaAntes = await linha(3);
      const r = await residuais.eliminarResiduos({ confirmacao: residuais.FRASE_CONFIRMACAO, alvoConfirmado: 'h', hostAtual: 'h' });
      expect(r).toEqual({ revogadas: [1, 2], ja_revogadas: [], ignoradas_ativas: [], nao_encontradas: [], falhas: [] });
      for (const id of [1, 2]) for (const col of CREDENCIAIS) expect((await linha(id))[col]).toBeNull();
      expect(await linha(3)).toEqual(ativaAntes);
      expect(await fotoHistorico()).toBe(hist);
      expect((await residuais.inventariar()).total).toBe(0);
      expect((await residuais.eliminarResiduos({ confirmacao: residuais.FRASE_CONFIRMACAO, alvoConfirmado: 'h', hostAtual: 'h' })).revogadas).toEqual([]);
    });

    test('integração reconectada entre inventário e eliminação nunca é revogada (somenteInativa)', async () => {
      await sequelize.query(`UPDATE ${T} SET client_id = 'x', client_secret_cifrado = 'y', certificado_cifrado = 'c', chave_privada_cifrada = 'k', ativo = true WHERE id = 1`);
      const r = await revogacao.revogarIntegracao({ id: 1, idCondominio: 1, somenteInativa: true });
      expect(r.efeito).toBe('ignorada_ativa');
      expect((await linha(1))).toMatchObject({ ativo: true, client_id: 'x' });
    });
  });
});
