'use strict';

// Relatórios automáticos: guarda exclusiva, validação, calendário e simulação.
// Banco simulado (fakeDb), sem rede e sem e-mail. O fluxo transacional completo
// (reserva concorrente, idempotência, expiração, rollback) está em
// tests/pg/cronRelatorios.pg.test.js, contra PostgreSQL real.

const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const rotina = require('../src/task/cron/relatoriosAutomaticos');

const { on, callsMatching, state } = fakeDb._fake;
const { agoraLocal, elegivel, periodo, competencia, normalizarRelatorio, horaConfigurada, assunto, classificarDestinatarios, competenciaInicial } = rotina._internos;
const ROTA = '/api/cron/relatorios-automaticos';
const CHAVE = 'chave-cron-relatorios-0123456789abcdefXYZ';
const ENV_ORIGINAL = { ...process.env };

beforeEach(() => {
  process.env.CRON_SERVICE_KEY_RELATORIOS = CHAVE;
  process.env.CRON_SERVICE_KEY_LEMBRETE_APROVACAO = 'chave-aprovacao-0123456789abcdefXYZ-000';
  process.env.CRON_QUEUE_KEY = 'chave-fila-0123456789abcdefXYZ-000000';
  delete process.env.CRON_RELATORIOS_COMPETENCIA_INICIAL;
});
afterAll(() => { process.env = ENV_ORIGINAL; });

const post = (rota, corpo = {}, chave = CHAVE) => {
  const req = request(app).post(rota);
  if (chave) req.set('X-Cron-Key', chave);
  return req.send(corpo);
};
const TOKEN = 'a'.repeat(43);

describe('guarda X-Cron-Key exclusiva (CRON_SERVICE_KEY_RELATORIOS)', () => {
  test.each([
    ['ausente', null],
    ['inválida', 'x'.repeat(CHAVE.length)],
    ['da aprovação pendente', 'chave-aprovacao-0123456789abcdefXYZ-000'],
    ['CRON_QUEUE_KEY', 'chave-fila-0123456789abcdefXYZ-000000']
  ])('chave %s → 401 nos dois endpoints, sem tocar no banco de relatórios', async (_nome, chave) => {
    expect((await post(ROTA, {}, chave)).status).toBe(401);
    expect((await post(`${ROTA}/resultado`, { id_trabalho: 1, token: TOKEN, status: 'sucesso' }, chave)).status).toBe(401);
    expect(callsMatching(/tb_sgw_rel_|tb_rel_envio_/)).toHaveLength(0);
  });

  test('env ausente ou curta: falha fechada', async () => {
    delete process.env.CRON_SERVICE_KEY_RELATORIOS;
    expect((await post(ROTA, {}, CHAVE)).status).toBe(401);
    process.env.CRON_SERVICE_KEY_RELATORIOS = 'curta';
    expect((await post(ROTA, {}, 'curta')).status).toBe(401);
  });

  test('a chave de relatórios não abre a aprovação pendente nem a fila', async () => {
    expect((await post('/api/cron/lembrete-aprovacao-pendente', {}, CHAVE)).status).toBe(401);
    const fila = await request(app).post('/api/condominio/mensagens/fila/processar').set('X-Cron-Key', CHAVE).set('X-Cron-Queue-Key', CHAVE);
    expect(fila.status).toBe(401);
  });

  test('rate limit no escopo relatorios', async () => {
    const aviso = jest.spyOn(console, 'warn').mockImplementation(() => {});
    let ultima;
    for (let i = 0; i < 21; i += 1) ultima = await post(ROTA, {}, `errada-${i}`);
    aviso.mockRestore();
    expect(ultima.status).toBe(429);
    const chaves = [...state.rateLimit.keys()].map((k) => k.split('|')[0]);
    expect(chaves.every((k) => k.startsWith('cron:svc:relatorios:ip:'))).toBe(true);
  });
});

describe('validação estrita do corpo', () => {
  test.each([[{ force: true }], [{ simular: 'sim' }], [{ id_condominio: 3 }], [[1]]])('reservar com %j → 400', async (corpo) => {
    expect((await post(ROTA, corpo)).status).toBe(400);
    expect(callsMatching(/tb_rel_envio_|tb_sgw_rel_/)).toHaveLength(0);
  });

  test.each([
    [{ id_trabalho: 1, token: TOKEN }],
    [{ id_trabalho: 0, token: TOKEN, status: 'sucesso' }],
    [{ id_trabalho: '1', token: TOKEN, status: 'sucesso' }],
    [{ id_trabalho: 1, token: 'curto', status: 'sucesso' }],
    [{ id_trabalho: 1, token: TOKEN, status: 'enviado' }],
    [{ id_trabalho: 1, token: TOKEN, status: 'falha', codigo: 'texto livre' }],
    [{ id_trabalho: 1, token: TOKEN, status: 'sucesso', email: 'x@y.z' }],
    [{ id_trabalho: 1, token: TOKEN, status: 'sucesso', id_condominio: 9 }]
  ])('resultado com %j → 400', async (corpo) => {
    expect((await post(`${ROTA}/resultado`, corpo)).status).toBe(400);
    expect(callsMatching(/tb_rel_envio_trabalho/)).toHaveLength(0);
  });
});

describe('calendário (America/Sao_Paulo)', () => {
  const local = (iso) => agoraLocal(new Date(iso));

  test('hora local de SP, não UTC', () => {
    expect(local('2026-12-04T20:40:00Z')).toMatchObject({ dia: 4, hora: 17, minuto: 40, data: '2026-12-04' });
    expect(local('2026-12-05T02:40:00Z')).toMatchObject({ dia: 4, hora: 23, data: '2026-12-04' });
  });

  test('elegível só no dia e na hora configurados (qualquer minuto da hora)', () => {
    const cfg = { dia_envio: 4, horario_envio: '17:00:00' };
    expect(elegivel(cfg, local('2026-12-04T20:40:00Z'))).toBe(true);           // 17:40
    expect(elegivel({ ...cfg, horario_envio: '17:55' }, local('2026-12-04T20:40:00Z'))).toBe(true);
    expect(elegivel({ ...cfg, horario_envio: '17:05' }, local('2026-12-04T20:40:00Z'))).toBe(true);
    expect(elegivel(cfg, local('2026-12-04T21:40:00Z'))).toBe(false);          // 18:40 (atrasado: sem recuperação)
    expect(elegivel(cfg, local('2026-12-05T20:40:00Z'))).toBe(false);          // outro dia
    expect(elegivel({ dia_envio: 0, horario_envio: '17:00' }, local('2026-12-04T20:40:00Z'))).toBe(false);
    expect(elegivel({ dia_envio: 4, horario_envio: 'xx' }, local('2026-12-04T20:40:00Z'))).toBe(false);
  });

  test('dia inexistente no mês nunca dispara (31 em mês de 30; 29/30/31 em fevereiro)', () => {
    for (const dia of [1, 15, 28, 29, 30]) {
      expect(elegivel({ dia_envio: 31, horario_envio: '10:00' }, local(`2026-11-${String(dia).padStart(2, '0')}T13:40:00Z`))).toBe(false);
    }
    expect(elegivel({ dia_envio: 29, horario_envio: '10:00' }, local('2027-02-28T13:40:00Z'))).toBe(false);
    expect(elegivel({ dia_envio: 29, horario_envio: '10:00' }, local('2028-02-29T13:40:00Z'))).toBe(true); // bissexto
  });

  test('períodos: consumo = mês corrente; reserva = mês anterior (virada de ano e fevereiro)', () => {
    expect(periodo('consumo', local('2026-12-04T20:40:00Z'))).toMatchObject({ inicio: '2026-12-01', fim: '2026-12-31', mesRef: '12/2026' });
    expect(periodo('reserva', local('2026-12-04T21:40:00Z'))).toMatchObject({ inicio: '2026-11-01', fim: '2026-11-30', mesRef: '11/2026' });
    expect(periodo('reserva', local('2027-01-04T21:40:00Z'))).toMatchObject({ inicio: '2026-12-01', fim: '2026-12-31' });
    expect(periodo('reserva', local('2027-03-04T21:40:00Z'))).toMatchObject({ inicio: '2027-02-01', fim: '2027-02-28' });
    expect(periodo('reserva', local('2028-03-04T21:40:00Z'))).toMatchObject({ inicio: '2028-02-01', fim: '2028-02-29' });
    expect(periodo('consumo', local('2027-04-04T20:40:00Z'))).toMatchObject({ fim: '2027-04-30' });
  });

  test('competência do agendamento ≠ período dos dados; competência inicial configurável', () => {
    const l = local('2027-01-04T21:40:00Z');
    expect(competencia(l)).toBe('2027-01-01');
    expect(periodo('reserva', l).inicio).toBe('2026-12-01');
    expect(competenciaInicial()).toBe('2026-12-01');
    process.env.CRON_RELATORIOS_COMPETENCIA_INICIAL = '2027-02';
    expect(competenciaInicial()).toBe('2027-02-01');
    process.env.CRON_RELATORIOS_COMPETENCIA_INICIAL = 'invalida';
    expect(competenciaInicial()).toBe('2026-12-01');
  });

  test('módulos como no legado; assunto igual ao legado', () => {
    expect(['consumo', 'Consumos', ' reserva ', 'RESERVAS'].map(normalizarRelatorio)).toEqual(['consumo', 'consumo', 'reserva', 'reserva']);
    expect(['usuarios', 'comunicacoes', '', null].map(normalizarRelatorio)).toEqual([null, null, null, null]);
    expect(horaConfigurada('23:00:00')).toBe(23);
    expect(horaConfigurada('24:00')).toBeNull();
    expect(assunto('reserva', { mesRef: '11/2026' })).toBe('📊 Relatorio automatico - Reservas (11/2026)');
  });
});

describe('destinatários', () => {
  test('válidos só do mesmo condomínio e da configuração, ativos, e-mail válido e sem repetição', () => {
    const r = classificarDestinatarios({ id: 1, id_condominio: 3 }, [
      { id: 1, id_condominio: 3, id_rel_config: 1, email: ' Sindico@X.com ', ativo: true },
      { id: 2, id_condominio: 3, id_rel_config: 1, email: 'sindico@x.com', ativo: true },     // duplicado
      { id: 3, id_condominio: 9, id_rel_config: 1, email: 'outro@x.com', ativo: true },       // condomínio divergente
      { id: 4, id_condominio: 3, id_rel_config: 1, email: 'inativo@x.com', ativo: false },
      { id: 5, id_condominio: 3, id_rel_config: 1, email: 'invalido', ativo: true },
      { id: 6, id_condominio: 3, id_rel_config: 2, email: 'de-outra-config@x.com', ativo: true }
    ]);
    expect(r.validos.map((d) => d.id)).toEqual([1]);
    expect(r).toMatchObject({ duplicados: 1, divergentes: 1, inativos: 1, invalidos: 1 });
    expect(r.validos[0].digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('simulação (fakeDb)', () => {
  test('não grava, não reserva, não limpa e não devolve e-mails', async () => {
    on(/FROM "condominio-bh"\.tb_sgw_rel_envio_config rc/, () => [
      { id: 1, id_condominio: 3, dia_envio: 4, horario_envio: '17:00:00', relatorio: 'consumo', nome_condominio: 'Ed. Teste' },
      { id: 2, id_condominio: 3, dia_envio: 4, horario_envio: '18:00:00', relatorio: 'reservas', nome_condominio: 'Ed. Teste' },
      { id: 7, id_condominio: 3, dia_envio: 4, horario_envio: '17:30:00', relatorio: 'usuarios', nome_condominio: 'Ed. Teste' }
    ]);
    on(/FROM "condominio-bh"\.tb_sgw_rel_destinatario d/, () => [
      { id: 10, id_condominio: 3, id_rel_config: 1, email: 'a@teste.local', ativo: true },
      { id: 11, id_condominio: 3, id_rel_config: 1, email: 'b@teste.local', ativo: true }
    ]);
    on(/SELECT COUNT\(\*\)::int AS total\s+FROM "condominio-bh"\.tb_consumo_registros/, () => [{ total: 18 }]);
    const r = await rotina.executar({ simular: true, agora: new Date('2026-12-04T20:40:00Z') });
    expect(r).toMatchObject({ simulacao: true, competencia: '2026-12-01', competencia_permitida: true });
    expect(r.elegiveis).toEqual([
      expect.objectContaining({ id_rel_config: 1, relatorio: 'consumo', periodo_inicio: '2026-12-01', periodo_fim: '2026-12-31', destinatarios_validos: 2, total_registros: 18, situacao: 'aberta', ja_processada: false }),
      expect.objectContaining({ id_rel_config: 7, relatorio: 'nao_suportado', situacao: 'nao_suportado' })
    ]);
    expect(JSON.stringify(r)).not.toMatch(/@teste\.local|token/);
    expect(callsMatching(/^\s*(INSERT|UPDATE|DELETE)|\bUPDATE "condominio-bh"|\bDELETE FROM|\bINSERT INTO/)).toHaveLength(0);
  });

  test('competência anterior à inicial: nada elegível', async () => {
    on(/FROM "condominio-bh"\.tb_sgw_rel_envio_config rc/, () => [{ id: 1, id_condominio: 3, dia_envio: 4, horario_envio: '17:00', relatorio: 'consumo' }]);
    const r = await rotina.executar({ simular: true, agora: new Date('2026-11-04T20:40:00Z') });
    expect(r).toMatchObject({ competencia: '2026-11-01', competencia_permitida: false, elegiveis: [] });
  });
});

describe('limites e isolamento por configuração', () => {
  const { maxRegistros, erroDeConfig } = rotina._internos;
  afterEach(() => { delete process.env.CRON_RELATORIOS_MAX_REGISTROS; });

  test('teto padrão de 500 registros (Dompdf/512M); a env só reduz', () => {
    expect(maxRegistros()).toBe(500);
    process.env.CRON_RELATORIOS_MAX_REGISTROS = '100';
    expect(maxRegistros()).toBe(100);
    process.env.CRON_RELATORIOS_MAX_REGISTROS = '1000';
    expect(maxRegistros()).toBe(500);
    process.env.CRON_RELATORIOS_MAX_REGISTROS = 'abc';
    expect(maxRegistros()).toBe(500);
  });

  test('só SQLSTATE das classes 22 (dados) e 23 (integridade) são isolados', () => {
    expect(erroDeConfig({ original: { code: '22P02' } })).toBe('22P02');
    expect(erroDeConfig({ parent: { code: '23505' } })).toBe('23505');
    expect(erroDeConfig({ original: { code: '22008' }, parent: { code: '42501' } })).toBe('22008');
    for (const erro of [{ original: { code: '42501' } }, { parent: { code: '08006' } }, { original: { code: '53200' } },
      { original: { code: '42P01' } }, new TypeError('x'), undefined, null, { code: '22P02' }]) {
      expect(erroDeConfig(erro)).toBeNull();
    }
  });
});
