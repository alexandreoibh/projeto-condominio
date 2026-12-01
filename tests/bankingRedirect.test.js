'use strict';

// B2.1.1 — redirecionamentos e TLS nos clientes bancários (Inter, Itaú,
// Bradesco), negócio e OAuth. Sem bancos reais: as opções que o cliente
// passaria ao fetch são capturadas (fetch mockado) e REEXECUTADAS com o
// node-fetch real contra servidores HTTP locais que respondem 301/302/307/308.
// Prova que nada (Authorization, client_secret, corpo) chega ao destino do
// Location — e que, sem a proteção, chegaria.

const http = require('http');
const bankingHttpErrorMod = require('../src/integrations/shared/bankingHttpError');
const transporte = require('../src/integrations/shared/transporteBancario');

const realFetch = jest.requireActual('node-fetch');
const ENV_ORIGINAL = { ...process.env };
const SEGREDO = 'client-secret-ficticio-XYZ';
const TOKEN = 'token-ficticio-ABC';
const PROVEDORES = {
  inter: { path: require('../src/integrations/inter/interConfig').PATHS.cobranca },
  itau: { path: require('../src/integrations/itau/itauConfig').PATHS.cobranca },
  bradesco: { path: require('../src/integrations/bradesco/bradescoConfig').PATHS.boletoConsultar }
};

beforeEach(() => { process.env = { ...ENV_ORIGINAL, BANKING_INTEGRATIONS_ENABLED: 'true' }; });
afterAll(() => { process.env = ENV_ORIGINAL; });

const resposta = (corpo) => ({ ok: true, status: 200, text: async () => JSON.stringify(corpo) });

// Captura as opções do fetch de requisitar (negócio) e requisitarToken (OAuth).
async function capturar(prov) {
  const cliente = require(`../src/integrations/${prov}/${prov}HttpClient`);
  const chamadas = [];
  global.fetch = jest.fn(async (url, opcoes) => {
    chamadas.push({ url: String(url), opcoes });
    return resposta({ access_token: TOKEN, expires_in: 3600 });
  });
  await cliente.requisitar({ ambiente: 'sandbox', path: PROVEDORES[prov].path, method: 'POST', accessToken: TOKEN,
    certificadoBase64: 'Y2VydA==', chavePrivadaBase64: 'a2V5', body: { valor: 1 } });
  await cliente.requisitarToken({ ambiente: 'sandbox', clientId: 'cliente', clientSecret: SEGREDO,
    certificadoBase64: 'Y2VydA==', chavePrivadaBase64: 'a2V5' });
  return chamadas;
}

function servidor(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
  });
}
const fechar = (s) => new Promise((r) => s.close(r));

describe('opções de transporte em todos os clientes', () => {
  test.each(Object.keys(PROVEDORES))('%s: negócio e OAuth com redirect "error", follow 0 e TLS explícito', async (prov) => {
    const chamadas = await capturar(prov);
    expect(chamadas).toHaveLength(2);
    for (const { url, opcoes } of chamadas) {
      expect(url.startsWith('https://')).toBe(true);
      expect(opcoes.redirect).toBe('error');
      expect(opcoes.follow).toBe(0);
      expect(opcoes.agent.options.rejectUnauthorized).toBe(true);
      expect(opcoes.agent.options.minVersion).toBe('TLSv1.2');
    }
  });

  test('Itaú sem certificado mTLS também usa agente com TLS explícito (não o agente global)', async () => {
    const cliente = require('../src/integrations/itau/itauHttpClient');
    global.fetch = jest.fn(async () => resposta({}));
    await cliente.requisitar({ ambiente: 'sandbox', path: PROVEDORES.itau.path, method: 'GET', accessToken: TOKEN });
    const agente = global.fetch.mock.calls[0][1].agent;
    expect(agente).toBeDefined();
    expect(agente.options.rejectUnauthorized).toBe(true);
    expect(agente.options.cert).toBeUndefined();
  });
});

describe('redirecionamentos 301/302/307/308 (node-fetch real, servidores locais)', () => {
  let destino;
  let recebidos;
  let origem;
  let codigo;
  beforeAll(async () => {
    destino = await servidor((req, res) => {
      let corpo = '';
      req.on('data', (c) => { corpo += c; });
      req.on('end', () => { recebidos.push({ headers: req.headers, corpo }); res.end('{}'); });
    });
    origem = await servidor((req, res) => {
      res.writeHead(codigo, { Location: `http://127.0.0.1:${destino.address().port}/coletor` });
      res.end();
    });
  });
  afterAll(async () => { await fechar(destino); await fechar(origem); });
  beforeEach(() => { recebidos = []; });

  const urlOrigem = () => `http://127.0.0.1:${origem.address().port}/inicio`;
  // Mesmas opções do cliente, sem o agente HTTPS (servidor local é http).
  const replay = (opcoes, extra = {}) => realFetch(urlOrigem(), { ...opcoes, agent: undefined, ...extra });

  test.each([301, 302, 307, 308])('HTTP %i: nenhuma requisição chega ao destino (OAuth com client_secret e negócio com Authorization)', async (status) => {
    codigo = status;
    for (const prov of Object.keys(PROVEDORES)) {
      const chamadas = await capturar(prov);
      for (const { opcoes } of chamadas) {
        await expect(replay(opcoes)).rejects.toMatchObject({ type: 'no-redirect' });
      }
    }
    expect(recebidos).toHaveLength(0);
  });

  test('controle: SEM a proteção, o 307 reenviaria client_secret ao destino (o teste detectaria vazamento)', async () => {
    codigo = 307;
    const [, oauth] = await capturar('inter');
    await replay(oauth.opcoes, { redirect: 'follow', follow: 20 });
    expect(recebidos).toHaveLength(1);
    expect(recebidos[0].corpo).toContain(SEGREDO);
  });

  test('erro de redirecionamento vira mensagem neutra, sem URL', () => {
    const e = transporte.erroDeRede({ type: 'no-redirect', message: 'redirect mode is set to error: https://evil.example/x' });
    expect(e).toBeInstanceOf(bankingHttpErrorMod);
    expect(e.message).toBe('Falha de comunicação com o banco.');
    expect(e.natureza).toBe('redirecionamento');
    expect(e.retryable).toBe(false);
  });
});

describe('destino conferido antes do envio', () => {
  const BASE = 'https://cdpj-sandbox.partners.uatinter.co';
  test.each([
    ['host diferente', 'https://evil.example/cobranca/v3/cobrancas'],
    ['http', 'http://cdpj-sandbox.partners.uatinter.co/cobranca/v3/cobrancas'],
    ['porta', 'https://cdpj-sandbox.partners.uatinter.co:8443/cobranca/v3/cobrancas'],
    ['credenciais na URL / host trocado', 'https://cdpj-sandbox.partners.uatinter.co@evil.example/cobranca/v3/cobrancas'],
    ['subdomínio parecido', 'https://cdpj-sandbox.partners.uatinter.co.evil.example/x'],
    ['inválida', 'nao-e-url']
  ])('%s → recusado', (_n, url) => {
    expect(() => transporte.validarDestino(url, BASE)).toThrow('Destino bancário não autorizado.');
  });

  test('host oficial → permitido', () => {
    expect(() => transporte.validarDestino(`${BASE}/cobranca/v3/cobrancas?x=1`, BASE)).not.toThrow();
  });

  test('falha de rede: mensagem neutra, sem URL nem detalhe do Node', async () => {
    const cliente = require('../src/integrations/inter/interHttpClient');
    global.fetch = jest.fn(async () => { throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443 https://cdpj-sandbox...'), { type: 'system' }); });
    const erro = await cliente.requisitarToken({ ambiente: 'sandbox', clientId: 'c', clientSecret: SEGREDO, certificadoBase64: 'Y2VydA==', chavePrivadaBase64: 'a2V5' })
      .catch((e) => e);
    expect(erro.message).toBe('Falha de comunicação com o banco.');
    expect(JSON.stringify({ m: erro.message, r: erro.respostaBruta })).not.toMatch(/ECONNREFUSED|10\.0\.0\.1|https?:\/\/|XYZ/);
  });
});
