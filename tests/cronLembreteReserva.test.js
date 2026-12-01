'use strict';

// Lembrete de reserva: guarda exclusiva, validação estrita, data civil de SP
// (D+3, viradas de mês/ano/bissexto), payload/template, destinatários,
// deduplicação, falhas, simulação, paginação e remoção do agendamento legado.
// Banco simulado (fakeDb), sem rede e sem e-mail. SQL real em tests/pg/cronReserva.pg.test.js.

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const rotina = require('../src/task/cron/lembreteReserva');
const { resolverTemplateFila, validarReservaLembrete, separarReservaInterno, RESERVA_INTERNO_MAX_BYTES, TEMPLATES_FILA } = require('../src/helpers/templatesFila');

const { on, callsMatching, state } = fakeDb._fake;
const { somarDias, digestLembrete, montarMensagem, periodoTexto, unidadeTexto, payloadArmazenado } = rotina._internos;
const ROTA = '/api/cron/lembrete-reserva';
const CHAVE = 'chave-cron-reserva-0123456789abcdefXYZ-01';
const ENV_ORIGINAL = { ...process.env };
const AS_11H30 = new Date('2026-12-01T14:30:00Z'); // 11:30 de 01/12 em SP → alvo 04/12

beforeEach(() => {
  process.env.CRON_SERVICE_KEY_LEMBRETE_RESERVA = CHAVE;
  process.env.CRON_SERVICE_KEY_LEMBRETE_MANUTENCAO = 'chave-manutencao-0123456789abcdefXYZ-00';
  process.env.CRON_SERVICE_KEY_LEMBRETE_APROVACAO = 'chave-aprovacao-0123456789abcdefXYZ-000';
  process.env.CRON_SERVICE_KEY_RELATORIOS = 'chave-relatorios-0123456789abcdefXYZ-00';
  process.env.CRON_QUEUE_KEY = 'chave-fila-0123456789abcdefXYZ-000000';
  for (const k of ['CRON_TEMPO_MAX_MS', 'CRON_RESERVA_LOTE', 'CRON_RESERVA_MAX_MENSAGENS', 'APP_BASE_URL']) delete process.env[k];
});
afterAll(() => { process.env = ENV_ORIGINAL; });

const post = (corpo = {}, chave = CHAVE, rota = ROTA) => {
  const req = request(app).post(rota);
  if (chave) req.set('X-Cron-Key', chave);
  return req.send(corpo);
};
const br = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const silenciar = () => {
  const e = jest.spyOn(console, 'error').mockImplementation(() => {});
  const l = jest.spyOn(console, 'log').mockImplementation(() => {});
  return () => { e.mockRestore(); l.mockRestore(); };
};

// ------------------------------------------------------------ mundo simulado
// Emula a SQL (os filtros reais são cobertos no teste PG).
function instalarMundo({ condominios = [], espacos = [], usuarios = [], reservas = [], falharFila = null, falharPagina = null } = {}) {
  const fila = [];
  const dedup = new Set();
  const linhaDe = (r) => {
    const c = condominios.find((x) => x.id === r.id_condominio);
    const e = espacos.find((x) => x.id === r.id_espaco && x.id_condominio === r.id_condominio);
    const u = usuarios.find((x) => x.id === r.id_usuario && x.id_condominio === r.id_condominio && ['ativo', 'Ativo'].includes(x.status));
    if (!c || c.ativo === false || !e || !u || ![1, 2, 3].includes(r.status)) return null;
    return {
      id_reserva: r.id, id_condominio: r.id_condominio, id_usuario: r.id_usuario, id_espaco: r.id_espaco, status: r.status,
      periodo_manha: r.periodo_manha ?? 1, periodo_tarde: r.periodo_tarde ?? 0, periodo_noite: r.periodo_noite ?? 0, modo_sala: r.modo_sala ?? null,
      data_reserva_iso: r.data, data_reserva: br(r.data), condominio_nome: c.nome, escrita_bloco: c.escrita_bloco ?? 'Bloco',
      espaco_nome: e.nome, morador_nome: u.nome, morador_sobrenome: u.sobrenome ?? null, morador_bloco: u.bloco ?? null,
      morador_apartamento: u.apartamento ?? null, morador_email: u.email
    };
  };
  on(/AND \(ea\.id_condominio, ea\.id\) >/, (r) => {
    if (falharPagina) throw falharPagina;
    return reservas
      .filter((x) => x.data === r.alvo && (x.id_condominio > r.cursor_condominio || (x.id_condominio === r.cursor_condominio && x.id > r.cursor_reserva)))
      .sort((a, b) => a.id_condominio - b.id_condominio || a.id - b.id)
      .map(linhaDe).filter(Boolean)
      .slice(0, r.lote);
  });
  on(/row_number\(\) OVER \(PARTITION BY tu\.id_condominio ORDER BY tu\.id\)/, (r) => {
    const linhas = [];
    for (const id of r.ids) {
      usuarios.filter((u) => u.id_condominio === id && ['3', '4'].includes(String(u.tipo_perfil_id)) && ['ativo', 'Ativo'].includes(u.status) && u.email)
        .sort((a, b) => a.id - b.id).slice(0, r.max + 1).forEach((u) => linhas.push(u));
    }
    return linhas;
  });
  on(/WITH dedup AS/, (r) => {
    if (falharFila) { const erro = falharFila(r); if (erro) throw erro; }
    const chave = `${r.rotina}|${r.id_condominio}|${r.digest}|${r.data_local}`;
    if (dedup.has(chave)) return [];
    dedup.add(chave);
    fila.push({ ...r, payload: JSON.parse(r.payload) });
    return [{ id: fila.length }];
  });
  on(/SELECT 1 AS existe FROM "condominio-bh"\.tb_cron_envio/, (r) => (dedup.has(`${r.rotina}|${r.id_condominio}|${r.digest}|${r.data_local}`) ? [{ existe: 1 }] : []));
  on(/DELETE FROM "condominio-bh"\.tb_cron_envio/, () => [[], 0]);
  return { fila, dedup };
}

const ALVO = '2026-12-04';
const cond = (id, extra = {}) => ({ id, nome: `Ed. ${id}`, ativo: true, escrita_bloco: 'Bloco', ...extra });
const esp = (id, idCondominio, nome = `Salão ${id}`) => ({ id, id_condominio: idCondominio, nome });
const mor = (id, idCondominio, email, extra = {}) => ({ id, id_condominio: idCondominio, nome: `Morador${id}`, sobrenome: 'Silva', bloco: 'A', apartamento: '101', email, tipo_perfil_id: 1, status: 'ativo', ...extra });
const sind = (id, idCondominio, email, extra = {}) => ({ id, id_condominio: idCondominio, nome: `Sind${id}`, email, tipo_perfil_id: 3, status: 'ativo', ...extra });
const res = (id, idCondominio, idEspaco, idUsuario, extra = {}) => ({ id, id_condominio: idCondominio, id_espaco: idEspaco, id_usuario: idUsuario, status: 3, data: ALVO, ...extra });

// ------------------------------------------------------------------ guarda
describe('guarda X-Cron-Key exclusiva (CRON_SERVICE_KEY_LEMBRETE_RESERVA)', () => {
  test('ausente, incorreta ou de outra rotina → 401, sem consultar reservas', async () => {
    instalarMundo({ condominios: [cond(1)] });
    expect((await post({}, null)).status).toBe(401);
    expect((await post({}, CHAVE.slice(0, -1))).status).toBe(401);
    for (const outra of ['CRON_SERVICE_KEY_LEMBRETE_MANUTENCAO', 'CRON_SERVICE_KEY_LEMBRETE_APROVACAO', 'CRON_SERVICE_KEY_RELATORIOS', 'CRON_QUEUE_KEY']) {
      expect((await post({}, process.env[outra])).status).toBe(401);
    }
    expect(callsMatching(/tb_espaco_agenda/)).toHaveLength(0);
  });

  test('a chave de reserva não abre outros crons, a fila nem as rotas de agenda/usuários (sem permissão ampla)', async () => {
    for (const r of ['/api/cron/lembrete-manutencao-rotina', '/api/cron/lembrete-aprovacao-pendente', '/api/cron/relatorios-automaticos']) {
      expect((await post({}, CHAVE, r)).status).toBe(401);
    }
    expect((await request(app).post('/api/condominio/mensagens/fila/processar').set('X-Cron-Key', CHAVE).set('X-Cron-Queue-Key', CHAVE)).status).toBe(401);
    for (const r of ['/api/condominio/espacos/agenda', '/api/condominio/usuarios/por-perfis', '/api/condominio/condominios']) {
      expect((await request(app).get(r).set('X-Cron-Key', CHAVE)).status).toBe(401);
    }
  });

  test('env ausente ou curta: falha fechada; rate limit no escopo lembrete_reserva', async () => {
    delete process.env.CRON_SERVICE_KEY_LEMBRETE_RESERVA;
    expect((await post({}, CHAVE)).status).toBe(401);
    process.env.CRON_SERVICE_KEY_LEMBRETE_RESERVA = CHAVE;
    const aviso = jest.spyOn(console, 'warn').mockImplementation(() => {});
    let ultima;
    for (let i = 0; i < 21; i += 1) ultima = await post({}, `errada-${i}`);
    expect(ultima.status).toBe(429);
    expect([...state.rateLimit.keys()].map((k) => k.split('|')[0]).every((k) => k.startsWith('cron:svc:lembrete_reserva:ip:'))).toBe(true);
    expect(aviso.mock.calls.flat().join(' ')).not.toContain(CHAVE);
    aviso.mockRestore();
  });
});

describe('validação estrita do corpo', () => {
  test.each([
    [{ force: true }], [{ date: '2026-12-04' }], [{ data: '2026-12-04' }], [{ id_condominio: 1 }], [{ destinatario: 'a@b.com' }],
    [{ emails: ['a@b.com'] }], [{ simular: 'true' }], [{ cursor: 5 }], [{ cursor: '1:2:3' }], [{ cursor: '1:2147483648' }], [[1]]
  ])('%j → 400 sem consultar o banco', async (corpo) => {
    instalarMundo({ condominios: [cond(1)] });
    expect((await post(corpo)).status).toBe(400);
    expect(callsMatching(/tb_espaco_agenda|tb_cron_envio|tb_mensagens_fila/)).toHaveLength(0);
  });

  test('corpo vazio e válido → 200 com o contrato exato', async () => {
    instalarMundo({ condominios: [cond(1)] });
    const restaurar = silenciar();
    try {
      const r = await post({ simular: true, cursor: '0:0' });
      expect(r.status).toBe(200);
      expect(Object.keys(r.body)).toEqual(['rotina', 'simulacao', 'data_local', 'data_reserva_alvo', 'completo', 'proximo_cursor', 'reservas_avaliadas',
        'reservas_sem_morador_email', 'reservas_sindicos_excedidos', 'mensagens_enfileiradas', 'mensagens_previstas', 'ignoradas_dedup', 'falhas']);
    } finally { restaurar(); }
  });
});

// ------------------------------------------------------------ datas
describe('data civil de São Paulo e antecedência exata de 3 dias', () => {
  test('somarDias: viradas de mês, ano e bissexto', () => {
    expect(somarDias('2026-12-29', 3)).toBe('2027-01-01');
    expect(somarDias('2026-11-28', 3)).toBe('2026-12-01');
    expect(somarDias('2028-02-26', 3)).toBe('2028-02-29');
    expect(somarDias('2027-02-26', 3)).toBe('2027-03-01');
    expect(somarDias('2028-02-28', 3)).toBe('2028-03-02');
  });

  test('alvo usa a data local de SP (23:59 x 00:00) e nunca 2 ou 4 dias', async () => {
    const { fila } = instalarMundo({
      condominios: [cond(1)], espacos: [esp(1, 1)], usuarios: [mor(10, 1, 'm@um.invalid')],
      reservas: [res(1, 1, 1, 10, { data: '2026-12-03' }), res(2, 1, 1, 10, { data: '2026-12-04' }), res(3, 1, 1, 10, { data: '2026-12-05' })]
    });
    const restaurar = silenciar();
    try {
      const antes = await rotina.executar({ agora: new Date('2026-12-01T02:59:00Z') }); // 30/11 23:59 SP
      expect(antes).toMatchObject({ data_local: '2026-11-30', data_reserva_alvo: '2026-12-03', mensagens_enfileiradas: 1 });
      const depois = await rotina.executar({ agora: new Date('2026-12-01T03:00:00Z') }); // 01/12 00:00 SP
      expect(depois).toMatchObject({ data_local: '2026-12-01', data_reserva_alvo: '2026-12-04', mensagens_enfileiradas: 1 });
    } finally { restaurar(); }
    expect(fila.map((m) => m.payload.codigo_reserva)).toEqual([1, 2]);
  });
});

// ------------------------------------------------------------ payload
describe('payload v1, período e template', () => {
  const linha = (extra = {}) => ({
    id_reserva: 77, id_condominio: 1, id_usuario: 10, id_espaco: 5, status: 3, periodo_manha: true, periodo_tarde: false, periodo_noite: true, modo_sala: null,
    data_reserva_iso: '2026-12-04', data_reserva: '04/12/2026', condominio_nome: 'Ed. Alfa', escrita_bloco: 'Torre', espaco_nome: 'Salão de Festas',
    morador_nome: 'Maria', morador_sobrenome: 'Souza', morador_bloco: 'A', morador_apartamento: '101', morador_email: 'm@a.invalid', ...extra
  });

  test('campos exatos para o morador (confirmada) e template allowlist', () => {
    const m = montarMensagem(linha(), 'morador');
    expect(m.payload).toEqual({
      versao: 1, papel: 'morador', situacao: 'confirmada', condominio_nome: 'Ed. Alfa', espaco_nome: 'Salão de Festas', data_reserva: '04/12/2026',
      periodo: 'Manhã, Noite', morador_nome: 'Maria Souza', unidade: 'Torre A Apto 101', codigo_reserva: 77, dias_restantes: 3,
      titulo: 'Sua reserva está próxima, dia 04/12/2026!',
      mensagem: 'Olá, Maria Souza! Passando para lembrar que sua reserva de Salão de Festas está marcada para 04/12/2026 (Manhã, Noite). Confira os detalhes e respeite as regras do espaço.',
      link: 'https://emorador.com.br/agenda/calendar-events'
    });
    expect(m.assunto).toBe('Lembrete de reserva 04/12/2026: sua data se aproxima - Salão de Festas');
    expect(TEMPLATES_FILA.cron_lembrete_reserva.template).toBe('reserva_lembrete_cron');
    // A fila guarda o formato interno; o PHP recebe só os 14 campos (sem _controle).
    const interno = payloadArmazenado(m.payload, linha());
    expect(interno._controle).toEqual({ versao: 1, id_espaco: 5, id_usuario: 10 });
    const resolvido = resolverTemplateFila('cron_lembrete_reserva', JSON.stringify(interno));
    expect(resolvido).toMatchObject({ template: 'reserva_lembrete_cron' });
    expect(Object.keys(resolvido.dados)).toHaveLength(14);
    expect(resolvido.dados).toEqual(m.payload);
    expect(JSON.stringify(resolvido)).not.toMatch(/_controle|id_espaco|id_usuario/);
    // Sem o bloco interno: falha fechada.
    expect(resolverTemplateFila('cron_lembrete_reserva', m.payload)).toBeNull();
    expect(resolverTemplateFila('cron_lembrete_manutencao', m.payload)).toBeNull();
    expect(JSON.stringify(m.payload)).not.toMatch(/@|observ/i);
  });

  test('síndico e situação "aguardando aprovação" (status 1 e 2)', () => {
    const s = montarMensagem(linha({ status: 2 }), 'sindico');
    expect(s.payload).toMatchObject({ papel: 'sindico', situacao: 'aguardando_aprovacao', titulo: 'Reserva aguardando aprovação para 04/12/2026' });
    expect(s.payload.mensagem).toBe('A solicitação de reserva de Salão de Festas feita por Maria Souza (Torre A Apto 101) para 04/12/2026 (Manhã, Noite) ainda aguarda aprovação.');
    expect(s.assunto).toBe('Lembrete de reserva 04/12/2026 - Salão de Festas');
    expect(montarMensagem(linha({ status: 1 }), 'morador').payload.situacao).toBe('aguardando_aprovacao');
    for (const status of [4, 5, 9, null]) expect(montarMensagem(linha({ status }), 'morador')).toBeNull();
  });

  test('período: dia inteiro (modo_sala, os 3 ou nenhum) e combinações', () => {
    expect(periodoTexto({ modo_sala: 'DIA_INTEIRO', periodo_manha: true })).toBe('Dia inteiro');
    expect(periodoTexto({ periodo_manha: 1, periodo_tarde: 1, periodo_noite: 1 })).toBe('Dia inteiro');
    expect(periodoTexto({})).toBe('Dia inteiro');
    expect(periodoTexto({ periodo_tarde: '1' })).toBe('Tarde');
    expect(periodoTexto({ periodo_manha: true, periodo_tarde: true })).toBe('Manhã, Tarde');
    expect(unidadeTexto({ morador_apartamento: '12' })).toBe('Apto 12');
    expect(unidadeTexto({})).toBeNull();
  });

  test('bloco interno _controle: validação estrita e falha fechada', () => {
    const externo = montarMensagem(linha(), 'morador').payload;
    const ok = { ...externo, _controle: { versao: 1, id_espaco: 5, id_usuario: 10 } };
    expect(separarReservaInterno(ok)).toEqual({ dados: externo, controle: { versao: 1, id_espaco: 5, id_usuario: 10 } });
    expect(separarReservaInterno(JSON.stringify(ok))).toBeTruthy();
    const ctl = (c) => ({ ...externo, _controle: c });
    const ruins = [
      externo, ctl(null), ctl([]), ctl('x'), ctl({ versao: 1, id_espaco: 5 }), ctl({ versao: 1, id_espaco: 5, id_usuario: 10, extra: 1 }),
      ctl({ versao: 2, id_espaco: 5, id_usuario: 10 }), ctl({ versao: '1', id_espaco: 5, id_usuario: 10 }),
      ...[0, -1, '5', 1.5, 2147483648, null, Number.NaN].flatMap((v) => [ctl({ versao: 1, id_espaco: v, id_usuario: 10 }), ctl({ versao: 1, id_espaco: 5, id_usuario: v })]),
      { ...ok, extra: 1 }, { ...ok, papel: 'admin' }, '{nao-json', null, [ok]
    ];
    for (const p of ruins) expect(separarReservaInterno(p)).toBeNull();
    // Tamanhos validados em separado: interno acima do limite é recusado mesmo como string.
    expect(separarReservaInterno(JSON.stringify(ok) + ' '.repeat(RESERVA_INTERNO_MAX_BYTES))).toBeNull();
  });

  test('limites UTF-8 (code points) e validador estrito', () => {
    const m = montarMensagem(linha({ espaco_nome: '🏊'.repeat(300), morador_nome: `${'x'.repeat(149)}😀😀`, condominio_nome: '<b>Alfa</b>\u0007' }), 'morador');
    expect(Array.from(m.payload.espaco_nome)).toHaveLength(150);
    expect(Array.from(m.payload.morador_nome)).toHaveLength(150);
    expect(m.payload.condominio_nome).toBe('b Alfa /b');
    expect(Buffer.byteLength(JSON.stringify(m.payload))).toBeLessThanOrEqual(8 * 1024);
    const ok = montarMensagem(linha(), 'morador').payload;
    for (const ruim of [{ ...ok, observacao: 'x' }, { ...ok, papel: 'admin' }, { ...ok, situacao: 'cancelada' }, { ...ok, dias_restantes: 2 },
      { ...ok, codigo_reserva: '77' }, { ...ok, link: 'https://emorador.com.br/manutencao/lista' }, { ...ok, espaco_nome: 'a\uD83D' },
      { ...ok, mensagem: 'm'.repeat(601) }, null, 'x'.repeat(9000)]) {
      expect(validarReservaLembrete(ruim)).toBeFalsy();
    }
  });
});

// ------------------------------------------------------------ destinatários / dedup
describe('destinatários, deduplicação e isolamento', () => {
  test('morador + síndicos do mesmo condomínio, únicos por e-mail; morador que também é síndico recebe uma vez como morador', async () => {
    const { fila } = instalarMundo({
      condominios: [cond(1), cond(2)], espacos: [esp(1, 1), esp(2, 2), esp(3, 2)],
      usuarios: [
        mor(10, 1, ' Morador@Um.Invalid '), sind(11, 1, 'sind@um.invalid'), sind(12, 1, 'SIND@um.invalid', { tipo_perfil_id: 4 }),
        sind(13, 1, 'inativo@um.invalid', { status: 'inativo' }), sind(14, 1, 'nao-e-email'), sind(15, 1, 'morador@um.invalid'),
        sind(20, 2, 'sind@dois.invalid'), mor(21, 2, 'm2@dois.invalid')
      ],
      reservas: [res(1, 1, 1, 10), res(2, 2, 2, 21, { status: 1 })]
    });
    const restaurar = silenciar();
    let r;
    try { r = await rotina.executar({ agora: AS_11H30 }); } finally { restaurar(); }
    expect(r).toMatchObject({ reservas_avaliadas: 2, mensagens_enfileiradas: 4, falhas: 0 });
    expect(fila.map((m) => [m.id_condominio, m.id_usuario_destino, m.payload.papel])).toEqual([
      [1, 10, 'morador'], [1, 11, 'sindico'], [2, 21, 'morador'], [2, 20, 'sindico']
    ]);
    expect(fila.every((m) => m.modulo === 'cron_lembrete_reserva' && m.rotina === 'lembrete_reserva' && !m.digest.includes('@'))).toBe(true);
    // Bloco interno gravado com os ids da reserva (espaço e morador responsável).
    expect(fila.map((m) => m.payload._controle)).toEqual([
      { versao: 1, id_espaco: 1, id_usuario: 10 }, { versao: 1, id_espaco: 1, id_usuario: 10 },
      { versao: 1, id_espaco: 2, id_usuario: 21 }, { versao: 1, id_espaco: 2, id_usuario: 21 }
    ]);
    expect(JSON.stringify(r)).not.toMatch(/_controle|id_espaco/);
    expect(JSON.stringify(r)).not.toMatch(/@/);
  });

  test('espaço ou morador de outro condomínio, condomínio inativo e status inválidos não geram mensagem', async () => {
    const { fila } = instalarMundo({
      condominios: [cond(1), cond(2), cond(3, { ativo: false })], espacos: [esp(1, 1), esp(2, 2), esp(3, 3)],
      usuarios: [mor(10, 1, 'm@um.invalid'), mor(20, 2, 'm@dois.invalid'), mor(30, 3, 'm@tres.invalid')],
      reservas: [res(1, 1, 2, 10), res(2, 1, 1, 20), res(3, 3, 3, 30), ...[4, 5, 9].map((s, i) => res(10 + i, 1, 1, 10, { status: s }))]
    });
    const restaurar = silenciar();
    try { expect(await rotina.executar({ agora: AS_11H30 })).toMatchObject({ reservas_avaliadas: 0, mensagens_enfileiradas: 0 }); } finally { restaurar(); }
    expect(fila).toHaveLength(0);
  });

  test('morador sem e-mail válido: reserva ignorada (nem síndicos recebem), contada à parte', async () => {
    const { fila } = instalarMundo({
      condominios: [cond(1)], espacos: [esp(1, 1)], usuarios: [mor(10, 1, 'nao-e-email'), sind(11, 1, 's@um.invalid')], reservas: [res(1, 1, 1, 10)]
    });
    const restaurar = silenciar();
    try { expect(await rotina.executar({ agora: AS_11H30 })).toMatchObject({ reservas_avaliadas: 1, reservas_sem_morador_email: 1, mensagens_enfileiradas: 0 }); } finally { restaurar(); }
    expect(fila).toHaveLength(0);
  });

  test('síndicos acima do limite: só o morador recebe, contado e logado sem e-mail', async () => {
    const muitos = Array.from({ length: rotina.MAX_SINDICOS_POR_CONDOMINIO + 1 }, (_, i) => sind(100 + i, 1, `s${i}@um.invalid`));
    const { fila } = instalarMundo({ condominios: [cond(1)], espacos: [esp(1, 1)], usuarios: [mor(10, 1, 'm@um.invalid'), ...muitos], reservas: [res(1, 1, 1, 10)] });
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await rotina.executar({ agora: AS_11H30 })).toMatchObject({ reservas_sindicos_excedidos: 1, mensagens_enfileiradas: 1 });
      expect([...erro.mock.calls, ...log.mock.calls].flat().join(' ')).not.toMatch(/@/);
    } finally { erro.mockRestore(); log.mockRestore(); }
    expect(fila.map((m) => m.payload.papel)).toEqual(['morador']);
  });

  test('digest canônico por reserva, condomínio, data e e-mail; reexecução não duplica', async () => {
    const base = { idReserva: 1, idCondominio: 2, dataReservaIso: '2026-12-04', email: 'a@b.com' };
    const d = digestLembrete(base);
    for (const mud of [{ idReserva: 11 }, { idCondominio: 3 }, { dataReservaIso: '2026-12-05' }, { email: 'a@b.co' }]) expect(digestLembrete({ ...base, ...mud })).not.toBe(d);
    const { fila } = instalarMundo({ condominios: [cond(1)], espacos: [esp(1, 1)], usuarios: [mor(10, 1, 'm@um.invalid'), sind(11, 1, 's@um.invalid')], reservas: [res(1, 1, 1, 10)] });
    const restaurar = silenciar();
    try {
      expect(await rotina.executar({ agora: AS_11H30 })).toMatchObject({ mensagens_enfileiradas: 2 });
      expect(await rotina.executar({ agora: AS_11H30 })).toMatchObject({ mensagens_enfileiradas: 0, ignoradas_dedup: 2 });
    } finally { restaurar(); }
    expect(fila).toHaveLength(2);
  });

  test('erro de dados isola o envio; erro de infraestrutura → 500 com o cursor recebido; repetir o cursor envia só o restante', async () => {
    const sql = (code) => Object.assign(new Error(`erro ${code}`), { name: 'SequelizeDatabaseError', original: { code } });
    let modo = '23514';
    const { fila } = instalarMundo({
      condominios: [cond(1)], espacos: [esp(1, 1)], usuarios: [mor(10, 1, 'm@um.invalid'), sind(11, 1, 's@um.invalid')], reservas: [res(1, 1, 1, 10), res(2, 1, 1, 10)],
      falharFila: (r) => (modo && r.id_usuario_destino === 11 && JSON.parse(r.payload).codigo_reserva === 2 ? sql(modo) : null)
    });
    const restaurar = silenciar();
    try {
      expect(await rotina.executar({ agora: AS_11H30 })).toMatchObject({ mensagens_enfileiradas: 3, falhas: 1 });
      modo = null;
      expect(await rotina.executar({ agora: AS_11H30 })).toMatchObject({ mensagens_enfileiradas: 1, ignoradas_dedup: 3, falhas: 0 });
      fakeDb._fake.reset();
      instalarMundo({ falharPagina: sql('08006') });
      const r = await post({ cursor: '1:1' });
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ message: expect.any(String), rotina: 'lembrete_reserva', cursor: '1:1' });
    } finally { restaurar(); }
    expect(fila).toHaveLength(4);
  });

  test('simulação: só leitura (sem INSERT/UPDATE/DELETE nem retenção)', async () => {
    const { fila } = instalarMundo({ condominios: [cond(1)], espacos: [esp(1, 1)], usuarios: [mor(10, 1, 'm@um.invalid'), sind(11, 1, 's@um.invalid')], reservas: [res(1, 1, 1, 10)] });
    const restaurar = silenciar();
    try { expect(await rotina.executar({ simular: true, agora: AS_11H30 })).toMatchObject({ simulacao: true, mensagens_previstas: 2, mensagens_enfileiradas: 0 }); } finally { restaurar(); }
    expect(fila).toHaveLength(0);
    expect(callsMatching(/\bINSERT\b|\bUPDATE\b|\bDELETE\b/)).toHaveLength(0);
  });
});

// ------------------------------------------------------------ paginação
describe('paginação e limites', () => {
  test('volume: 120 reservas em várias páginas, sem pular nem repetir', async () => {
    const reservas = Array.from({ length: 120 }, (_, i) => res(i + 1, 1 + (i % 4), 1 + (i % 4), 10 + (i % 4)));
    const { fila } = instalarMundo({
      condominios: [1, 2, 3, 4].map((i) => cond(i)), espacos: [1, 2, 3, 4].map((i) => esp(i, i)),
      usuarios: [1, 2, 3, 4].map((i) => mor(9 + i, i, `m${i}@x.invalid`)), reservas
    });
    const restaurar = silenciar();
    try { expect(await rotina.executar({ agora: AS_11H30 })).toMatchObject({ completo: true, reservas_avaliadas: 120, mensagens_enfileiradas: 120 }); } finally { restaurar(); }
    expect(callsMatching(/AND \(ea\.id_condominio, ea\.id\) >/)).toHaveLength(3);
    expect(new Set(fila.map((m) => m.payload.codigo_reserva)).size).toBe(120);
  });

  test('teto de mensagens: nunca divide uma reserva; continuação conclui tudo', async () => {
    process.env.CRON_RESERVA_MAX_MENSAGENS = '5';
    const { fila } = instalarMundo({
      condominios: [cond(1)], espacos: [esp(1, 1)], usuarios: [mor(10, 1, 'm@um.invalid'), sind(11, 1, 's1@um.invalid'), sind(12, 1, 's2@um.invalid')],
      reservas: [1, 2, 3, 4].map((i) => res(i, 1, 1, 10))
    });
    const restaurar = silenciar();
    const cursores = [];
    try {
      let cursor;
      for (let i = 0; i < 10; i += 1) {
        const r = await rotina.executar({ agora: AS_11H30, cursor });
        expect(r.mensagens_enfileiradas % 3).toBe(0); // 3 destinatários por reserva, nunca parcial
        cursores.push(r.proximo_cursor);
        if (r.completo) break;
        cursor = r.proximo_cursor;
      }
    } finally { restaurar(); }
    expect(cursores).toEqual(['1:1', '1:2', '1:3', null]);
    expect(fila).toHaveLength(12);
  });

  test('CRON_TEMPO_MAX_MS só reduz: limitado a 1000–20000 ms', () => {
    const { tempoMaximoMs } = rotina._internos;
    expect(tempoMaximoMs()).toBe(20000);
    for (const [env, esperado] of [['500000', 20000], ['20001', 20000], ['20000', 20000], ['15000', 15000], ['1000', 1000],
      ['999', 1000], ['1', 1000], ['-5', 1000], ['0', 20000], ['abc', 20000], ['', 20000]]) {
      process.env.CRON_TEMPO_MAX_MS = env;
      expect([env, tempoMaximoMs()]).toEqual([env, esperado]);
    }
  });

  test('orçamento de tempo: ao menos uma reserva por chamada (progresso garantido)', async () => {
    process.env.CRON_TEMPO_MAX_MS = '1';
    instalarMundo({ condominios: [cond(1)], espacos: [esp(1, 1)], usuarios: [mor(10, 1, 'm@um.invalid')], reservas: [res(1, 1, 1, 10), res(2, 1, 1, 10)] });
    const agora = Date.now;
    let t = 0;
    Date.now = () => { t += 1000; return agora() + t; };
    const restaurar = silenciar();
    try {
      const r = await rotina.executar({ agora: AS_11H30 });
      expect(r).toMatchObject({ completo: false, proximo_cursor: '1:1', mensagens_enfileiradas: 1 });
    } finally { Date.now = agora; restaurar(); }
  });
});

// ------------------------------------------------------------ legado removido
describe('agendamento legado removido', () => {
  test('server.js não carrega mais src/task/lembreteReserva e o arquivo não existe', () => {
    const raiz = path.join(__dirname, '..');
    expect(fs.readFileSync(path.join(raiz, 'server.js'), 'utf8')).not.toMatch(/lembreteReserva/);
    expect(fs.existsSync(path.join(raiz, 'src/task/lembreteReserva.js'))).toBe(false);
    // Outros agendamentos continuam carregados.
    expect(fs.readFileSync(path.join(raiz, 'server.js'), 'utf8')).toMatch(/gerarReceitasRotina[\s\S]*reconciliarCobrancasBancarias/);
  });

  test('nenhum node-cron agenda lembrete de reserva', () => {
    const tarefas = path.join(__dirname, '..', 'src', 'task');
    const arquivos = fs.readdirSync(tarefas, { recursive: true }).filter((f) => String(f).endsWith('.js'));
    for (const f of arquivos) {
      const src = fs.readFileSync(path.join(tarefas, String(f)), 'utf8');
      if (/cron\.schedule\(/.test(src)) expect(src).not.toMatch(/tb_espaco_agenda|reserva_lembrete/);
    }
  });
});
