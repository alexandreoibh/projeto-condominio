'use strict';

// Fila de mensagens (tb_mensagens_fila): reserva atômica, desfechos de envio,
// WhatsApp desativado, isolamento e guarda X-Cron-Queue-Key.
// Banco simulado em memória (fakeDb) e fetch mockado: nada sai para a rede.

const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const { sessao, PERFIL } = require('./helpers/tokens');
const emailService = require('../src/service/emailDispatchService');

const { on, callsMatching } = fakeDb._fake;
const ROTA = '/api/condominio/mensagens/fila/processar';
const CHAVE = 'chave-cron-de-teste-0123456789';
const TOKEN_BOT = '123456:SEGREDO_DO_BOT_abcdef';

const ENV_ORIGINAL = { ...process.env };
beforeEach(() => {
  process.env.CRON_QUEUE_KEY = CHAVE;
  process.env.TELEGRAM_BOT_TOKEN = TOKEN_BOT;
  process.env.WHATSAPP_DISPATCH_URL = 'https://whatsapp.teste.local/dispatch';
  process.env.PUBLIC_EMAIL_DISPATCH_KEY = 'chave-email-teste';
  delete process.env.WHATSAPP_ENABLED;
  delete process.env.FILA_TEMPO_MAX_MS;
  emailService.enviarEmailFila.mockClear();
  emailService.enviarEmailFila.mockImplementation(async () => ({ resultado: 'aceito', http_status: 200, codigo: null }));
});
afterAll(() => { process.env = ENV_ORIGINAL; });

// ---------------------------------------------------------------- tabela fake
function instalarFila({ itens = [], usuarios = [], falharFinalizacao = null, condominiosInativos = [], falharRevalidacao = false } = {}) {
  const fila = itens.map((item, idx) => ({
    status: 1,
    id_condominio: 1,
    id_usuario_criacao: null,
    mensagem_tratada_ia: null,
    modulo: null,
    assunto: null,
    falha: null,
    data_cron_execucao: null,
    created_at: new Date(2026, 0, 1, 0, 0, idx),
    updated_at: new Date(),
    ...item
  }));
  const enviados = [];

  // Reserva: no JS cada handler é atômico, como o UPDATE ... SKIP LOCKED.
  on(/SET status = 4/, () => {
    const livre = fila
      .filter((l) => l.status === 1)
      .sort((a, b) => a.created_at - b.created_at || a.id - b.id)[0];
    if (!livre) return [];
    livre.status = 4;
    livre.updated_at = new Date();
    return [{ ...livre }];
  });
  on(/SET status = :status/, (r) => {
    if (falharFinalizacao && falharFinalizacao(r)) throw new Error('conexão perdida com o banco');
    const linha = fila.find((l) => l.id === r.id && l.status === 4);
    if (linha) Object.assign(linha, { status: r.status, falha: r.falha, data_cron_execucao: new Date() });
    return [[], linha ? 1 : 0];
  });
  on(/SET mensagem_tratada_ia/, (r) => {
    const linha = fila.find((l) => l.id === r.id && l.status === 4);
    if (linha) linha.mensagem_tratada_ia = r.mensagem_tratada_ia;
    return [[], linha ? 1 : 0];
  });
  on(/SELECT count\(\*\) AS total[\s\S]*status = 4/, () => [{
    total: fila.filter((l) => l.status === 4 && l.updated_at < Date.now() - 15 * 60 * 1000).length
  }]);
  on(/SELECT telefone, email, chat_id_telegram/, (r) => usuarios.filter(
    (u) => u.id === r.id && u.id_condominio === r.id_condominio
  ));
  // Revalidação dos crons (helpers/destinatarioCron.js): mesmos filtros da SQL.
  on(/JOIN "condominio-bh"\."tb-condominios" c\s+ON c\.id = tu\.id_condominio/, (r) => {
    if (falharRevalidacao) throw new Error('conexão perdida com o banco');
    return usuarios.filter((u) => u.id === r.id && u.id_condominio === r.id_condominio
      && !condominiosInativos.includes(u.id_condominio)
      && ['3', '4'].includes(String(u.tipo_perfil_id ?? '0'))
      && ['ativo', 'Ativo'].includes(u.status || '')
      && u.email);
  });
  on(/tb_sgw_perfil/, () => []);
  on(/FROM "condominio-bh"\."tb-condominios" WHERE id = :id/, () => [{ nome: 'Condomínio Teste' }]);

  global.fetch = jest.fn(async (url, opcoes) => {
    enviados.push({ url: String(url), body: JSON.parse(opcoes.body) });
    return resposta(200, String(url).includes('telegram') ? { ok: true } : { success: true });
  });
  return { fila, enviados };
}

function resposta(status, corpo) {
  return { status, ok: status >= 200 && status < 300, text: async () => (typeof corpo === 'string' ? corpo : JSON.stringify(corpo)) };
}

const USUARIOS = [
  { id: 10, id_condominio: 1, telefone: '31999990000', email: 'morador@teste.local', chat_id_telegram: '555', nome: 'Ana', tipo_perfil_id: 3, status: 'ativo' },
  { id: 20, id_condominio: 2, telefone: '31988880000', email: 'outro@teste.local', chat_id_telegram: '777', nome: 'Bia' }
];

const processar = () => request(app).post(ROTA).set('X-Cron-Queue-Key', CHAVE);

// ------------------------------------------------------------- autenticação
describe('guarda X-Cron-Queue-Key', () => {
  test('chave ausente → 401, sem tocar na fila', async () => {
    const res = await request(app).post(ROTA);
    expect(res.status).toBe(401);
    expect(callsMatching(/tb_mensagens_fila/)).toHaveLength(0);
  });

  test('chave incorreta (mesmo tamanho e tamanho diferente) → 401', async () => {
    expect((await request(app).post(ROTA).set('X-Cron-Queue-Key', CHAVE.replace(/.$/, 'X'))).status).toBe(401);
    expect((await request(app).post(ROTA).set('X-Cron-Queue-Key', 'curta')).status).toBe(401);
    expect(callsMatching(/tb_mensagens_fila/)).toHaveLength(0);
  });

  test('CRON_QUEUE_KEY não configurada → 401 até com header (fail closed)', async () => {
    delete process.env.CRON_QUEUE_KEY;
    expect((await request(app).post(ROTA).set('X-Cron-Queue-Key', CHAVE)).status).toBe(401);
    expect((await request(app).post(ROTA).set('X-Cron-Queue-Key', '')).status).toBe(401);
  });

  test('acima de 20 tentativas inválidas → 429; chave nunca aparece no log', async () => {
    const status = [];
    for (let i = 0; i < 21; i += 1) {
      status.push((await request(app).post(ROTA).set('X-Cron-Queue-Key', 'chave-errada-secreta')).status);
    }
    expect(status.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(status[20]).toBe(429);
    const logs = JSON.stringify(console.warn.mock.calls) + JSON.stringify(console.error.mock.calls);
    expect(logs).not.toContain('chave-errada-secreta');
  });

  test('rate limit indisponível continua negando com 401', async () => {
    on(/tb_rate_limit/, () => { throw new Error('relation does not exist'); });
    expect((await request(app).post(ROTA).set('X-Cron-Queue-Key', 'x')).status).toBe(401);
  });

  test('chave válida não consulta o rate limit', async () => {
    instalarFila();
    expect((await processar()).status).toBe(200);
    expect(callsMatching(/tb_rate_limit/)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- reserva
describe('reserva atômica e status terminais', () => {
  test('duas execuções concorrentes: cada mensagem é enviada uma única vez', async () => {
    const { fila, enviados } = instalarFila({
      itens: Array.from({ length: 6 }, (_, i) => ({ id: i + 1, tipo: 'telegram', id_usuario_destino: 10, mensagem_tratada_ia: 'oi' })),
      usuarios: USUARIOS
    });
    const fetchBase = global.fetch;
    global.fetch = jest.fn(async (...args) => {
      await new Promise((r) => setTimeout(r, 5)); // força intercalação
      return fetchBase(...args);
    });

    const [a, b] = await Promise.all([processar(), processar()]);
    expect(a.body.sucesso + b.body.sucesso).toBe(6);
    expect(enviados).toHaveLength(6);
    expect(fila.every((l) => l.status === 2)).toBe(true);
  });

  test('status 2, 3, 4 e 5 nunca são reprocessados', async () => {
    const { fila, enviados } = instalarFila({
      itens: [
        { id: 1, tipo: 'telegram', id_usuario_destino: 10, status: 2 },
        { id: 2, tipo: 'telegram', id_usuario_destino: 10, status: 3, falha: 'X' },
        { id: 3, tipo: 'telegram', id_usuario_destino: 10, status: 4 },
        { id: 4, tipo: 'telegram', id_usuario_destino: 10, status: 5 }
      ],
      usuarios: USUARIOS
    });
    const res = await processar();
    expect(res.body).toMatchObject({ processadas: 0 });
    expect(enviados).toHaveLength(0);
    expect(fila.map((l) => l.status)).toEqual([2, 3, 4, 5]);
    expect(fila[1].falha).toBe('X');
  });

  test('limite de 50 por execução', async () => {
    const { fila } = instalarFila({
      itens: Array.from({ length: 55 }, (_, i) => ({ id: i + 1, tipo: 'telegram', id_usuario_destino: 10, mensagem_tratada_ia: 'oi' })),
      usuarios: USUARIOS
    });
    const res = await processar();
    expect(res.body.processadas).toBe(50);
    expect(fila.filter((l) => l.status === 1)).toHaveLength(5);
  });

  test('item preso em 4 (execução interrompida) não volta a 1 e é contado como preso', async () => {
    const { fila, enviados } = instalarFila({
      itens: [{ id: 1, tipo: 'telegram', id_usuario_destino: 10, status: 4, updated_at: new Date(Date.now() - 60 * 60 * 1000) }],
      usuarios: USUARIOS
    });
    const res = await processar();
    expect(res.body.presas_em_processamento).toBe(1);
    expect(fila[0].status).toBe(4);
    expect(enviados).toHaveLength(0);
  });

  test('orçamento de tempo: para de reservar e deixa o resto pendente (1)', async () => {
    process.env.FILA_TEMPO_MAX_MS = '1000';
    const { fila } = instalarFila({
      itens: [1, 2, 3].map((id) => ({ id, tipo: 'telegram', id_usuario_destino: 10, mensagem_tratada_ia: 'oi' })),
      usuarios: USUARIOS
    });
    global.fetch = jest.fn(async () => {
      await new Promise((r) => setTimeout(r, 1100));
      return resposta(200, { ok: true });
    });
    const res = await processar();
    expect(res.body.processadas).toBe(1);
    expect(fila.map((l) => l.status)).toEqual([2, 1, 1]);
  });
});

// ----------------------------------------------------------- desfechos
describe('desfecho do envio', () => {
  const umTelegram = () => instalarFila({
    itens: [{ id: 1, tipo: 'telegram', id_usuario_destino: 10, mensagem_tratada_ia: 'oi' }],
    usuarios: USUARIOS
  });

  test.each([
    [400, { ok: false, description: 'Bad Request: chat not found' }, 3],
    [403, { ok: false, description: 'Forbidden: bot was blocked by the user' }, 3],
    [500, { ok: false }, 3],
    [503, { ok: false }, 3],
    [200, { ok: false, description: 'rejeitado' }, 3],
    [502, 'Bad Gateway', 5],
    [504, 'Gateway Timeout', 5],
    [200, 'corpo-ilegivel', 5]
  ])('HTTP %s %j → status %s, uma única tentativa', async (http, corpo, esperado) => {
    const { fila } = umTelegram();
    global.fetch = jest.fn(async () => resposta(http, corpo));
    const res = await processar();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(fila[0].status).toBe(esperado);
    expect(fila[0].falha).toMatch(new RegExp(`^TELEGRAM_${esperado === 5 ? 'INDETERMINADO' : 'REJEITADO'}:HTTP_${http}`));
    expect(res.body[esperado === 5 ? 'indeterminadas' : 'falha']).toBe(1);
  });

  test('timeout/erro de rede → 5 (indeterminado), sem retry, sem vazar o token do bot', async () => {
    const { fila } = umTelegram();
    global.fetch = jest.fn(async (url) => {
      const erro = new Error(`network timeout at: ${url}`);
      erro.type = 'request-timeout';
      throw erro;
    });
    await processar();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(fila[0].status).toBe(5);
    expect(fila[0].falha).toBe('TELEGRAM_INDETERMINADO:request-timeout');
    const logs = JSON.stringify([console.log.mock.calls, console.warn.mock.calls, console.error.mock.calls]);
    expect(logs).not.toContain(TOKEN_BOT);
    expect(JSON.stringify(fila)).not.toContain(TOKEN_BOT);
  });

  test('aceito, mas UPDATE do status 2 falha → 5 e não reenvia na execução seguinte', async () => {
    const { fila, enviados } = instalarFila({
      itens: [{ id: 1, tipo: 'telegram', id_usuario_destino: 10, mensagem_tratada_ia: 'oi' }],
      usuarios: USUARIOS,
      falharFinalizacao: (r) => r.status === 2
    });
    const res = await processar();
    expect(res.status).toBe(200);
    expect(fila[0].status).toBe(5);
    expect(fila[0].falha).toBe('ACEITO_SEM_CONFIRMACAO_DB');
    await processar();
    expect(enviados).toHaveLength(1);
  });

  test('aceito e banco totalmente fora na finalização → fica em 4, lote continua, sem reenvio', async () => {
    const { fila, enviados } = instalarFila({
      itens: [1, 2].map((id) => ({ id, tipo: 'telegram', id_usuario_destino: 10, mensagem_tratada_ia: 'oi' })),
      usuarios: USUARIOS,
      falharFinalizacao: (r) => r.id === 1
    });
    const res = await processar();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ processadas: 2, sucesso: 1, indeterminadas: 1 });
    expect(fila.map((l) => l.status)).toEqual([4, 2]);
    await processar();
    expect(enviados).toHaveLength(2);
  });

  test('erro de banco antes do envio → 3, sem envio', async () => {
    const { fila, enviados } = umTelegram();
    on(/SELECT telefone, email, chat_id_telegram/, () => { throw new Error('timeout ao consultar usuarios'); });
    await processar();
    expect(enviados).toHaveLength(0);
    expect(fila[0].status).toBe(3);
    expect(fila[0].falha).toMatch(/^ERRO_PREPARACAO/);
  });

  test('Telegram sem token → 3 (TELEGRAM_NAO_CONFIGURADO), sem fetch', async () => {
    const { fila } = umTelegram();
    delete process.env.TELEGRAM_BOT_TOKEN;
    await processar();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(fila[0]).toMatchObject({ status: 3, falha: 'TELEGRAM_NAO_CONFIGURADO' });
  });

  test('e-mail usa enviarEmailFila e respeita o resultado (rejeitado → 3)', async () => {
    const { fila } = instalarFila({
      itens: [{ id: 1, tipo: 'email', id_usuario_destino: 10, assunto: 'A' }],
      usuarios: USUARIOS
    });
    emailService.enviarEmailFila.mockImplementation(async () => ({ resultado: 'rejeitado', http_status: 422, codigo: 'EMAIL_REJEITADO:HTTP_422' }));
    await processar();
    expect(emailService.enviarEmailFila).toHaveBeenCalledTimes(1);
    expect(fila[0]).toMatchObject({ status: 3, falha: 'EMAIL_REJEITADO:HTTP_422' });
  });

  test('resposta 500 do endpoint não traz detail', async () => {
    on(/SET status = 4/, () => { throw new Error('relation "tb_mensagens_fila" does not exist'); });
    const res = await processar();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ message: 'Falha ao processar fila de mensagens.' });
  });
});

// --------------------------------------------------------------- WhatsApp
describe('WhatsApp (WHATSAPP_ENABLED)', () => {
  const itemWhatsapp = () => instalarFila({
    itens: [{ id: 1, tipo: 'whatsapp', id_usuario_destino: 10, mensagem_bruta: 'oi' }],
    usuarios: USUARIOS
  });

  test('desativado por padrão: processamento marca 3, sem fetch', async () => {
    const { fila } = itemWhatsapp();
    await processar();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(fila[0]).toMatchObject({ status: 3, falha: 'WHATSAPP_DESATIVADO' });
  });

  test('ativado sem URL → 3 (WHATSAPP_NAO_CONFIGURADO), sem fetch', async () => {
    process.env.WHATSAPP_ENABLED = 'true';
    delete process.env.WHATSAPP_DISPATCH_URL;
    const { fila } = itemWhatsapp();
    await processar();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(fila[0]).toMatchObject({ status: 3, falha: 'WHATSAPP_NAO_CONFIGURADO' });
  });

  test('ativado e configurado: 4xx → 3; 200 success → 2; envia X-Idempotency-Key', async () => {
    process.env.WHATSAPP_ENABLED = 'true';
    const { fila } = itemWhatsapp();
    global.fetch = jest.fn(async () => resposta(401, { success: false, message: 'chave inválida' }));
    await processar();
    expect(fila[0]).toMatchObject({ status: 3 });
    expect(fila[0].falha).toMatch(/^WHATSAPP_REJEITADO:HTTP_401/);

    const segundo = itemWhatsapp();
    await processar();
    expect(segundo.fila[0].status).toBe(2);
    expect(global.fetch.mock.calls[0][1].headers['X-Idempotency-Key']).toBe('fila_1');
  });

  test('desativado: enfileiramento individual → 422', async () => {
    const token = sessao({ id: 10, perfil: PERFIL.SINDICO, condominio: 1 });
    const res = await request(app).post('/api/condominio/mensagens/fila')
      .set('Authorization', `Bearer ${token}`)
      .send({ id_usuario_destino: 10, tipo: 'whatsapp', mensagem_bruta: 'oi' });
    expect(res.status).toBe(422);
    expect(callsMatching(/INSERT INTO "condominio-bh"\.tb_mensagens_fila/)).toHaveLength(0);
  });

  test('desativado: lote ignora WhatsApp e enfileira os demais canais', async () => {
    on(/mensagem_whatsapp, mensagem_telegram/, () => [
      { id: 10, email: 'morador@teste.local', telefone: '31999990000', chat_id_telegram: '555', mensagem_whatsapp: true, mensagem_telegram: true }
    ]);
    const token = sessao({ id: 1, perfil: PERFIL.SINDICO, condominio: 1 });
    const res = await request(app).post('/api/condominio/mensagens/fila/lote')
      .set('Authorization', `Bearer ${token}`)
      .send({ perfil_ids: [2], tipos: ['whatsapp', 'telegram'], mensagem_bruta: 'oi' });
    expect(res.status).toBe(201);
    expect(res.body.enfileiradas).toBe(1);
    expect(res.body.ignoradas.whatsapp_canal_desativado).toBe(1);
    const insert = callsMatching(/INSERT INTO "condominio-bh"\.tb_mensagens_fila/)[0];
    expect(Object.values(insert.replacements)).not.toContain('whatsapp');
  });
});

// ------------------------------------------------------------- isolamento
describe('isolamento entre condomínios', () => {
  test('destinatário de outro condomínio → 3, sem envio', async () => {
    const { fila, enviados } = instalarFila({
      itens: [{ id: 1, tipo: 'telegram', id_condominio: 1, id_usuario_destino: 20, mensagem_tratada_ia: 'oi' }],
      usuarios: USUARIOS
    });
    await processar();
    expect(enviados).toHaveLength(0);
    expect(fila[0]).toMatchObject({ status: 3, falha: 'DESTINATARIO_NAO_ENCONTRADO_NO_CONDOMINIO' });
    const consulta = callsMatching(/SELECT telefone, email, chat_id_telegram/)[0];
    expect(consulta.replacements).toEqual({ id: 20, id_condominio: 1 });
  });
});

// ------------------------------------------------------- serviço de e-mail
describe('enviarEmailFila (serviço real, fetch mockado)', () => {
  const { enviarEmailFila } = jest.requireActual('../src/service/emailDispatchService');

  beforeEach(() => { process.env.EMAIL_DISPATCH_URL = 'https://email.teste.local/dispatch'; });

  test.each([
    [200, { success: true }, 'aceito'],
    [200, { success: false, message: 'template inexistente' }, 'rejeitado'],
    [422, { success: false }, 'rejeitado'],
    [500, { success: false }, 'rejeitado'],
    [504, 'x', 'indeterminado']
  ])('HTTP %s %j → %s, uma tentativa', async (http, corpo, esperado) => {
    global.fetch = jest.fn(async () => resposta(http, corpo));
    const r = await enviarEmailFila({ _ref: 'fila_9', emails: ['a@b.c'] });
    expect(r.resultado).toBe(esperado);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test.each([
    [500, { success: false }, 'indeterminado'],
    [503, 'Service Unavailable', 'indeterminado'],
    [502, 'x', 'indeterminado'],
    [504, 'x', 'indeterminado'],
    [501, { success: false }, 'rejeitado'],
    [422, { success: false }, 'rejeitado'],
    [400, { success: false }, 'rejeitado'],
    [200, { success: true }, 'aceito']
  ])('com httpIndeterminado [500, 503] (aprovacao_pendente): HTTP %s → %s', async (http, corpo, esperado) => {
    global.fetch = jest.fn(async () => resposta(http, corpo));
    const r = await enviarEmailFila({ _ref: 'fila_9', emails: ['a@b.c'] }, { httpIndeterminado: [500, 503] });
    expect(r.resultado).toBe(esperado);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    // O corpo enviado ao PHP não muda.
    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ _ref: 'fila_9', emails: ['a@b.c'] });
  });

  test('httpIndeterminado só aceita 5xx: 4xx e valores inválidos são ignorados', async () => {
    global.fetch = jest.fn(async () => resposta(422, { success: false }));
    const r = await enviarEmailFila({ _ref: 'fila_9' }, { httpIndeterminado: [422, '500', 200] });
    expect(r.resultado).toBe('rejeitado');
  });

  test('sem configuração → nao_configurado, sem fetch', async () => {
    delete process.env.EMAIL_DISPATCH_URL;
    const r = await enviarEmailFila({ _ref: 'fila_9' });
    expect(r.resultado).toBe('nao_configurado');
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// ------------------------------------------- payload estruturado (allowlist)
describe('e-mail com payload estruturado (coluna payload, migration 20261130000001)', () => {
  const PAYLOAD = {
    versao: 1, condominio_nome: 'Ed. Alfa', total_pendentes: 1, pedidos_omitidos: 0, link: 'https://emorador.com.br/aprovacao',
    pedidos: [{ unidade_rotulo: 'Bloco', bloco: 'A', apartamento: '101', morador_nome: 'Maria', espaco_nome: 'Salão',
      taxa_reserva: 'R$ 150,00', custo_limpeza: null, data_solicitacao: '28/11/2026', data_evento: '05/12/2026' }]
  };
  const itemEmail = (extra) => instalarFila({
    itens: [{ id: 1, tipo: 'email', id_usuario_destino: 10, assunto: 'Assunto', mensagem_bruta: 'texto', ...extra }],
    usuarios: USUARIOS
  });

  test('payload NULL (mensagens antigas) mantém exatamente o caminho mensagem_morador', async () => {
    for (const extra of [{ payload: null }, {}]) {
      emailService.enviarEmailFila.mockClear();
      const { fila } = itemEmail(extra);
      await processar();
      expect(emailService.enviarEmailFila).toHaveBeenCalledWith({
        _ref: 'fila_1',
        template: 'mensagem_morador',
        emails: ['morador@teste.local'],
        mensagem: { assunto: 'Assunto', texto: 'texto', remetente_nome: 'e-Morador', condominio_nome: 'Condomínio Teste' }
      });
      expect(fila[0].status).toBe(2);
    }
  });

  test('módulo da allowlist com payload válido (objeto JSONB ou string) usa o template novo, só com dados', async () => {
    for (const payload of [PAYLOAD, JSON.stringify(PAYLOAD)]) {
      emailService.enviarEmailFila.mockClear();
      const { fila } = itemEmail({ modulo: 'cron_aprovacao_pendente', payload });
      await processar();
      expect(emailService.enviarEmailFila).toHaveBeenCalledWith(
        { _ref: 'fila_1', template: 'aprovacao_pendente', emails: ['morador@teste.local'], assunto: 'Assunto', dados: PAYLOAD },
        { httpIndeterminado: [500, 503] }
      );
      expect(fila[0].status).toBe(2);
    }
  });

  test('payload NULL chama enviarEmailFila com um único argumento (sem 500/503 indeterminado)', async () => {
    itemEmail({ payload: null });
    await processar();
    expect(emailService.enviarEmailFila.mock.calls[0]).toHaveLength(1);
  });

  test('aprovacao_pendente: resultado indeterminado (500/503 do PHP) → status 5, sem reenvio', async () => {
    const { fila } = itemEmail({ modulo: 'cron_aprovacao_pendente', payload: PAYLOAD });
    emailService.enviarEmailFila.mockImplementation(async () => ({ resultado: 'indeterminado', http_status: 500, codigo: 'EMAIL_INDETERMINADO:HTTP_500' }));
    await processar();
    expect(fila[0]).toMatchObject({ status: 5, falha: 'EMAIL_INDETERMINADO:HTTP_500' });
    await processar();
    expect(emailService.enviarEmailFila).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['módulo fora da allowlist', { modulo: 'comunicado', payload: PAYLOAD }],
    ['módulo nulo', { modulo: null, payload: PAYLOAD }],
    ['HTML em campo', { modulo: 'cron_aprovacao_pendente', payload: { ...PAYLOAD, condominio_nome: '<b>x</b>' } }],
    ['campo extra', { modulo: 'cron_aprovacao_pendente', payload: { ...PAYLOAD, html: 'x' } }],
    ['tipo errado', { modulo: 'cron_aprovacao_pendente', payload: { ...PAYLOAD, total_pendentes: '1' } }],
    ['total inconsistente', { modulo: 'cron_aprovacao_pendente', payload: { ...PAYLOAD, total_pendentes: 9 } }],
    ['link externo', { modulo: 'cron_aprovacao_pendente', payload: { ...PAYLOAD, link: 'https://evil.example/x' } }],
    ['JSON inválido', { modulo: 'cron_aprovacao_pendente', payload: '{nao-e-json' }],
    ['grande demais', { modulo: 'cron_aprovacao_pendente', payload: 'x'.repeat(130 * 1024) }]
  ])('%s → 3 (PAYLOAD_INVALIDO), sem envio', async (_nome, extra) => {
    const { fila } = itemEmail(extra);
    await processar();
    expect(emailService.enviarEmailFila).not.toHaveBeenCalled();
    expect(fila[0]).toMatchObject({ status: 3, falha: 'PAYLOAD_INVALIDO' });
  });

  test('isolamento continua valendo para payload: destinatário de outro condomínio → 3', async () => {
    const { fila } = instalarFila({
      itens: [{ id: 1, tipo: 'email', id_condominio: 1, id_usuario_destino: 20, modulo: 'cron_aprovacao_pendente', payload: PAYLOAD }],
      usuarios: USUARIOS
    });
    await processar();
    expect(emailService.enviarEmailFila).not.toHaveBeenCalled();
    expect(fila[0]).toMatchObject({ status: 3, falha: 'DESTINATARIO_NAO_ENCONTRADO_NO_CONDOMINIO' });
  });
});

// ------------------------------------------- revalidação do destinatário (crons)
describe('crons de lembrete: revalidação do destinatário no envio', () => {
  const { montarMensagem } = require('../src/task/cron/lembreteManutencaoRotina')._internos;
  const PAYLOADS = {
    cron_aprovacao_pendente: {
      versao: 1, condominio_nome: 'Ed. Alfa', total_pendentes: 1, pedidos_omitidos: 0, link: 'https://emorador.com.br/aprovacao',
      pedidos: [{ unidade_rotulo: 'Bloco', bloco: 'A', apartamento: '101', morador_nome: 'Maria', espaco_nome: 'Salão',
        taxa_reserva: null, custo_limpeza: null, data_solicitacao: '28/11/2026', data_evento: '05/12/2026' }]
    },
    cron_lembrete_manutencao: montarMensagem({
      condominio_nome: 'Ed. Alfa', nome_rotina: 'Bombas', local_rotina: null, nome_tipo: null, fornecedor_nome: null,
      data_prevista: '31/12/2026', marco_dias: 30
    }).payload
  };
  const sindico = (extra = {}) => ({ id: 30, id_condominio: 1, email: 'Sindico@Alfa.Local ', nome: 'Sind', tipo_perfil_id: 3, status: 'ativo', ...extra });
  const cenario = (modulo, usuario, opcoes = {}) => instalarFila({
    itens: [{ id: 1, tipo: 'email', id_condominio: 1, id_usuario_destino: 30, modulo, assunto: 'Assunto', mensagem_bruta: 'texto', payload: PAYLOADS[modulo] }],
    usuarios: usuario ? [usuario, ...USUARIOS] : USUARIOS,
    ...opcoes
  });
  const MODULOS = Object.keys(PAYLOADS);

  test.each(MODULOS)('%s: ativo e autorizado → envia ao e-mail atual normalizado (status 2)', async (modulo) => {
    const { fila } = cenario(modulo, sindico());
    await processar();
    expect(emailService.enviarEmailFila).toHaveBeenCalledTimes(1);
    expect(emailService.enviarEmailFila.mock.calls[0][0]).toMatchObject({ emails: ['sindico@alfa.local'], dados: PAYLOADS[modulo] });
    expect(fila[0].status).toBe(2);
  });

  test.each(MODULOS)('%s: subsíndico (perfil 4) com status "Ativo" continua autorizado', async (modulo) => {
    const { fila } = cenario(modulo, sindico({ tipo_perfil_id: 4, status: 'Ativo' }));
    await processar();
    expect(fila[0].status).toBe(2);
  });

  test.each([
    ['desativado após o enfileiramento', { status: 'inativo' }, {}, 'DESTINATARIO_NAO_AUTORIZADO'],
    ['perdeu o perfil autorizado', { tipo_perfil_id: 1 }, {}, 'DESTINATARIO_NAO_AUTORIZADO'],
    ['perfil nulo', { tipo_perfil_id: null }, {}, 'DESTINATARIO_NAO_AUTORIZADO'],
    ['condomínio desativado', {}, { condominiosInativos: [1] }, 'DESTINATARIO_NAO_AUTORIZADO'],
    ['e-mail atual inválido', { email: 'nao-e-email' }, {}, 'DESTINATARIO_NAO_AUTORIZADO'],
    ['e-mail removido', { email: '' }, {}, 'DESTINATARIO_NAO_AUTORIZADO'],
    ['mudou de condomínio', { id_condominio: 2 }, {}, 'DESTINATARIO_NAO_ENCONTRADO_NO_CONDOMINIO'],
    ['excluído', null, {}, 'DESTINATARIO_NAO_ENCONTRADO_NO_CONDOMINIO']
  ])('%s → falha definitiva (3), sem envio e sem reenvio', async (_nome, mudanca, opcoes, codigo) => {
    for (const modulo of MODULOS) {
      emailService.enviarEmailFila.mockClear();
      const log = jest.spyOn(console, 'error').mockImplementation(() => {});
      const { fila } = cenario(modulo, mudanca === null ? null : sindico(mudanca), opcoes);
      await processar();
      await processar(); // status 3 é terminal
      expect(emailService.enviarEmailFila).not.toHaveBeenCalled();
      expect(fila[0]).toMatchObject({ status: 3, falha: codigo });
      expect(log.mock.calls.flat().join(' ')).not.toMatch(/@/);
      log.mockRestore();
    }
  });

  test.each(MODULOS)('%s: autorizado que alterou o e-mail → envia ao e-mail NOVO', async (modulo) => {
    const { fila } = cenario(modulo, sindico({ email: 'novo.email@alfa.local' }));
    await processar();
    expect(emailService.enviarEmailFila.mock.calls[0][0].emails).toEqual(['novo.email@alfa.local']);
    expect(fila[0].status).toBe(2);
  });

  test.each(MODULOS)('%s: erro de banco na revalidação → 3 (ERRO_PREPARACAO), sem envio (fail closed)', async (modulo) => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { fila } = cenario(modulo, sindico(), { falharRevalidacao: true });
    await processar();
    log.mockRestore();
    expect(emailService.enviarEmailFila).not.toHaveBeenCalled();
    expect(fila[0].status).toBe(3);
    expect(fila[0].falha).toMatch(/^ERRO_PREPARACAO/);
  });

  test('regressão: demais módulos e canais não são revalidados (usuário inativo/sem perfil continua recebendo)', async () => {
    const inativo = { id: 40, id_condominio: 1, telefone: '31977770000', email: 'morador2@teste.local', chat_id_telegram: '999', nome: 'Caio', tipo_perfil_id: 1, status: 'inativo' };
    const { fila } = instalarFila({
      itens: [
        { id: 1, tipo: 'email', id_usuario_destino: 40, modulo: 'comunicado', assunto: 'A', mensagem_bruta: 'x' },
        { id: 2, tipo: 'email', id_usuario_destino: 40, modulo: null, assunto: 'A', mensagem_bruta: 'x', payload: null },
        { id: 3, tipo: 'telegram', id_usuario_destino: 40, modulo: 'comunicado', mensagem_bruta: 'x' }
      ],
      usuarios: [inativo]
    });
    await processar();
    expect(fila.map((l) => l.status)).toEqual([2, 2, 2]);
    expect(emailService.enviarEmailFila).toHaveBeenCalledTimes(2);
    expect(emailService.enviarEmailFila.mock.calls[0][0].emails).toEqual(['morador2@teste.local']);
    expect(callsMatching(/JOIN "condominio-bh"\."tb-condominios" c\s+ON c\.id = tu\.id_condominio/)).toHaveLength(0);
  });
});

// ------------------------------------------- revalidação: lembrete de reserva
describe('cron_lembrete_reserva: revalidação da reserva e do destinatário no envio', () => {
  const { montarMensagem, payloadArmazenado, relogio } = require('../src/task/cron/lembreteReserva')._internos;
  // Relógio fixo (11:30 de 01/12/2026 em SP): as reservas de 04/12 ainda estão no futuro,
  // independentemente da data em que a suíte rodar.
  const agoraOriginal = relogio.agora;
  const fixarRelogio = (iso) => { relogio.agora = () => new Date(iso); };
  beforeEach(() => fixarRelogio('2026-12-01T14:30:00Z'));
  afterEach(() => { relogio.agora = agoraOriginal; });
  const BASE = {
    condominios: { 1: { nome: 'Ed. Alfa', ativo: true, escrita_bloco: 'Bloco' } },
    espacos: { 5: { id_condominio: 1, nome: 'Salão' } },
    reservas: { 77: { id_condominio: 1, id_espaco: 5, id_usuario: 30, status: 3, data: '2026-12-04', periodo_manha: true, periodo_tarde: false, periodo_noite: false, modo_sala: null } }
  };
  const morador = (extra = {}) => ({ id: 30, id_condominio: 1, nome: 'Maria', sobrenome: 'Souza', bloco: 'A', apartamento: '101', email: 'Maria@Alfa.Local', tipo_perfil_id: 1, status: 'ativo', ...extra });
  const sindico = (extra = {}) => ({ id: 31, id_condominio: 1, nome: 'Sind', email: 'sind@alfa.local', tipo_perfil_id: 3, status: 'ativo', ...extra });
  const clone = (o) => JSON.parse(JSON.stringify(o));
  // Mesma linha que a SQL de reservaConsultas devolveria (ou null).
  const linhaDe = (mundo, idReserva, idCondominio) => {
    const r = mundo.reservas[idReserva];
    if (!r || r.id_condominio !== idCondominio || ![1, 2, 3].includes(r.status)) return null;
    const c = mundo.condominios[r.id_condominio];
    const e = mundo.espacos[r.id_espaco];
    const u = mundo.usuarios.find((x) => x.id === r.id_usuario && x.id_condominio === r.id_condominio && ['ativo', 'Ativo'].includes(x.status));
    if (!c || !c.ativo || !e || e.id_condominio !== r.id_condominio || !u) return null;
    const [a, m, d] = r.data.split('-');
    return { id_reserva: idReserva, id_condominio: r.id_condominio, id_usuario: r.id_usuario, id_espaco: r.id_espaco, status: r.status, periodo_manha: r.periodo_manha,
      periodo_tarde: r.periodo_tarde, periodo_noite: r.periodo_noite, modo_sala: r.modo_sala, data_reserva_iso: r.data, data_reserva: `${d}/${m}/${a}`,
      condominio_nome: c.nome, escrita_bloco: c.escrita_bloco, espaco_nome: e.nome, morador_nome: u.nome, morador_sobrenome: u.sobrenome,
      morador_bloco: u.bloco, morador_apartamento: u.apartamento, morador_email: u.email };
  };
  // Enfileira com o estado ORIGINAL; depois aplica `mudar` e processa a fila.
  function cenario(papel, mudar = () => {}, { falhar = false } = {}) {
    const mundo = { ...clone(BASE), usuarios: [morador(), sindico()] };
    const destino = papel === 'morador' ? 30 : 31;
    const linhaOriginal = linhaDe(mundo, 77, 1);
    const { payload, assunto } = montarMensagem(linhaOriginal, papel);
    const interno = payloadArmazenado(payload, linhaOriginal); // formato armazenado (com _controle)
    mudar(mundo);
    const resultado = instalarFila({
      itens: [{ id: 1, tipo: 'email', id_condominio: 1, id_usuario_destino: destino, modulo: 'cron_lembrete_reserva', assunto, mensagem_bruta: 'x', payload: interno }],
      usuarios: mundo.usuarios
    });
    on(/AND ea\.id = :id_reserva/, (r) => {
      if (falhar) throw new Error('conexão perdida com o banco');
      const l = linhaDe(mundo, r.id_reserva, r.id_condominio);
      return l ? [l] : [];
    });
    on(/WHERE tu\.id = :id\s+AND tu\.id_condominio = :id_condominio\s+AND COALESCE\(tu\.tipo_perfil_id/, (r) => mundo.usuarios.filter((u) => u.id === r.id
      && u.id_condominio === r.id_condominio && mundo.condominios[u.id_condominio] && ['3', '4'].includes(String(u.tipo_perfil_id))
      && ['ativo', 'Ativo'].includes(u.status) && u.email));
    return { ...resultado, payload };
  }

  test.each(['morador', 'sindico'])('%s autorizado → envia ao e-mail atual; o envelope ao PHP tem só os 14 campos (sem _controle)', async (papel) => {
    const { fila, payload } = cenario(papel);
    expect(fila[0].payload._controle).toEqual({ versao: 1, id_espaco: 5, id_usuario: 30 });
    await processar();
    expect(fila[0].status).toBe(2);
    const envelope = emailService.enviarEmailFila.mock.calls[0][0];
    expect(envelope).toMatchObject({ template: 'reserva_lembrete_cron', emails: [papel === 'morador' ? 'maria@alfa.local' : 'sind@alfa.local'] });
    expect(envelope.dados).toEqual(payload);
    expect(Object.keys(envelope.dados)).toHaveLength(14);
    expect(JSON.stringify(emailService.enviarEmailFila.mock.calls[0])).not.toMatch(/_controle|id_espaco|"id_usuario"/);
  });

  test.each([
    ['ausente', (p) => { const { _controle, ...resto } = p; return resto; }],
    ['nulo', (p) => ({ ...p, _controle: null })],
    ['id_espaco como string', (p) => ({ ...p, _controle: { ...p._controle, id_espaco: '5' } })],
    ['id_usuario zero', (p) => ({ ...p, _controle: { ...p._controle, id_usuario: 0 } })],
    ['versão desconhecida', (p) => ({ ...p, _controle: { ...p._controle, versao: 2 } })],
    ['chave extra no bloco', (p) => ({ ...p, _controle: { ...p._controle, extra: 1 } })]
  ])('metadados internos %s → 3 (PAYLOAD_INVALIDO), sem consultar a reserva e sem envio', async (_nome, adulterar) => {
    const mundo = { ...clone(BASE), usuarios: [morador()] };
    const linha = linhaDe(mundo, 77, 1);
    const interno = payloadArmazenado(montarMensagem(linha, 'morador').payload, linha);
    const { fila } = instalarFila({
      itens: [{ id: 1, tipo: 'email', id_condominio: 1, id_usuario_destino: 30, modulo: 'cron_lembrete_reserva', payload: adulterar(interno), mensagem_bruta: 'x' }],
      usuarios: mundo.usuarios
    });
    await processar();
    expect(fila[0]).toMatchObject({ status: 3, falha: 'PAYLOAD_INVALIDO' });
    expect(callsMatching(/AND ea\.id = :id_reserva/)).toHaveLength(0);
    expect(emailService.enviarEmailFila).not.toHaveBeenCalled();
  });

  test.each([
    ['morador', 'reserva cancelada', (m) => { m.reservas[77].status = 5; }, 'RESERVA_NAO_ELEGIVEL'],
    ['sindico', 'reserva reprovada', (m) => { m.reservas[77].status = 4; }, 'RESERVA_NAO_ELEGIVEL'],
    ['morador', 'reserva excluída', (m) => { delete m.reservas[77]; }, 'RESERVA_NAO_ELEGIVEL'],
    ['morador', 'reserva reagendada', (m) => { m.reservas[77].data = '2026-12-05'; }, 'RESERVA_ALTERADA'],
    ['sindico', 'período alterado', (m) => { m.reservas[77].periodo_noite = true; }, 'RESERVA_ALTERADA'],
    ['morador', 'espaço renomeado', (m) => { m.espacos[5].nome = 'Churrasqueira'; }, 'RESERVA_ALTERADA'],
    ['morador', 'situação mudou depois do enfileiramento', (m) => { m.reservas[77].status = 1; }, 'RESERVA_ALTERADA'],
    ['sindico', 'condomínio desativado', (m) => { m.condominios[1].ativo = false; }, 'RESERVA_NAO_ELEGIVEL'],
    ['morador', 'responsável trocado', (m) => { m.usuarios.push(morador({ id: 32, email: 'outro@alfa.local' })); m.reservas[77].id_usuario = 32; }, 'RESERVA_ALTERADA'],
    // Nomes, unidade e demais dados exibidos IDÊNTICOS: só os ids internos denunciam a troca.
    ['morador', 'espaço trocado por outro com o mesmo nome', (m) => { m.espacos[6] = { id_condominio: 1, nome: 'Salão' }; m.reservas[77].id_espaco = 6; }, 'RESERVA_ALTERADA'],
    ['sindico', 'espaço trocado por outro com o mesmo nome', (m) => { m.espacos[6] = { id_condominio: 1, nome: 'Salão' }; m.reservas[77].id_espaco = 6; }, 'RESERVA_ALTERADA'],
    ['morador', 'morador trocado (mesmo nome e unidade)', (m) => { m.usuarios.push(morador({ id: 33 })); m.reservas[77].id_usuario = 33; }, 'RESERVA_ALTERADA'],
    ['sindico', 'morador trocado (mesmo nome e unidade)', (m) => { m.usuarios.push(morador({ id: 33 })); m.reservas[77].id_usuario = 33; }, 'RESERVA_ALTERADA'],
    ['morador', 'morador desativado', (m) => { m.usuarios[0].status = 'inativo'; }, 'RESERVA_NAO_ELEGIVEL'],
    ['morador', 'morador sem e-mail válido', (m) => { m.usuarios[0].email = 'nao-e-email'; }, 'RESERVA_NAO_ELEGIVEL'],
    ['sindico', 'síndico rebaixado', (m) => { m.usuarios[1].tipo_perfil_id = 1; }, 'DESTINATARIO_NAO_AUTORIZADO'],
    ['sindico', 'síndico desativado', (m) => { m.usuarios[1].status = 'inativo'; }, 'DESTINATARIO_NAO_AUTORIZADO'],
    ['sindico', 'síndico mudou de condomínio', (m) => { m.usuarios[1].id_condominio = 2; }, 'DESTINATARIO_NAO_ENCONTRADO_NO_CONDOMINIO']
  ])('%s: %s → 3 (%s), sem envio e sem reenvio', async (papel, _nome, mudar, codigo) => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { fila } = cenario(papel, mudar);
    await processar();
    await processar();
    log.mockRestore();
    expect(emailService.enviarEmailFila).not.toHaveBeenCalled();
    expect(fila[0]).toMatchObject({ status: 3, falha: codigo });
    expect(log.mock.calls.flat().join(' ')).not.toMatch(/@/);
  });

  test.each(['morador', 'sindico'])('%s alterou o e-mail → envia ao endereço NOVO', async (papel) => {
    const { fila } = cenario(papel, (m) => { m.usuarios[papel === 'morador' ? 0 : 1].email = ' Novo@Alfa.Local '; });
    await processar();
    expect(fila[0].status).toBe(2);
    expect(emailService.enviarEmailFila.mock.calls[0][0].emails).toEqual(['novo@alfa.local']);
  });

  test('erro de banco na revalidação → 3 (ERRO_PREPARACAO), sem envio', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { fila } = cenario('morador', () => {}, { falhar: true });
    await processar();
    log.mockRestore();
    expect(emailService.enviarEmailFila).not.toHaveBeenCalled();
    expect(fila[0].status).toBe(3);
    expect(fila[0].falha).toMatch(/^ERRO_PREPARACAO/);
  });

  test.each([
    ['2026-12-04T02:59:59Z', 'enviado (03/12 23:59 em SP: a reserva de 04/12 ainda é futura)', 2, null],
    ['2026-12-04T03:00:00Z', 'expirado (04/12 00:00 em SP: dia da reserva)', 3, 'RESERVA_LEMBRETE_EXPIRADO'],
    ['2026-12-06T15:00:00Z', 'expirado (data já passou)', 3, 'RESERVA_LEMBRETE_EXPIRADO']
  ])('virada de data — agora %s → %s', async (agora, _desc, status, falha) => {
    const { fila } = cenario('morador');
    fixarRelogio(agora);
    await processar();
    expect(fila[0]).toMatchObject({ status, falha });
    if (falha) {
      expect(emailService.enviarEmailFila).not.toHaveBeenCalled();
      expect(callsMatching(/AND ea\.id = :id_reserva/)).toHaveLength(0); // bloqueia antes de consultar
    }
  });

  test('expiração é exclusiva da reserva: manutenção e aprovação com datas passadas continuam enviando', async () => {
    fixarRelogio('2027-06-01T12:00:00Z');
    const { montarMensagem: montarManut } = require('../src/task/cron/lembreteManutencaoRotina')._internos;
    const manut = montarManut({ condominio_nome: 'Ed. Alfa', nome_rotina: 'Bombas', local_rotina: null, nome_tipo: null, fornecedor_nome: null,
      data_prevista: '31/12/2026', marco_dias: 30 }).payload;
    const aprov = { versao: 1, condominio_nome: 'Ed. Alfa', total_pendentes: 1, pedidos_omitidos: 0, link: 'https://emorador.com.br/aprovacao',
      pedidos: [{ unidade_rotulo: 'Bloco', bloco: 'A', apartamento: '101', morador_nome: 'Maria', espaco_nome: 'Salão',
        taxa_reserva: null, custo_limpeza: null, data_solicitacao: '28/11/2026', data_evento: '05/12/2026' }] };
    const sind = { id: 31, id_condominio: 1, nome: 'Sind', email: 'sind@alfa.local', tipo_perfil_id: 3, status: 'ativo' };
    const { fila } = instalarFila({
      itens: [
        { id: 1, tipo: 'email', id_condominio: 1, id_usuario_destino: 31, modulo: 'cron_lembrete_manutencao', assunto: 'A', mensagem_bruta: 'x', payload: manut },
        { id: 2, tipo: 'email', id_condominio: 1, id_usuario_destino: 31, modulo: 'cron_aprovacao_pendente', assunto: 'A', mensagem_bruta: 'x', payload: aprov }
      ],
      usuarios: [sind]
    });
    await processar();
    expect(fila.map((l) => [l.status, l.falha])).toEqual([[2, null], [2, null]]);
  });

  test('payload adulterado → 3 (PAYLOAD_INVALIDO) antes de consultar a reserva', async () => {
    const mundo = { ...clone(BASE), usuarios: [morador()] };
    const { payload } = montarMensagem(linhaDe(mundo, 77, 1), 'morador');
    const { fila } = instalarFila({
      itens: [{ id: 1, tipo: 'email', id_condominio: 1, id_usuario_destino: 30, modulo: 'cron_lembrete_reserva', payload: { ...payload, observacao: 'x' }, mensagem_bruta: 'x' }],
      usuarios: mundo.usuarios
    });
    await processar();
    expect(fila[0]).toMatchObject({ status: 3, falha: 'PAYLOAD_INVALIDO' });
    expect(callsMatching(/AND ea\.id = :id_reserva/)).toHaveLength(0);
  });
});
