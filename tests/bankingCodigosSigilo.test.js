'use strict';

// B2.1.2 — códigos estáveis nos erros da emissão (mensagens INALTERADAS, que o
// frontend F2.1.1 compara por igualdade), mensagens só locais (nenhum texto do
// banco em respostas, banco de dados ou logs) e allowlist de mensagens gravadas.
// Banco simulado, fetch mockado, credenciais fictícias.

const crypto = require('crypto');
const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const { sessao, PERFIL } = require('./helpers/tokens');
const credentialCipher = require('../src/integrations/shared/credentialCipher');
const { ultimoErroExibivel } = require('../src/integrations/shared/erroBancario');

const { on, callsMatching } = fakeDb._fake;
const ENV_ORIGINAL = { ...process.env };
const SENSIVEL = 'pagador.cpfCnpj 123.456.789-09 invalido token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln https://evil.example';

// Lista FIXA do frontend F2.1.1 (BANKING_MENSAGENS_FIXAS[422]) — não pode mudar.
const FIXAS_F211 = [
  'Só é possível emitir boleto para receitas em aberto.',
  'Nenhum morador ativo da unidade com CPF cadastrado — obrigatório para emissão de boleto.',
  'O morador vinculado a esta receita não possui CPF cadastrado — obrigatório para emissão de boleto.',
  'O condomínio não possui endereço completo cadastrado — obrigatório para emissão de boleto.',
  'Nenhuma integração bancária ativa para este condomínio.',
  'Integração bancária inativa.',
  'Configure multa e juros na integração bancária antes de emitir boletos.'
];

let logs;
let cifrados;
beforeEach(() => {
  process.env = { ...ENV_ORIGINAL, INTEGRATION_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), BANKING_INTEGRATIONS_ENABLED: 'true' };
  cifrados = {
    client_secret_cifrado: credentialCipher.encrypt('segredo-ficticio-ABC'),
    certificado_cifrado: credentialCipher.encrypt('Y2VydA=='),
    chave_privada_cifrada: credentialCipher.encrypt('a2V5')
  };
  global.fetch = jest.fn(async () => { throw new Error('rede não configurada'); });
  logs = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => logs.forEach((s) => s.mockRestore()));
afterAll(() => { process.env = ENV_ORIGINAL; });

const sindico = () => sessao({ id: 20, perfil: PERFIL.SINDICO, condominio: 1 });
const textoLogs = () => logs.flatMap((s) => s.mock.calls.flat().map(String)).join('\n');
const RECEITA = {
  id: 3, id_condominio: 1, valor: '100.00', valor_fundo_reserva: '0', data_vencimento: '2099-12-10', situacao: 'em_aberto',
  id_usuario: 10, id_unidade: null, morador_nome: 'Maria', morador_sobrenome: 'Souza', morador_cpf: '00000000000',
  condominio_cep: '30000000', condominio_logradouro: 'Rua A', condominio_numero: '1', condominio_bairro: 'B', condominio_cidade: 'BH', condominio_uf: 'MG'
};
const integracao = (extra = {}) => ({ id: 5, id_condominio: 1, provider: 'inter', ambiente: 'sandbox', client_id: 'cliente', ativo: true,
  status_conexao: 'ativo', access_token_cifrado: null, multa_percentual: '2.00', juros_mora_percentual_mes: '1.00', ...cifrados, ...extra });

function mundo({ receita = {}, situacoes = [{ ativo: true }], credencial = integracao() } = {}) {
  on(/FROM "condominio-bh"\.tb_fin_receitas r\b/, () => [{ ...RECEITA, ...receita }]);
  on(/SELECT ativo FROM "condominio-bh"\.tb_fin_integracao_bancaria/, () => situacoes);
  on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id_condominio = :idCondominio AND ativo = true AND status_conexao = 'ativo'/, () => (credencial ? [credencial] : []));
  on(/SELECT access_token_cifrado, access_token_expira_em, ativo/, () => [{ access_token_cifrado: null, access_token_expira_em: null, ativo: true }]);
}
const emitir = () => request(app).post('/api/condominio/financeiro/receitas/3/boleto-bancario').set('Authorization', `Bearer ${sindico()}`);

describe('códigos nos erros da emissão (mensagens inalteradas)', () => {
  test.each([
    ['não em aberto', { receita: { situacao: 'pago' } }, 422, FIXAS_F211[0], 'BOLETO_RECEITA_NAO_EM_ABERTO'],
    ['unidade sem CPF', { receita: { id_unidade: 7 } }, 422, FIXAS_F211[1], 'BOLETO_UNIDADE_SEM_CPF'],
    ['morador sem CPF', { receita: { morador_cpf: null } }, 422, FIXAS_F211[2], 'BOLETO_MORADOR_SEM_CPF'],
    ['sem endereço', { receita: { condominio_cep: null } }, 422, FIXAS_F211[3], 'BOLETO_CONDOMINIO_SEM_ENDERECO'],
    ['sem integração', { situacoes: [] }, 422, FIXAS_F211[4], 'BOLETO_SEM_INTEGRACAO'],
    ['integração inativa', { situacoes: [{ ativo: false }] }, 422, FIXAS_F211[5], 'BOLETO_INTEGRACAO_INATIVA'],
    ['ativa sem conexão ativa', { credencial: null }, 422, FIXAS_F211[4], 'BOLETO_SEM_INTEGRACAO'],
    ['multa/juros ausentes', { credencial: integracao({ multa_percentual: null }) }, 422, FIXAS_F211[6], 'BOLETO_MULTA_JUROS_NAO_CONFIGURADOS']
  ])('%s → %i com código', async (_n, cenario, status, message, codigo) => {
    mundo(cenario);
    const res = await emitir();
    expect(res.status).toBe(status);
    expect(res.body).toEqual({ message, codigo });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('vencimento no passado → 422 com o formato exato de antes + BOLETO_VENCIMENTO_PASSADO', async () => {
    mundo({ receita: { data_vencimento: '2000-01-10' } });
    const res = await emitir();
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      message: 'Data de vencimento (2000-01-10) está no passado — o banco não aceita emitir boleto com vencimento retroativo.',
      codigo: 'BOLETO_VENCIMENTO_PASSADO'
    });
  });

  test('receita inexistente → 404 com código', async () => {
    on(/FROM "condominio-bh"\.tb_fin_receitas r\b/, () => []);
    const res = await emitir();
    expect([res.status, res.body]).toEqual([404, { message: 'Receita não encontrada.', codigo: 'BOLETO_RECEITA_NAO_ENCONTRADA' }]);
  });
});

describe('nenhum texto do banco em respostas, banco de dados e logs', () => {
  const resp = (status, corpo) => ({ ok: status < 400, status, text: async () => JSON.stringify(corpo) });

  test('emissão recusada pelo banco (4xx com texto sensível) → 502 fixo + código; gravação e logs só locais', async () => {
    mundo();
    global.fetch = jest.fn()
      .mockResolvedValueOnce(resp(200, { access_token: 'token-ficticio', expires_in: 3600 }))
      .mockResolvedValueOnce(resp(400, { title: 'ERRO', detail: SENSIVEL, violacoes: [{ razao: SENSIVEL }] }));
    const res = await emitir();
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ message: 'Falha ao emitir boleto bancário.', codigo: 'BANKING_PROVIDER_REJECTED' });
    const [falha] = callsMatching(/INSERT INTO "condominio-bh"\.tb_fin_cobranca_bancaria/);
    expect(JSON.parse(falha.replacements.payloadResposta)).toEqual({ erro: 'Falha ao emitir boleto bancário.' });
    for (const p of ['123.456.789-09', 'eyJhbGci', 'evil.example', 'cpfCnpj']) {
      expect(JSON.stringify(res.body)).not.toContain(p);
      expect(falha.replacements.payloadResposta).not.toContain(p);
      expect(textoLogs()).not.toContain(p);
    }
  });

  test('testar: OAuth 401 → mensagem local + BANKING_PROVIDER_AUTH; ultimo_erro gravado é local', async () => {
    on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id = :id AND id_condominio = :idCondominio`?/, () => [integracao()]);
    global.fetch = jest.fn().mockResolvedValueOnce(resp(401, { error_description: SENSIVEL }));
    const res = await request(app).post('/api/condominio/financeiro/integracao-bancaria/5/testar').set('Authorization', `Bearer ${sindico()}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false, erro: 'O banco recusou as credenciais.', codigo: 'BANKING_PROVIDER_AUTH' });
    const update = callsMatching(/SET status_conexao = :status, ultimo_erro = :ultimoErro/)[0];
    expect(update.replacements.ultimoErro).toBe('O banco recusou as credenciais.');
  });
});

describe('allowlist de mensagens gravadas (registros anteriores à B2.1.2)', () => {
  test('ultimo_erro: local conhecida passa; texto antigo do banco vira genérica', () => {
    expect(ultimoErroExibivel(null)).toBeNull();
    expect(ultimoErroExibivel('Falha de comunicação com o banco.')).toBe('Falha de comunicação com o banco.');
    expect(ultimoErroExibivel(`O banco recusou a operação: ${SENSIVEL}`)).toBe('Falha na última verificação com o banco.');
  });

  test('listagem de integrações aplica a allowlist em ultimo_erro', async () => {
    on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id_condominio/, () => [integracao({ ultimo_erro: `O banco recusou a operação: ${SENSIVEL}` })]);
    const res = await request(app).get('/api/condominio/financeiro/integracao-bancaria').set('Authorization', `Bearer ${sindico()}`);
    expect(res.status).toBe(200);
    expect(res.body.data[0].ultimo_erro).toBe('Falha na última verificação com o banco.');
    expect(JSON.stringify(res.body)).not.toContain('123.456');
  });

  test.each([
    [`Falha ao emitir boleto bancário: O banco recusou a operação: ${SENSIVEL}`, 'Não foi possível emitir o boleto bancário.'],
    ['Integração bancária temporariamente indisponível.', 'Integração bancária temporariamente indisponível.'],
    ['Data de vencimento (2000-01-10) está no passado — o banco não aceita emitir boleto com vencimento retroativo.', 'Data de vencimento (2000-01-10) está no passado — o banco não aceita emitir boleto com vencimento retroativo.'],
    ['Falha ao emitir boleto bancário.', 'Falha ao emitir boleto bancário.']
  ])('erro_emissao_boleto.mensagem: %s', async (gravada, exibida) => {
    on(/SELECT r\.\*/, () => [{ id: 3, erro_emissao_boleto: { id_tentativa: 9, tentativa_em: '2099-12-01T12:00:00+00:00', payload_resposta_bruto: JSON.stringify({ erro: gravada }) } }]);
    const res = await request(app).get('/api/condominio/financeiro/receitas').set('Authorization', `Bearer ${sindico()}`);
    expect(res.status).toBe(200);
    expect(res.body.data[0].erro_emissao_boleto.mensagem).toBe(exibida);
  });
});
