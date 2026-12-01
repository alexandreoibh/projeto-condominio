'use strict';

// B2.1.1 — sanitização de erros bancários (respostas, banco e logs) e os quatro
// estados da integração (sem_integracao | inativa | bloqueada | operacional).
// Sem rede (fetch mockado), credenciais fictícias e banco simulado.

const crypto = require('crypto');
const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const { sessao, PERFIL } = require('./helpers/tokens');
const credentialCipher = require('../src/integrations/shared/credentialCipher');
const BankingHttpError = require('../src/integrations/shared/bankingHttpError');
const bankingGuard = require('../src/integrations/shared/bankingGuard');
const { mensagemSegura, codigoErroBancario, logSeguro, MSG_INTERNA, MSG_COMUNICACAO } = require('../src/integrations/shared/erroBancario');
const FinanceiroController = require('../src/controllers/financeiroController');

const { on, callsMatching } = fakeDb._fake;
const ENV_ORIGINAL = { ...process.env };
const BASE = '/api/condominio/financeiro/integracao-bancaria';
const SEGREDO_FAKE = 'segredo-cliente-ficticio-XYZ';
const SENSIVEL = 'Conta 12345-6 do CPF 123.456.789-09 bloqueada; ver https://evil.example/x?k=1 ou suporte@banco.example';

let logs;
let cifrados;
beforeEach(() => {
  process.env = { ...ENV_ORIGINAL, INTEGRATION_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), BANKING_INTEGRATIONS_ENABLED: 'true' };
  cifrados = {
    client_secret_cifrado: credentialCipher.encrypt(SEGREDO_FAKE),
    certificado_cifrado: credentialCipher.encrypt('Y2VydA=='),
    chave_privada_cifrada: credentialCipher.encrypt('a2V5')
  };
  global.fetch = jest.fn(async () => { throw new Error('rede não configurada'); });
  logs = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => logs.forEach((s) => s.mockRestore()));
afterAll(() => { process.env = ENV_ORIGINAL; });

const auth = (req, token) => req.set('Authorization', `Bearer ${token}`);
const sindico = () => sessao({ id: 20, perfil: PERFIL.SINDICO, condominio: 1 });
const linha = (extra = {}) => ({ id: 5, id_condominio: 1, provider: 'inter', ambiente: 'sandbox', client_id: 'cliente', ativo: true,
  status_conexao: 'ativo', access_token_cifrado: null, access_token_expira_em: null, ...cifrados, ...extra });
const textoLogs = () => logs.flatMap((s) => s.mock.calls.flat().map(String)).join('\n');
function semVazamento(...textos) {
  const tudo = [...textos.map((t) => (typeof t === 'string' ? t : JSON.stringify(t))), textoLogs()].join('\n');
  for (const p of [SEGREDO_FAKE, ...Object.values(cifrados), 'INTEGRATION_ENCRYPTION_KEY', '123.456.789-09', '12345-6',
    'https://evil', 'suporte@banco', 'ECONNREFUSED']) {
    expect(tudo).not.toContain(p);
  }
}
const resp = (status, corpo) => ({ ok: status < 400, status, text: async () => JSON.stringify(corpo) });

describe('mensagemSegura / logSeguro', () => {
  // B2.1.2: nenhum texto do banco é repassado (antes: texto limpo por regex).
  test('erro de negócio do banco (4xx): só mensagem local e código estável, sem o texto do banco', () => {
    const e = new BankingHttpError(SENSIVEL, { status: 400 });
    expect(mensagemSegura(e)).toBe('O banco recusou a operação.');
    expect(codigoErroBancario(e)).toBe('BANKING_PROVIDER_REJECTED');
    const auth401 = new BankingHttpError(SENSIVEL, { status: 401 });
    expect(mensagemSegura(auth401)).toBe('O banco recusou as credenciais.');
    expect(codigoErroBancario(auth401)).toBe('BANKING_PROVIDER_AUTH');
  });

  test('5xx, rede, redirecionamento e destino → mensagens neutras', () => {
    expect(mensagemSegura(new BankingHttpError(SENSIVEL, { status: 503 }))).toBe(MSG_COMUNICACAO);
    const rede = Object.assign(new BankingHttpError('Falha de comunicação com o banco.'), { natureza: 'rede' });
    expect(mensagemSegura(rede)).toBe('Falha de comunicação com o banco.');
  });

  test('erros internos (chave ausente, TLS, SQL, código) → mensagem interna genérica', () => {
    for (const e of [new Error('INTEGRATION_ENCRYPTION_KEY não configurada'), new Error('error:0909006C:PEM routines'),
      new Error('relation "x" does not exist'), new TypeError('cannot read x of undefined')]) {
      expect(mensagemSegura(e)).toBe(MSG_INTERNA);
    }
  });

  test('bloqueios mantêm as mensagens neutras da B2.1', () => {
    expect(mensagemSegura(new bankingGuard.BankingDisabledError())).toBe('Integração bancária temporariamente indisponível.');
    expect(mensagemSegura(new bankingGuard.BankingIntegrationInactiveError())).toBe('Integração bancária inativa.');
  });

  test('logSeguro grava só tipo, status, código e contexto (nunca a mensagem)', () => {
    logSeguro('teste', new BankingHttpError(SENSIVEL, { status: 400, codigoProvider: 'ERRO<script>/../x' }), { id: 1 });
    const linhaLog = logs[2].mock.calls[0][0];
    expect(linhaLog).toBe('[teste] {"erro":"BankingHttpError","status":400,"codigo":"BANKING_PROVIDER_REJECTED","natureza":null,"id":1}');
    semVazamento();
  });
});

describe('rotas bancárias não vazam detalhes', () => {
  beforeEach(() => {
    on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id = :id AND id_condominio = :idCondominio`?/, () => [linha()]);
    on(/SELECT access_token_cifrado, access_token_expira_em, ativo/, () => [{ access_token_cifrado: null, access_token_expira_em: null, ativo: true }]);
  });

  test('saldo: erro de negócio do banco chega limpo ao síndico; logs sem a mensagem', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce(resp(200, { access_token: 'token-ficticio', expires_in: 3600 }))
      .mockResolvedValueOnce(resp(400, { message: SENSIVEL }));
    const res = await auth(request(app).get(`${BASE}/5/saldo`), sindico());
    expect(res.status).toBe(502);
    // 5xx: o middleware global (app.js) retira "detail" da resposta e o registra
    // no log — agora só a versão sanitizada chega ao log.
    expect(res.body).toEqual({ message: 'Falha ao consultar saldo bancário.', codigo: 'BANKING_PROVIDER_REJECTED' });
    expect(textoLogs()).toContain('BANKING_PROVIDER_REJECTED');
    expect(textoLogs()).not.toMatch(/Conta|bloqueada/);
    semVazamento(res.body);
  });

  test('testar: falha do OAuth → erro e ultimo_erro sanitizados', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce(resp(401, { error_description: `invalid_client ${SENSIVEL}` }));
    const res = await auth(request(app).post(`${BASE}/5/testar`), sindico());
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    const update = callsMatching(/SET status_conexao = :status, ultimo_erro = :ultimoErro/)[0];
    expect(update.replacements.ultimoErro).toBe(res.body.erro);
    semVazamento(res.body, update.replacements);
  });

  test('falha interna (chave ausente) → mensagem genérica, sem nome da variável', async () => {
    delete process.env.INTEGRATION_ENCRYPTION_KEY;
    const res = await auth(request(app).get(`${BASE}/5/extrato?dataInicio=2026-11-01&dataFim=2026-11-30`), sindico());
    expect(res.status).toBe(502);
    expect(res.body.detail).toBeUndefined();
    expect(res.body).toEqual({ message: 'Falha ao consultar extrato bancário.', codigo: 'BANKING_INTERNAL_ERROR' });
    expect(textoLogs()).toContain('BANKING_INTERNAL_ERROR');
    expect(mensagemSegura(new Error('x'))).toBe(MSG_INTERNA);
    semVazamento(res.body);
  });

  test('falha de rede → "Falha de comunicação com o banco."', async () => {
    global.fetch = jest.fn(async () => { throw Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:443'), { type: 'system' }); });
    const res = await auth(request(app).get(`${BASE}/5/saldo`), sindico());
    expect(res.body.detail).toBeUndefined();
    expect(res.body).toEqual({ message: 'Falha ao consultar saldo bancário.', codigo: 'BANKING_COMMUNICATION_ERROR' });
    expect(textoLogs()).toContain('BANKING_COMMUNICATION_ERROR');
    expect(MSG_COMUNICACAO).toBe('Falha de comunicação com o banco.');
    semVazamento(res.body);
  });
});

describe('estados da integração', () => {
  test.each([
    ['sem_integracao', [], 'true'],
    ['inativa', [{ ativo: false }], 'true'],
    ['bloqueada', [{ ativo: true }], undefined],
    ['operacional', [{ ativo: true }], 'true']
  ])('listagem: situação %s', async (situacao, linhasAtivo, flag) => {
    if (flag === undefined) delete process.env.BANKING_INTEGRATIONS_ENABLED;
    on(/SELECT ativo FROM "condominio-bh"\.tb_fin_integracao_bancaria/, () => linhasAtivo);
    on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id_condominio/, () => (linhasAtivo.some((l) => l.ativo) ? [linha()] : []));
    const res = await auth(request(app).get(BASE), sindico());
    expect(res.status).toBe(200);
    expect(res.body.situacao).toBe(situacao);
    if (res.body.data.length) expect(res.body.data[0].estado).toBe(situacao);
    semVazamento(res.body);
  });

  test.each([
    ['sem_integracao', [], 'true', false],
    ['inativa', [{ ativo: false, status_conexao: 'ativo' }], 'true', false],
    ['bloqueada', [{ ativo: true, status_conexao: 'ativo' }], undefined, false],
    ['operacional', [{ ativo: true, status_conexao: 'ativo' }], 'true', true]
  ])('preferência de boleto do morador: %s', async (situacao, linhas, flag, ativa) => {
    if (flag === undefined) delete process.env.BANKING_INTEGRATIONS_ENABLED;
    on(/SELECT tu\.cpf, cu\.id AS id_unidade/, () => [{ cpf: '52998224725', id_unidade: 100, baixar_boleto: null }]);
    on(/SELECT ativo, status_conexao\s+FROM "condominio-bh"\.tb_fin_integracao_bancaria/, () => linhas);
    const res = await auth(request(app).get('/api/condominio/usuarios/me/baixar-boleto'), sessao({ id: 10, perfil: PERFIL.MORADOR, condominio: 1 }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ integracao_bancaria_ativa: ativa, integracao_bancaria_situacao: situacao });
  });

  test('saldo com o interruptor ligado: inexistente → 404; inativa → 409 (sem decifrar)', async () => {
    const decrypt = jest.spyOn(credentialCipher, 'decrypt');
    try {
      expect((await auth(request(app).get(`${BASE}/5/saldo`), sindico())).status).toBe(404);
      on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id = :id AND id_condominio = :idCondominio`?/, () => [linha({ ativo: false })]);
      const res = await auth(request(app).get(`${BASE}/5/saldo`), sindico());
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ message: 'Integração bancária inativa.', codigo: 'BANKING_INTEGRATION_INACTIVE' });
      expect(decrypt).not.toHaveBeenCalled();
    } finally { decrypt.mockRestore(); }
  });

  test.each([
    ['sem_integracao', [], 'true', 422, 'Nenhuma integração bancária ativa para este condomínio.', 'BOLETO_SEM_INTEGRACAO'],
    ['inativa', [{ ativo: false }], 'true', 422, 'Integração bancária inativa.', 'BOLETO_INTEGRACAO_INATIVA'],
    ['bloqueada', [{ ativo: true }], undefined, 503, 'Integração bancária temporariamente indisponível.', 'BANKING_DISABLED']
  ])('emissão automática: %s, sem ler credenciais', async (_s, linhasAtivo, flag, status, mensagem, codigo) => {
    if (flag === undefined) delete process.env.BANKING_INTEGRATIONS_ENABLED;
    on(/FROM "condominio-bh"\.tb_fin_receitas r\b/, () => [{
      id: 3, id_condominio: 1, valor: '100.00', valor_fundo_reserva: '0', data_vencimento: '2099-12-10', situacao: 'em_aberto',
      id_usuario: 10, id_unidade: null, morador_cpf: '00000000000', morador_nome: 'Maria',
      condominio_cep: '30000000', condominio_logradouro: 'Rua A', condominio_cidade: 'BH', condominio_uf: 'MG'
    }]);
    on(/SELECT ativo FROM "condominio-bh"\.tb_fin_integracao_bancaria/, () => linhasAtivo);
    const r = await new FinanceiroController()._emitirBoletoBancarioParaReceita({ idCondominio: 1, idReceita: 3, idUsuarioSolicitante: 20 });
    expect(r).toEqual({ ok: false, status, message: mensagem, codigo });
    expect(callsMatching(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria/)).toHaveLength(0);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
