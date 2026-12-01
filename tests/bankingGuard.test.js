'use strict';

// B2.1 — interruptor global BANKING_INTEGRATIONS_ENABLED (fail-closed) e
// bloqueio de integrações inativas nas camadas internas: registry (barreira
// central), clients HTTP/OAuth dos três provedores e decifragem.
// Sem rede (fetch mockado), credenciais fictícias e banco simulado.

const crypto = require('crypto');
const fakeDb = require('./helpers/fakeDb');
const bankingGuard = require('../src/integrations/shared/bankingGuard');
const credentialCipher = require('../src/integrations/shared/credentialCipher');
const registry = require('../src/integrations/bankingProviderRegistry');

const { on } = fakeDb._fake;
const ENV_ORIGINAL = { ...process.env };
const SEGREDO_FAKE = 'segredo-cliente-ficticio-XYZ';
const PROVIDERS = ['inter', 'itau', 'bradesco'];
const METODOS_COM_CREDENCIAL = ['emitirCobranca', 'consultarCobranca', 'cancelarCobranca', 'consultarCobrancaPdf', 'consultarSaldo', 'consultarExtrato'];
const VALORES_DESLIGADO = [undefined, '', 'false', 'FALSE', 'TRUE', 'True', '1', 'yes', 'on', ' true', 'true ', 'true\n'];

let decrypt;
beforeEach(() => {
  process.env = { ...ENV_ORIGINAL, INTEGRATION_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64') };
  delete process.env.BANKING_INTEGRATIONS_ENABLED;
  global.fetch = jest.fn(async () => { throw new Error('rede não deveria ser chamada'); });
  decrypt = jest.spyOn(credentialCipher, 'decrypt');
});
afterEach(() => { decrypt.mockRestore(); });
afterAll(() => { process.env = ENV_ORIGINAL; });

const definirFlag = (valor) => {
  if (valor === undefined) delete process.env.BANKING_INTEGRATIONS_ENABLED;
  else process.env.BANKING_INTEGRATIONS_ENABLED = valor;
};
// Linha fictícia: cifrados gerados com a chave de teste (flag ligada só para cifrar).
function credencial(extra = {}) {
  const anterior = process.env.BANKING_INTEGRATIONS_ENABLED;
  process.env.BANKING_INTEGRATIONS_ENABLED = 'true';
  const c = {
    id: 7, id_condominio: 1, provider: 'inter', ambiente: 'sandbox', client_id: 'cliente-ficticio', ativo: true,
    client_secret_cifrado: credentialCipher.encrypt(SEGREDO_FAKE),
    certificado_cifrado: credentialCipher.encrypt(Buffer.from('cert-ficticio').toString('base64')),
    chave_privada_cifrada: credentialCipher.encrypt(Buffer.from('chave-ficticia').toString('base64')),
    access_token_cifrado: null, access_token_expira_em: null, ...extra
  };
  definirFlag(anterior);
  return c;
}
const argsDe = (metodo, cred) => (metodo === 'consultarExtrato' ? [cred, '2026-11-01', '2026-11-30'] : [cred, 'id-externo-1', 'motivo']);

describe('valor do interruptor', () => {
  test.each(VALORES_DESLIGADO.map((v) => [JSON.stringify(v), v]))('%s → desabilitado', (_n, valor) => {
    definirFlag(valor);
    expect(bankingGuard.habilitado()).toBe(false);
    expect(() => bankingGuard.exigirHabilitado()).toThrow(bankingGuard.BankingDisabledError);
  });

  test('somente "true" exato habilita', () => {
    definirFlag('true');
    expect(bankingGuard.habilitado()).toBe(true);
    expect(() => bankingGuard.exigirHabilitado()).not.toThrow();
  });

  test('erros com código estável e mensagem neutra (sem nomes de variáveis ou segredos)', () => {
    const d = new bankingGuard.BankingDisabledError();
    const i = new bankingGuard.BankingIntegrationInactiveError();
    expect([d.codigo, d.status, i.codigo, i.status]).toEqual(['BANKING_DISABLED', 503, 'BANKING_INTEGRATION_INACTIVE', 409]);
    expect(`${d.message} ${i.message}`).not.toMatch(/BANKING_INTEGRATIONS_ENABLED|INTEGRATION_ENCRYPTION_KEY|env|true/i);
  });

  test('integração ativa exige ativo === true', () => {
    for (const c of [null, undefined, {}, { ativo: false }, { ativo: 'true' }, { ativo: 1 }]) {
      expect(() => bankingGuard.exigirIntegracaoAtiva(c)).toThrow(bankingGuard.BankingIntegrationInactiveError);
    }
    expect(() => bankingGuard.exigirIntegracaoAtiva({ ativo: true })).not.toThrow();
  });
});

describe('barreira central (registry real) — independente de qualquer controller', () => {
  test.each(PROVIDERS)('%s: com o interruptor desligado, todos os métodos recusam sem rede nem decifragem', async (prov) => {
    const cred = credencial({ provider: prov });
    const p = registry.getProvider(prov);
    for (const valor of [undefined, '', 'false', 'invalido']) {
      definirFlag(valor);
      for (const metodo of METODOS_COM_CREDENCIAL) {
        await expect(p[metodo](...argsDe(metodo, cred))).rejects.toBeInstanceOf(bankingGuard.BankingDisabledError);
      }
      await expect(p.testarConexao({ ambiente: 'sandbox', clientId: 'x', clientSecret: SEGREDO_FAKE, certificadoBase64: 'eA==', chavePrivadaBase64: 'eA==' }))
        .rejects.toBeInstanceOf(bankingGuard.BankingDisabledError);
      await expect(p.processarWebhook(null, [])).rejects.toBeInstanceOf(bankingGuard.BankingDisabledError);
    }
    expect(global.fetch).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });

  test.each(PROVIDERS)('%s: com o interruptor ligado, integração inativa (ou sem ativo) recusa sem rede nem decifragem', async (prov) => {
    definirFlag('true');
    const p = registry.getProvider(prov);
    for (const cred of [credencial({ provider: prov, ativo: false }), credencial({ provider: prov, ativo: undefined }), null]) {
      definirFlag('true');
      for (const metodo of METODOS_COM_CREDENCIAL) {
        await expect(p[metodo](...argsDe(metodo, cred))).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
      }
    }
    expect(global.fetch).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });

  test('provider desconhecido continua recusado; objetos protegidos são imutáveis', () => {
    expect(() => registry.getProvider('outro')).toThrow(/desconhecido/);
    expect(Object.isFrozen(registry.getProvider('inter'))).toBe(true);
  });
});

describe('camada final: clients HTTP/OAuth e decifragem', () => {
  test.each(PROVIDERS)('%s: requisitar e requisitarToken recusam antes da rede', async (prov) => {
    const http = require(`../src/integrations/${prov}/${prov}HttpClient`);
    for (const valor of [undefined, 'false', 'TRUE']) {
      definirFlag(valor);
      await expect(http.requisitar({ ambiente: 'sandbox', path: '/cobranca/v3/cobrancas', method: 'GET', accessToken: 't', certificadoBase64: 'eA==', chavePrivadaBase64: 'eA==' }))
        .rejects.toBeInstanceOf(bankingGuard.BankingDisabledError);
      await expect(http.requisitarToken({ ambiente: 'sandbox', clientId: 'c', clientSecret: SEGREDO_FAKE, certificadoBase64: 'eA==', chavePrivadaBase64: 'eA==' }))
        .rejects.toBeInstanceOf(bankingGuard.BankingDisabledError);
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test.each(PROVIDERS)('%s: obterAccessToken recusa (interruptor, inativa e desativada durante a operação)', async (prov) => {
    const { obterAccessToken } = require(`../src/integrations/${prov}/${prov}AuthClient`);
    await expect(obterAccessToken(credencial({ provider: prov, id: 101 }))).rejects.toBeInstanceOf(bankingGuard.BankingDisabledError);
    definirFlag('true');
    await expect(obterAccessToken(credencial({ provider: prov, id: 102, ativo: false }))).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
    // Linha lida no início da requisição dizia ativa, mas foi desativada antes do OAuth:
    on(/SELECT access_token_cifrado, access_token_expira_em, ativo/, () => [{ access_token_cifrado: null, access_token_expira_em: null, ativo: false }]);
    definirFlag('true');
    await expect(obterAccessToken(credencial({ provider: prov, id: 103 }))).rejects.toBeInstanceOf(bankingGuard.BankingIntegrationInactiveError);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  });

  test('decrypt recusa com o interruptor desligado; com "true" decifra normalmente', () => {
    process.env.BANKING_INTEGRATIONS_ENABLED = 'true';
    const cifrado = credentialCipher.encrypt(SEGREDO_FAKE);
    expect(credentialCipher.decrypt(cifrado)).toBe(SEGREDO_FAKE);
    for (const valor of [undefined, '', 'false', '1']) {
      definirFlag(valor);
      expect(() => credentialCipher.decrypt(cifrado)).toThrow(bankingGuard.BankingDisabledError);
    }
  });

  test('com "true" e integração ativa o fluxo segue até o banco (mock): token + saldo', async () => {
    const cred = credencial({ id: 201 });
    definirFlag('true');
    on(/SELECT access_token_cifrado, access_token_expira_em, ativo/, () => [{ access_token_cifrado: null, access_token_expira_em: null, ativo: true }]);
    on(/UPDATE "condominio-bh"\.tb_fin_integracao_bancaria/, () => [[], 1]);
    const resposta = (corpo) => ({ ok: true, status: 200, text: async () => JSON.stringify(corpo) });
    global.fetch = jest.fn()
      .mockResolvedValueOnce(resposta({ access_token: 'token-ficticio', expires_in: 3600 }))
      .mockResolvedValueOnce(resposta({ disponivel: 123.45 }));
    const r = await registry.getProvider('inter').consultarSaldo(cred);
    // B2.1.2: o service devolve o bruto; o contrato público sai de normalizacaoBancaria.
    expect(r.bruto.disponivel).toBe(123.45);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(String(global.fetch.mock.calls[0][0])).toMatch(/^https:\/\/cdpj-sandbox\.partners\.uatinter\.co\//);
  });
});
