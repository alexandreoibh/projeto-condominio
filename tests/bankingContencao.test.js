'use strict';

// B2.1 — contenção das integrações bancárias nas ROTAS e fluxos (app real,
// registry/clients reais). Sem rede (fetch mockado), credenciais fictícias,
// banco simulado. Verifica 503 BANKING_DISABLED, 409 para integração inativa,
// zero chamadas bancárias, zero decifragem, preservação do que é local e
// ausência de segredos em respostas e logs.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const { sessao, PERFIL } = require('./helpers/tokens');
const credentialCipher = require('../src/integrations/shared/credentialCipher');
const FinanceiroController = require('../src/controllers/financeiroController');
const { reconciliarCobrancasBancarias } = require('../src/task/reconciliarCobrancasBancarias');

const { on, callsMatching } = fakeDb._fake;
const ENV_ORIGINAL = { ...process.env };
const BASE = '/api/condominio/financeiro/integracao-bancaria';
const SEGREDO_FAKE = 'segredo-cliente-ficticio-XYZ';
const SENHA = 'Senha-Correta-123';
const HASH = bcrypt.hashSync(SENHA, 4);
const CHAVE_FILA = 'chave-fila-ficticia-0123456789abcdef';
const SEGREDO_WEBHOOK = 'segredo-webhook-ficticio-0123456789abcdef';
const DESLIGADO = [undefined, '', 'false', 'TRUE', '1', 'invalido'];

let decrypt;
let encrypt;
let logs;
let cifrados;
beforeEach(() => {
  process.env = {
    ...ENV_ORIGINAL,
    INTEGRATION_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    CRON_QUEUE_KEY: CHAVE_FILA,
    WEBHOOK_BANCARIO_HABILITADO: 'true',
    WEBHOOK_BANCARIO_PROVIDERS: 'inter',
    WEBHOOK_BANCARIO_SECRET: SEGREDO_WEBHOOK
  };
  // Cifrados fictícios (flag ligada só para cifrar).
  process.env.BANKING_INTEGRATIONS_ENABLED = 'true';
  cifrados = {
    client_secret_cifrado: credentialCipher.encrypt(SEGREDO_FAKE),
    certificado_cifrado: credentialCipher.encrypt('Y2VydC1maWN0aWNpbw=='),
    chave_privada_cifrada: credentialCipher.encrypt('Y2hhdmUtZmljdGljaWE='),
    access_token_cifrado: credentialCipher.encrypt('token-ficticio')
  };
  delete process.env.BANKING_INTEGRATIONS_ENABLED;
  global.fetch = jest.fn(async () => { throw new Error('rede não deveria ser chamada'); });
  decrypt = jest.spyOn(credentialCipher, 'decrypt');
  encrypt = jest.spyOn(credentialCipher, 'encrypt');
  logs = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => {
  decrypt.mockRestore();
  encrypt.mockRestore();
  logs.forEach((s) => s.mockRestore());
});
afterAll(() => { process.env = ENV_ORIGINAL; });

const definirFlag = (v) => { if (v === undefined) delete process.env.BANKING_INTEGRATIONS_ENABLED; else process.env.BANKING_INTEGRATIONS_ENABLED = v; };
const auth = (req, token) => req.set('Authorization', `Bearer ${token}`);
const sindico = () => sessao({ id: 20, perfil: PERFIL.SINDICO, condominio: 1 });
const linhaIntegracao = (extra = {}) => ({
  id: 5, id_condominio: 1, provider: 'inter', ambiente: 'sandbox', client_id: 'cliente-ficticio', ativo: true, status_conexao: 'ativo',
  conta_corrente: null, agencia: null, chave_pix: null, ultimo_erro: null, multa_percentual: '2.00', juros_mora_percentual_mes: '1.00',
  access_token_expira_em: null, ...cifrados, ...extra
});
// Nenhum segredo nem cifrado em respostas e logs.
function semSegredos(...textos) {
  const tudo = [...textos.map((t) => (typeof t === 'string' ? t : JSON.stringify(t))), ...logs.flatMap((s) => s.mock.calls.flat().map(String))].join('\n');
  for (const proibido of [SEGREDO_FAKE, ...Object.values(cifrados), 'INTEGRATION_ENCRYPTION_KEY', 'BANKING_INTEGRATIONS_ENABLED']) {
    expect(tudo).not.toContain(proibido);
  }
}
const semComunicacaoBancaria = () => {
  expect(global.fetch).not.toHaveBeenCalled();
  expect(decrypt).not.toHaveBeenCalled();
};
const BLOQUEADO = { message: 'Integração bancária temporariamente indisponível.', codigo: 'BANKING_DISABLED' };

// ─── Rotas bancárias com o interruptor desligado ────────────────────────────
const ROTAS = [
  ['POST conectar Inter', () => auth(request(app).post(`${BASE}/inter/conectar`), sindico())
    .field('client_id', 'c').field('client_secret', SEGREDO_FAKE).field('senha_atual', SENHA)
    .attach('certificado', Buffer.from('-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n'), 'cert.pem')
    .attach('chave_privada', Buffer.from('-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n'), 'chave.pem')],
  ['POST conectar Itaú', () => auth(request(app).post(`${BASE}/itau/conectar`), sindico()).field('client_id', 'c').field('client_secret', SEGREDO_FAKE)],
  ['POST conectar Bradesco', () => auth(request(app).post(`${BASE}/bradesco/conectar`), sindico()).field('client_id', 'c').field('client_secret', SEGREDO_FAKE)],
  ['POST testar', () => auth(request(app).post(`${BASE}/5/testar`), sindico())],
  ['GET saldo', () => auth(request(app).get(`${BASE}/5/saldo`), sindico())],
  ['GET extrato', () => auth(request(app).get(`${BASE}/5/extrato?dataInicio=2026-11-01&dataFim=2026-11-30`), sindico())],
  ['POST emitir boleto', () => auth(request(app).post('/api/condominio/financeiro/receitas/3/boleto-bancario'), sindico())],
  ['GET PDF do boleto', () => auth(request(app).get('/api/condominio/financeiro/receitas/3/boleto-bancario/pdf'), sindico())],
  ['DELETE cancelar boleto', () => auth(request(app).delete('/api/condominio/financeiro/receitas/3/boleto-bancario'), sindico()).send({ motivo: 'x' })],
  ['POST reconciliação manual', () => request(app).post('/api/webhook/bancario/reconciliar').set('X-Cron-Queue-Key', CHAVE_FILA)],
  ['POST webhook Inter', () => request(app).post('/api/webhook/bancario/inter').set('X-Webhook-Secret', SEGREDO_WEBHOOK)
    .send([{ codigoSolicitacao: 'abc', situacao: 'PAGO' }])]
];

describe('interruptor desligado: todas as rotas de comunicação bancária → 503 BANKING_DISABLED', () => {
  test.each(ROTAS)('%s', async (_nome, chamar) => {
    on(/FROM "condominio-bh"\.tb_fin_integracao_bancaria/, () => [linhaIntegracao()]);
    on(/SELECT senha_hash FROM/, () => [{ senha_hash: HASH }]);
    for (const valor of DESLIGADO) {
      definirFlag(valor);
      const res = await chamar();
      expect([valor, res.status, res.body]).toEqual([valor, 503, BLOQUEADO]);
      semSegredos(res.body);
    }
    semComunicacaoBancaria();
    expect(encrypt).not.toHaveBeenCalled();
    // Nenhuma leitura de credenciais, nem gravação de log de webhook, nem senha conferida.
    expect(callsMatching(/tb_fin_integracao_bancaria|tb_webhook_bancario_log|SELECT senha_hash/)).toHaveLength(0);
  });

  test('autorização continua antes do interruptor: sem token → 401; morador → 403', async () => {
    expect((await request(app).get(`${BASE}/5/saldo`)).status).toBe(401);
    const morador = sessao({ id: 10, perfil: PERFIL.MORADOR, condominio: 1 });
    expect((await auth(request(app).get(`${BASE}/5/saldo`), morador)).status).toBe(403);
    expect((await auth(request(app).post(`${BASE}/inter/conectar`), morador)).status).toBe(403);
    expect((await auth(request(app).post('/api/condominio/financeiro/receitas/3/boleto-bancario'), morador)).status).toBe(403);
    expect((await request(app).post('/api/webhook/bancario/reconciliar')).status).toBe(401);
    semComunicacaoBancaria();
  });

  test('webhook desabilitado continua 404 (antes do interruptor)', async () => {
    delete process.env.WEBHOOK_BANCARIO_HABILITADO;
    const res = await request(app).post('/api/webhook/bancario/inter').set('X-Webhook-Secret', SEGREDO_WEBHOOK).send([{ codigoSolicitacao: 'abc', situacao: 'PAGO' }]);
    expect(res.status).toBe(404);
  });
});

// ─── Integração inativa com o interruptor ligado ───────────────────────────
describe('interruptor ligado + integração inativa: nunca usada', () => {
  beforeEach(() => definirFlag('true'));

  test('saldo/extrato/testar → 404 (consulta exige ativo = true)', async () => {
    for (const r of ROTAS.filter(([n]) => /saldo|extrato|testar/.test(n))) {
      expect((await r[1]()).status).toBe(404);
    }
    semComunicacaoBancaria();
  });

  test('PDF e cancelamento com integração ativo=false → 409 BANKING_INTEGRATION_INACTIVE, sem decifrar', async () => {
    on(/SELECT cb\.id_externo, ib\.\*/, () => [{ ...linhaIntegracao({ ativo: false }), id_externo: 'abc' }]);
    // B2.1.2: o cancelamento confere a receita no condomínio e seleciona só a cobrança "emitida".
    on(/SELECT id FROM "condominio-bh"\.tb_fin_receitas WHERE id = :idReceita AND id_condominio = :idCondominio/, () => [{ id: 3 }]);
    on(/SELECT cb\.id AS id_cobranca, cb\.situacao/, () => [{ ...linhaIntegracao({ ativo: false }), ib_id: 5, id_cobranca: 9, situacao: 'emitida', id_externo: 'abc', cb_provider: 'inter' }]);
    for (const r of ROTAS.filter(([n]) => /PDF|cancelar/.test(n))) {
      const res = await r[1]();
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'Integração bancária inativa.', codigo: 'BANKING_INTEGRATION_INACTIVE' });
      semSegredos(res.body);
    }
    semComunicacaoBancaria();
    expect(callsMatching(/UPDATE "condominio-bh"\.tb_fin_cobranca_bancaria/)).toHaveLength(0);
  });

  test('reconciliação: a consulta exige integração ativa', async () => {
    await reconciliarCobrancasBancarias();
    const sql = callsMatching(/FROM "condominio-bh"\.tb_fin_cobranca_bancaria cb/)[0].sql;
    expect(sql).toMatch(/ON ib\.id = cb\.id_integracao_bancaria AND ib\.ativo = true/);
  });
});

// ─── Reconciliação agendada e emissão automática ───────────────────────────
describe('caminhos sem HTTP', () => {
  test.each(DESLIGADO.map((v) => [JSON.stringify(v), v]))('reconciliação (node-cron/manual) com %s → bloqueada sem nenhuma consulta', async (_n, valor) => {
    definirFlag(valor);
    expect(await reconciliarCobrancasBancarias()).toEqual({ verificadas: 0, atualizadas: 0, erros: 0, bloqueado: true, codigo: 'BANKING_DISABLED' });
    expect(fakeDb._fake.state.calls).toHaveLength(0);
    semComunicacaoBancaria();
  });

  test('emissão automática (criar receita/rotina) com o interruptor desligado: falha LOCAL registrada, sem credenciais nem banco', async () => {
    on(/FROM "condominio-bh"\.tb_fin_receitas r/, () => [{
      id: 3, id_condominio: 1, valor: '100.00', valor_fundo_reserva: '0', data_vencimento: '2099-12-10', situacao: 'em_aberto',
      id_usuario: 10, id_unidade: null, morador_nome: 'Maria', morador_sobrenome: 'Souza', morador_cpf: '00000000000',
      condominio_cep: '30000000', condominio_logradouro: 'Rua A', condominio_numero: '1', condominio_bairro: 'B', condominio_cidade: 'BH', condominio_uf: 'MG'
    }]);
    // B2.1.1: a situação é lida só pela coluna ativo (integração ativa → bloqueada).
    on(/SELECT ativo FROM "condominio-bh"\.tb_fin_integracao_bancaria/, () => [{ ativo: true }]);
    const r = await new FinanceiroController()._emitirBoletoBancarioParaReceita({ idCondominio: 1, idReceita: 3, idUsuarioSolicitante: 20 });
    expect(r).toEqual({ ok: false, status: 503, message: 'Integração bancária temporariamente indisponível.', codigo: 'BANKING_DISABLED' });
    const falha = callsMatching(/INSERT INTO "condominio-bh"\.tb_fin_cobranca_bancaria/);
    expect(falha).toHaveLength(1);
    expect(falha[0].sql).toMatch(/'erro'/);
    // Credenciais nunca lidas (sem SELECT * na tabela de integração).
    expect(callsMatching(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria/)).toHaveLength(0);
    semComunicacaoBancaria();
  });
});

// ─── O que é local continua disponível ─────────────────────────────────────
describe('interruptor desligado: operações locais preservadas, sem comunicação bancária', () => {
  test('listagem sanitizada (sem segredos nem cifrados)', async () => {
    on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id_condominio/, () => [linhaIntegracao()]);
    const res = await auth(request(app).get(BASE), sindico());
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ id: 5, provider: 'inter', ativo: true });
    expect(Object.keys(res.body.data[0]).some((k) => /cifrad/.test(k))).toBe(false);
    semSegredos(res.body);
    semComunicacaoBancaria();
  });

  test('desativação administrativa local (DELETE) funciona', async () => {
    on(/SELECT senha_hash FROM/, () => [{ senha_hash: HASH }]);
    on(/FOR UPDATE/, () => [{ id: 5, provider: 'inter', ativo: true, possui_credenciais: true }]);
    on(/SET ativo = false,\s+client_id = NULL/, () => [[{ id: 5 }], 1]);
    const res = await auth(request(app).delete(`${BASE}/5`), sindico()).send({ senha_atual: SENHA });
    expect(res.status).toBe(200);
    // B2.2: desativação + eliminação das credenciais, no escopo do condomínio.
    expect(callsMatching(/SET ativo = false,\s+client_id = NULL[\s\S]*WHERE id = :id AND id_condominio = :idCondominio/)).toHaveLength(1);
    semComunicacaoBancaria();
  });

  test('consulta LOCAL do boleto (histórico) funciona', async () => {
    on(/FROM "condominio-bh"\.tb_fin_cobranca_bancaria\s+WHERE id_receita/, () => [{ id: 9, id_receita: 3, provider: 'inter', situacao: 'paga', valor: '100.00' }]);
    const res = await auth(request(app).get('/api/condominio/financeiro/receitas/3/boleto-bancario'), sindico());
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: 9, situacao: 'paga' });
    semComunicacaoBancaria();
  });
});
