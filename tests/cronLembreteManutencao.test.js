'use strict';

// Lembrete de manutenção preventiva: guarda exclusiva, validação estrita,
// datas em São Paulo, payload/template, destinatários, deduplicação,
// isolamento de falhas, simulação e paginação. Banco simulado (fakeDb), sem
// rede e sem e-mail. SQL real, concorrência e rollback em
// tests/pg/cronManutencao.pg.test.js.

const request = require('supertest');
const app = require('../src/app');
const fakeDb = require('./helpers/fakeDb');
const rotina = require('../src/task/cron/lembreteManutencaoRotina');
const { resolverTemplateFila, validarManutencaoLembrete, TEMPLATES_FILA } = require('../src/helpers/templatesFila');

const { on, callsMatching, state } = fakeDb._fake;
const { digestLembrete, montarMensagem, erroDeDados } = rotina._internos;
const ROTA = '/api/cron/lembrete-manutencao-rotina';
const CHAVE = 'chave-cron-manutencao-0123456789abcdefXYZ';
const ENV_ORIGINAL = { ...process.env };
// 06:00 de 01/12/2026 em São Paulo (UTC-3).
const AS_6H = new Date('2026-12-01T09:00:00Z');

beforeEach(() => {
  process.env.CRON_SERVICE_KEY_LEMBRETE_MANUTENCAO = CHAVE;
  process.env.CRON_SERVICE_KEY_LEMBRETE_APROVACAO = 'chave-aprovacao-0123456789abcdefXYZ-000';
  process.env.CRON_SERVICE_KEY_RELATORIOS = 'chave-relatorios-0123456789abcdefXYZ-00';
  process.env.CRON_QUEUE_KEY = 'chave-fila-0123456789abcdefXYZ-000000';
  for (const k of ['CRON_TEMPO_MAX_MS', 'CRON_MANUTENCAO_LOTE', 'CRON_MANUTENCAO_MAX_MENSAGENS', 'APP_BASE_URL']) delete process.env[k];
});
afterAll(() => { process.env = ENV_ORIGINAL; });

const post = (corpo = {}, chave = CHAVE, rota = ROTA) => {
  const req = request(app).post(rota);
  if (chave) req.set('X-Cron-Key', chave);
  return req.send(corpo);
};

function somarDias(iso, dias) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}
const br = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

// ------------------------------------------------------------ mundo simulado
// Emula a SQL (os filtros reais são cobertos no teste PG).
function instalarMundo({ condominios = [], rotinas = [], fornecedores = [], usuarios = [], falharFila = null, falharPagina = null } = {}) {
  const fila = [];
  const dedup = new Set();
  on(/FROM "condominio-bh"\.tb_manutencao_rotina r/, (r) => {
    if (falharPagina) throw falharPagina;
    return rotinas
      .filter((m) => {
        const c = condominios.find((x) => x.id === m.id_condominio);
        const marco = Math.round((Date.parse(m.proxima_execucao) - Date.parse(r.data_local)) / 86400000);
        return c && c.ativo !== false && (m.ativo || 'S') === 'S'
          && !['CONCLUIDA', 'CANCELADA'].includes(m.status_rotina || 'EM_DIA')
          && r.marcos.includes(marco)
          && (m.id_condominio > r.cursor_condominio || (m.id_condominio === r.cursor_condominio && m.id > r.cursor_rotina));
      })
      .sort((a, b) => a.id_condominio - b.id_condominio || a.id - b.id)
      .slice(0, r.lote)
      .map((m) => {
        const f = fornecedores.find((x) => x.id === m.id_fornecedor && x.id_condominio === m.id_condominio);
        return {
          id_rotina_manutencao: m.id,
          id_condominio: m.id_condominio,
          condominio_nome: condominios.find((x) => x.id === m.id_condominio).nome,
          nome_rotina: m.nome_rotina || 'Rotina',
          local_rotina: m.local_rotina ?? null,
          nome_tipo: m.nome_tipo ?? null,
          fornecedor_nome: f ? f.nome : null,
          data_prevista_iso: m.proxima_execucao,
          data_prevista: br(m.proxima_execucao),
          marco_dias: Math.round((Date.parse(m.proxima_execucao) - Date.parse(r.data_local)) / 86400000)
        };
      });
  });
  on(/row_number\(\) OVER \(PARTITION BY tu\.id_condominio ORDER BY tu\.id\)/, (r) => {
    const linhas = [];
    for (const id of r.ids) {
      usuarios
        .filter((u) => u.id_condominio === id && ['3', '4'].includes(String(u.tipo_perfil_id))
          && ['ativo', 'Ativo'].includes(u.status) && u.email)
        .sort((a, b) => a.id - b.id)
        .slice(0, r.max + 1)
        .forEach((u) => linhas.push(u));
    }
    return linhas;
  });
  on(/WITH dedup AS/, (r) => {
    if (falharFila) {
      const erro = falharFila(r);
      if (erro) throw erro;
    }
    const chave = `${r.rotina}|${r.id_condominio}|${r.digest}|${r.data_local}`;
    if (dedup.has(chave)) return [];
    dedup.add(chave);
    fila.push({ ...r, payload: JSON.parse(r.payload) });
    return [{ id: fila.length }];
  });
  on(/SELECT 1 AS existe FROM "condominio-bh"\.tb_cron_envio/, (r) => (
    dedup.has(`${r.rotina}|${r.id_condominio}|${r.digest}|${r.data_local}`) ? [{ existe: 1 }] : []
  ));
  on(/DELETE FROM "condominio-bh"\.tb_cron_envio/, () => [[], 0]);
  return { fila, dedup };
}

const HOJE = '2026-12-01';
const cond = (id, extra = {}) => ({ id, nome: `Ed. ${id}`, ativo: true, ...extra });
const man = (id, idCondominio, dias, extra = {}) => ({ id, id_condominio: idCondominio, proxima_execucao: somarDias(HOJE, dias), nome_rotina: `Rotina ${id}`, ...extra });
const sind = (id, idCondominio, email, extra = {}) => ({ id, id_condominio: idCondominio, email, tipo_perfil_id: 3, status: 'ativo', ...extra });
const silenciar = () => {
  const e = jest.spyOn(console, 'error').mockImplementation(() => {});
  const l = jest.spyOn(console, 'log').mockImplementation(() => {});
  return () => { e.mockRestore(); l.mockRestore(); };
};

// ------------------------------------------------------------------ guarda
describe('guarda X-Cron-Key exclusiva (CRON_SERVICE_KEY_LEMBRETE_MANUTENCAO)', () => {
  test('ausente, incorreta ou de outra rotina → 401, sem consultar manutenções', async () => {
    instalarMundo({ condominios: [cond(1)] });
    expect((await post({}, null)).status).toBe(401);
    expect((await post({}, CHAVE.slice(0, -1))).status).toBe(401);
    for (const outra of [process.env.CRON_SERVICE_KEY_LEMBRETE_APROVACAO, process.env.CRON_SERVICE_KEY_RELATORIOS, process.env.CRON_QUEUE_KEY]) {
      expect((await post({}, outra)).status).toBe(401);
    }
    expect((await request(app).post(ROTA).set('X-Cron-Queue-Key', process.env.CRON_QUEUE_KEY).send({})).status).toBe(401);
    expect(callsMatching(/tb_manutencao_rotina/)).toHaveLength(0);
  });

  test('a chave de manutenção não abre aprovação, relatórios, fila nem rotas administrativas', async () => {
    expect((await post({}, CHAVE, '/api/cron/lembrete-aprovacao-pendente')).status).toBe(401);
    expect((await post({}, CHAVE, '/api/cron/relatorios-automaticos')).status).toBe(401);
    const fila = await request(app).post('/api/condominio/mensagens/fila/processar').set('X-Cron-Key', CHAVE).set('X-Cron-Queue-Key', CHAVE);
    expect(fila.status).toBe(401);
    expect((await request(app).get('/api/condominio/manutencao/rotinas').set('X-Cron-Key', CHAVE)).status).toBe(401);
  });

  test('env ausente ou curta: falha fechada', async () => {
    delete process.env.CRON_SERVICE_KEY_LEMBRETE_MANUTENCAO;
    expect((await post({}, CHAVE)).status).toBe(401);
    process.env.CRON_SERVICE_KEY_LEMBRETE_MANUTENCAO = 'curta';
    expect((await post({}, 'curta')).status).toBe(401);
  });

  test('rate limit no escopo lembrete_manutencao; a chave nunca aparece no log', async () => {
    const aviso = jest.spyOn(console, 'warn').mockImplementation(() => {});
    let ultima;
    for (let i = 0; i < 21; i += 1) ultima = await post({}, `errada-${i}`);
    expect(ultima.status).toBe(429);
    const chaves = [...state.rateLimit.keys()].map((k) => k.split('|')[0]);
    expect(chaves.every((k) => k.startsWith('cron:svc:lembrete_manutencao:ip:'))).toBe(true);
    expect(aviso.mock.calls.flat().join(' ')).not.toContain(CHAVE);
    aviso.mockRestore();
  });
});

// ---------------------------------------------------------------- validação
describe('validação estrita do corpo', () => {
  test.each([
    [{ force: true }], [{ '--force': true }], [{ data: '2026-12-01' }], [{ date: '2026-12-01' }], [{ agora: '2026-12-01' }],
    [{ id_condominio: 3 }], [{ destinatarios: ['a@b.com'] }], [{ simular: 'true' }], [{ simular: 1 }],
    [{ cursor: 5 }], [{ cursor: '5' }], [{ cursor: '1:2:3' }], [{ cursor: '-1:2' }], [{ cursor: '1:2147483648' }],
    [{ cursor: ' 1:2' }], [{ cursor: `${'9'.repeat(11)}:1` }], [[1, 2]]
  ])('%j → 400 sem consultar o banco', async (corpo) => {
    instalarMundo({ condominios: [cond(1)] });
    const res = await post(corpo);
    expect(res.status).toBe(400);
    expect(callsMatching(/tb_manutencao_rotina|tb_cron_envio|tb_mensagens_fila/)).toHaveLength(0);
  });

  test('corpo vazio, simular e cursor válidos → 200', async () => {
    instalarMundo({ condominios: [cond(1)] });
    const restaurar = silenciar();
    try {
      expect((await post()).status).toBe(200);
      expect((await post({ simular: true })).status).toBe(200);
      const res = await post({ simular: false, cursor: '0:0' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        rotina: 'lembrete_manutencao', simulacao: false, data_local: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), completo: true, proximo_cursor: null,
        manutencoes_avaliadas: 0, manutencoes_sem_destinatario: 0, manutencoes_destinatarios_excedidos: 0,
        mensagens_enfileiradas: 0, mensagens_previstas: 0, ignoradas_dedup: 0, falhas: 0
      });
    } finally { restaurar(); }
  });
});

// ------------------------------------------------------------ datas e marcos
describe('data civil de São Paulo e marcos', () => {
  test('consulta usa a data local de SP e exatamente os marcos 30/15/3', async () => {
    instalarMundo({ condominios: [cond(1)] });
    const restaurar = silenciar();
    try {
      await rotina.executar({ agora: new Date('2026-12-01T02:59:00Z') }); // 23:59 de 30/11 em SP
      await rotina.executar({ agora: new Date('2026-12-01T03:00:00Z') }); // 00:00 de 01/12 em SP
    } finally { restaurar(); }
    const chamadas = callsMatching(/tb_manutencao_rotina r/).map((c) => c.replacements);
    expect(chamadas.map((c) => c.data_local)).toEqual(['2026-11-30', '2026-12-01']);
    expect(chamadas[0].marcos).toEqual([30, 15, 3]);
  });

  test('só marcos 30, 15 e 3 geram mensagem (fora dos marcos, não)', async () => {
    const { fila } = instalarMundo({
      condominios: [cond(1)],
      rotinas: [man(1, 1, 30), man(2, 1, 15), man(3, 1, 3), man(4, 1, 29), man(5, 1, 31), man(6, 1, 0), man(7, 1, -3), man(8, 1, 16), man(9, 1, 2)],
      usuarios: [sind(10, 1, 'sind@um.invalid')]
    });
    const restaurar = silenciar();
    try {
      const r = await rotina.executar({ agora: AS_6H });
      expect(r).toMatchObject({ manutencoes_avaliadas: 3, mensagens_enfileiradas: 3, completo: true });
    } finally { restaurar(); }
    expect(fila.map((m) => m.payload.dias_restantes)).toEqual([30, 15, 3]);
    expect(fila.map((m) => m.assunto)).toEqual([
      '🔧 Manutenção "Rotina 1" em 30 dias', '🔧 Manutenção "Rotina 2" em 15 dias', '🔧 Manutenção "Rotina 3" em 3 dias - Ação necessária'
    ]);
  });
});

// ------------------------------------------------------------ payload
describe('payload v1 e template', () => {
  const linha = (extra = {}) => ({
    id_rotina_manutencao: 7, id_condominio: 1, condominio_nome: 'Ed. Alfa', nome_rotina: 'Limpeza da caixa d\'água',
    local_rotina: 'Cobertura', nome_tipo: 'Hidráulica', fornecedor_nome: 'Hidro Ltda', data_prevista_iso: '2026-12-31',
    data_prevista: '31/12/2026', marco_dias: 30, ...extra
  });

  test('campos exatos, textos do legado e template registrado na allowlist', () => {
    const m = montarMensagem(linha());
    expect(m.payload).toEqual({
      versao: 1, condominio_nome: 'Ed. Alfa', rotina_nome: 'Limpeza da caixa d\'água', tipo_nome: 'Hidráulica', local: 'Cobertura',
      fornecedor_nome: 'Hidro Ltda', data_prevista: '31/12/2026', dias_restantes: 30, titulo: 'Manutenção programada se aproxima',
      mensagem: 'A manutenção "Limpeza da caixa d\'água" está programada para 31/12/2026. Você tem 30 dias para planejar e acionar Hidro Ltda.',
      link: 'https://emorador.com.br/manutencao/lista'
    });
    expect(TEMPLATES_FILA.cron_lembrete_manutencao.template).toBe('manutencao_lembrete');
    expect(resolverTemplateFila('cron_lembrete_manutencao', JSON.stringify(m.payload))).toMatchObject({ template: 'manutencao_lembrete' });
    // O payload de manutenção não é aceito no módulo de aprovação (e vice-versa).
    expect(resolverTemplateFila('cron_aprovacao_pendente', m.payload)).toBeNull();
  });

  test('sem fornecedor/tipo/local: nulos e texto genérico; HTML e controle são neutralizados', () => {
    const m = montarMensagem(linha({ fornecedor_nome: null, nome_tipo: null, local_rotina: '  ', nome_rotina: '<b>Bomba</b>\u0007', marco_dias: 3 }));
    expect(m.payload).toMatchObject({ fornecedor_nome: null, tipo_nome: null, local: null, rotina_nome: 'b Bomba /b', dias_restantes: 3 });
    expect(m.payload.mensagem).toContain('Confirme com urgência o agendamento com o fornecedor responsável.');
    expect(JSON.stringify(m.payload)).not.toMatch(/[<>]/);
  });

  test('campos longos são cortados aos limites; marco ou data inválidos não geram mensagem', () => {
    const m = montarMensagem(linha({ nome_rotina: 'x'.repeat(400), fornecedor_nome: 'y'.repeat(400), condominio_nome: 'z'.repeat(400) }));
    expect(m.payload.rotina_nome).toHaveLength(150);
    expect(m.payload.fornecedor_nome).toHaveLength(200);
    expect(m.payload.condominio_nome).toHaveLength(200);
    expect(m.payload.mensagem.length).toBeLessThanOrEqual(600);
    expect([...m.assunto].length).toBeLessThanOrEqual(150);
    expect(montarMensagem(linha({ marco_dias: 14 }))).toBeNull();
    expect(montarMensagem(linha({ data_prevista: '2026-12-31' }))).toBeNull();
  });

  test('UTF-8: limites em code points (mb_strlen) e nenhum surrogate órfão no corte', () => {
    const orfao = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    // 149 ASCII + emoji: o corte UTF-16 antigo (slice 150) partiria o emoji ao meio.
    const m = montarMensagem(linha({
      nome_rotina: `${'x'.repeat(149)}😀😀`, fornecedor_nome: `${'y'.repeat(199)}🔧🔧`, condominio_nome: '🏢'.repeat(300),
      nome_tipo: `${'t'.repeat(99)}é😀`, local_rotina: '📍'.repeat(200)
    }));
    expect(m).not.toBeNull();
    const cp = (s) => Array.from(s).length;
    expect(cp(m.payload.rotina_nome)).toBe(150);
    expect(m.payload.rotina_nome.endsWith('😀')).toBe(true);
    expect(cp(m.payload.fornecedor_nome)).toBe(200);
    expect(cp(m.payload.condominio_nome)).toBe(200);
    expect(cp(m.payload.tipo_nome)).toBe(100);
    expect(cp(m.payload.local)).toBe(150);
    expect(cp(m.payload.mensagem)).toBeLessThanOrEqual(600);
    for (const valor of [...Object.values(m.payload).filter((v) => typeof v === 'string'), m.assunto]) expect(orfao.test(valor)).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(m.payload), 'utf8')).toBeLessThanOrEqual(8 * 1024);
    // Validador: 150 emojis (300 unidades UTF-16) cabem; 151 não; surrogate órfão é recusado.
    const ok = montarMensagem(linha()).payload;
    expect(validarManutencaoLembrete({ ...ok, rotina_nome: '😀'.repeat(150) })).toBeTruthy();
    expect(validarManutencaoLembrete({ ...ok, rotina_nome: '😀'.repeat(151) })).toBeFalsy();
    expect(validarManutencaoLembrete({ ...ok, rotina_nome: 'abc\uD83D' })).toBeFalsy();
    expect(validarManutencaoLembrete({ ...ok, local: '\uDE00abc' })).toBeFalsy();
  });

  test('pior caso de tamanho cabe em 8 KiB (todos os campos no máximo com caracteres de 4 bytes)', () => {
    const m = montarMensagem(linha({
      nome_rotina: '😀'.repeat(150), fornecedor_nome: '😀'.repeat(200), condominio_nome: '😀'.repeat(200),
      nome_tipo: '😀'.repeat(100), local_rotina: '😀'.repeat(150)
    }));
    expect(m).not.toBeNull();
    expect(Buffer.byteLength(JSON.stringify(m.payload), 'utf8')).toBeLessThanOrEqual(8 * 1024);
  });

  test('validador recusa campo extra, faltante, tipos errados, link externo e payload excessivo', () => {
    const ok = montarMensagem(linha()).payload;
    expect(validarManutencaoLembrete(ok)).toBeTruthy();
    const ruins = [
      { ...ok, extra: 1 }, (({ local, ...r }) => r)(ok), { ...ok, versao: 2 }, { ...ok, dias_restantes: 7 }, { ...ok, dias_restantes: '30' },
      { ...ok, data_prevista: '2026-12-31' }, { ...ok, rotina_nome: '' }, { ...ok, rotina_nome: '<script>' }, { ...ok, titulo: 'a\nb' },
      { ...ok, link: 'https://evil.example/manutencao/lista' }, { ...ok, link: 'https://emorador.com.br/aprovacao' },
      { ...ok, link: 'http://emorador.com.br/manutencao/lista' }, { ...ok, link: 'https://emorador.com.br/manutencao/lista?x=1' },
      { ...ok, mensagem: 'm'.repeat(601) }, { ...ok, fornecedor_nome: 'f'.repeat(201) }, null, [], 'nao-json', JSON.stringify(ok) + ' '.repeat(9000)
    ];
    for (const p of ruins) expect(validarManutencaoLembrete(p)).toBeFalsy();
  });

  test('APP_BASE_URL confiável muda o host; não confiável cai no padrão', () => {
    process.env.APP_BASE_URL = 'https://homolog.emorador.com.br';
    expect(montarMensagem(linha()).payload.link).toBe('https://homolog.emorador.com.br/manutencao/lista');
    process.env.APP_BASE_URL = 'http://evil.example:8080';
    expect(montarMensagem(linha()).payload.link).toBe('https://emorador.com.br/manutencao/lista');
  });
});

// ------------------------------------------------------------ destinatários e dedup
describe('destinatários, deduplicação e isolamento', () => {
  test('e-mails normalizados, únicos e válidos; uma mensagem por (manutenção × e-mail)', async () => {
    const { fila } = instalarMundo({
      condominios: [cond(1), cond(2)],
      rotinas: [man(1, 1, 30), man(2, 1, 15), man(3, 2, 3)],
      usuarios: [
        sind(10, 1, ' Sind@Um.Invalid '), sind(11, 1, 'sind@um.invalid', { tipo_perfil_id: 4 }), sind(12, 1, 'nao-e-email'),
        sind(13, 1, 'inativo@um.invalid', { status: 'inativo' }), sind(14, 1, 'morador@um.invalid', { tipo_perfil_id: 1 }),
        sind(15, 1, 'sub@um.invalid', { tipo_perfil_id: 4, status: 'Ativo' }), sind(20, 2, 'sind@dois.invalid')
      ]
    });
    const restaurar = silenciar();
    let r;
    try { r = await rotina.executar({ agora: AS_6H }); } finally { restaurar(); }
    expect(r).toMatchObject({ manutencoes_avaliadas: 3, mensagens_enfileiradas: 5, falhas: 0 });
    // Condomínio 1: 2 manutenções × 2 e-mails (10 e 15); condomínio 2: 1 × 1. Destinatário sempre do próprio condomínio.
    expect(fila.map((m) => [m.id_condominio, m.id_usuario_destino, m.payload.rotina_nome])).toEqual([
      [1, 10, 'Rotina 1'], [1, 15, 'Rotina 1'], [1, 10, 'Rotina 2'], [1, 15, 'Rotina 2'], [2, 20, 'Rotina 3']
    ]);
    expect(new Set(fila.map((m) => m.digest)).size).toBe(5);
    expect(fila.every((m) => m.modulo === 'cron_lembrete_manutencao' && m.rotina === 'lembrete_manutencao' && !m.digest.includes('@'))).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/@/);
  });

  test('digest canônico: muda com manutenção, condomínio, data prevista, marco e e-mail', () => {
    const base = { idRotina: 1, idCondominio: 2, dataPrevistaIso: '2026-12-31', marco: 30, email: 'a@b.com' };
    const d = digestLembrete(base);
    expect(d).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(digestLembrete({ ...base })).toBe(d);
    for (const mudanca of [{ idRotina: 11 }, { idCondominio: 3 }, { dataPrevistaIso: '2026-12-30' }, { marco: 15 }, { email: 'a@b.co' }]) {
      expect(digestLembrete({ ...base, ...mudanca })).not.toBe(d);
    }
    // Sem colisão por concatenação (1|23 x 12|3).
    expect(digestLembrete({ ...base, idRotina: 1, idCondominio: 23 })).not.toBe(digestLembrete({ ...base, idRotina: 12, idCondominio: 3 }));
  });

  test('reexecução no mesmo dia não duplica', async () => {
    const { fila } = instalarMundo({ condominios: [cond(1)], rotinas: [man(1, 1, 30)], usuarios: [sind(10, 1, 'a@um.invalid'), sind(11, 1, 'b@um.invalid')] });
    const restaurar = silenciar();
    try {
      expect(await rotina.executar({ agora: AS_6H })).toMatchObject({ mensagens_enfileiradas: 2 });
      expect(await rotina.executar({ agora: AS_6H })).toMatchObject({ mensagens_enfileiradas: 0, ignoradas_dedup: 2 });
    } finally { restaurar(); }
    expect(fila).toHaveLength(2);
  });

  test('sem destinatário e destinatários acima do limite: contados, nada enviado, demais seguem', async () => {
    const muitos = Array.from({ length: rotina.MAX_DESTINATARIOS_POR_CONDOMINIO + 1 }, (_, i) => sind(100 + i, 2, `s${i}@dois.invalid`));
    const { fila } = instalarMundo({
      condominios: [cond(1), cond(2), cond(3)],
      rotinas: [man(1, 1, 30), man(2, 2, 30), man(3, 3, 30)],
      usuarios: [...muitos, sind(30, 3, 'sind@tres.invalid')]
    });
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const r = await rotina.executar({ agora: AS_6H });
      expect(r).toMatchObject({ manutencoes_avaliadas: 3, manutencoes_sem_destinatario: 1, manutencoes_destinatarios_excedidos: 1, mensagens_enfileiradas: 1 });
      expect(fila.map((m) => m.id_condominio)).toEqual([3]);
      expect([...erro.mock.calls, ...log.mock.calls].flat().join(' ')).not.toMatch(/@/);
    } finally { erro.mockRestore(); log.mockRestore(); }
  });

  test('erro de dados na fila (SQLSTATE 23) isola o destinatário; erro de infraestrutura → 500 com o cursor', async () => {
    const sql = (code) => Object.assign(new Error(`erro ${code}`), { name: 'SequelizeDatabaseError', original: { code } });
    const { fila } = instalarMundo({
      condominios: [cond(1)], rotinas: [man(1, 1, 30)],
      usuarios: [sind(10, 1, 'a@um.invalid'), sind(11, 1, 'b@um.invalid')],
      falharFila: (r) => (r.id_usuario_destino === 10 ? sql('23514') : null)
    });
    const restaurar = silenciar();
    try {
      expect(await rotina.executar({ agora: AS_6H })).toMatchObject({ mensagens_enfileiradas: 1, falhas: 1 });
      expect(fila.map((m) => m.id_usuario_destino)).toEqual([11]);
      fakeDb._fake.reset();
      instalarMundo({ condominios: [cond(1)], rotinas: [man(1, 1, 30)], usuarios: [sind(10, 1, 'a@um.invalid')], falharFila: () => sql('08006') });
      await expect(rotina.executar({ agora: AS_6H })).rejects.toThrow(/08006/);
      // Pela rota (data real): falha na consulta de manutenções → 500 com o cursor recebido.
      fakeDb._fake.reset();
      instalarMundo({ falharPagina: sql('42501') });
      const res = await post({ cursor: '3:7' });
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ message: expect.any(String), rotina: 'lembrete_manutencao', cursor: '3:7' });
      expect(JSON.stringify(res.body)).not.toMatch(/42501|SELECT/);
    } finally { restaurar(); }
    expect(erroDeDados({ original: { code: '22P02' } })).toBe('22P02');
    expect(erroDeDados({ parent: { code: '42501' } })).toBeNull();
  });

  test('500 no meio de uma manutenção: repetir o MESMO cursor enfileira só o restante', async () => {
    let falhar = true;
    const infra = Object.assign(new Error('conexão perdida'), { name: 'SequelizeConnectionError', original: { code: '08006' } });
    const { fila } = instalarMundo({
      condominios: [cond(1)], rotinas: [man(1, 1, 30), man(2, 1, 30)],
      usuarios: [sind(10, 1, 'a@um.invalid'), sind(11, 1, 'b@um.invalid')],
      falharFila: (r) => (falhar && r.id_usuario_destino === 11 && JSON.parse(r.payload).rotina_nome === 'Rotina 2' ? infra : null)
    });
    const restaurar = silenciar();
    try {
      // Manutenção 1 completa; manutenção 2 parcial (10 enfileirado, 11 falhou) → a chamada falha.
      await expect(rotina.executar({ agora: AS_6H, cursor: '0:0' })).rejects.toThrow(/conexão/);
      expect(fila.map((m) => [m.payload.rotina_nome, m.id_usuario_destino])).toEqual([['Rotina 1', 10], ['Rotina 1', 11], ['Rotina 2', 10]]);
      falhar = false;
      const r = await rotina.executar({ agora: AS_6H, cursor: '0:0' });
      expect(r).toMatchObject({ completo: true, mensagens_enfileiradas: 1, ignoradas_dedup: 3, falhas: 0 });
    } finally { restaurar(); }
    expect(fila.map((m) => [m.payload.rotina_nome, m.id_usuario_destino])).toEqual([['Rotina 1', 10], ['Rotina 1', 11], ['Rotina 2', 10], ['Rotina 2', 11]]);
  });

  test('simulação: só leitura (sem INSERT, UPDATE, DELETE nem retenção) e contadores previstos', async () => {
    const { fila, dedup } = instalarMundo({ condominios: [cond(1)], rotinas: [man(1, 1, 30), man(2, 1, 3)], usuarios: [sind(10, 1, 'a@um.invalid')] });
    const restaurar = silenciar();
    try {
      const r = await rotina.executar({ simular: true, agora: AS_6H });
      expect(r).toMatchObject({ simulacao: true, mensagens_previstas: 2, mensagens_enfileiradas: 0 });
    } finally { restaurar(); }
    expect(fila).toHaveLength(0);
    expect(dedup.size).toBe(0);
    expect(callsMatching(/\bINSERT\b|\bUPDATE\b|\bDELETE\b/)).toHaveLength(0);
  });
});

// ------------------------------------------------------------ paginação e volume
describe('paginação determinística e limites', () => {
  test('volume elevado: 230 manutenções em 5 páginas, sem pular nem repetir', async () => {
    const rotinas = [];
    for (let c = 1; c <= 23; c += 1) for (let i = 0; i < 10; i += 1) rotinas.push(man(c * 100 + i, c, [30, 15, 3][i % 3]));
    const usuarios = Array.from({ length: 23 }, (_, i) => sind(1000 + i, i + 1, `s${i}@x.invalid`));
    const { fila } = instalarMundo({ condominios: Array.from({ length: 23 }, (_, i) => cond(i + 1)), rotinas, usuarios });
    const restaurar = silenciar();
    try {
      const r = await rotina.executar({ agora: AS_6H });
      expect(r).toMatchObject({ completo: true, manutencoes_avaliadas: 230, mensagens_enfileiradas: 230 });
    } finally { restaurar(); }
    const paginas = callsMatching(/tb_manutencao_rotina r/).map((c) => [c.replacements.cursor_condominio, c.replacements.cursor_rotina, c.replacements.lote]);
    expect(paginas).toEqual([[0, 0, 50], [5, 509, 50], [10, 1009, 50], [15, 1509, 50], [20, 2009, 50]]);
    expect(new Set(fila.map((m) => m.payload.rotina_nome)).size).toBe(230);
  });

  test('teto de mensagens por chamada: proximo_cursor avança e a continuação conclui tudo', async () => {
    process.env.CRON_MANUTENCAO_MAX_MENSAGENS = '5';
    const rotinas = Array.from({ length: 7 }, (_, i) => man(i + 1, 1, 30));
    const { fila } = instalarMundo({ condominios: [cond(1)], rotinas, usuarios: [sind(10, 1, 'a@um.invalid'), sind(11, 1, 'b@um.invalid')] });
    const restaurar = silenciar();
    const cursores = [];
    try {
      let cursor;
      for (let i = 0; i < 10; i += 1) {
        const r = await rotina.executar({ agora: AS_6H, cursor });
        cursores.push(r.proximo_cursor);
        if (r.completo) break;
        expect(r.mensagens_enfileiradas).toBeLessThanOrEqual(5);
        cursor = r.proximo_cursor;
      }
    } finally { restaurar(); }
    expect(cursores).toEqual(['1:2', '1:4', '1:6', null]);
    expect(fila).toHaveLength(14);
  });

  test('orçamento de tempo esgotado: conclui ao menos uma manutenção (progresso garantido)', async () => {
    process.env.CRON_TEMPO_MAX_MS = '1';
    const { fila } = instalarMundo({ condominios: [cond(1)], rotinas: [man(1, 1, 30), man(2, 1, 30)], usuarios: [sind(10, 1, 'a@um.invalid')] });
    const agora = Date.now;
    let t = 0;
    Date.now = () => { t += 1000; return agora() + t; };
    const restaurar = silenciar();
    try {
      const r = await rotina.executar({ agora: AS_6H });
      expect(r).toMatchObject({ completo: false, proximo_cursor: '1:1', mensagens_enfileiradas: 1 });
      const r2 = await rotina.executar({ agora: AS_6H, cursor: r.proximo_cursor });
      expect(r2.mensagens_enfileiradas).toBe(1);
    } finally { Date.now = agora; restaurar(); }
    expect(fila).toHaveLength(2);
  });

  test('cursor inválido na chamada direta é recusado', async () => {
    await expect(rotina.executar({ cursor: 'x' })).rejects.toThrow(TypeError);
    expect(rotina.lerCursor('2147483647:2147483647')).toEqual({ idCondominio: 2147483647, idRotina: 2147483647 });
  });
});
