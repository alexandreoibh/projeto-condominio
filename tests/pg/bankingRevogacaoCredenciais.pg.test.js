'use strict';

// B2.2 / B2.2.1 — revogação de credenciais contra PostgreSQL REAL, local e
// descartável: migration (do zero, idempotência, atualização a partir da B2.2,
// down não destrutivo, SequelizeMeta), CHECK estrito (mesma matriz do guard em
// JS, semântica de NULL), trigger de geração, concorrência real (revogação +
// reconexão durante o OAuth, duas "instâncias", token de código antigo),
// atomicidade/rollback/locks e o procedimento de resíduos por manifesto
// (script e bloco SQL do DBeaver). Credenciais FICTÍCIAS; rede mockada.
// Só roda com TEST_PG_URL. NUNCA aponte para produção: o teste apaga o schema.
//
//   TEST_PG_URL=postgres://postgres@127.0.0.1:55436/postgres npx jest --runInBand tests/pg/bankingRevogacaoCredenciais.pg.test.js

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { CASOS, linhaDoCaso } = require('../helpers/matrizCredenciais');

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
const SQL1 = path.join(__dirname, '../../src/database/sql/20261202000001-b2-2-eliminacao-credenciais.sql');
const SQL2 = path.join(__dirname, '../../src/database/sql/20261202000002-b2-2-credenciais-residuais.sql');
const CREDENCIAIS = ['client_id', 'client_secret_cifrado', 'certificado_cifrado', 'chave_privada_cifrada', 'access_token_cifrado', 'access_token_expira_em', 'access_token_geracao'];
const PROVIDERS = ['inter', 'itau', 'bradesco'];

const ler = (arquivo) => fs.readFileSync(arquivo, 'utf8').replace(/\r\n/g, '\n');
/** Bloco "-- [BLOCO:nome]" ... "-- [FIM:nome]" sem o prefixo "-- ". */
function bloco(arquivo, nome) {
  const texto = ler(arquivo);
  const ini = texto.indexOf(`-- [BLOCO:${nome}]`);
  const fim = texto.indexOf(`-- [FIM:${nome}]`, ini);
  return texto.slice(texto.indexOf('\n', ini) + 1, fim).split('\n').map((l) => l.replace(/^-- ?/, '')).join('\n');
}
/** Todas as ocorrências da regra entre /*REGRA*\/ e /*FIM-REGRA*\/ (sem prefixo de comentário). */
function regras() {
  const texto = ler(SQL1);
  const out = [];
  let i = texto.indexOf('/*REGRA*/');
  while (i >= 0) {
    const fim = texto.indexOf('/*FIM-REGRA*/', i);
    out.push(texto.slice(i + 9, fim).split('\n').map((l) => l.replace(/^-- ?/, '').trim()).join(' ').replace(/\s+/g, ' ').trim());
    i = texto.indexOf('/*REGRA*/', fim);
  }
  return out;
}

descrever('B2.2 / B2.2.1 — credenciais bancárias em PostgreSQL real', () => {
  let sequelize;
  let pool;
  let cipher;
  let revogacao;
  let residuais;
  let migracao;
  const ENV = { ...process.env };
  const q = async (sql, replacements) => sequelize.query(sql, { replacements, type: 'SELECT' });
  const linha = async (id) => (await q(`SELECT * FROM ${T} WHERE id = :id`, { id }))[0];
  const todas = async () => JSON.stringify(await q(`SELECT * FROM ${T} ORDER BY id`));
  const c = (v) => cipher.encrypt(v);

  async function recriarSchema({ comB22 = true } = {}) {
    await sequelize.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
    await sequelize.query(`DROP TABLE IF EXISTS public."SequelizeMeta"`);
    await sequelize.query(`CREATE SCHEMA ${S}`);
    for (const m of MIGRATIONS_BASE) await require(`../../src/database/migrations/${m}`).up({ sequelize });
    await sequelize.query(`CREATE TABLE ${S}.tb_fin_receitas (id INTEGER PRIMARY KEY, id_condominio INTEGER NOT NULL, valor NUMERIC(12,2))`);
    if (comB22) await migracao.up({ sequelize });
  }

  async function inserir({ id, condominio = 1, provider = 'inter', ativo = true, semCert = false, token = true, sufixo = '' }) {
    await sequelize.query(
      `INSERT INTO ${T} (id, id_condominio, provider, ambiente, client_id, client_secret_cifrado, certificado_cifrado, chave_privada_cifrada,
                         access_token_cifrado, access_token_expira_em, conta_corrente, agencia, chave_pix, status_conexao, ativo, multa_percentual)
       VALUES (:id, :condominio, :provider, 'sandbox', :cid, :s, :cert, :key, :tok, :exp, '12345', '0001', 'pix@exemplo.test', 'ativo', :ativo, 2.00)`,
      { replacements: { id, condominio, provider, ativo, cid: `client-id-${id}${sufixo}`, s: c(`segredo-${id}${sufixo}`),
        cert: semCert ? null : c('Y2VydA=='), key: semCert ? null : c('a2V5'),
        tok: token ? c(`token-${id}`) : null, exp: token ? new Date(Date.now() + 3600e3) : null } }
    );
  }

  /** Reconexão como o controller faz (credenciais novas, ativo = true). */
  async function reconectar(id, sufixo = '-novo') {
    await sequelize.query(
      `UPDATE ${T} SET client_id = :cid, client_secret_cifrado = :s, certificado_cifrado = :cert, chave_privada_cifrada = :key,
              status_conexao = 'ativo', ultimo_erro = NULL, access_token_cifrado = NULL, access_token_expira_em = NULL, ativo = true, updated_at = NOW()
        WHERE id = :id`,
      { replacements: { id, cid: `client-id-${id}${sufixo}`, s: c(`segredo-${id}${sufixo}`), cert: c('Y2VydA=='), key: c('a2V5') } }
    );
  }

  async function historico(idIntegracao) {
    await sequelize.query(`INSERT INTO ${S}.tb_fin_receitas (id, id_condominio, valor) VALUES (:r, 1, 100.00) ON CONFLICT DO NOTHING`, { replacements: { r: idIntegracao * 10 } });
    await sequelize.query(
      `INSERT INTO ${S}.tb_fin_cobranca_bancaria (id_condominio, id_receita, id_integracao_bancaria, provider, tipo_cobranca, situacao, id_externo, valor, data_vencimento)
       VALUES (1, :r, :i, 'inter', 'boleto', 'emitida', :e1, 100, '2099-12-10'), (1, :r, :i, 'inter', 'boleto', 'paga', :e2, 100, '2099-11-10')`,
      { replacements: { r: idIntegracao * 10, i: idIntegracao, e1: `ext-${idIntegracao}-a`, e2: `ext-${idIntegracao}-b` } }
    );
  }
  const fotoHistorico = async () => JSON.stringify([
    await q(`SELECT * FROM ${S}.tb_fin_cobranca_bancaria ORDER BY id`),
    await q(`SELECT * FROM ${S}.tb_fin_receitas ORDER BY id`),
    await q(`SELECT * FROM ${S}.tb_webhook_bancario_log ORDER BY id`)
  ]);
  const catalogo = async () => JSON.stringify([
    await q(`SELECT column_name, is_nullable, data_type, column_default FROM information_schema.columns
              WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria' ORDER BY column_name`),
    await q(`SELECT conname, convalidated, pg_get_constraintdef(oid) AS def, obj_description(oid, 'pg_constraint') AS versao
               FROM pg_constraint WHERE conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass ORDER BY conname`),
    await q(`SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger
              WHERE tgrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND NOT tgisinternal ORDER BY tgname`)
  ]);
  const respostaToken = (valor) => ({ ok: true, status: 200, text: async () => JSON.stringify({ access_token: valor, expires_in: 3600 }) });

  beforeAll(async () => {
    if (/neon\.tech|amazonaws|vercel|prod/i.test(URL_PG)) throw new Error('TEST_PG_URL parece remoto/produção. Abortado.');
    const { Sequelize } = jest.requireActual('sequelize');
    sequelize = new Sequelize(URL_PG, { dialect: 'postgres', logging: false, pool: { max: 20 } });
    pool = new Pool({ connectionString: URL_PG, max: 5 });
    require('../helpers/fakeDb')._fake.delegarPara(sequelize);
    process.env.INTEGRATION_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    process.env.BANKING_INTEGRATIONS_ENABLED = 'true'; // só para cifrar os fictícios e exercitar o fluxo de token (rede mockada)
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
      await sequelize.query(`DROP TABLE IF EXISTS public."SequelizeMeta"`);
      await sequelize.close();
    }
  });

  let logs;
  beforeEach(() => { logs = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {})); });
  afterEach(() => { logs.forEach((s) => s.mockRestore()); global.fetch = undefined; });

  // ─── Migration ───────────────────────────────────────────────────────────
  describe('migration', () => {
    test('do zero, com legado inconsistente (NOT VALID), duas vezes: colunas, CHECK versionado e trigger', async () => {
      await recriarSchema({ comB22: false });
      await inserir({ id: 1 });
      await inserir({ id: 2, provider: 'bradesco', semCert: true }); // legado: Bradesco ativo sem certificado
      await migracao.up({ sequelize });
      const depoisDoPrimeiro = await catalogo();
      await migracao.up({ sequelize });
      expect(await catalogo()).toBe(depoisDoPrimeiro); // idempotente: nada muda
      const cols = await q(`SELECT column_name, is_nullable, data_type, column_default FROM information_schema.columns
                             WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria'
                               AND column_name IN ('client_id', 'client_secret_cifrado', 'credenciais_eliminadas_em', 'credenciais_eliminadas_por',
                                                   'credenciais_geracao', 'access_token_geracao') ORDER BY 1`);
      expect(cols.map((x) => [x.column_name, x.is_nullable, x.data_type])).toEqual([
        ['access_token_geracao', 'YES', 'bigint'], ['client_id', 'YES', 'character varying'], ['client_secret_cifrado', 'YES', 'text'],
        ['credenciais_eliminadas_em', 'YES', 'timestamp with time zone'], ['credenciais_eliminadas_por', 'YES', 'integer'],
        ['credenciais_geracao', 'NO', 'bigint']
      ]);
      const [ck] = await q(`SELECT convalidated, obj_description(oid, 'pg_constraint') AS versao FROM pg_constraint WHERE conname = 'ck_fin_integracao_ativa_credenciais'`);
      expect(ck).toEqual({ convalidated: false, versao: 'b2.2.1' });
      expect(await q(`SELECT tgname FROM pg_trigger WHERE tgname = 'trg_fin_integracao_geracao'`)).toHaveLength(1);
      expect((await linha(1))).toMatchObject({ client_id: 'client-id-1', credenciais_geracao: '1' });
      // Pré-checagem (mesma regra) aponta exatamente o legado inconsistente.
      expect((await q(migracao._blocoComentado('violacoes'))).map((r) => r.id)).toEqual([2]);
      // VALIDATE falha enquanto o legado existir — por isso é passo separado.
      await expect(sequelize.query(`ALTER TABLE ${T} VALIDATE CONSTRAINT ck_fin_integracao_ativa_credenciais`)).rejects.toThrow();
    });

    test('atualiza um schema da B2.2 (cd5406a): CHECK antigo substituído, colunas e trigger criados, dados intactos', async () => {
      await recriarSchema({ comB22: false });
      await inserir({ id: 1 });
      // Estado deixado pela versão cd5406a (CHECK permissivo, sem marcador).
      await sequelize.query(`ALTER TABLE ${T} ALTER COLUMN client_id DROP NOT NULL, ALTER COLUMN client_secret_cifrado DROP NOT NULL,
                               ADD COLUMN credenciais_eliminadas_em TIMESTAMPTZ NULL,
                               ADD CONSTRAINT ck_fin_integracao_ativa_credenciais CHECK (ativo = false OR (client_id IS NOT NULL AND client_secret_cifrado IS NOT NULL
                                 AND (provider = 'itau' OR (certificado_cifrado IS NOT NULL AND chave_privada_cifrada IS NOT NULL)))) NOT VALID`);
      await sequelize.query(`UPDATE ${T} SET credenciais_eliminadas_em = '2026-12-01T10:00:00Z' WHERE id = 1`);
      // Com o CHECK antigo, segredo vazio passava:
      await sequelize.query(`UPDATE ${T} SET client_secret_cifrado = '' WHERE id = 1`);
      await sequelize.query(`UPDATE ${T} SET client_secret_cifrado = :s WHERE id = 1`, { replacements: { s: c('segredo-1') } });
      const antes = await linha(1);
      await migracao.up({ sequelize });
      const [ck] = await q(`SELECT obj_description(oid, 'pg_constraint') AS versao, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'ck_fin_integracao_ativa_credenciais'`);
      expect(ck.versao).toBe('b2.2.1');
      expect(ck.def).toMatch(/\[\^\[:space:\]\]/);
      await expect(sequelize.query(`UPDATE ${T} SET client_secret_cifrado = '   ' WHERE id = 1`)).rejects.toThrow(/ck_fin_integracao_ativa_credenciais/);
      const depois = await linha(1);
      for (const col of Object.keys(antes)) expect(depois[col]).toEqual(antes[col]);
      expect(depois.credenciais_geracao).toBe('1');
    });

    test('down NÃO destrói nada: catálogo e dados idênticos; histórico de eliminação preservado', async () => {
      await recriarSchema();
      await inserir({ id: 1 });
      await inserir({ id: 2 });
      await revogacao.revogarIntegracao({ id: 1, idCondominio: 1, idUsuario: 20 });
      const cat = await catalogo();
      const dados = await todas();
      await migracao.down({ sequelize });
      expect(await catalogo()).toBe(cat);
      expect(await todas()).toBe(dados);
      const l1 = await linha(1);
      for (const col of CREDENCIAIS) expect(l1[col]).toBeNull(); // nada é "recuperado"
      expect(l1.credenciais_eliminadas_em).toBeInstanceOf(Date);
      expect(l1.credenciais_eliminadas_por).toBe(20);
    });

    test('código anterior (95e7c7f) convive com o schema novo: desativar, conectar e gravar token', async () => {
      await recriarSchema();
      await inserir({ id: 1 });
      await sequelize.query(`UPDATE ${T} SET ativo = false, updated_at = NOW() WHERE id = :id AND id_condominio = :c`, { replacements: { id: 1, c: 1 } });
      await reconectar(1);
      await sequelize.query(`UPDATE ${T} SET access_token_cifrado = 'tok', access_token_expira_em = NOW() + interval '1 hour', updated_at = NOW() WHERE id = 1`);
      expect(await linha(1)).toMatchObject({ ativo: true, client_id: 'client-id-1-novo', access_token_cifrado: 'tok', credenciais_geracao: '3' });
    });

    test('SQL do DBeaver = migration; regra idêntica no CHECK e na pré-checagem', () => {
      expect(ler(SQL1)).toContain(migracao._montarSqlUp());
      const r = regras();
      expect(r).toHaveLength(2);
      expect(r[0]).toBe(r[1]);
    });

    test('reconciliação do SequelizeMeta: sem a tabela não falha; com a tabela, registra uma única vez', async () => {
      await recriarSchema();
      const sql = migracao._blocoComentado('sequelizemeta');
      await sequelize.query(sql);
      await sequelize.query(`CREATE TABLE public."SequelizeMeta" (name VARCHAR(255) PRIMARY KEY)`);
      await sequelize.query(sql);
      await sequelize.query(sql);
      expect(await q(`SELECT name FROM public."SequelizeMeta"`)).toEqual([{ name: '20261202000001-b2-2-eliminacao-credenciais.js' }]);
    });
  });

  // ─── CHECK estrito ───────────────────────────────────────────────────────
  describe('CHECK ck_fin_integracao_ativa_credenciais', () => {
    let regra;
    const avaliar = async (l) => (await q(
      `SELECT (${regra}) AS ok FROM (SELECT CAST(:ativo AS boolean) AS ativo, CAST(:provider AS varchar) AS provider,
              CAST(:client_id AS varchar) AS client_id, CAST(:client_secret_cifrado AS text) AS client_secret_cifrado,
              CAST(:certificado_cifrado AS text) AS certificado_cifrado, CAST(:chave_privada_cifrada AS text) AS chave_privada_cifrada) t`,
      { ativo: null, provider: null, client_id: null, client_secret_cifrado: null, certificado_cifrado: null, chave_privada_cifrada: null, ...l }
    ))[0].ok;

    beforeAll(async () => {
      await recriarSchema();
      regra = regras()[0];
    });

    test.each(CASOS)('expressão (ativo = true): %s', async (...caso) => {
      expect(await avaliar({ ...linhaDoCaso(caso), ativo: true })).toBe(caso[3]);
    });

    test.each(CASOS.filter((x) => x[1] !== null))('INSERT real (ativo = true): %s', async (...caso) => {
      const l = linhaDoCaso(caso);
      const id = 1000 + CASOS.indexOf(CASOS.find((x) => x[0] === caso[0]));
      const insert = sequelize.query(
        `INSERT INTO ${T} (id, id_condominio, provider, ambiente, client_id, client_secret_cifrado, certificado_cifrado, chave_privada_cifrada, ativo)
         VALUES (:id, 1, :provider, 'sandbox', :client_id, :client_secret_cifrado, :certificado_cifrado, :chave_privada_cifrada, true)`,
        { replacements: { id, ...l } }
      );
      if (caso[3]) await insert; else await expect(insert).rejects.toThrow(/ck_fin_integracao_ativa_credenciais/);
    });

    test('semântica de NULL: nunca resulta em NULL; ativo NULL exige credenciais; ativo false dispensa', async () => {
      const vazia = {};
      const completa = { provider: 'inter', client_id: 'c', client_secret_cifrado: 's', certificado_cifrado: 'x', chave_privada_cifrada: 'k' };
      expect(await avaliar({ ...vazia, ativo: null })).toBe(false);
      expect(await avaliar({ ...completa, ativo: null })).toBe(true);
      expect(await avaliar({ ...vazia, ativo: false })).toBe(true);
      expect(await avaliar({ ...completa, provider: null, certificado_cifrado: null, ativo: true })).toBe(false);
      for (const ativo of [null, true, false]) {
        for (const l of [vazia, completa, { provider: 'itau' }, { client_id: 'c' }]) expect(await avaliar({ ...l, ativo })).not.toBeNull();
      }
    });

    test("status_conexao 'revogada' é aceito por todas as constraints e triggers; nenhum CHECK sobre status_conexao", async () => {
      await inserir({ id: 50 });
      await revogacao.revogarIntegracao({ id: 50, idCondominio: 1 });
      expect((await linha(50)).status_conexao).toBe('revogada');
      const defs = await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass`);
      expect(defs.some((d) => /status_conexao/.test(d.def))).toBe(false);
      const [col] = await q(`SELECT character_maximum_length AS n FROM information_schema.columns WHERE table_schema = 'condominio-bh' AND table_name = 'tb_fin_integracao_bancaria' AND column_name = 'status_conexao'`);
      expect('revogada'.length).toBeLessThanOrEqual(col.n);
    });
  });

  // ─── Trigger de geração ──────────────────────────────────────────────────
  describe('trigger de geração das credenciais', () => {
    beforeEach(async () => {
      await recriarSchema();
      await inserir({ id: 1 });
    });

    test('mudança de credencial ou de ativo: +1 e token zerado; só o token: geração mantida', async () => {
      await sequelize.query(`UPDATE ${T} SET access_token_cifrado = 'x', access_token_expira_em = NOW(), access_token_geracao = 1 WHERE id = 1`);
      expect(await linha(1)).toMatchObject({ credenciais_geracao: '1', access_token_cifrado: 'x', access_token_geracao: '1' });
      await sequelize.query(`UPDATE ${T} SET client_secret_cifrado = :s WHERE id = 1`, { replacements: { s: c('outro') } });
      expect(await linha(1)).toMatchObject({ credenciais_geracao: '2', access_token_cifrado: null, access_token_expira_em: null, access_token_geracao: null });
      await sequelize.query(`UPDATE ${T} SET multa_percentual = 3 WHERE id = 1`);
      expect((await linha(1)).credenciais_geracao).toBe('2');
      await revogacao.revogarIntegracao({ id: 1, idCondominio: 1 });
      expect((await linha(1)).credenciais_geracao).toBe('3');
      await reconectar(1);
      expect((await linha(1)).credenciais_geracao).toBe('4');
    });

    test('valor manual de geração é sempre ignorado (não dá para voltar nem adiantar)', async () => {
      await sequelize.query(`UPDATE ${T} SET credenciais_geracao = 0 WHERE id = 1`);
      expect((await linha(1)).credenciais_geracao).toBe('1');
      await sequelize.query(`UPDATE ${T} SET credenciais_geracao = 99, client_id = 'outro' WHERE id = 1`);
      expect((await linha(1)).credenciais_geracao).toBe('2');
    });
  });

  // ─── Concorrência real ───────────────────────────────────────────────────
  describe('concorrência: token × revogação × reconexão', () => {
    beforeEach(async () => {
      await recriarSchema();
      await inserir({ id: 1, provider: 'inter', token: false });
      await inserir({ id: 2, provider: 'itau', semCert: true, token: false });
      await inserir({ id: 3, provider: 'bradesco', token: false });
    });

    test.each(PROVIDERS.map((p, i) => [p, i + 1]))('%s: revogação + reconexão DURANTE o OAuth → token antigo não é gravado, mesmo com ativo = true', async (p, id) => {
      const { obterAccessToken } = require(`../../src/integrations/${p}/${p}AuthClient`);
      const credencial = await linha(id);
      global.fetch = jest.fn(async () => {
        await revogacao.revogarIntegracao({ id, idCondominio: 1 });
        await reconectar(id);
        return respostaToken('token-ficticio-geracao-antiga');
      });
      await expect(obterAccessToken(credencial)).rejects.toMatchObject({ codigo: 'BANKING_INTEGRATION_INACTIVE' });
      const depois = await linha(id);
      expect(depois).toMatchObject({ ativo: true, client_id: `client-id-${id}-novo`, access_token_cifrado: null, access_token_geracao: null, credenciais_geracao: '3' });

      // Próxima operação (linha nova): OAuth com as credenciais NOVAS, token gravado na geração 3.
      const decrypt = jest.spyOn(cipher, 'decrypt');
      try {
        global.fetch = jest.fn(async () => respostaToken('token-ficticio-geracao-nova'));
        expect(await obterAccessToken(depois)).toBe('token-ficticio-geracao-nova');
        expect(decrypt.mock.results.map((r) => r.value)).toContain(`segredo-${id}-novo`);
        expect(decrypt.mock.results.map((r) => r.value)).not.toContain(`segredo-${id}`);
        expect((await linha(id)).access_token_geracao).toBe('3');
        // E o objeto antigo (geração 1) não serve mais.
        await expect(obterAccessToken(credencial)).rejects.toMatchObject({ codigo: 'BANKING_INTEGRATION_INACTIVE' });
      } finally { decrypt.mockRestore(); }
    });

    test('duas instâncias (caches L1 separados): B revoga e reconecta; A não reutiliza o token em cache', async () => {
      const A = require('../../src/integrations/inter/interAuthClient');
      let B;
      jest.isolateModules(() => {
        require('../helpers/fakeDb')._fake.delegarPara(sequelize);
        B = { revogacao: require('../../src/integrations/shared/revogacaoCredenciais') };
      });
      global.fetch = jest.fn(async () => respostaToken('token-ficticio-A1'));
      expect(await A.obterAccessToken(await linha(1))).toBe('token-ficticio-A1');
      expect(await A.obterAccessToken(await linha(1))).toBe('token-ficticio-A1'); // cache/banco, sem OAuth
      expect(global.fetch).toHaveBeenCalledTimes(1);

      await B.revogacao.revogarIntegracao({ id: 1, idCondominio: 1 }); // outra instância: o cache de A continua em memória
      await reconectar(1);

      global.fetch = jest.fn(async () => respostaToken('token-ficticio-A2'));
      expect(await A.obterAccessToken(await linha(1))).toBe('token-ficticio-A2');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('token gravado por código antigo (sem geração) depois da reconexão é ignorado', async () => {
      const { obterAccessToken } = require('../../src/integrations/inter/interAuthClient');
      await revogacao.revogarIntegracao({ id: 1, idCondominio: 1 });
      await reconectar(1);
      // Instância com o código anterior grava um token qualquer (WHERE id = :id, sem geração).
      await sequelize.query(`UPDATE ${T} SET access_token_cifrado = :t, access_token_expira_em = NOW() + interval '1 hour', updated_at = NOW() WHERE id = 1`,
        { replacements: { t: c('token-ficticio-codigo-antigo') } });
      global.fetch = jest.fn(async () => respostaToken('token-ficticio-correto'));
      expect(await obterAccessToken(await linha(1))).toBe('token-ficticio-correto');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('5 renovações simultâneas com revogação no meio: nenhuma grava token', async () => {
      const { obterAccessToken } = require('../../src/integrations/bradesco/bradescoAuthClient');
      let liberar;
      const barreira = new Promise((r) => { liberar = r; });
      global.fetch = jest.fn(async () => { await barreira; return respostaToken('token-ficticio-paralelo'); });
      const credencial = await linha(3);
      const chamadas = Array.from({ length: 5 }, () => obterAccessToken(credencial).then(() => 'ok', (e) => e.codigo));
      await new Promise((r) => setTimeout(r, 100));
      await revogacao.revogarIntegracao({ id: 3, idCondominio: 1 });
      liberar();
      expect(await Promise.all(chamadas)).toEqual(Array(5).fill('BANKING_INTEGRATION_INACTIVE'));
      expect(await linha(3)).toMatchObject({ ativo: false, access_token_cifrado: null, access_token_geracao: null });
    });
  });

  // ─── Revogação ───────────────────────────────────────────────────────────
  describe('revogação', () => {
    beforeEach(async () => {
      await recriarSchema();
      await inserir({ id: 1, provider: 'inter' });
      await inserir({ id: 2, provider: 'itau', semCert: true });
      await inserir({ id: 3, provider: 'bradesco' });
      await inserir({ id: 4, provider: 'inter', condominio: 2 });
      for (const i of [1, 2, 3]) await historico(i);
    });

    test('cada provedor: credenciais NULL, ator e data gravados, conciliação e histórico intactos', async () => {
      const hist = await fotoHistorico();
      for (const id of [1, 2, 3]) {
        const antes = await linha(id);
        const r = await revogacao.revogarIntegracao({ id, idCondominio: 1, idUsuario: 20 });
        expect(r).toEqual({ encontrada: true, efeito: 'revogada', provider: antes.provider });
        const depois = await linha(id);
        for (const col of CREDENCIAIS) expect(depois[col]).toBeNull();
        expect(depois).toMatchObject({ ativo: false, status_conexao: 'revogada', ultimo_erro: null, credenciais_eliminadas_por: 20, credenciais_geracao: '2' });
        expect(depois.credenciais_eliminadas_em).toBeInstanceOf(Date);
        for (const col of ['id', 'id_condominio', 'provider', 'ambiente', 'conta_corrente', 'agencia', 'chave_pix', 'multa_percentual', 'created_at']) {
          expect(depois[col]).toEqual(antes[col]);
        }
      }
      expect(await fotoHistorico()).toBe(hist);
      expect((await linha(4)).client_id).toBe('client-id-4');
    });

    test('idempotente: repetir não altera a linha (nem a geração)', async () => {
      await revogacao.revogarIntegracao({ id: 1, idCondominio: 1 });
      const primeira = await linha(1);
      expect((await revogacao.revogarIntegracao({ id: 1, idCondominio: 1 })).efeito).toBe('ja_revogada');
      expect(await linha(1)).toEqual(primeira);
    });

    test('outro condomínio: não encontrada, nada alterado', async () => {
      const antes = await linha(4);
      expect(await revogacao.revogarIntegracao({ id: 4, idCondominio: 1 })).toEqual({ encontrada: false });
      expect(await linha(4)).toEqual(antes);
    });

    test('reativar com credenciais antigas (ou vazias) é impossível no banco', async () => {
      await revogacao.revogarIntegracao({ id: 1, idCondominio: 1 });
      await expect(sequelize.query(`UPDATE ${T} SET ativo = true WHERE id = 1`)).rejects.toThrow(/ck_fin_integracao_ativa_credenciais/);
      await expect(sequelize.query(`UPDATE ${T} SET ativo = true, client_id = ' ', client_secret_cifrado = '', certificado_cifrado = 'c', chave_privada_cifrada = 'k' WHERE id = 1`))
        .rejects.toThrow(/ck_fin_integracao_ativa_credenciais/);
      expect((await linha(1)).ativo).toBe(false);
    });

    test('falha no meio da transação → rollback total (linha idêntica, geração inclusive)', async () => {
      await sequelize.query(`CREATE FUNCTION ${S}.falhar() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falha simulada'; END $$`);
      await sequelize.query(`CREATE TRIGGER trg_zz_falhar BEFORE UPDATE ON ${T} FOR EACH ROW EXECUTE PROCEDURE ${S}.falhar()`);
      const antes = await linha(1);
      await expect(revogacao.revogarIntegracao({ id: 1, idCondominio: 1 })).rejects.toMatchObject({ status: 500, codigo: 'BANKING_INTERNAL_ERROR' });
      expect(await linha(1)).toEqual(antes);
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
      expect((await linha(3)).credenciais_geracao).toBe('2');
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

  // ─── Resíduos por manifesto (script e SQL do DBeaver) ────────────────────
  describe('credenciais residuais: só os ids e versões do manifesto', () => {
    const OK = (m, extra = {}) => ({ manifesto: m, assinatura: m.assinatura, confirmacao: residuais.FRASE_CONFIRMACAO, alvoConfirmado: 'h', hostAtual: 'h', ...extra });

    beforeEach(async () => {
      await recriarSchema();
      await inserir({ id: 1, ativo: false });                                              // resíduo
      await inserir({ id: 2, ativo: false, provider: 'itau', semCert: true, token: false }); // resíduo
      await inserir({ id: 3, ativo: true });                                               // ativa: nunca tocada
      await sequelize.query(`INSERT INTO ${T} (id, id_condominio, provider, ambiente, ativo) VALUES (4, 1, 'inter', 'sandbox', false)`); // já limpa
      await historico(1);
    });

    test('inventário: manifesto assinado com ids e gerações; sem valores; nada alterado', async () => {
      const antes = await todas();
      const inv = await residuais.inventariar();
      expect(inv.total).toBe(2);
      expect(inv.manifesto.itens).toEqual([{ id: 1, geracao: '1' }, { id: 2, geracao: '1' }]);
      expect(inv.manifesto.assinatura).toBe(residuais.assinar(inv.manifesto.itens));
      expect(JSON.stringify(inv)).not.toMatch(/client-id-|segredo-|:[0-9a-f]{20,}/);
      expect(await todas()).toBe(antes);
    });

    test('manifesto exato: elimina só os itens, numa transação; ativa e histórico intactos', async () => {
      const hist = await fotoHistorico();
      const ativa = await linha(3);
      const { manifesto } = await residuais.inventariar();
      expect(await residuais.eliminarResiduos(OK(manifesto))).toEqual({ eliminadas: [1, 2] });
      for (const id of [1, 2]) {
        const l = await linha(id);
        for (const col of CREDENCIAIS) expect(l[col]).toBeNull();
        expect(l).toMatchObject({ status_conexao: 'revogada', credenciais_geracao: '2', credenciais_eliminadas_por: null });
      }
      expect(await linha(3)).toEqual(ativa);
      expect(await fotoHistorico()).toBe(hist);
      // Repetir o MESMO manifesto: as gerações mudaram → divergência, nada alterado.
      const depois = await todas();
      await expect(residuais.eliminarResiduos(OK(manifesto))).rejects.toMatchObject({ codigo: 'MANIFESTO_DIVERGENTE' });
      expect(await todas()).toBe(depois);
    });

    test.each([
      ['resíduo novo fora do manifesto', async () => { await inserir({ id: 5, ativo: false }); }, 'fora_do_manifesto', [5]],
      ['item reativado (reconectado)', async () => { await reconectar(1); }, 'reativadas', [1]],
      ['geração alterada (credencial regravada)', async () => {
        await sequelize.query(`UPDATE ${T} SET client_secret_cifrado = :s WHERE id = 1`, { replacements: { s: c('outro') } });
      }, 'geracao_alterada', [1]],
      ['item já revogado pela API', async () => { await revogacao.revogarIntegracao({ id: 2, idCondominio: 1 }); }, 'geracao_alterada', [2]]
    ])('divergência — %s → rollback integral', async (_n, mudar, categoria, ids) => {
      const { manifesto } = await residuais.inventariar();
      await mudar();
      const antes = await todas();
      const erro = await residuais.eliminarResiduos(OK(manifesto)).catch((e) => e);
      expect(erro).toMatchObject({ codigo: 'MANIFESTO_DIVERGENTE' });
      expect(erro.detalhes[categoria]).toEqual(ids);
      expect(await todas()).toBe(antes); // nem os itens que conferiam foram alterados
    });

    test('id inexistente no manifesto (assinatura válida) → divergência, nada alterado', async () => {
      const itens = [{ id: 1, geracao: '1' }, { id: 2, geracao: '1' }, { id: 99, geracao: '1' }];
      const manifesto = { versao: residuais.VERSAO_MANIFESTO, itens, assinatura: residuais.assinar(itens) };
      const antes = await todas();
      const erro = await residuais.eliminarResiduos(OK(manifesto)).catch((e) => e);
      expect(erro.detalhes.ausentes).toEqual([99]);
      expect(await todas()).toBe(antes);
    });

    test('manifesto adulterado, assinatura diferente da aprovada, sem confirmação ou alvo errado → recusa sem tocar no banco', async () => {
      const { manifesto } = await residuais.inventariar();
      const antes = await todas();
      const adulterado = { ...manifesto, itens: manifesto.itens.slice(0, 1) };
      await expect(residuais.eliminarResiduos(OK(adulterado, { assinatura: manifesto.assinatura }))).rejects.toMatchObject({ codigo: 'ASSINATURA_DIVERGENTE' });
      await expect(residuais.eliminarResiduos(OK(manifesto, { assinatura: 'f'.repeat(64) }))).rejects.toMatchObject({ codigo: 'ASSINATURA_DIVERGENTE' });
      await expect(residuais.eliminarResiduos(OK(manifesto, { confirmacao: 'sim' }))).rejects.toMatchObject({ codigo: 'SEM_CONFIRMACAO' });
      await expect(residuais.eliminarResiduos(OK(manifesto, { alvoConfirmado: 'outro' }))).rejects.toMatchObject({ codigo: 'ALVO_NAO_CONFIRMADO' });
      await expect(residuais.eliminarResiduos(OK({ ...manifesto, itens: [] }, { assinatura: residuais.assinar([]) }))).rejects.toMatchObject({ codigo: 'MANIFESTO_INVALIDO' });
      expect(await todas()).toBe(antes);
    });

    describe('bloco SQL do DBeaver (mesmos cenários)', () => {
      async function executarBloco(manifestoTexto) {
        const sql = bloco(SQL2, 'eliminacao').replace('/*MANIFESTO*/', manifestoTexto);
        const cli = await pool.connect();
        try {
          await cli.query(sql);
          return null;
        } catch (e) {
          await cli.query('ROLLBACK').catch(() => {});
          return e;
        } finally { cli.release(); }
      }
      const manifestoTexto = async () => (await q(bloco(SQL2, 'manifesto').replace(/^--.*$/gm, '')))[0].manifesto;

      test('placeholder intacto: falha sem alterar nada (proteção contra execução acidental)', async () => {
        const antes = await todas();
        expect(await executarBloco('/*MANIFESTO*/')).not.toBeNull();
        expect(await todas()).toBe(antes);
      });

      test('manifesto exato: elimina só os itens', async () => {
        const m = await manifestoTexto();
        expect(m).toBe('(1,1),(2,1)');
        expect(await executarBloco(m)).toBeNull();
        for (const id of [1, 2]) for (const col of CREDENCIAIS) expect((await linha(id))[col]).toBeNull();
        expect((await linha(3)).client_id).toBe('client-id-3');
      });

      test.each([
        ['resíduo novo fora do manifesto', async () => { await inserir({ id: 5, ativo: false }); }],
        ['item reativado', async () => { await reconectar(1); }],
        ['geração alterada', async () => { await sequelize.query(`UPDATE ${T} SET client_secret_cifrado = 'outro' WHERE id = 1`); }],
        ['id inexistente', null]
      ])('divergência — %s → RAISE e rollback integral', async (_n, mudar) => {
        let m = await manifestoTexto();
        if (mudar) await mudar(); else m = `${m},(99,1)`;
        const antes = await todas();
        const erro = await executarBloco(m);
        expect(String(erro && erro.message)).toMatch(/Manifesto divergente/);
        expect(await todas()).toBe(antes);
      });
    });
  });
});
