'use strict';

// B2.1.1 — fluxos financeiros com o interruptor bancário DESLIGADO (padrão):
// criação/edição de receitas via HTTP, geração recorrente, os três cenários do
// e-mail de cobrança (regra de negócio INALTERADA) e operações internas.
// Banco simulado, fetch mockado, credenciais fictícias: zero chamadas
// bancárias e zero decifragem.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const { sessao, PERFIL } = require('./helpers/tokens');
const credentialCipher = require('../src/integrations/shared/credentialCipher');
const emailService = require('../src/service/emailDispatchService');
const FinanceiroController = require('../src/controllers/financeiroController');

const { on, callsMatching } = fakeDb._fake;
const ENV_ORIGINAL = { ...process.env };
const SENHA = 'Senha-Correta-123';
const HASH = bcrypt.hashSync(SENHA, 4);

let decrypt;
let logs;
beforeEach(() => {
  process.env = { ...ENV_ORIGINAL, INTEGRATION_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64') };
  delete process.env.BANKING_INTEGRATIONS_ENABLED;
  global.fetch = jest.fn(async () => { throw new Error('rede não deveria ser chamada'); });
  decrypt = jest.spyOn(credentialCipher, 'decrypt');
  emailService.despacharEmail.mockClear();
  logs = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => { decrypt.mockRestore(); logs.forEach((s) => s.mockRestore()); });
afterAll(() => { process.env = ENV_ORIGINAL; });

const auth = (req, token) => req.set('Authorization', `Bearer ${token}`);
const sindico = () => sessao({ id: 20, perfil: PERFIL.SINDICO, condominio: 1 });
const semBanco = () => { expect(global.fetch).not.toHaveBeenCalled(); expect(decrypt).not.toHaveBeenCalled(); };
const RECEITA = {
  id: 3, id_condominio: 1, valor: '100.00', valor_fundo_reserva: '0', data_vencimento: '2099-12-10', situacao: 'em_aberto',
  id_usuario: 10, id_unidade: null, grupo_receita: 'MORADOR', competencia: '2099-12-01', descricao: 'Cota', categoria: 'Cota',
  morador_nome: 'Maria', morador_sobrenome: 'Souza', morador_cpf: '00000000000', morador_email: 'maria@exemplo.test',
  email_cobranca_enviado_em: null, unidade: '101', bloco: 'A', condominio_nome: 'Ed. Alfa',
  condominio_cep: '30000000', condominio_logradouro: 'Rua A', condominio_numero: '1', condominio_bairro: 'B',
  condominio_cidade: 'BH', condominio_uf: 'MG', condominio_escrita_bloco: 'Bloco'
};
const INTEGRACAO_ATIVA = { id: 5, id_condominio: 1, provider: 'inter', ativo: true, status_conexao: 'ativo', client_secret_cifrado: 'x:y:z' };

/** situacao: 'sem_integracao' | 'bloqueada'; boletoEmitido: cobrança "emitida" existente. */
function mundo({ situacao = 'bloqueada', boletoEmitido = false } = {}) {
  on(/FROM "condominio-bh"\.tb_fin_receitas r\b/, () => [RECEITA]);
  on(/SELECT ativo FROM "condominio-bh"\.tb_fin_integracao_bancaria/, () => (situacao === 'sem_integracao' ? [] : [{ ativo: true }]));
  on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria/, () => (situacao === 'sem_integracao' ? [] : [INTEGRACAO_ATIVA]));
  on(/FROM "condominio-bh"\.tb_fin_cobranca_bancaria\s+WHERE id_receita = :idReceita AND id_condominio = :idCondominio AND situacao = 'emitida'/,
    () => (boletoEmitido ? [{ id: 9, id_externo: 'abc', linha_digitavel: '34191.00000 00000.000000 00000.000000 1 00000000010000', codigo_barras: null, pix_copia_cola: null }] : []));
  on(/SET email_cobranca_enviado_em = now\(\)/, () => [[{ id: 3 }], 1]);
}

describe('e-mail de cobrança — três cenários (regra de negócio inalterada)', () => {
  test('1) condomínio SEM integração: e-mail sai sem boleto (como antes)', async () => {
    mundo({ situacao: 'sem_integracao' });
    await new FinanceiroController()._enviarEmailCobrancaReceita({ idCondominio: 1, idReceita: 3 });
    expect(emailService.despacharEmail).toHaveBeenCalledTimes(1);
    const payload = emailService.despacharEmail.mock.calls[0][0];
    expect(payload.template).toBe('receita_cobranca_morador');
    expect(payload.boleto_bancario).toBeUndefined();
    expect(payload.boleto_pdf_base64).toBeUndefined();
    semBanco();
  });

  test('2) integração ativa + interruptor desligado, sem boleto emitido: e-mail NÃO sai (aguarda reemissão)', async () => {
    mundo({ situacao: 'bloqueada' });
    await new FinanceiroController()._enviarEmailCobrancaReceita({ idCondominio: 1, idReceita: 3 });
    expect(emailService.despacharEmail).not.toHaveBeenCalled();
    expect(callsMatching(/SET email_cobranca_enviado_em = now\(\)/)).toHaveLength(0); // não reserva o envio
    semBanco();
  });

  test('3) boleto já emitido + interruptor desligado: e-mail sai com linha digitável e SEM PDF', async () => {
    mundo({ situacao: 'bloqueada', boletoEmitido: true });
    await new FinanceiroController()._enviarEmailCobrancaReceita({ idCondominio: 1, idReceita: 3 });
    expect(emailService.despacharEmail).toHaveBeenCalledTimes(1);
    const payload = emailService.despacharEmail.mock.calls[0][0];
    expect(payload.boleto_bancario).toMatchObject({ linha_digitavel: expect.any(String) });
    expect(payload.boleto_pdf_base64).toBeUndefined();
    const avisos = logs[1].mock.calls.flat().join(' ');
    expect(avisos).toMatch(/PDF do boleto indisponível/);
    expect(avisos).not.toMatch(/INTEGRATION_ENCRYPTION_KEY|x:y:z/);
    semBanco();
  });
});

describe('receitas via HTTP com o interruptor desligado', () => {
  test('criação (grupo MORADOR): 201, receita criada, boleto local com falha registrada, sem banco', async () => {
    mundo({ situacao: 'bloqueada' });
    on(/FROM "condominio-bh"\.tb_fin_grupo_receita WHERE id = :id/, () => [{ id: 1, nome: 'Cota', origem: 'MORADOR', grupo: 'MORADOR' }]);
    on(/FROM "condominio-bh"\."tb-usuarios" WHERE id = :id AND id_condominio = :id_condominio/, () => [{ id: 10 }]);
    on(/INSERT INTO "condominio-bh"\.tb_fin_receitas/, () => [[{ ...RECEITA }], 1]);
    const res = await auth(request(app).post('/api/condominio/financeiro/receitas'), sindico()).send({
      valor: 100, competencia: '2099-12-01', data_vencimento: '2099-12-10', id_grupo_receita: 1, id_usuario: 10
    });
    expect(res.status).toBe(201);
    expect(res.body.boleto_bancario).toBeNull();
    const falha = callsMatching(/INSERT INTO "condominio-bh"\.tb_fin_cobranca_bancaria/);
    expect(falha).toHaveLength(1);
    expect(falha[0].replacements.payloadResposta).toMatch(/temporariamente indisponível/);
    expect(emailService.despacharEmail).not.toHaveBeenCalled(); // cenário 2 do e-mail
    semBanco();
  });

  test('criação de grupo NÃO MORADOR: nenhuma tentativa de emissão', async () => {
    on(/FROM "condominio-bh"\.tb_fin_grupo_receita WHERE id = :id/, () => [{ id: 2, nome: 'Aluguel', origem: 'CONDOMINIO', grupo: 'CONDOMINIO' }]);
    on(/INSERT INTO "condominio-bh"\.tb_fin_receitas/, () => [[{ ...RECEITA, grupo_receita: 'CONDOMINIO' }], 1]);
    const res = await auth(request(app).post('/api/condominio/financeiro/receitas'), sindico()).send({
      valor: 50, competencia: '2099-12-01', data_vencimento: '2099-12-10', id_grupo_receita: 2
    });
    expect(res.status).toBe(201);
    expect(callsMatching(/tb_fin_integracao_bancaria|tb_fin_cobranca_bancaria/)).toHaveLength(0);
    semBanco();
  });

  test('edição (valor) de receita MORADOR: 200, reemissão vira falha local, sem banco', async () => {
    mundo({ situacao: 'bloqueada' });
    on(/UPDATE "condominio-bh"\.tb_fin_receitas/, () => [[{ ...RECEITA, valor: '150.00' }], 1]);
    const res = await auth(request(app).put('/api/condominio/financeiro/receitas/3'), sindico()).send({ valor: 150 });
    expect(res.status).toBe(200);
    semBanco();
  });
});

describe('geração recorrente (gerarReceitasRotina) com o interruptor desligado', () => {
  test('receitas geradas, boletos contados como falha local, sem banco', async () => {
    const { gerarReceitasRotina } = require('../src/task/gerarReceitasRotina');
    mundo({ situacao: 'bloqueada' });
    on(/pg_try_advisory_xact_lock/, () => [[{ obtido: true }], 1]);
    on(/FROM "condominio-bh"\.tb_fin_receita_rotina\s+WHERE ativo = true/, () => [{ id: 7, id_condominio: 1, dia_vencimento: '10', data_fim: null }]);
    on(/SELECT id FROM "condominio-bh"\.tb_fin_receitas\s+WHERE id_rotina/, () => []);
    on(/SELECT id_condominio, id_unidade, id_usuario, id_usuario_cadastro, categoria/, () => [{
      id_condominio: 1, id_unidade: null, id_usuario: 10, id_usuario_cadastro: 20, categoria: 'Cota', descricao: 'Cota', valor: '100.00',
      valor_fundo_reserva: '0', id_grupo_receita: 1, id_categoria: '1', grupo_receita: 'MORADOR', numero_documento: null, observacao: null
    }]);
    on(/INSERT INTO "condominio-bh"\.tb_fin_receitas/, () => [[{ id: 3 }], 1]);
    const resumo = await gerarReceitasRotina();
    expect(resumo.geradas).toBe(1);
    expect(resumo.boletos.falhas).toBe(1);
    expect(resumo.boletos.emitidos).toBe(0);
    expect(callsMatching(/INSERT INTO "condominio-bh"\.tb_fin_cobranca_bancaria/)).toHaveLength(1);
    semBanco();
  });
});

describe('operações internas preservadas (sem comunicação bancária)', () => {
  test('listagem de receitas', async () => {
    const res = await auth(request(app).get('/api/condominio/financeiro/receitas'), sindico());
    expect(res.status).toBe(200);
    semBanco();
  });

  test('regras de multa/juros da integração (PUT local)', async () => {
    on(/SELECT senha_hash FROM/, () => [{ senha_hash: HASH }]);
    on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id = :id AND id_condominio = :idCondominio AND ativo = true/, () => [INTEGRACAO_ATIVA]);
    on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id = :id`?/, () => [INTEGRACAO_ATIVA]);
    const res = await auth(request(app).put('/api/condominio/financeiro/integracao-bancaria/5'), sindico())
      .send({ senha_atual: SENHA, multa_percentual: '2.00', juros_mora_percentual_mes: '1.00' });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/cifrad|x:y:z/);
    semBanco();
  });
});
