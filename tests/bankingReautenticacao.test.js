'use strict';

// B2.1.2 — limite de tentativas da confirmação de senha (senha_atual) nas
// rotas bancárias sensíveis. Banco simulado (fakeDb emula tb_login_tentativa
// com a mesma semântica do SQL real; a atomicidade real entre conexões é
// coberta em tests/pg/reautenticacaoLimite.pg.test.js).

const bcrypt = require('bcryptjs');
const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const { sessao, PERFIL } = require('./helpers/tokens');
const { dimensoesReautenticacao, LIMITES } = require('../src/helpers/reautenticacaoLimite');

const { on, state, callsMatching } = fakeDb._fake;
const ENV_ORIGINAL = { ...process.env };
const BASE = '/api/condominio/financeiro/integracao-bancaria';
const SENHA = 'Senha-Correta-123';
const ERRADA = 'senha-errada-XYZ';
const HASH = bcrypt.hashSync(SENHA, 4);
const INTEGRACAO = { id: 5, id_condominio: 1, provider: 'inter', ambiente: 'sandbox', client_id: 'cliente', ativo: true, status_conexao: 'ativo', client_secret_cifrado: 'x:y:z' };

let compare;
let logs;
beforeEach(() => {
  process.env = { ...ENV_ORIGINAL };
  delete process.env.BANKING_INTEGRATIONS_ENABLED;
  delete process.env.TRUSTED_PROXY_IPS;
  on(/SELECT senha_hash FROM/, () => [{ senha_hash: HASH }]);
  on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id = :id AND id_condominio = :idCondominio AND ativo = true/, () => [INTEGRACAO]);
  on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id = :id`?/, () => [INTEGRACAO]);
  compare = jest.spyOn(bcrypt, 'compare');
  logs = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => { compare.mockRestore(); logs.forEach((s) => s.mockRestore()); });
afterAll(() => { process.env = ENV_ORIGINAL; });

const sindico = (id = 20, condominio = 1) => sessao({ id, perfil: PERFIL.SINDICO, condominio });
const put = (senha, token = sindico()) => request(app).put(`${BASE}/5`).set('Authorization', `Bearer ${token}`)
  .send({ senha_atual: senha, multa_percentual: '2.00', juros_mora_percentual_mes: '1.00' });
const del = (senha, token = sindico()) => request(app).delete(`${BASE}/5`).set('Authorization', `Bearer ${token}`).send({ senha_atual: senha });
const atualizacoes = () => callsMatching(/UPDATE "condominio-bh"\.tb_fin_integracao_bancaria/);
const linhaUsuario = (id = 20) => state.loginTentativa.get(`rsa:u:${id}`);

describe('limite por usuário (5 inválidas → bloqueio de 15 min)', () => {
  test('4 inválidas → 422; a 5ª → 429 com Retry-After; seguintes → 429 sem bcrypt nem controller', async () => {
    for (let i = 0; i < 4; i += 1) {
      const res = await put(ERRADA);
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ message: 'Senha atual incorreta.', error_code: 'current_password_invalid' });
    }
    const quinta = await put(ERRADA);
    expect(quinta.status).toBe(429);
    expect(quinta.headers['retry-after']).toBe('900');
    expect(quinta.body).toEqual({
      message: 'Muitas tentativas de confirmação de senha. Tente novamente em alguns minutos.',
      error_code: 'current_password_rate_limited',
      codigo: 'REAUTH_RATE_LIMITED',
      retry_after: 900
    });
    compare.mockClear();
    const bloqueada = await put(SENHA); // nem a senha correta passa durante o bloqueio
    expect(bloqueada.status).toBe(429);
    expect(compare).not.toHaveBeenCalled();
    expect(atualizacoes()).toHaveLength(0);
  });

  test('vale para todas as rotas com senha_atual (PUT e DELETE somam na mesma contagem)', async () => {
    for (let i = 0; i < 3; i += 1) expect((await put(ERRADA)).status).toBe(422);
    expect((await del(ERRADA)).status).toBe(422);
    expect((await del(ERRADA)).status).toBe(429);
    expect((await put(SENHA)).status).toBe(429);
  });

  test('tentativas simultâneas: só 5 chegam ao bcrypt; as demais recebem 429', async () => {
    const respostas = await Promise.all(Array.from({ length: 12 }, () => put(ERRADA)));
    const status = respostas.map((r) => r.status);
    expect(compare).toHaveBeenCalledTimes(LIMITES.LIMITE_USUARIO);
    expect(status.filter((s) => s === 422)).toHaveLength(4);
    expect(status.filter((s) => s === 429)).toHaveLength(8);
  });

  test('bloqueio não é prolongado por tentativas feitas durante ele e expira sozinho', async () => {
    state.relogio = Date.UTC(2099, 0, 1, 12, 0, 0);
    for (let i = 0; i < 5; i += 1) await put(ERRADA);
    const fim = linhaUsuario().bloqueado_ate;
    state.relogio += 10 * 60 * 1000;
    expect((await put(ERRADA)).status).toBe(429);
    expect((await put(SENHA)).status).toBe(429);
    expect(linhaUsuario().bloqueado_ate).toBe(fim); // nunca renovado
    state.relogio = fim + 1000;
    const depois = await put(SENHA);
    expect(depois.status).toBe(200);
  });

  test('senha correta zera a contagem do usuário', async () => {
    for (let i = 0; i < 4; i += 1) await put(ERRADA);
    expect((await put(SENHA)).status).toBe(200);
    expect(linhaUsuario()).toBeUndefined();
    for (let i = 0; i < 4; i += 1) expect((await put(ERRADA)).status).toBe(422);
  });

  test('isolamento entre usuários; o mesmo usuário fica bloqueado em qualquer condomínio', async () => {
    for (let i = 0; i < 5; i += 1) await put(ERRADA, sindico(20, 1));
    expect((await put(SENHA, sindico(21, 1))).status).toBe(200); // outro síndico: contenção preservada
    expect((await put(SENHA, sindico(20, 2))).status).toBe(429); // mesmo usuário, outro condomínio
  });

  test('senha ausente não conta como tentativa', async () => {
    for (let i = 0; i < 8; i += 1) {
      const res = await put(undefined);
      expect(res.status).toBe(422);
      expect(res.body.error_code).toBe('current_password_required');
    }
    expect(linhaUsuario()).toBeUndefined();
    expect(compare).not.toHaveBeenCalled();
  });
});

describe('fail closed', () => {
  test('mecanismo indisponível → 503 com código; sem bcrypt e sem operação', async () => {
    on(/tb_login_tentativa/, () => { throw Object.assign(new Error('relation "tb_login_tentativa" does not exist SENHA'), { parent: { code: '42P01' } }); });
    for (const r of [await put(SENHA), await del(SENHA)]) {
      expect(r.status).toBe(503);
      expect(r.body).toEqual({
        message: 'Não foi possível confirmar a senha agora. Tente novamente.',
        error_code: 'current_password_check_unavailable',
        codigo: 'REAUTH_UNAVAILABLE'
      });
    }
    expect(compare).not.toHaveBeenCalled();
    expect(atualizacoes()).toHaveLength(0);
    const textoLogs = logs.flatMap((s) => s.mock.calls.flat().map(String)).join('\n');
    expect(textoLogs).toContain('42P01');
    expect(textoLogs).not.toMatch(/does not exist|SENHA/);
  });

  test('nenhuma senha, hash ou credencial nas chaves, nas linhas e nos logs', async () => {
    for (let i = 0; i < 6; i += 1) await put(ERRADA);
    await put(SENHA, sindico(21));
    const persistido = JSON.stringify([...state.loginTentativa.values()]);
    const textoLogs = logs.flatMap((s) => s.mock.calls.flat().map(String)).join('\n');
    for (const p of [SENHA, ERRADA, HASH, 'x:y:z', 'cliente']) {
      expect(persistido).not.toContain(p);
      expect(textoLogs).not.toContain(p);
    }
    for (const chave of state.loginTentativa.keys()) expect(chave).toMatch(/^rsa:(u:\d+|ip:[0-9a-f.:/]+)$/);
  });
});

describe('dimensão complementar por IP confiável', () => {
  const SEGREDO_PROXY = 'p'.repeat(40);
  const req = (ip, headers = {}) => ({ idcliente: 20, ip, headers });

  test('cliente direto: usuário + IP observado (IPv6 agrupado no /64)', () => {
    expect(dimensoesReautenticacao(req('203.0.113.7')).map((d) => d.chave)).toEqual(['rsa:u:20', 'rsa:ip:203.0.113.7']);
    expect(dimensoesReautenticacao(req('2001:db8:1:2:3:4:5:6'))[1].chave).toBe('rsa:ip:2001:db8:1:2::/64');
  });

  test('proxy confiável SEM chave (proxy bancário do PHP): só a dimensão do usuário', () => {
    process.env.TRUSTED_PROXY_IPS = '198.51.100.10';
    process.env.PROXY_SHARED_SECRET = SEGREDO_PROXY;
    expect(dimensoesReautenticacao(req('198.51.100.10', { 'x-client-ip': '203.0.113.9' })).map((d) => d.chave)).toEqual(['rsa:u:20']);
  });

  test('proxy autenticado: usa o X-Client-IP informado', () => {
    process.env.TRUSTED_PROXY_IPS = '198.51.100.10';
    process.env.PROXY_SHARED_SECRET = SEGREDO_PROXY;
    const dims = dimensoesReautenticacao(req('198.51.100.10', { 'x-proxy-key': SEGREDO_PROXY, 'x-client-ip': '203.0.113.9' }));
    expect(dims.map((d) => d.chave)).toEqual(['rsa:u:20', 'rsa:ip:203.0.113.9']);
    expect(dims[1].limite).toBe(LIMITES.LIMITE_IP);
  });

  test('IP bloqueado barra usuários diferentes vindos dele', async () => {
    fakeDb._fake.bloquearLogin((chave) => chave.startsWith('rsa:ip:'));
    const res = await put(SENHA, sindico(30));
    expect(res.status).toBe(429);
    expect(compare).not.toHaveBeenCalled();
  });

  test('sem usuário no token → 503 (fail closed)', () => {
    expect(dimensoesReautenticacao({ ip: '203.0.113.7', headers: {} })).toBeNull();
  });
});
