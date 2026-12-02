'use strict';

// B2.2.1 — regra estrita de credenciais completas (mesma do CHECK), controle
// de GERAÇÃO das credenciais no token (cache, token persistido, persistência e
// objeto antigo), par certificado/chave do Itaú e auditoria da revogação.
// Banco simulado, rede mockada, credenciais fictícias. A mesma matriz roda
// contra o CHECK real em tests/pg/bankingRevogacaoCredenciais.pg.test.js.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const { simularReleitura, RE_PERSISTE_TOKEN } = require('./helpers/bankingReleitura');
const { CASOS, linhaDoCaso, ATIVOS, esperadoCheck } = require('./helpers/matrizCredenciais');
const { sessao, PERFIL } = require('./helpers/tokens');
const credentialCipher = require('../src/integrations/shared/credentialCipher');
const bankingGuard = require('../src/integrations/shared/bankingGuard');

const { on, callsMatching } = fakeDb._fake;
const ENV_ORIGINAL = { ...process.env };
const BASE = '/api/condominio/financeiro/integracao-bancaria';
const PROVIDERS = ['inter', 'itau', 'bradesco'];
const SENHA = 'Senha-Correta-123';
const HASH = bcrypt.hashSync(SENHA, 4);
const SEGREDO_FAKE = 'segredo-cliente-ficticio-XYZ';
const CLIENT_ID_FAKE = 'client-id-ficticio-0001';

let logs;
let decrypt;
let cifrados;
beforeEach(() => {
  process.env = { ...ENV_ORIGINAL, INTEGRATION_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), BANKING_INTEGRATIONS_ENABLED: 'true' };
  delete process.env.TRUSTED_PROXY_IPS;
  cifrados = {
    client_secret_cifrado: credentialCipher.encrypt(SEGREDO_FAKE),
    certificado_cifrado: credentialCipher.encrypt('Y2VydC1maWN0aWNpbw=='),
    chave_privada_cifrada: credentialCipher.encrypt('Y2hhdmUtZmljdGljaWE=')
  };
  global.fetch = jest.fn(async () => { throw new Error('rede não deveria ser chamada'); });
  decrypt = jest.spyOn(credentialCipher, 'decrypt');
  logs = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => { process.env = ENV_ORIGINAL; });

let proximoId = 900;
const linha = (extra = {}) => ({
  id: (proximoId += 1), id_condominio: 1, provider: 'inter', ambiente: 'sandbox', client_id: CLIENT_ID_FAKE, ativo: true,
  status_conexao: 'ativo', credenciais_geracao: '1', ...cifrados, ...extra
});
const resp = (corpo) => ({ ok: true, status: 200, text: async () => JSON.stringify(corpo) });
const tokenOk = (valor = 'token-ficticio-novo') => jest.fn(async () => resp({ access_token: valor, expires_in: 3600 }));
const cliente = (p) => require(`../src/integrations/${p}/${p}AuthClient`);
const textoLogs = () => logs.flatMap((s) => s.mock.calls.flat().map(String)).join('\n');

describe('regra de credenciais completas (mesma matriz do CHECK)', () => {
  test.each(CASOS)('%s', (...caso) => {
    expect(bankingGuard.credenciaisCompletas(linhaDoCaso(caso))).toBe(caso[3]);
  });

  test('espaço não-POSIX (NBSP) conta como conteúdo, como no [:space:] do PostgreSQL', () => {
    expect(bankingGuard.credenciaisCompletas({ provider: 'itau', client_id: String.fromCharCode(160), client_secret_cifrado: 's' })).toBe(true);
  });

  // B2.2.2: réplica do CHECK inteiro (ativo true/false/NULL).
  test.each(CASOS.flatMap((caso) => ATIVOS.map((ativo) => [caso[0], ativo, caso])))('CHECK inteiro: %s, ativo=%p', (_d, ativo, caso) => {
    expect(bankingGuard.linhaAceitaPeloCheck({ ...linhaDoCaso(caso), ativo })).toBe(esperadoCheck(caso, ativo));
  });

  test('ativo não booleano (undefined, "true", 1) nunca é aceito pelo CHECK em JS', () => {
    const l = linhaDoCaso(CASOS[0]);
    for (const ativo of [undefined, 'true', 1]) expect(bankingGuard.linhaAceitaPeloCheck({ ...l, ativo })).toBe(false);
  });

  test('não-objeto ou nulo nunca é completo', () => {
    for (const v of [null, undefined, 'x', 1]) expect(bankingGuard.credenciaisCompletas(v)).toBe(false);
  });
});

describe('geração das credenciais no token (3 provedores)', () => {
  test.each(PROVIDERS)('%s: objeto antigo (geração diferente da relida) → 409 sem decifrar e sem rede', async (p) => {
    const antiga = linha({ provider: p, credenciais_geracao: '1' });
    simularReleitura({ ...antiga, credenciais_geracao: '3' });
    await expect(cliente(p).obterAccessToken(antiga)).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
    expect(decrypt).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test.each(PROVIDERS)('%s: schema sem geração (migration ausente) → 409 fail closed', async (p) => {
    const l = linha({ provider: p });
    delete l.credenciais_geracao;
    simularReleitura({ ...l, credenciais_geracao: null });
    await expect(cliente(p).obterAccessToken(l)).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
    expect(decrypt).not.toHaveBeenCalled();
  });

  test.each(PROVIDERS)('%s: cache de outra geração não é reutilizado', async (p) => {
    const l = linha({ provider: p });
    let cifradoPersistido = null;
    simularReleitura(l);
    on(RE_PERSISTE_TOKEN, (r) => { cifradoPersistido = r.accessTokenCifrado; return [[{ id: r.id }], 1]; });
    global.fetch = tokenOk('token-ficticio-g1');
    expect(await cliente(p).obterAccessToken(l)).toBe('token-ficticio-g1');
    // Mesma versão cifrada no banco, mas a geração mudou (revogação + reconexão em outra instância).
    simularReleitura({ ...l, credenciais_geracao: '3', access_token_cifrado: cifradoPersistido, access_token_geracao: '1',
      access_token_expira_em: new Date(Date.now() + 3600e3) });
    global.fetch = tokenOk('token-ficticio-g3');
    expect(await cliente(p).obterAccessToken({ ...l, credenciais_geracao: '3' })).toBe('token-ficticio-g3');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test.each(PROVIDERS)('%s: token persistido sem geração (código antigo) ou de outra geração é ignorado', async (p) => {
    const l = linha({ provider: p, credenciais_geracao: '4' });
    const cifradoAntigo = credentialCipher.encrypt('token-ficticio-antigo');
    for (const geracaoDoToken of [null, '3']) {
      simularReleitura({ ...l, access_token_cifrado: cifradoAntigo, access_token_geracao: geracaoDoToken,
        access_token_expira_em: new Date(Date.now() + 3600e3) });
      global.fetch = tokenOk('token-ficticio-novo');
      cliente(p).invalidarCache(l.id);
      expect(await cliente(p).obterAccessToken(l)).toBe('token-ficticio-novo');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    }
  });

  test.each(PROVIDERS)('%s: token persistido da MESMA geração é usado sem OAuth', async (p) => {
    const l = linha({ provider: p, credenciais_geracao: '7' });
    simularReleitura({ ...l, access_token_cifrado: credentialCipher.encrypt('token-ficticio-g7'), access_token_geracao: '7',
      access_token_expira_em: new Date(Date.now() + 3600e3) });
    expect(await cliente(p).obterAccessToken(l)).toBe('token-ficticio-g7');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test.each(PROVIDERS)('%s: persistência condicionada à geração lida; outra geração → descartado', async (p) => {
    const l = linha({ provider: p, credenciais_geracao: '5' });
    simularReleitura(l, { persiste: false });
    global.fetch = tokenOk();
    await expect(cliente(p).obterAccessToken(l)).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
    const [persist] = callsMatching(RE_PERSISTE_TOKEN);
    expect(persist.sql).toMatch(/access_token_geracao = :geracao/);
    expect(persist.sql).toMatch(/WHERE id = :id AND ativo = true AND credenciais_geracao = :geracao/);
    expect(persist.replacements.geracao).toBe('5');
  });
});

describe('Itaú: certificado e chave em par', () => {
  const conectar = () => request(app).post(`${BASE}/itau/conectar`).set('Authorization', `Bearer ${sessao({ id: 20, perfil: PERFIL.SINDICO, condominio: 1 })}`)
    .field('senha_atual', SENHA).field('client_id', 'cid-novo').field('client_secret', 'segredo-novo');

  beforeEach(() => { on(/SELECT senha_hash FROM/, () => [{ senha_hash: HASH }]); });

  test.each([
    ['só certificado', (r) => r.attach('certificado', Buffer.from('-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n'), 'cert.pem')],
    ['só chave', (r) => r.attach('chave_privada', Buffer.from('-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n'), 'chave.pem')]
  ])('%s → 422, sem OAuth e sem gravação', async (_n, anexar) => {
    const res = await anexar(conectar());
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ message: 'Envie o certificado e a chave privada juntos, ou nenhum dos dois.' });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(callsMatching(/INSERT INTO "condominio-bh"\.tb_fin_integracao_bancaria|UPDATE "condominio-bh"\.tb_fin_integracao_bancaria/)).toHaveLength(0);
  });
});

describe('auditoria da revogação', () => {
  const desativar = () => request(app).delete(`${BASE}/5`)
    .set('Authorization', `Bearer ${sessao({ id: 20, perfil: PERFIL.SINDICO, condominio: 1 })}`)
    .set('X-Forwarded-For', '203.0.113.9').send({ senha_atual: SENHA });

  beforeEach(() => {
    on(/SELECT senha_hash FROM/, () => [{ senha_hash: HASH }]);
    on(/FROM "condominio-bh"\.tb_fin_integracao_bancaria[\s\S]*FOR UPDATE/, () => [{ id: 5, provider: 'bradesco', ativo: true, possui_credenciais: true }]);
    on(/SET ativo = false,\s+client_id = NULL/, (r) => [[{ id: r.id }], 1]);
  });

  test('evento com campos exatos; nenhum dado sensível; ator gravado na linha', async () => {
    const res = await desativar();
    expect(res.status).toBe(200);
    const [aud] = callsMatching(/INSERT INTO "condominio-bh"\.tb_auditoria_seguranca/);
    expect(aud.replacements).toMatchObject({ ator: 20, condominio: 1, acao: 'integracao_desativada', entidade: 'integracao_bancaria', entidade_id: '5' });
    expect(JSON.parse(aud.replacements.detalhes)).toEqual({ provider: 'bradesco', credenciais_eliminadas: true, efeito: 'revogada' });
    const tudo = JSON.stringify(aud.replacements) + textoLogs();
    for (const p of [SENHA, HASH, SEGREDO_FAKE, CLIENT_ID_FAKE, ...Object.values(cifrados), 'senha_atual', 'token-ficticio']) expect(tudo).not.toContain(p);
    const [upd] = callsMatching(/SET ativo = false,\s+client_id = NULL/);
    expect(upd.replacements.idUsuario).toBe(20);
  });

  test('falha ao gravar a auditoria não desfaz a revogação e não vaza nada', async () => {
    on(/INSERT INTO "condominio-bh"\.tb_auditoria_seguranca/, () => { throw new Error(`falha auditoria ${SEGREDO_FAKE}`); });
    const res = await desativar();
    expect(res.status).toBe(200);
    expect(res.body.codigo).toBe('BANKING_CREDENTIALS_REVOKED');
    expect(callsMatching(/SET ativo = false,\s+client_id = NULL/)).toHaveLength(1);
    expect(textoLogs()).not.toContain(SEGREDO_FAKE);
  });
});
