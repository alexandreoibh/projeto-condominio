'use strict';

// B2.1.2 — contrato único de saldo e extrato: objetos novos, allowlist,
// validação estrita, formato desconhecido = indisponível (nunca zero, nunca
// extrato parcial), e proteção de segredos em textos do banco. Sem rede real
// (fetch mockado) e credenciais fictícias.

const crypto = require('crypto');
const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const { simularReleitura } = require('./helpers/bankingReleitura');
const { sessao, PERFIL } = require('./helpers/tokens');
const credentialCipher = require('../src/integrations/shared/credentialCipher');
const n = require('../src/integrations/shared/normalizacaoBancaria');

const { on } = fakeDb._fake;
const ENV_ORIGINAL = { ...process.env };
const BASE = '/api/condominio/financeiro/integracao-bancaria';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJhLWZpY3RpY2lh';
const CLIENT_ID = 'cliente-ficticio-0001';

describe('saldo', () => {
  test('Inter: number e string decimal estrita → number com 2 casas (inclui negativo)', () => {
    expect(n.normalizarSaldo('inter', { disponivel: 1234.5 })).toEqual({ saldo: 1234.5 });
    expect(n.normalizarSaldo('inter', { disponivel: '-10.25', limite: 999 })).toEqual({ saldo: -10.25 });
    expect(n.normalizarSaldo('inter', { disponivel: 0 })).toEqual({ saldo: 0 }); // zero REAL do banco é válido
  });

  test.each([
    ['ausente', {}],
    ['null', { disponivel: null }],
    ['NaN', { disponivel: Number.NaN }],
    ['Infinity', { disponivel: Number.POSITIVE_INFINITY }],
    ['string inválida', { disponivel: '1.234,56' }],
    ['texto', { disponivel: 'abc' }],
    ['3 casas', { disponivel: 1.234 }],
    ['objeto', { disponivel: { valor: 1 } }],
    ['fora do limite', { disponivel: 1e14 }],
    ['corpo array', [1, 2]],
    ['corpo null', null]
  ])('Inter %s → indisponível (nunca zero)', (_n, bruto) => {
    expect(() => n.normalizarSaldo('inter', bruto)).toThrow(n.BankingDataUnavailableError);
    try { n.normalizarSaldo('inter', bruto); } catch (e) { expect(e.codigo).toBe('BANKING_BALANCE_UNAVAILABLE'); }
  });

  test('Itaú e Bradesco: formato não homologado → indisponível', () => {
    expect(() => n.normalizarSaldo('itau', { disponivel: 10 })).toThrow(n.BankingDataUnavailableError);
    expect(() => n.normalizarSaldo('bradesco', { saldoDisponivel: 10 })).toThrow(n.BankingDataUnavailableError);
    expect(() => n.normalizarSaldo('desconhecido', { disponivel: 10 })).toThrow(n.BankingDataUnavailableError);
  });
});

describe('extrato', () => {
  const itemInter = (extra = {}) => ({ dataEntrada: '2099-03-02', tipoTransacao: 'PIX', tipoOperacao: 'C', valor: '700.00', titulo: 'Pix recebido', descricao: 'PIX RECEBIDO - Maria', ...extra });

  test('Inter: objeto novo só com campos da allowlist', () => {
    const [item] = n.normalizarExtrato('inter', { transacoes: [itemInter({ detalhes: { chave: 'x' }, cpfCnpj: '12345678909', extra: 1 })] });
    expect(item).toEqual({ dataEntrada: '2099-03-02', tipoOperacao: 'C', valor: '700.00', tipoTransacao: 'PIX', titulo: 'Pix recebido', descricao: 'PIX RECEBIDO - Maria' });
  });

  test('Inter: dataLancamento/tipoLancamento aceitos; valor numérico vira string com 2 casas; tipo desconhecido omitido', () => {
    const [item] = n.normalizarExtrato('inter', { transacoes: [{ dataLancamento: '2099-03-02T10:00:00', tipoLancamento: 'OUTRO', tipoOperacao: 'D', valor: 5 }] });
    expect(item).toEqual({ dataEntrada: '2099-03-02', tipoOperacao: 'D', valor: '5.00' });
  });

  test('Bradesco: a partir do formato bruto da collection', () => {
    const bruto = { extratoPorPeriodo: { lstLancamentoMensal: [{ dataLancamento: '02/03/2099', sinalLancamento: '-', valorLancamento: '1.234,56', descritivoLancamentoAbreviado: 'PAGTO', descritivoLancamentoCompleto: 'PAGAMENTO FORNECEDOR', ignorado: 'x' }] } };
    expect(n.normalizarExtrato('bradesco', bruto)).toEqual([{ dataEntrada: '2099-03-02', tipoOperacao: 'D', valor: '1234.56', titulo: 'PAGTO', descricao: 'PAGAMENTO FORNECEDOR' }]);
  });

  test('lista vazia é um extrato válido (sem lançamentos)', () => {
    expect(n.normalizarExtrato('inter', { transacoes: [] })).toEqual([]);
  });

  test.each([
    ['sem transacoes', { outra: [] }],
    ['transacoes não é lista', { transacoes: { a: 1 } }],
    ['corpo lista', [itemInter()]],
    ['data inválida', { transacoes: [itemInter({ dataEntrada: '2099-02-30' })] }],
    ['data em outro formato', { transacoes: [itemInter({ dataEntrada: '02/03/2099' })] }],
    ['tipoOperacao desconhecido', { transacoes: [itemInter({ tipoOperacao: 'X' })] }],
    ['valor negativo', { transacoes: [itemInter({ valor: '-1.00' })] }],
    ['valor com vírgula', { transacoes: [itemInter({ valor: '1,00' })] }],
    ['valor ausente', { transacoes: [itemInter({ valor: undefined })] }],
    ['título não textual', { transacoes: [itemInter({ titulo: { a: 1 } })] }],
    ['item não objeto', { transacoes: [itemInter(), 'x'] }],
    ['um item ruim entre bons', { transacoes: [itemInter(), itemInter(), itemInter({ valor: 'NaN' })] }]
  ])('Inter %s → extrato inteiro indisponível', (_n, bruto) => {
    let erro;
    try { n.normalizarExtrato('inter', bruto); } catch (e) { erro = e; }
    expect(erro).toBeInstanceOf(n.BankingDataUnavailableError);
    expect(erro.codigo).toBe('BANKING_STATEMENT_UNAVAILABLE');
  });

  test('acima do limite de itens → indisponível', () => {
    const transacoes = Array.from({ length: n.LIMITES.MAX_ITENS_EXTRATO + 1 }, () => itemInter());
    expect(() => n.normalizarExtrato('inter', { transacoes })).toThrow(n.BankingDataUnavailableError);
  });

  test('Bradesco com estrutura desconhecida e Itaú (não homologado) → indisponível', () => {
    expect(() => n.normalizarExtrato('bradesco', { lstLancamentoMensal: [] })).toThrow(n.BankingDataUnavailableError);
    expect(() => n.normalizarExtrato('bradesco', { extratoPorPeriodo: { lstLancamentoMensal: [{ dataLancamento: '2099-03-02', sinalLancamento: '+', valorLancamento: '1,00' }] } })).toThrow(n.BankingDataUnavailableError);
    expect(() => n.normalizarExtrato('itau', { transacoes: [] })).toThrow(n.BankingDataUnavailableError);
  });
});

describe('proteção de textos do banco', () => {
  const zw = String.fromCharCode(0x200b);
  const ls = String.fromCharCode(0x2028);

  test('valores conhecidos da credencial → texto inteiro oculto (comparação direta, não regex)', () => {
    expect(n.protegerTexto(`Pix de ${CLIENT_ID} recebido`, 120, [CLIENT_ID])).toBe('[oculto]');
    expect(n.protegerTexto(`ref ${CLIENT_ID.toUpperCase()}`, 120, [CLIENT_ID])).toBe('[oculto]');
    // Segredo curto e sem "cara de token" ainda é pego pela comparação direta.
    expect(n.protegerTexto('codigo sabiacomum', 120, ['sabiacomum'])).toBe('[oculto]');
  });

  test.each([
    ['JWT', `token ${TOKEN} fim`],
    ['hex', 'id a3f9c2e81b7d4c6e9f0a1b2c3d4e5f60'],
    ['base64', 'chave QmFzZTY0U2VjcmV0SzN5OTk5OTk5OTk5OTk5OQ=='],
    ['base64url', 'k-Abc123_def456-ghi789_jkl012']
  ])('segredo alfanumérico inesperado (%s) → [oculto]', (_n, texto) => {
    const r = n.protegerTexto(texto, 120);
    expect(r).toContain('[oculto]');
    expect(r).not.toMatch(/[A-Za-z0-9_-]{20,}/);
  });

  test('documentos/contas mascarados; controle e invisíveis removidos; corte no limite', () => {
    expect(n.protegerTexto('PIX CPF 123.456.789-09 conta 12345-6', 120)).toBe('PIX CPF [dado] conta [dado]');
    expect(n.protegerTexto(`PIX${zw} RECEBIDO${ls}OK`, 120)).toBe('PIX RECEBIDO OK');
    expect(n.protegerTexto('A'.repeat(10) + ' ' + 'b'.repeat(200), 60)).toHaveLength(60);
    expect(n.protegerTexto('   ', 60)).toBeUndefined();
    expect(n.protegerTexto(undefined, 60)).toBeUndefined();
    expect(n.protegerTexto(42, 60)).toBeNull();
  });

  test('nomes comuns e valores curtos são preservados (risco residual documentado)', () => {
    expect(n.protegerTexto('PIX RECEBIDO - Maria Exemplo', 120)).toBe('PIX RECEBIDO - Maria Exemplo');
  });
});

describe('rotas de saldo e extrato', () => {
  let cifrados;
  let decrypt;
  beforeEach(() => {
    process.env = { ...ENV_ORIGINAL, INTEGRATION_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), BANKING_INTEGRATIONS_ENABLED: 'true' };
    cifrados = {
      client_secret_cifrado: credentialCipher.encrypt('segredo-ficticio-ABC'),
      certificado_cifrado: credentialCipher.encrypt('Y2VydA=='),
      chave_privada_cifrada: credentialCipher.encrypt('a2V5')
    };
    simularReleitura({ id: 5, provider: 'inter', ambiente: 'sandbox', client_id: 'cliente-ficticio', ativo: true, ...cifrados });
    decrypt = jest.spyOn(credentialCipher, 'decrypt');
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { decrypt.mockRestore(); console.error.mockRestore(); });
  afterAll(() => { process.env = ENV_ORIGINAL; });

  const sindico = () => sessao({ id: 20, perfil: PERFIL.SINDICO, condominio: 1 });
  const integracao = (provider) => on(/SELECT \* FROM "condominio-bh"\.tb_fin_integracao_bancaria\s+WHERE id = :id AND id_condominio = :idCondominio`?/,
    () => [{ id: 5, id_condominio: 1, provider, ambiente: 'sandbox', client_id: CLIENT_ID, ativo: true, status_conexao: 'ativo', access_token_cifrado: null, ...cifrados }]);
  const resp = (corpo) => ({ ok: true, status: 200, text: async () => JSON.stringify(corpo) });
  const bancoResponde = (corpo) => {
    global.fetch = jest.fn().mockResolvedValueOnce(resp({ access_token: TOKEN, expires_in: 3600 })).mockResolvedValueOnce(resp(corpo));
  };
  const get = (caminho) => request(app).get(`${BASE}/5/${caminho}`).set('Authorization', `Bearer ${sindico()}`);

  test('saldo Inter válido → { saldo, atualizado_em } (objeto novo, sem campos do banco)', async () => {
    integracao('inter');
    bancoResponde({ disponivel: 1500.75, bloqueadoJudicialmente: 10, limite: 99 });
    const res = await get('saldo');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['atualizado_em', 'saldo']);
    expect(res.body.saldo).toBe(1500.75);
  });

  test('saldo ausente → 502 BANKING_BALANCE_UNAVAILABLE (sem saldo no corpo)', async () => {
    integracao('inter');
    bancoResponde({ bloqueadoCheque: 0 });
    const res = await get('saldo');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ message: 'Falha ao consultar saldo bancário.', codigo: 'BANKING_BALANCE_UNAVAILABLE' });
  });

  test.each(['itau', 'bradesco'])('saldo %s (não homologado) → 502 antes de qualquer rede ou decifragem', async (provider) => {
    integracao(provider);
    global.fetch = jest.fn();
    const res = await get('saldo');
    expect(res.status).toBe(502);
    expect(res.body.codigo).toBe('BANKING_BALANCE_UNAVAILABLE');
    expect(global.fetch).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });

  test('extrato Inter: itens normalizados; segredos conhecidos (client_id, token usado) ocultos', async () => {
    integracao('inter');
    bancoResponde({ transacoes: [
      { dataEntrada: '2099-03-02', tipoOperacao: 'C', valor: '10.00', titulo: 'Pix', descricao: `ref ${CLIENT_ID}`, interno: 'x' },
      { dataEntrada: '2099-03-03', tipoOperacao: 'D', valor: 2, descricao: `debug ${TOKEN}` }
    ] });
    const res = await get('extrato?dataInicio=2099-03-01&dataFim=2099-03-31');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [
      { dataEntrada: '2099-03-02', tipoOperacao: 'C', valor: '10.00', titulo: 'Pix', descricao: '[oculto]' },
      { dataEntrada: '2099-03-03', tipoOperacao: 'D', valor: '2.00', descricao: '[oculto]' }
    ] });
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
  });

  test('extrato com estrutura desconhecida → 502 BANKING_STATEMENT_UNAVAILABLE', async () => {
    integracao('inter');
    bancoResponde({ lancamentos: [{ qualquer: 1 }] });
    const res = await get('extrato?dataInicio=2099-03-01&dataFim=2099-03-31');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ message: 'Falha ao consultar extrato bancário.', codigo: 'BANKING_STATEMENT_UNAVAILABLE' });
  });

  test('extrato Itaú (não homologado) → 502 sem rede', async () => {
    integracao('itau');
    global.fetch = jest.fn();
    const res = await get('extrato?dataInicio=2099-03-01&dataFim=2099-03-31');
    expect(res.status).toBe(502);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test.each([
    ['formato', 'dataInicio=01/03/2099&dataFim=2099-03-31'],
    ['data impossível', 'dataInicio=2099-02-30&dataFim=2099-03-31'],
    ['início depois do fim', 'dataInicio=2099-04-01&dataFim=2099-03-31']
  ])('período inválido (%s) → 422 EXTRATO_PERIODO_INVALIDO, sem banco', async (_n, q) => {
    integracao('inter');
    global.fetch = jest.fn();
    const res = await get(`extrato?${q}`);
    expect(res.status).toBe(422);
    expect(res.body.codigo).toBe('EXTRATO_PERIODO_INVALIDO');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('bloqueio global continua prevalecendo (503) sobre saldo e extrato', async () => {
    delete process.env.BANKING_INTEGRATIONS_ENABLED;
    integracao('inter');
    global.fetch = jest.fn();
    for (const c of ['saldo', 'extrato?dataInicio=2099-03-01&dataFim=2099-03-31']) {
      const res = await get(c);
      expect(res.status).toBe(503);
      expect(res.body.codigo).toBe('BANKING_DISABLED');
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
