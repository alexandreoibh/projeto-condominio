'use strict';

// B2.2 — desativação = revogação: elimina as credenciais persistidas numa única
// transação, preserva o histórico, é idempotente, local (sem interruptor) e
// impede reutilização das credenciais antigas. Banco simulado (fakeDb), rede
// mockada, credenciais fictícias. Atomicidade, rollback, locks e migration em
// SQL real: tests/pg/bankingRevogacaoCredenciais.pg.test.js.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const { simularReleitura } = require('./helpers/bankingReleitura');
const { sessao, PERFIL } = require('./helpers/tokens');
const credentialCipher = require('../src/integrations/shared/credentialCipher');
const bankingGuard = require('../src/integrations/shared/bankingGuard');
const registry = require('../src/integrations/bankingProviderRegistry');
const revogacao = require('../src/integrations/shared/revogacaoCredenciais');

const { on, callsMatching } = fakeDb._fake;
const ENV_ORIGINAL = { ...process.env };
const BASE = '/api/condominio/financeiro/integracao-bancaria';
const SENHA = 'Senha-Correta-123';
const HASH = bcrypt.hashSync(SENHA, 4);
const SEGREDO_FAKE = 'segredo-cliente-ficticio-XYZ';
const CLIENT_ID_FAKE = 'client-id-ficticio-0001';
const PROVIDERS = ['inter', 'itau', 'bradesco'];
const RE_SELECT_LOCK = /FROM "condominio-bh"\.tb_fin_integracao_bancaria[\s\S]*FOR UPDATE/;
const RE_REVOGA = /SET ativo = false,\s+client_id = NULL/;
const OK = { message: 'Integração desativada.', codigo: 'BANKING_CREDENTIALS_REVOKED', credenciais_eliminadas: true };

let logs;
let compare;
let decrypt;
let transacoes;
let cifrados;
beforeEach(() => {
  process.env = { ...ENV_ORIGINAL, INTEGRATION_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), BANKING_INTEGRATIONS_ENABLED: 'true' };
  delete process.env.TRUSTED_PROXY_IPS;
  cifrados = {
    client_secret_cifrado: credentialCipher.encrypt(SEGREDO_FAKE),
    certificado_cifrado: credentialCipher.encrypt('Y2VydC1maWN0aWNpbw=='),
    chave_privada_cifrada: credentialCipher.encrypt('Y2hhdmUtZmljdGljaWE='),
    access_token_cifrado: credentialCipher.encrypt('token-ficticio-antigo')
  };
  global.fetch = jest.fn(async () => { throw new Error('rede não deveria ser chamada'); });
  on(/SELECT senha_hash FROM/, () => [{ senha_hash: HASH }]);
  compare = jest.spyOn(bcrypt, 'compare');
  decrypt = jest.spyOn(credentialCipher, 'decrypt');
  transacoes = [];
  const original = fakeDb.transaction;
  jest.spyOn(fakeDb, 'transaction').mockImplementation(async () => {
    const tx = await original();
    transacoes.push(tx);
    return tx;
  });
  logs = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => { process.env = ENV_ORIGINAL; });

const definirFlag = (v) => { if (v === undefined) delete process.env.BANKING_INTEGRATIONS_ENABLED; else process.env.BANKING_INTEGRATIONS_ENABLED = v; };
const sindico = (condominio = 1) => sessao({ id: 20, perfil: PERFIL.SINDICO, condominio });
const desativar = ({ id = 5, senha = SENHA, token = sindico() } = {}) => request(app).delete(`${BASE}/${id}`)
  .set('Authorization', `Bearer ${token}`).send(senha === null ? {} : { senha_atual: senha });
const linhaCompleta = (extra = {}) => ({
  id: 5, id_condominio: 1, provider: 'inter', ambiente: 'sandbox', client_id: CLIENT_ID_FAKE, ativo: true, status_conexao: 'ativo',
  conta_corrente: '12345', agencia: '0001', chave_pix: 'pix@exemplo.test', multa_percentual: '2.00', juros_mora_percentual_mes: '1.00',
  access_token_expira_em: null, ...cifrados, ...extra
});
const textoLogs = () => logs.flatMap((s) => s.mock.calls.flat().map(String)).join('\n');
function semSegredos(...itens) {
  const tudo = [...itens.map((t) => (typeof t === 'string' ? t : JSON.stringify(t))), textoLogs(),
    JSON.stringify(callsMatching(/tb_auditoria_seguranca/).map((c) => c.replacements))].join('\n');
  for (const p of [SEGREDO_FAKE, CLIENT_ID_FAKE, ...Object.values(cifrados), 'token-ficticio', HASH, SENHA]) {
    expect(tudo).not.toContain(p);
  }
}
/** Linha travada pelo SELECT ... FOR UPDATE da revogação. */
function travada({ provider = 'inter', ativo = true, possui = true } = {}) {
  on(RE_SELECT_LOCK, (r) => [{ id: Number(r.id), provider, ativo, possui_credenciais: possui }]);
  on(RE_REVOGA, (r) => [[{ id: r.id }], 1]);
}
const auditorias = () => callsMatching(/INSERT INTO "condominio-bh"\.tb_auditoria_seguranca/);

describe('revogação de cada provedor', () => {
  test.each(PROVIDERS)('%s: desativa e elimina todas as credenciais numa transação; histórico intocado', async (provider) => {
    travada({ provider });
    const res = await desativar();
    expect(res.status).toBe(200);
    expect(res.body).toEqual(OK);

    const [update] = callsMatching(RE_REVOGA);
    for (const coluna of ['client_id', 'client_secret_cifrado', 'certificado_cifrado', 'chave_privada_cifrada',
      'access_token_cifrado', 'access_token_expira_em', 'access_token_geracao', 'ultimo_erro']) {
      expect(update.sql).toMatch(new RegExp(`\\b${coluna} = NULL`));
    }
    expect(update.sql).toMatch(/status_conexao = 'revogada'/);
    expect(update.sql).toMatch(/credenciais_eliminadas_em = NOW\(\)/);
    expect(update.sql).toMatch(/WHERE id = :id AND id_condominio = :idCondominio/);
    // B2.2.1: ator gravado na mesma transação; a geração é imposta pelo trigger (não aparece no SET).
    expect(update.sql).toMatch(/credenciais_eliminadas_por = :idUsuario/);
    expect(update.sql).not.toMatch(/credenciais_geracao/);
    expect(update.replacements).toEqual({ id: 5, idCondominio: 1, idUsuario: 20 });
    // Dados de conciliação e regras preservados na linha.
    expect(update.sql).not.toMatch(/conta_corrente|agencia|chave_pix|multa_percentual|juros_mora|provider =|ambiente =/);

    // Uma transação, com SELECT FOR UPDATE e UPDATE dentro dela, e commit.
    expect(transacoes).toHaveLength(1);
    expect(transacoes[0].finished).toBe('commit');
    const tx = transacoes[0];
    expect(callsMatching(RE_SELECT_LOCK)[0].options.transaction).toBe(tx);
    expect(update.options.transaction).toBe(tx);
    expect(callsMatching(/SET LOCAL lock_timeout = '5000ms'/)[0].options.transaction).toBe(tx);

    // Histórico financeiro: nenhuma escrita fora da linha da integração.
    expect(callsMatching(/tb_fin_cobranca_bancaria|tb_fin_receitas|tb_webhook_bancario_log|DELETE FROM "condominio-bh"\.tb_(fin|webhook|auditoria)|TRUNCATE/)).toHaveLength(0);

    // Auditoria depois do commit, sem valores sensíveis.
    const [aud] = auditorias();
    expect(aud.replacements.acao).toBe('integracao_desativada');
    expect(JSON.parse(aud.replacements.detalhes)).toEqual({ provider, credenciais_eliminadas: true, efeito: 'revogada' });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
    semSegredos(res.body);
  });
});

describe('idempotência', () => {
  test('desativação repetida: 200 com o mesmo corpo, sem UPDATE; auditoria "ja_revogada"', async () => {
    travada({ ativo: false, possui: false });
    for (let i = 0; i < 3; i += 1) {
      const res = await desativar();
      expect(res.status).toBe(200);
      expect(res.body).toEqual(OK);
    }
    expect(callsMatching(RE_REVOGA)).toHaveLength(0);
    expect(transacoes.every((t) => t.finished === 'commit')).toBe(true);
    expect(auditorias().map((a) => JSON.parse(a.replacements.detalhes).efeito)).toEqual(['ja_revogada', 'ja_revogada', 'ja_revogada']);
  });

  test('integração já inativa mas com credenciais residuais (legado): elimina', async () => {
    travada({ ativo: false, possui: true });
    const res = await desativar();
    expect(res.status).toBe(200);
    expect(callsMatching(RE_REVOGA)).toHaveLength(1);
  });
});

describe('senha atual e limite de tentativas (B2.1.2) preservados', () => {
  test('sem senha → 422, sem transação', async () => {
    travada();
    const res = await desativar({ senha: null });
    expect(res.status).toBe(422);
    expect(res.body.error_code).toBe('current_password_required');
    expect(transacoes).toHaveLength(0);
  });

  test('senha incorreta → 422; a 5ª → 429; depois nem a correta revoga', async () => {
    travada();
    for (let i = 0; i < 4; i += 1) expect((await desativar({ senha: 'errada' })).status).toBe(422);
    const quinta = await desativar({ senha: 'errada' });
    expect(quinta.status).toBe(429);
    expect(quinta.body.codigo).toBe('REAUTH_RATE_LIMITED');
    expect((await desativar()).status).toBe(429);
    expect(transacoes).toHaveLength(0);
    expect(callsMatching(RE_REVOGA)).toHaveLength(0);
  });

  test('perfil sem gestão bancária → 403; sem token → 401', async () => {
    travada();
    expect((await desativar({ token: sessao({ id: 10, perfil: PERFIL.MORADOR, condominio: 1 }) })).status).toBe(403);
    expect((await request(app).delete(`${BASE}/5`)).status).toBe(401);
    expect(transacoes).toHaveLength(0);
  });
});

describe('isolamento entre condomínios', () => {
  test('integração de outro condomínio → 404, sem UPDATE e sem auditoria de desativação', async () => {
    on(RE_SELECT_LOCK, (r) => (Number(r.idCondominio) === 1 ? [{ id: 5, provider: 'inter', ativo: true, possui_credenciais: true }] : []));
    on(RE_REVOGA, () => { throw new Error('não deveria atualizar'); });
    const res = await desativar({ token: sindico(2) });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Integração não encontrada.' });
    expect(callsMatching(RE_SELECT_LOCK)[0].replacements).toEqual({ id: 5, idCondominio: 2 });
    expect(callsMatching(RE_REVOGA)).toHaveLength(0);
    expect(transacoes[0].finished).toBe('rollback');
    expect(auditorias()).toHaveLength(0);
  });

  test('id não numérico → 404 sem consultar', async () => {
    const res = await desativar({ id: '5%20OR%201=1' });
    expect(res.status).toBe(404);
    expect(transacoes).toHaveLength(0);
  });
});

describe('interruptor global desligado', () => {
  test.each([undefined, '', 'false', 'TRUE', ' true'])('interruptor=%p: revogação local continua disponível', async (flag) => {
    definirFlag(flag);
    travada();
    const res = await desativar();
    expect(res.status).toBe(200);
    expect(res.body).toEqual(OK);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('falhas na transação → rollback, nada parcial', () => {
  const erroSql = (code, msg = `erro sql ${SEGREDO_FAKE}`) => Object.assign(new Error(msg), { parent: { code } });

  test('linha travada por outra operação (55P03) → 409 BANKING_OPERACAO_EM_ANDAMENTO', async () => {
    on(RE_SELECT_LOCK, () => { throw erroSql('55P03'); });
    const res = await desativar();
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'Há uma operação em andamento nesta integração. Tente novamente em instantes.', codigo: 'BANKING_OPERACAO_EM_ANDAMENTO' });
    expect(transacoes[0].finished).toBe('rollback');
    expect(auditorias()).toHaveLength(0);
    semSegredos(res.body);
  });

  test.each(['23502', '42703'])('schema sem a migration (%s) → 503 BANKING_REVOCATION_UNAVAILABLE, rollback', async (code) => {
    travada();
    on(RE_REVOGA, () => { throw erroSql(code); });
    const res = await desativar();
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ message: 'Não foi possível desativar a integração agora. Tente novamente mais tarde.', codigo: 'BANKING_REVOCATION_UNAVAILABLE' });
    expect(transacoes[0].finished).toBe('rollback');
    expect(auditorias()).toHaveLength(0);
    expect(textoLogs()).toContain(code);
    semSegredos(res.body);
  });

  test('erro inesperado no UPDATE → 500 BANKING_INTERNAL_ERROR, rollback, sem texto do erro', async () => {
    travada();
    on(RE_REVOGA, () => { throw erroSql('XX000'); });
    const res = await desativar();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ message: 'Falha ao desativar integração bancária.', codigo: 'BANKING_INTERNAL_ERROR' });
    expect(transacoes[0].finished).toBe('rollback');
    expect(textoLogs()).not.toMatch(/erro sql/);
    semSegredos(res.body);
  });

  test('UPDATE que não atinge exatamente uma linha → rollback e 500', async () => {
    travada();
    on(RE_REVOGA, () => [[], 0]);
    const res = await desativar();
    expect(res.status).toBe(500);
    expect(transacoes[0].finished).toBe('rollback');
  });
});

describe('caches e tokens locais', () => {
  test.each(PROVIDERS)('%s: revogação invalida o cache L1 desta instância', async (provider) => {
    const modulos = PROVIDERS.map((p) => require(`../src/integrations/${p}/${p}AuthClient`));
    const spies = modulos.map((m) => jest.spyOn(m, 'invalidarCache'));
    travada({ provider });
    expect((await desativar()).status).toBe(200);
    for (const s of spies) expect(s).toHaveBeenCalledWith(5);
  });

  test('cache invalidado também quando a revogação falha (rollback)', async () => {
    const spy = jest.spyOn(require('../src/integrations/inter/interAuthClient'), 'invalidarCache');
    on(RE_SELECT_LOCK, () => { throw Object.assign(new Error('x'), { parent: { code: '55P03' } }); });
    expect((await desativar()).status).toBe(409);
    expect(spy).toHaveBeenCalledWith(5);
  });

  test('token em cache não é mais usado depois da revogação', async () => {
    const { obterAccessToken } = require('../src/integrations/inter/interAuthClient');
    const linha = linhaCompleta({ id: 301, access_token_cifrado: null });
    let persistido = null;
    simularReleitura(linha);
    on(/SET access_token_cifrado = :accessTokenCifrado/, (r) => { persistido = r.accessTokenCifrado; return [[{ id: r.id }], 1]; });
    const resp = (corpo) => ({ ok: true, status: 200, text: async () => JSON.stringify(corpo) });
    global.fetch = jest.fn().mockResolvedValueOnce(resp({ access_token: 'token-ficticio-novo', expires_in: 3600 }));
    expect(await obterAccessToken(linha)).toBe('token-ficticio-novo');
    // Mesma versão do token no banco → servido do cache, sem rede.
    simularReleitura({ ...linha, access_token_cifrado: persistido, access_token_expira_em: new Date(Date.now() + 3600e3) });
    on(/SET access_token_cifrado = :accessTokenCifrado/, (r) => [[{ id: r.id }], 1]);
    expect(await obterAccessToken(linha)).toBe('token-ficticio-novo');
    expect(global.fetch).toHaveBeenCalledTimes(1);

    revogacao.invalidarCachesLocais(301);
    // Banco agora diz: revogada (outra instância, ou esta). Objeto em memória ainda tem os cifrados antigos.
    simularReleitura({ ...linha, ativo: false, client_id: null, client_secret_cifrado: null, certificado_cifrado: null, chave_privada_cifrada: null });
    decrypt.mockClear();
    await expect(obterAccessToken(linha)).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(decrypt).not.toHaveBeenCalled();
  });

  test.each(PROVIDERS)('%s: revogação durante o OAuth → token novo descartado (não persiste, não vai ao cache)', async (provider) => {
    const { obterAccessToken } = require(`../src/integrations/${provider}/${provider}AuthClient`);
    const linha = linhaCompleta({ id: 400 + PROVIDERS.indexOf(provider), provider, access_token_cifrado: null });
    simularReleitura(linha, { persiste: false }); // UPDATE ... AND ativo = true atinge 0 linhas
    const resp = (corpo) => ({ ok: true, status: 200, text: async () => JSON.stringify(corpo) });
    global.fetch = jest.fn(async () => resp({ access_token: 'token-ficticio-corrida', expires_in: 3600 }));
    await expect(obterAccessToken(linha)).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
    const [persist] = callsMatching(/SET access_token_cifrado = :accessTokenCifrado/);
    // B2.2.1: condição por GERAÇÃO (não só ativo = true).
    expect(persist.sql).toMatch(/WHERE id = :id AND ativo = true AND credenciais_geracao = :geracao\s+RETURNING id/);
    expect(persist.replacements.geracao).toBe('1');
    // Sem cache: a próxima chamada volta ao OAuth (de novo descartado).
    await expect(obterAccessToken(linha)).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });
});

describe('credenciais incompletas ou antigas nunca operam', () => {
  const SEM = { client_id: null, client_secret_cifrado: null, certificado_cifrado: null, chave_privada_cifrada: null, access_token_cifrado: null };

  test.each(PROVIDERS)('%s: objeto antigo (credenciais em memória) com a linha revogada no banco → 409 sem decifrar', async (provider) => {
    const { obterAccessToken } = require(`../src/integrations/${provider}/${provider}AuthClient`);
    const antigo = linhaCompleta({ id: 500, provider });
    simularReleitura({ ...antigo, ...SEM, ativo: false });
    await expect(obterAccessToken(antigo)).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
    // Linha "ativa" mas sem credenciais (inconsistência que o CHECK impede no banco).
    simularReleitura({ ...antigo, ...SEM, ativo: true });
    await expect(obterAccessToken(antigo)).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });

  test('regra de completude: Inter/Bradesco exigem certificado e chave; Itaú não', () => {
    const base = { client_id: 'c', client_secret_cifrado: 's', certificado_cifrado: 'c', chave_privada_cifrada: 'k' };
    expect(bankingGuard.credenciaisCompletas({ ...base, provider: 'inter' })).toBe(true);
    expect(bankingGuard.credenciaisCompletas({ ...base, provider: 'bradesco', certificado_cifrado: null })).toBe(false);
    expect(bankingGuard.credenciaisCompletas({ ...base, provider: 'inter', chave_privada_cifrada: '' })).toBe(false);
    expect(bankingGuard.credenciaisCompletas({ provider: 'itau', client_id: 'c', client_secret_cifrado: 's' })).toBe(true);
    expect(bankingGuard.credenciaisCompletas({ provider: 'itau', client_id: null, client_secret_cifrado: 's' })).toBe(false);
    expect(bankingGuard.credenciaisCompletas(null)).toBe(false);
  });

  test.each(PROVIDERS)('%s: barreira do registry recusa linha ativa sem credenciais em todos os métodos', async (provider) => {
    const linha = linhaCompleta({ provider, ...SEM });
    const p = registry.getProvider(provider);
    for (const metodo of ['emitirCobranca', 'consultarCobranca', 'cancelarCobranca', 'consultarCobrancaPdf', 'consultarSaldo', 'consultarExtrato']) {
      if (typeof p[metodo] !== 'function') continue;
      await expect(p[metodo](linha, 'x')).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
    }
    expect(global.fetch).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });

  test.each([
    ['POST testar', () => request(app).post(`${BASE}/5/testar`)],
    ['GET saldo', () => request(app).get(`${BASE}/5/saldo`)],
    ['GET extrato', () => request(app).get(`${BASE}/5/extrato?dataInicio=2026-11-01&dataFim=2026-11-30`)]
  ])('%s com linha ativa sem credenciais → 409 BANKING_INTEGRATION_INACTIVE, sem decifrar', async (_n, chamar) => {
    on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id = :id/, () => [linhaCompleta(SEM)]);
    const res = await chamar().set('Authorization', `Bearer ${sindico()}`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ message: 'Integração bancária inativa.', codigo: 'BANKING_INTEGRATION_INACTIVE' });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });

  test('testar: UPDATE de status só em integração ativa (não sobrescreve "revogada")', async () => {
    on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id = :id/, () => [linhaCompleta()]);
    global.fetch = jest.fn(async () => ({ ok: false, status: 401, text: async () => '{}' }));
    const res = await request(app).post(`${BASE}/5/testar`).set('Authorization', `Bearer ${sindico()}`);
    expect(res.status).toBe(200);
    const [upd] = callsMatching(/SET status_conexao = :status/);
    expect(upd.sql).toMatch(/WHERE id = :id AND ativo = true/);
  });
});

describe('reativação exige credenciais novas', () => {
  const conectarInter = () => request(app).post(`${BASE}/inter/conectar`).set('Authorization', `Bearer ${sindico()}`)
    .field('senha_atual', SENHA).field('multa_percentual', '2.00').field('juros_mora_percentual_mes', '1.00');

  test('sem client_secret ou sem arquivos → 422, nenhuma escrita (não reaproveita nada do banco)', async () => {
    on(/SELECT id FROM "condominio-bh"\.tb_fin_integracao_bancaria/, () => [{ id: 5 }]);
    const semSegredo = await conectarInter().field('client_id', 'novo');
    expect(semSegredo.status).toBe(422);
    const semArquivos = await conectarInter().field('client_id', 'novo').field('client_secret', 'novo-segredo');
    expect(semArquivos.status).toBe(422);
    expect(callsMatching(/UPDATE "condominio-bh"\.tb_fin_integracao_bancaria|INSERT INTO "condominio-bh"\.tb_fin_integracao_bancaria/)).toHaveLength(0);
    expect(decrypt).not.toHaveBeenCalled();
  });

  test('PUT de regras numa integração revogada → 404 (só opera em ativa)', async () => {
    on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id = :id AND id_condominio = :idCondominio AND ativo = true/, () => []);
    const res = await request(app).put(`${BASE}/5`).set('Authorization', `Bearer ${sindico()}`)
      .send({ senha_atual: SENHA, multa_percentual: '2.00', juros_mora_percentual_mes: '1.00' });
    expect(res.status).toBe(404);
    expect(callsMatching(/SET ativo = true/)).toHaveLength(0);
  });

  test('reconexão com credenciais novas grava SOMENTE os valores novos', async () => {
    on(/SELECT id FROM "condominio-bh"\.tb_fin_integracao_bancaria/, () => [{ id: 5 }]);
    on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id = :id/, () => [linhaCompleta()]);
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'token-ficticio-teste', expires_in: 60 }) }));
    const res = await conectarInter().field('client_id', 'client-id-novo').field('client_secret', 'segredo-novo-ficticio')
      .attach('certificado', Buffer.from('-----BEGIN CERTIFICATE-----\nnovo\n-----END CERTIFICATE-----\n'), 'cert.pem')
      .attach('chave_privada', Buffer.from('-----BEGIN PRIVATE KEY-----\nnovo\n-----END PRIVATE KEY-----\n'), 'chave.pem');
    expect(res.status).toBe(200);
    const [upd] = callsMatching(/SET client_id = :clientId/);
    expect(upd.replacements.clientId).toBe('client-id-novo');
    expect(credentialCipher.decrypt(upd.replacements.clientSecretCifrado)).toBe('segredo-novo-ficticio');
    expect(upd.replacements.clientSecretCifrado).not.toBe(cifrados.client_secret_cifrado);
    expect(upd.sql).toMatch(/access_token_cifrado = NULL/);
  });
});
