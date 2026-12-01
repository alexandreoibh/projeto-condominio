'use strict';

// B2.1 — contenção bancária contra PostgreSQL REAL (local, descartável),
// com as migrations reais das tabelas bancárias e credenciais FICTÍCIAS:
//   - reconciliação só considera integrações ativas (SQL real);
//   - interruptor desligado: reconciliação sem nenhuma consulta;
//   - obterAccessToken relê a linha e recusa integração desativada durante a operação.
// Rede mockada (fetch): nenhum banco real é chamado. NUNCA aponte para produção.
//
//   TEST_PG_URL=postgres://postgres@127.0.0.1:55436/postgres npx jest --runInBand tests/pg/bankingContencao.pg.test.js

const crypto = require('crypto');

const URL_PG = process.env.TEST_PG_URL;
const descrever = URL_PG ? describe : describe.skip;
const S = '"condominio-bh"';

descrever('contenção bancária em PostgreSQL real', () => {
  let sequelize;
  let credentialCipher;
  let bankingGuard;
  let reconciliar;
  const ENV = { ...process.env };
  const q = (sql, replacements) => sequelize.query(sql, { replacements, type: 'SELECT' });

  beforeAll(async () => {
    if (/neon\.tech|amazonaws|vercel|prod/i.test(URL_PG)) throw new Error('TEST_PG_URL parece remoto/produção. Abortado.');
    const { Sequelize } = jest.requireActual('sequelize');
    sequelize = new Sequelize(URL_PG, { dialect: 'postgres', logging: false });
    await sequelize.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
    await sequelize.query(`CREATE SCHEMA ${S}`);
    for (const m of ['20260914000001-create-tb-fin-integracao-bancaria', '20260914000003-create-tb-fin-cobranca-bancaria',
      '20260915000002-alter-tb-fin-cobranca-bancaria-id-integracao-nullable', '20260929000001-alter-tb-fin-cobranca-bancaria-add-pagador',
      '20260929000002-alter-tb-fin-integracao-bancaria-add-multa-juros']) {
      await require(`../../src/database/migrations/${m}`).up({ sequelize });
    }
    require('../helpers/fakeDb')._fake.delegarPara(sequelize);
    credentialCipher = require('../../src/integrations/shared/credentialCipher');
    bankingGuard = require('../../src/integrations/shared/bankingGuard');
    reconciliar = require('../../src/task/reconciliarCobrancasBancarias').reconciliarCobrancasBancarias;

    process.env.INTEGRATION_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    process.env.BANKING_INTEGRATIONS_ENABLED = 'true';
    const c = (v) => credentialCipher.encrypt(v);
    await sequelize.query(
      `INSERT INTO ${S}.tb_fin_integracao_bancaria (id, id_condominio, provider, ambiente, client_id, client_secret_cifrado, certificado_cifrado, chave_privada_cifrada, ativo)
       VALUES (1, 1, 'inter', 'sandbox', 'cliente-ativo', :s1, :c1, :k1, true),
              (2, 1, 'inter', 'sandbox', 'cliente-inativo', :s2, :c2, :k2, false)`,
      { replacements: { s1: c('segredo-1'), c1: c('Y2VydA=='), k1: c('a2V5'), s2: c('segredo-2'), c2: c('Y2VydA=='), k2: c('a2V5') } }
    );
    await sequelize.query(
      `INSERT INTO ${S}.tb_fin_cobranca_bancaria (id_condominio, id_receita, id_integracao_bancaria, provider, tipo_cobranca, situacao, id_externo, valor, data_vencimento, created_at)
       VALUES (1, 10, 1, 'inter', 'boleto', 'emitida', 'ext-ativa', 100, '2099-12-10', now() - interval '2 hours'),
              (1, 11, 2, 'inter', 'boleto', 'emitida', 'ext-inativa', 100, '2099-12-10', now() - interval '2 hours')`
    );
    delete process.env.BANKING_INTEGRATIONS_ENABLED;
  });

  afterAll(async () => {
    process.env = ENV;
    require('../helpers/fakeDb')._fake.delegarPara(null);
    if (sequelize) {
      await sequelize.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
      await sequelize.close();
    }
  });

  beforeEach(() => {
    const resposta = (corpo) => ({ ok: true, status: 200, text: async () => JSON.stringify(corpo) });
    global.fetch = jest.fn(async (url) => (String(url).includes('/oauth/')
      ? resposta({ access_token: 'token-ficticio', expires_in: 3600 })
      : resposta({ cobranca: { situacao: 'A_RECEBER' } })));
  });

  test('interruptor desligado: reconciliação bloqueada, sem rede', async () => {
    delete process.env.BANKING_INTEGRATIONS_ENABLED;
    expect(await reconciliar()).toMatchObject({ bloqueado: true, codigo: 'BANKING_DISABLED', verificadas: 0 });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('interruptor ligado: só a cobrança da integração ATIVA é reconsultada (SQL real)', async () => {
    process.env.BANKING_INTEGRATIONS_ENABLED = 'true';
    const decrypt = jest.spyOn(credentialCipher, 'decrypt');
    try {
      const r = await reconciliar();
      expect(r.verificadas).toBe(1);
      const urls = global.fetch.mock.calls.map((c) => String(c[0]));
      expect(urls.some((u) => u.includes('ext-ativa'))).toBe(true);
      expect(urls.some((u) => u.includes('ext-inativa'))).toBe(false);
      const [inativa] = await q(`SELECT client_secret_cifrado FROM ${S}.tb_fin_integracao_bancaria WHERE id = 2`);
      expect(decrypt.mock.calls.some(([v]) => v === inativa.client_secret_cifrado)).toBe(false);
    } finally {
      decrypt.mockRestore();
      delete process.env.BANKING_INTEGRATIONS_ENABLED;
    }
  });

  test('desativada DURANTE a operação: obterAccessToken relê a linha e recusa, sem OAuth', async () => {
    process.env.BANKING_INTEGRATIONS_ENABLED = 'true';
    try {
      const [linha] = await q(`SELECT * FROM ${S}.tb_fin_integracao_bancaria WHERE id = 1`);
      linha.id = 1;
      await sequelize.query(`UPDATE ${S}.tb_fin_integracao_bancaria SET ativo = false, access_token_cifrado = NULL WHERE id = 1`);
      const { obterAccessToken } = require('../../src/integrations/inter/interAuthClient');
      await expect(obterAccessToken({ ...linha, id: 1 })).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
      expect(global.fetch.mock.calls.filter((c) => String(c[0]).includes('/oauth/'))).toHaveLength(0);
    } finally {
      await sequelize.query(`UPDATE ${S}.tb_fin_integracao_bancaria SET ativo = true WHERE id = 1`);
      delete process.env.BANKING_INTEGRATIONS_ENABLED;
    }
  });

  // ── B2.1.1 ────────────────────────────────────────────────────────────────
  const criarRes = () => ({ statusCode: null, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; },
    setHeader() {}, send(b) { this.body = b; return this; } });
  const reqSindico = (idReceita) => ({ id_condominio: 1, IdPerfil: 3, idcliente: 20, params: { id: String(idReceita) }, body: { motivo: 'x' } });

  test('B2.1.1: PDF e cancelamento com integração INATIVA (SQL real) → 409, sem decifrar e sem alterar a cobrança', async () => {
    process.env.BANKING_INTEGRATIONS_ENABLED = 'true';
    const FinanceiroController = require('../../src/controllers/financeiroController');
    const controller = new FinanceiroController();
    const decrypt = jest.spyOn(credentialCipher, 'decrypt');
    try {
      for (const metodo of ['consultarBoletoBancarioPdf', 'cancelarBoletoBancario']) {
        const res = criarRes();
        await controller[metodo](reqSindico(11), res); // receita 11 → cobrança da integração 2 (inativa)
        expect([metodo, res.statusCode, res.body]).toEqual([metodo, 409, { message: 'Integração bancária inativa.', codigo: 'BANKING_INTEGRATION_INACTIVE' }]);
      }
      expect(decrypt).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
      const [cb] = await q(`SELECT situacao FROM ${S}.tb_fin_cobranca_bancaria WHERE id_externo = 'ext-inativa'`);
      expect(cb.situacao).toBe('emitida');
    } finally {
      decrypt.mockRestore();
      delete process.env.BANKING_INTEGRATIONS_ENABLED;
    }
  });

  test('B2.1.1: rotação/reconexão (token zerado no banco) invalida o cache do token da instância', async () => {
    process.env.BANKING_INTEGRATIONS_ENABLED = 'true';
    try {
      const { obterAccessToken } = require('../../src/integrations/inter/interAuthClient');
      const [linha] = await q(`SELECT * FROM ${S}.tb_fin_integracao_bancaria WHERE id = 1`);
      const oauth = () => global.fetch.mock.calls.filter((c) => String(c[0]).includes('/oauth/')).length;
      await obterAccessToken(linha);
      const depoisPrimeiro = oauth();
      await obterAccessToken(linha);
      expect(oauth()).toBe(depoisPrimeiro); // mesma versão do token → cache usado
      await sequelize.query(`UPDATE ${S}.tb_fin_integracao_bancaria SET access_token_cifrado = NULL, access_token_expira_em = NULL WHERE id = 1`);
      await obterAccessToken(linha);
      expect(oauth()).toBe(depoisPrimeiro + 1); // reconexão → novo OAuth, cache antigo descartado
    } finally {
      delete process.env.BANKING_INTEGRATIONS_ENABLED;
    }
  });
});
