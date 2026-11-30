'use strict';

// Crons centralizados: guarda por rotina (X-Cron-Key) e lembrete de aprovação
// pendente. Banco simulado (fakeDb), sem rede e sem e-mail real.

const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const { validarAprovacaoPendente } = require('../src/helpers/templatesFila');
const rotina = require('../src/task/cron/lembreteAprovacaoPendente');

const { on, callsMatching, state } = fakeDb._fake;
const ROTA = '/api/cron/lembrete-aprovacao-pendente';
const CHAVE = 'chave-cron-aprovacao-0123456789abcdef';
const CHAVE_FILA = 'chave-cron-fila-0123456789abcdef-xyz';
const ENV_ORIGINAL = { ...process.env };

beforeEach(() => {
  process.env.CRON_SERVICE_KEY_LEMBRETE_APROVACAO = CHAVE;
  process.env.CRON_QUEUE_KEY = CHAVE_FILA;
  delete process.env.CRON_TEMPO_MAX_MS;
  delete process.env.APP_BASE_URL;
});
afterAll(() => { process.env = ENV_ORIGINAL; });

const disparar = (corpo = {}, chave = CHAVE) => {
  const req = request(app).post(ROTA);
  if (chave) req.set('X-Cron-Key', chave);
  return req.send(corpo);
};

// ------------------------------------------------------------ mundo simulado
// condominios: [{ id, nome, escrita_bloco, ativo }]
// pendencias: [{ id_condominio, ...campos da SELECT }] (já filtradas por status)
// usuarios:   [{ id, id_condominio, email, tipo_perfil_id, status }]
function instalarMundo({ condominios = [], pendencias = [], usuarios = [], falharPendencias = false, falharFila = null } = {}) {
  const fila = [];
  const dedup = new Set();

  on(/FROM "condominio-bh"\."tb-condominios" c\s+WHERE c\.ativo = true/, (r) => condominios
    .filter((c) => c.ativo !== false && c.id > r.cursor)
    .sort((a, b) => a.id - b.id)
    .slice(0, r.lote));

  on(/FROM "condominio-bh"\.tb_espaco_agenda ea/, (r) => {
    if (falharPendencias) throw Object.assign(new Error('relation "tb_espaco_agenda" does not exist'), { name: 'SequelizeDatabaseError' });
    const linhas = [];
    for (const id of r.ids) {
      const doCondominio = pendencias.filter((p) => p.id_condominio === id);
      doCondominio.slice(0, r.max).forEach((p, i) => linhas.push({ ...p, total: String(doCondominio.length), ordem: String(i + 1) }));
    }
    return linhas;
  });

  // Mesmo filtro da SQL real (perfis 3/4, ativo, e-mail não vazio, condomínio).
  on(/FROM "condominio-bh"\."tb-usuarios" tu\s+WHERE tu\.id_condominio IN/, (r) => usuarios
    .filter((u) => r.ids.includes(u.id_condominio)
      && ['3', '4'].includes(String(u.tipo_perfil_id))
      && ['ativo', 'Ativo'].includes(u.status)
      && u.email)
    .sort((a, b) => a.id_condominio - b.id_condominio || a.id - b.id));

  on(/WITH dedup AS/, (r) => {
    if (falharFila && falharFila(r)) throw Object.assign(new Error('falha simulada na fila'), { name: 'SequelizeDatabaseError' });
    const chave = `${r.rotina}|${r.id_condominio}|${r.digest}|${r.data_local}`;
    if (dedup.has(chave)) return [];
    dedup.add(chave);
    fila.push({ ...r, payload: JSON.parse(r.payload) });
    return [{ id: fila.length }];
  });

  on(/SELECT 1 AS existe FROM "condominio-bh"\.tb_cron_envio/, (r) => (
    dedup.has(`${r.rotina}|${r.id_condominio}|${r.digest}|${r.data_local}`) ? [{ existe: 1 }] : []
  ));

  return { fila, dedup };
}

const pedido = (idCondominio, extra = {}) => ({
  id_condominio: idCondominio,
  morador_nome: 'Maria Souza',
  apartamento: '101',
  bloco: 'A',
  espaco_nome: 'Salão de Festas',
  taxa_reserva: '150.00',
  custo_limpeza: '50.00',
  data_solicitacao: '28/11/2026',
  data_evento: '05/12/2026',
  ...extra
});
const sindico = (id, idCondominio, email, extra = {}) => ({ id, id_condominio: idCondominio, email, tipo_perfil_id: 3, status: 'ativo', ...extra });

// ------------------------------------------------------------------ guarda
describe('guarda X-Cron-Key por rotina', () => {
  test('chave ausente, incorreta ou de outra rotina → 401, sem consultar condomínios', async () => {
    instalarMundo({ condominios: [{ id: 1, nome: 'A' }] });
    expect((await disparar({}, null)).status).toBe(401);
    expect((await disparar({}, 'x'.repeat(CHAVE.length))).status).toBe(401);
    expect((await disparar({}, CHAVE.slice(0, -1))).status).toBe(401);
    process.env.CRON_SERVICE_KEY_LEMBRETE_MANUTENCAO = 'chave-de-outra-rotina-0123456789abcdef';
    expect((await disparar({}, process.env.CRON_SERVICE_KEY_LEMBRETE_MANUTENCAO)).status).toBe(401);
    expect(callsMatching(/tb-condominios/)).toHaveLength(0);
  });

  test('CRON_QUEUE_KEY não autoriza o novo endpoint (nem em X-Cron-Key nem em X-Cron-Queue-Key)', async () => {
    expect((await disparar({}, CHAVE_FILA)).status).toBe(401);
    const res = await request(app).post(ROTA).set('X-Cron-Queue-Key', CHAVE_FILA).send({});
    expect(res.status).toBe(401);
  });

  test('nova chave não autoriza a fila existente nem APIs administrativas', async () => {
    const fila = await request(app).post('/api/condominio/mensagens/fila/processar').set('X-Cron-Key', CHAVE).set('X-Cron-Queue-Key', CHAVE);
    expect(fila.status).toBe(401);
    for (const rota of ['/api/condominio/condominios', '/api/condominio/usuarios/por-perfis', '/api/condominio/espacos/agenda']) {
      const res = await request(app).get(rota).set('X-Cron-Key', CHAVE);
      expect(res.status).toBe(401);
    }
  });

  test('configuração ausente ou curta falha fechada (401 mesmo com o header igual)', async () => {
    delete process.env.CRON_SERVICE_KEY_LEMBRETE_APROVACAO;
    expect((await disparar({}, CHAVE)).status).toBe(401);
    process.env.CRON_SERVICE_KEY_LEMBRETE_APROVACAO = 'curta-demais';
    expect((await disparar({}, 'curta-demais')).status).toBe(401);
  });

  test('rate limit separado por escopo; chave nunca aparece no log', async () => {
    const aviso = jest.spyOn(console, 'warn').mockImplementation(() => {});
    let ultima;
    for (let i = 0; i < 21; i += 1) ultima = await disparar({}, `errada-${i}`);
    expect(ultima.status).toBe(429);
    expect(ultima.headers['retry-after']).toBe('900');
    const chaves = [...state.rateLimit.keys()].map((k) => k.split('|')[0]);
    expect(chaves.every((k) => k.startsWith('cron:svc:lembrete_aprovacao:ip:'))).toBe(true);
    // Escopo da fila antiga continua livre:
    const filaAntiga = await request(app).post('/api/condominio/mensagens/fila/processar').set('X-Cron-Queue-Key', 'errada');
    expect(filaAntiga.status).toBe(401);
    const logs = aviso.mock.calls.flat().join(' ');
    expect(logs).not.toContain(CHAVE);
    expect(logs).not.toContain('errada-');
    aviso.mockRestore();
  });

  test('corpo com campo desconhecido (ex.: force) ou tipo errado → 400, sem processar', async () => {
    instalarMundo({ condominios: [{ id: 1, nome: 'A' }] });
    for (const corpo of [{ force: true }, { forcar: 1 }, { simular: 'sim' }, { cursor: -1 }, { cursor: 1.5 }, [1]]) {
      expect((await disparar(corpo)).status).toBe(400);
    }
    expect(callsMatching(/tb-condominios/)).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ rotina
describe('lembrete de aprovação pendente', () => {
  test('um conteúdo por condomínio e uma mensagem por destinatário válido e único (perfis 3/4 ativos)', async () => {
    const { fila } = instalarMundo({
      condominios: [{ id: 1, nome: 'Ed. Alfa', escrita_bloco: 'Torre' }],
      pendencias: [pedido(1), pedido(1, { morador_nome: 'João', espaco_nome: 'Churrasqueira', custo_limpeza: null })],
      usuarios: [
        sindico(10, 1, ' Sindico@Alfa.com '),
        sindico(11, 1, 'sindico@alfa.com', { tipo_perfil_id: 4 }), // mesmo e-mail normalizado: descartado
        sindico(12, 1, 'sub@alfa.com', { tipo_perfil_id: '4', status: 'Ativo' }),
        sindico(13, 1, 'email-invalido'),
        sindico(14, 1, 'inativo@alfa.com', { status: 'inativo' }),
        sindico(15, 1, 'morador@alfa.com', { tipo_perfil_id: 1 })
      ]
    });

    const res = await disparar();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      rotina: 'lembrete_aprovacao', simulacao: false, completo: true, proximo_cursor: null,
      condominios_avaliados: 1, condominios_com_pendencia: 1, mensagens_enfileiradas: 2, ignoradas_dedup: 0, falhas: 0
    });
    expect(fila.map((m) => m.id_usuario_destino).sort()).toEqual([10, 12]);
    // Status 1 (Em andamento) e 2 (Em Reserva), como no cron original.
    const [consulta] = callsMatching(/FROM "condominio-bh"\.tb_espaco_agenda ea/);
    expect(consulta.replacements.status).toEqual([1, 2]);
    expect(consulta.sql).toMatch(/ea\.status IN \(:status\)/);
    const [m] = fila;
    expect(m).toMatchObject({ modulo: 'cron_aprovacao_pendente', rotina: 'lembrete_aprovacao', id_condominio: 1 });
    expect(m.assunto).toBe('⏳ 2 pedido(s) de reserva aguardando aprovação - Ed. Alfa');
    expect(m.payload).toEqual({
      versao: 1, condominio_nome: 'Ed. Alfa', total_pendentes: 2, pedidos_omitidos: 0, link: 'https://emorador.com.br/aprovacao',
      pedidos: [
        { unidade_rotulo: 'Torre', bloco: 'A', apartamento: '101', morador_nome: 'Maria Souza', espaco_nome: 'Salão de Festas',
          taxa_reserva: 'R$ 150,00', custo_limpeza: 'R$ 50,00', data_solicitacao: '28/11/2026', data_evento: '05/12/2026' },
        { unidade_rotulo: 'Torre', bloco: 'A', apartamento: '101', morador_nome: 'João', espaco_nome: 'Churrasqueira',
          taxa_reserva: 'R$ 150,00', custo_limpeza: null, data_solicitacao: '28/11/2026', data_evento: '05/12/2026' }
      ]
    });
    expect(validarAprovacaoPendente(m.payload)).toBeTruthy();
    // Deduplicação por digest (o e-mail não vai para a tabela de controle).
    expect(m.digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(fila.map((x) => [x.digest, x.rotina, x.data_local]))).not.toMatch(/@/);
  });

  test('sem pendências ou sem destinatários válidos: não enfileira', async () => {
    const { fila } = instalarMundo({
      condominios: [{ id: 1, nome: 'Sem pendência' }, { id: 2, nome: 'Sem síndico' }],
      pendencias: [pedido(2)],
      usuarios: [sindico(10, 1, 'a@a.com'), sindico(20, 2, 'invalido')]
    });
    const res = await disparar();
    expect(res.body).toMatchObject({ condominios_sem_pendencia: 1, condominios_com_pendencia: 1, sem_destinatario: 1, mensagens_enfileiradas: 0 });
    expect(fila).toHaveLength(0);
  });

  test('isolamento: pendências e destinatários nunca cruzam condomínios', async () => {
    const { fila } = instalarMundo({
      condominios: [{ id: 1, nome: 'Um' }, { id: 2, nome: 'Dois' }],
      pendencias: [pedido(1, { espaco_nome: 'Sala do Um' }), pedido(2, { espaco_nome: 'Sala do Dois' }), pedido(2, { espaco_nome: 'Sala do Dois B' })],
      usuarios: [sindico(10, 1, 'um@x.com'), sindico(20, 2, 'dois@x.com')]
    });
    await disparar();
    const doUm = fila.find((m) => m.id_usuario_destino === 10);
    const doDois = fila.find((m) => m.id_usuario_destino === 20);
    expect(doUm.id_condominio).toBe(1);
    expect(doUm.payload.pedidos.map((p) => p.espaco_nome)).toEqual(['Sala do Um']);
    expect(doDois.id_condominio).toBe(2);
    expect(doDois.payload.total_pendentes).toBe(2);
    expect(doDois.payload.pedidos.every((p) => p.espaco_nome.startsWith('Sala do Dois'))).toBe(true);
  });

  test('lotes e cursor: 120 condomínios sem perda, inclusive com interrupção por tempo', async () => {
    const condominios = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, nome: `C${i + 1}` }));
    const { fila } = instalarMundo({
      condominios,
      pendencias: condominios.map((c) => pedido(c.id)),
      usuarios: condominios.map((c) => sindico(1000 + c.id, c.id, `s${c.id}@x.com`))
    });
    // Orçamento mínimo força interrupções; o PHP repete com o cursor.
    process.env.CRON_TEMPO_MAX_MS = '1000';
    const agoraReal = Date.now;
    let relogio = agoraReal();
    Date.now = () => { relogio += 30; return relogio; }; // cada leitura avança 30 ms
    let cursor = 0;
    let chamadas = 0;
    let res;
    try {
      do {
        res = await disparar(cursor ? { cursor } : {});
        expect(res.status).toBe(200);
        cursor = res.body.proximo_cursor;
        chamadas += 1;
      } while (!res.body.completo && chamadas < 50);
    } finally {
      Date.now = agoraReal;
    }
    expect(res.body.completo).toBe(true);
    expect(chamadas).toBeGreaterThan(1);
    expect(new Set(fila.map((m) => m.id_condominio)).size).toBe(120);
    expect(fila).toHaveLength(120);
  });

  test('mais de 300 pendências: payload leva 300 e informa as omitidas (sem truncar em silêncio)', async () => {
    const { fila } = instalarMundo({
      condominios: [{ id: 1, nome: 'Grande' }],
      pendencias: Array.from({ length: 305 }, (_, i) => pedido(1, { apartamento: String(i) })),
      usuarios: [sindico(10, 1, 'a@a.com')]
    });
    await disparar();
    expect(fila[0].payload).toMatchObject({ total_pendentes: 305, pedidos_omitidos: 5 });
    expect(fila[0].payload.pedidos).toHaveLength(300);
    expect(fila[0].assunto).toContain('305 pedido(s)');
  });

  test('deduplicação: segunda execução no mesmo dia não reenvia, mesmo com novas pendências', async () => {
    const mundo = { condominios: [{ id: 1, nome: 'A' }], pendencias: [pedido(1)], usuarios: [sindico(10, 1, 'a@a.com')] };
    const { fila } = instalarMundo(mundo);
    expect((await disparar()).body.mensagens_enfileiradas).toBe(1);
    mundo.pendencias.push(pedido(1, { espaco_nome: 'Nova' }));
    const res = await disparar();
    expect(res.body).toMatchObject({ mensagens_enfileiradas: 0, ignoradas_dedup: 1 });
    expect(fila).toHaveLength(1);
  });

  test('simulação: só leitura, sem enfileirar, sem deduplicar e sem retenção', async () => {
    const { fila, dedup } = instalarMundo({
      condominios: [{ id: 1, nome: 'A' }], pendencias: [pedido(1)], usuarios: [sindico(10, 1, 'a@a.com'), sindico(11, 1, 'b@a.com')]
    });
    const res = await disparar({ simular: true });
    expect(res.body).toMatchObject({ simulacao: true, mensagens_previstas: 2, mensagens_enfileiradas: 0 });
    expect(fila).toHaveLength(0);
    expect(dedup.size).toBe(0);
    expect(callsMatching(/WITH dedup AS|DELETE FROM "condominio-bh"\.tb_cron_envio|INSERT/)).toHaveLength(0);
  });

  test('falha ao enfileirar um destinatário conta como falha e não interrompe os demais', async () => {
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { fila } = instalarMundo({
      condominios: [{ id: 1, nome: 'A' }], pendencias: [pedido(1)],
      usuarios: [sindico(10, 1, 'a@a.com'), sindico(11, 1, 'b@a.com')],
      falharFila: (r) => r.id_usuario_destino === 10
    });
    const res = await disparar();
    expect(res.body).toMatchObject({ mensagens_enfileiradas: 1, falhas: 1 });
    expect(fila.map((m) => m.id_usuario_destino)).toEqual([11]);
    expect(erro.mock.calls.flat().join(' ')).not.toMatch(/@|falha simulada|INSERT/);
    erro.mockRestore();
  });

  test('erro de consulta é diferente de ausência de pendências', async () => {
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    instalarMundo({ condominios: [{ id: 1, nome: 'A' }], falharPendencias: true, usuarios: [sindico(10, 1, 'a@a.com')] });
    const res = await disparar();
    expect(res.body).toMatchObject({ falhas: 1, condominios_sem_pendencia: 0, mensagens_enfileiradas: 0 });

    on(/FROM "condominio-bh"\."tb-condominios" c/, () => { throw new Error('connection refused 10.0.0.1'); });
    const falhaTotal = await disparar();
    expect(falhaTotal.status).toBe(500);
    expect(JSON.stringify(falhaTotal.body)).not.toMatch(/connection|10\.0/);
    expect(erro.mock.calls.flat().join(' ')).not.toMatch(/relation|10\.0\.0\.1/);
    erro.mockRestore();
  });

  test('resposta e logs sem dados pessoais', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    instalarMundo({ condominios: [{ id: 1, nome: 'Ed. Secreto' }], pendencias: [pedido(1)], usuarios: [sindico(10, 1, 'pessoa@x.com')] });
    const res = await disparar();
    const texto = JSON.stringify(res.body) + log.mock.calls.flat().join(' ');
    expect(texto).not.toMatch(/pessoa@x\.com|Maria|Ed\. Secreto|Salão/);
    log.mockRestore();
  });

  test('HTML/controle nos dados vira texto puro; o validador recusa HTML', async () => {
    const { fila } = instalarMundo({
      condominios: [{ id: 1, nome: 'Ed. <b>Alfa</b>' }],
      pendencias: [pedido(1, { espaco_nome: '<script>alert(1)</script>Salão', morador_nome: 'Ana\u0000<img src=x onerror=1>' })],
      usuarios: [sindico(10, 1, 'a@a.com')]
    });
    await disparar();
    const texto = JSON.stringify(fila[0].payload) + fila[0].assunto;
    expect(texto).not.toMatch(/[<>]|\\u0000/);
    const ataque = { ...fila[0].payload, condominio_nome: '<b>x</b>' };
    expect(validarAprovacaoPendente(ataque)).toBe(false);
    expect(validarAprovacaoPendente({ ...fila[0].payload, extra: 1 })).toBe(false);
    expect(validarAprovacaoPendente({ ...fila[0].payload, link: 'https://evil.example/aprovacao' })).toBe(false);
    expect(validarAprovacaoPendente({ ...fila[0].payload, link: 'javascript:alert(1)' })).toBe(false);
  });

  test('APP_BASE_URL https é usado no link; http ou inválido cai no padrão', async () => {
    const { _internos } = rotina;
    process.env.APP_BASE_URL = 'https://homolog.emorador.com.br';
    expect(_internos.montarPayload({ nome: 'A' }, [pedido(1)], 1).link).toBe('https://homolog.emorador.com.br/aprovacao');
    process.env.APP_BASE_URL = 'http://emorador.com.br';
    expect(_internos.montarPayload({ nome: 'A' }, [pedido(1)], 1).link).toBe('https://emorador.com.br/aprovacao');
  });

  test('fuso: data local da deduplicação é a de São Paulo; BRL formatado', () => {
    const { dataLocalHoje, brl } = rotina._internos;
    expect(dataLocalHoje(new Date('2026-12-01T01:30:00Z'))).toBe('2026-11-30'); // 22h30 em SP
    expect(dataLocalHoje(new Date('2026-12-01T03:30:00Z'))).toBe('2026-12-01');
    expect(brl('1234.5')).toBe('R$ 1.234,50');
    expect(brl(0)).toBeNull();
    expect(brl(null)).toBeNull();
  });
});

// ------------------------------------------- correção pós-homologação (limites)
describe('payload dentro de 300 pedidos e 128 KiB; link alinhado ao PHP; cursor sempre avança', () => {
  const { montarPayload, _ajustarAoLimite } = rotina._internos;
  const { linkValido, PAYLOAD_MAX_BYTES } = require('../src/helpers/templatesFila');
  const bytes = (v) => Buffer.byteLength(JSON.stringify(v), 'utf8');
  const longo = (i) => pedido(1, {
    morador_nome: `${i} ${'Conceição Aparecida Guimarães '.repeat(5)}`.slice(0, 150),
    espaco_nome: `${'Salão de Convenções Panorâmico ção '.repeat(5)}`.slice(0, 150),
    apartamento: String(1000 + i),
    taxa_reserva: '1234.56',
    custo_limpeza: '78.90'
  });

  test('300 pedidos longos multibyte: cabe em 128 KiB, mais antigos primeiro, omitidos corretos e aceito', () => {
    const lista = Array.from({ length: 300 }, (_, i) => longo(i));
    const p = montarPayload({ nome: 'Residencial Ação & Coração', escrita_bloco: 'Bloco' }, lista, 300);
    expect(bytes(p)).toBeLessThanOrEqual(PAYLOAD_MAX_BYTES);
    expect(p.pedidos.length).toBeLessThan(300);
    expect(p.pedidos.length).toBeGreaterThan(150);
    expect(p.pedidos.length + p.pedidos_omitidos).toBe(p.total_pendentes);
    expect(p.total_pendentes).toBe(300);
    expect(p.pedidos.map((x) => x.apartamento)).toEqual(lista.slice(0, p.pedidos.length).map((x) => x.apartamento));
    expect(validarAprovacaoPendente(p)).toBeTruthy();
    // Máximo: o limite exato do teste seguinte prova que mais um pedido não caberia.
  });

  test('305 pedidos longos: omitidos somam o corte por quantidade (300) e por tamanho', () => {
    const lista = Array.from({ length: 305 }, (_, i) => longo(i));
    const p = montarPayload({ nome: 'Grande' }, lista, 305);
    expect(p.total_pendentes).toBe(305);
    expect(p.pedidos_omitidos).toBe(305 - p.pedidos.length);
    expect(p.pedidos_omitidos).toBeGreaterThan(5);
    expect(bytes(p)).toBeLessThanOrEqual(PAYLOAD_MAX_BYTES);
  });

  test('limite exato e um byte abaixo (medição igual a Buffer.byteLength(JSON.stringify))', () => {
    const base = montarPayload({ nome: 'Ed. Ação' }, Array.from({ length: 40 }, (_, i) => longo(i)), 40);
    expect(base.pedidos).toHaveLength(40); // pequeno: sem corte
    for (const k of [1, 9, 10, 39]) {
      const exato = bytes({ ...base, pedidos: base.pedidos.slice(0, k), pedidos_omitidos: 40 - k });
      const noLimite = _ajustarAoLimite(base, exato);
      expect(noLimite.pedidos).toHaveLength(k);
      expect(bytes(noLimite)).toBe(exato);
      const abaixo = _ajustarAoLimite(base, exato - 1);
      expect(abaixo.pedidos).toHaveLength(Math.max(k - 1, 1));
      expect(abaixo.pedidos.length + abaixo.pedidos_omitidos).toBe(40);
    }
  });

  test('pedidos curtos: nenhum corte por tamanho (regressão)', () => {
    const p = montarPayload({ nome: 'A' }, Array.from({ length: 300 }, () => pedido(1)), 300);
    expect(p.pedidos).toHaveLength(300);
    expect(p.pedidos_omitidos).toBe(0);
  });

  test('enfileira o payload reduzido (antes: falha diária) via rota', async () => {
    const { fila } = instalarMundo({
      condominios: [{ id: 999, nome: 'Residencial Limite' }],
      pendencias: Array.from({ length: 305 }, (_, i) => ({ ...longo(i), id_condominio: 999 })),
      usuarios: [sindico(10, 999, 'a@a.com')]
    });
    const res = await disparar();
    expect(res.body).toMatchObject({ mensagens_enfileiradas: 1, falhas: 0 });
    expect(bytes(fila[0].payload)).toBeLessThanOrEqual(PAYLOAD_MAX_BYTES);
    expect(fila[0].assunto).toContain('305 pedido(s)');
  });

  test.each([
    'https://emorador.com.br:443/aprovacao', 'https://emorador.com.br:8443/aprovacao', 'https://emorador.com.br/aprovacao?x=1',
    'https://emorador.com.br/aprovacao#f', 'https://user@emorador.com.br/aprovacao', 'https://u:p@emorador.com.br/aprovacao',
    'https://emorador.com.br/aprovacao/', 'https://emorador.com.br/outro', 'http://emorador.com.br/aprovacao',
    'https://evil.example/aprovacao', 'https://emorador.com.br/aprovacao ', 'javascript:alert(1)'
  ])('link incompatível recusado: %s', (link) => {
    expect(linkValido(link)).toBe(false);
  });

  test('link exato aceito; APP_BASE_URL com porta/usuário cai no padrão; query/fragmento ignorados', () => {
    expect(linkValido('https://emorador.com.br/aprovacao')).toBe(true);
    const { linkAprovacao } = require('../src/helpers/templatesFila');
    process.env.APP_BASE_URL = 'https://homolog.emorador.com.br:8443';
    expect(linkAprovacao()).toBe('https://emorador.com.br/aprovacao');
    process.env.APP_BASE_URL = 'https://user@homolog.emorador.com.br';
    expect(linkAprovacao()).toBe('https://emorador.com.br/aprovacao');
    process.env.APP_BASE_URL = 'https://Homolog.emorador.com.br/app/?x=1#y';
    expect(linkAprovacao()).toBe('https://homolog.emorador.com.br/aprovacao');
    expect(linkValido('https://homolog.emorador.com.br/aprovacao')).toBe(true);
  });

  test('cursor sempre avança mesmo com o orçamento já estourado no início (sem laço infinito)', async () => {
    const condominios = Array.from({ length: 7 }, (_, i) => ({ id: (i + 1) * 10, nome: `C${i}` }));
    const { fila } = instalarMundo({
      condominios,
      pendencias: condominios.map((c) => pedido(c.id)),
      usuarios: condominios.map((c) => sindico(c.id + 1, c.id, `s${c.id}@x.com`))
    });
    const agoraReal = Date.now;
    let relogio = agoraReal();
    Date.now = () => { relogio += 60000; return relogio; }; // cada leitura "passa" 1 minuto
    const cursores = [];
    let res;
    let cursor = 0;
    try {
      do {
        res = await disparar(cursor ? { cursor } : {});
        expect(res.status).toBe(200);
        if (!res.body.completo) {
          expect(res.body.proximo_cursor).toBeGreaterThan(cursor);
          cursores.push(res.body.proximo_cursor);
          cursor = res.body.proximo_cursor;
        }
      } while (!res.body.completo && cursores.length < 20);
    } finally {
      Date.now = agoraReal;
    }
    expect(res.body.completo).toBe(true);
    expect(new Set(cursores).size).toBe(cursores.length);
    expect(fila.map((m) => m.id_condominio).sort((a, b) => a - b)).toEqual(condominios.map((c) => c.id));
  });
});
