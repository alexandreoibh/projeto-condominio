'use strict';

// B2.1.3 — sinal explícito operacoes_bancarias_habilitadas no GET de
// integrações. Sem integração e com o interruptor desligado a listagem
// devolvia apenas situacao=sem_integracao, e o frontend interpretava isso como
// permissão para "Conectar". Sem rede (fetch mockado), credenciais fictícias,
// banco simulado.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const { sessao, PERFIL } = require('./helpers/tokens');
const credentialCipher = require('../src/integrations/shared/credentialCipher');

const { on, callsMatching } = fakeDb._fake;
const ENV_ORIGINAL = { ...process.env };
const BASE = '/api/condominio/financeiro/integracao-bancaria';
const SEGREDO_FAKE = 'segredo-cliente-ficticio-XYZ';
const SENHA = 'Senha-Correta-123';
const HASH = bcrypt.hashSync(SENHA, 4);
const LIGADO = 'true';
const DESLIGADOS = [undefined, 'false', 'TRUE', ' true'];
const BLOQUEADO = { message: 'Integração bancária temporariamente indisponível.', codigo: 'BANKING_DISABLED' };

let logs;
let compare;
let encrypt;
let decrypt;
beforeEach(() => {
  process.env = { ...ENV_ORIGINAL, INTEGRATION_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64') };
  delete process.env.BANKING_INTEGRATIONS_ENABLED;
  delete process.env.TRUSTED_PROXY_IPS;
  global.fetch = jest.fn(async () => { throw new Error('rede não deveria ser chamada'); });
  compare = jest.spyOn(bcrypt, 'compare');
  encrypt = jest.spyOn(credentialCipher, 'encrypt');
  decrypt = jest.spyOn(credentialCipher, 'decrypt');
  logs = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => {
  [compare, encrypt, decrypt, ...logs].forEach((s) => s.mockRestore());
});
afterAll(() => { process.env = ENV_ORIGINAL; });

const definirFlag = (v) => { if (v === undefined) delete process.env.BANKING_INTEGRATIONS_ENABLED; else process.env.BANKING_INTEGRATIONS_ENABLED = v; };
const auth = (req, token) => req.set('Authorization', `Bearer ${token}`);
const sindico = () => sessao({ id: 20, perfil: PERFIL.SINDICO, condominio: 1 });
const linha = (extra = {}) => ({
  id: 5, id_condominio: 1, provider: 'inter', ambiente: 'sandbox', client_id: 'cliente-ficticio', ativo: true, status_conexao: 'ativo',
  conta_corrente: null, agencia: null, chave_pix: null, ultimo_erro: null, multa_percentual: '2.00', juros_mora_percentual_mes: '1.00',
  client_secret_cifrado: 'cifrado-ficticio-1', certificado_cifrado: 'cifrado-ficticio-2', chave_privada_cifrada: 'cifrado-ficticio-3',
  access_token_cifrado: null, access_token_expira_em: null, ...extra
});
const textoLogs = () => logs.flatMap((s) => s.mock.calls.flat().map(String)).join('\n');
function semVazamento(corpo) {
  const tudo = `${JSON.stringify(corpo)}\n${textoLogs()}`;
  for (const p of ['BANKING_INTEGRATIONS_ENABLED', 'INTEGRATION_ENCRYPTION_KEY', 'client_secret', 'cifrad', 'certificado', 'chave_privada',
    SEGREDO_FAKE, 'cifrado-ficticio']) {
    expect(tudo).not.toContain(p);
  }
}

// Cenários de linhas em tb_fin_integracao_bancaria (todas as do condomínio).
const CENARIOS = {
  nenhuma: [],
  so_inativas: [linha({ id: 5, ativo: false })],
  ativa: [linha({ id: 5 })],
  mista: [linha({ id: 5, ativo: false, provider: 'itau' }), linha({ id: 6 })]
};
const ESPERADO = {
  nenhuma: { ligado: 'sem_integracao', desligado: 'sem_integracao' },
  so_inativas: { ligado: 'inativa', desligado: 'inativa' },
  ativa: { ligado: 'operacional', desligado: 'bloqueada' },
  mista: { ligado: 'operacional', desligado: 'bloqueada' }
};
function mundo(cenario) {
  const linhas = CENARIOS[cenario];
  on(/SELECT ativo FROM "condominio-bh"\.tb_fin_integracao_bancaria/, () => linhas.map((l) => ({ ativo: l.ativo })));
  on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id_condominio/, () => linhas.filter((l) => l.ativo === true));
}

const MATRIZ = Object.keys(CENARIOS).flatMap((cenario) => [LIGADO, ...DESLIGADOS].map((flag) => [cenario, String(flag), flag]));

describe('GET listagem: operacoes_bancarias_habilitadas em todos os estados', () => {
  test.each(MATRIZ)('cenário %s, interruptor=%s', async (cenario, _rotulo, flag) => {
    definirFlag(flag);
    mundo(cenario);
    const ligado = flag === LIGADO;
    const res = await auth(request(app).get(BASE), sindico());
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['data', 'operacoes_bancarias_habilitadas', 'situacao']);
    expect(typeof res.body.operacoes_bancarias_habilitadas).toBe('boolean');
    expect(res.body.operacoes_bancarias_habilitadas).toBe(ligado);
    // Semântica dos quatro estados preservada.
    expect(res.body.situacao).toBe(ESPERADO[cenario][ligado ? 'ligado' : 'desligado']);
    for (const item of res.body.data) expect(item.estado).toBe(ligado ? 'operacional' : 'bloqueada');
    expect(res.body.data).toHaveLength(CENARIOS[cenario].filter((l) => l.ativo).length);
    semVazamento(res.body);
    // Consulta local: nenhuma comunicação bancária nem decifragem.
    expect(global.fetch).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });

  test('caso do incidente: sem integração + interruptor desligado → sem_integracao, mas operações NÃO habilitadas', async () => {
    mundo('nenhuma');
    const res = await auth(request(app).get(BASE), sindico());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [], situacao: 'sem_integracao', operacoes_bancarias_habilitadas: false });
  });

  test('o campo vem exclusivamente de bankingGuard.habilitado()', async () => {
    const bankingGuard = require('../src/integrations/shared/bankingGuard');
    mundo('nenhuma');
    const spy = jest.spyOn(bankingGuard, 'habilitado').mockReturnValue(false);
    try {
      definirFlag(LIGADO); // mesmo com a env ligada, vale o que o guard disser
      const res = await auth(request(app).get(BASE), sindico());
      expect(res.body.operacoes_bancarias_habilitadas).toBe(false);
      expect(spy).toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  test('falha na listagem → 500 sem o campo (nunca um sinal positivo em erro)', async () => {
    definirFlag(LIGADO);
    on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id_condominio/, () => { throw new Error('relation x does not exist'); });
    const res = await auth(request(app).get(BASE), sindico());
    expect(res.status).toBe(500);
    expect(res.body).not.toHaveProperty('operacoes_bancarias_habilitadas');
    expect(JSON.stringify(res.body)).not.toMatch(/relation|does not exist/);
  });

  test('autorização da listagem inalterada: sem token → 401; morador → 403', async () => {
    expect((await request(app).get(BASE)).status).toBe(401);
    expect((await auth(request(app).get(BASE), sessao({ id: 10, perfil: PERFIL.MORADOR, condominio: 1 }))).status).toBe(403);
  });
});

// ─── Conectar com o interruptor desligado ───────────────────────────────────
// Arquivo inválido (não é PEM, extensão proibida) que validarUploads recusaria:
// receber 503 em vez de 400/415 prova que o upload não foi processado.
const ARQUIVO_INVALIDO = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(4096)]);
const conectar = (provider) => auth(request(app).post(`${BASE}/${provider}/conectar`), sindico())
  .field('client_id', 'cliente-ficticio').field('client_secret', SEGREDO_FAKE).field('senha_atual', SENHA)
  .field('ambiente', 'production').field('multa_percentual', '2.00').field('juros_mora_percentual_mes', '1.00')
  .attach('certificado', ARQUIVO_INVALIDO, 'malicioso.exe')
  .attach('chave_privada', ARQUIVO_INVALIDO, 'malicioso.exe');

describe('conectar com o interruptor desligado → 503 BANKING_DISABLED antes de tudo', () => {
  test.each(['inter', 'itau', 'bradesco'])('%s', async (provider) => {
    on(/SELECT senha_hash FROM/, () => [{ senha_hash: HASH }]);
    for (const flag of DESLIGADOS) {
      definirFlag(flag);
      const res = await conectar(provider);
      expect([flag, res.status, res.body]).toEqual([flag, 503, BLOQUEADO]);
      semVazamento(res.body);
    }
    expect(compare).not.toHaveBeenCalled(); // senha não conferida
    expect(encrypt).not.toHaveBeenCalled(); // credenciais não cifradas
    expect(decrypt).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled(); // sem comunicação bancária
    expect(callsMatching(/tb_login_tentativa|SELECT senha_hash|tb_fin_integracao_bancaria/)).toHaveLength(0);
  });

  test('controle: com o interruptor ligado o mesmo arquivo chega à validação de upload (não é 503)', async () => {
    definirFlag(LIGADO);
    const res = await conectar('inter');
    expect(res.status).not.toBe(503);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(encrypt).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// ─── Rotas locais seguem disponíveis; comunicação bancária segue bloqueada ──
describe('interruptor desligado: consultas locais disponíveis, bloqueio global intacto', () => {
  beforeEach(() => {
    on(/SELECT senha_hash FROM/, () => [{ senha_hash: HASH }]);
    on(/FROM "condominio-bh"\.tb_fin_integracao_bancaria/, () => [linha()]);
    on(/SET ativo = false,\s+client_id = NULL/, () => [[{ id: 5 }], 1]); // B2.2: revogação (QueryTypes.UPDATE)
  });

  test.each(DESLIGADOS.map((f) => [String(f), f]))('PUT /:id e DELETE /:id (locais) não retornam 503 — interruptor=%s', async (_r, flag) => {
    definirFlag(flag);
    const put = await auth(request(app).put(`${BASE}/5`), sindico())
      .send({ senha_atual: SENHA, multa_percentual: '2.00', juros_mora_percentual_mes: '1.00' });
    expect(put.status).toBe(200);
    const del = await auth(request(app).delete(`${BASE}/5`), sindico()).send({ senha_atual: SENHA });
    expect(del.status).toBe(200);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test.each([
    ['POST testar', () => auth(request(app).post(`${BASE}/5/testar`), sindico())],
    ['GET saldo', () => auth(request(app).get(`${BASE}/5/saldo`), sindico())],
    ['GET extrato', () => auth(request(app).get(`${BASE}/5/extrato?dataInicio=2026-11-01&dataFim=2026-11-30`), sindico())]
  ])('%s continua 503 BANKING_DISABLED', async (_nome, chamar) => {
    for (const flag of DESLIGADOS) {
      definirFlag(flag);
      const res = await chamar();
      expect([flag, res.status, res.body]).toEqual([flag, 503, BLOQUEADO]);
    }
    expect(global.fetch).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });
});
