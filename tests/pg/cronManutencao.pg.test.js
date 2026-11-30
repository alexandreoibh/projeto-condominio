'use strict';

// Lembrete de manutenção contra PostgreSQL REAL, isolado e descartável, com a
// aplicação conectada como app_emorador e privilégios MÍNIMOS: SQL real
// (marcos, status, ativo, condomínio, fornecedor do mesmo condomínio, perfis),
// virada de dia, simulação, deduplicação sequencial e concorrente, rollback da
// deduplicação quando a fila falha, paginação com volume, retenção restrita à
// rotina e erro de infraestrutura não mascarado. Só roda com TEST_PG_URL
// (superusuário de um cluster LOCAL). NUNCA aponte para produção.
//
//   TEST_PG_URL=postgres://postgres@127.0.0.1:55436/postgres npx jest --runInBand tests/pg/cronManutencao.pg.test.js

const { Pool } = require('pg');
const { Sequelize } = require('sequelize');
const fakeDb = require('../helpers/fakeDb');
const migration = require('../../src/database/migrations/20261130000001-cron-envio-e-payload-fila');
const rotina = require('../../src/task/cron/lembreteManutencaoRotina');
const { resolverTemplateFila } = require('../../src/helpers/templatesFila');

const URL_PG = process.env.TEST_PG_URL;
const descrever = URL_PG ? describe : describe.skip;
const ROLE = 'app_emorador';
const SENHA_ROLE = 'senha-local-de-teste';
const S = '"condominio-bh"';
const em = (iso) => ({ agora: new Date(iso) });
const DIA1 = em('2026-12-01T09:00:00Z'); // 06:00 de 01/12 em SP → alvos 31/12, 16/12, 04/12

const ESQUEMA = `
  CREATE SCHEMA ${S};
  CREATE TABLE ${S}."tb-condominios" (id INT PRIMARY KEY, nome TEXT, escrita_bloco TEXT, ativo BOOLEAN);
  CREATE TABLE ${S}."tb-usuarios" (id INT PRIMARY KEY, id_condominio INT, nome TEXT, sobrenome TEXT, cpf TEXT, telefone TEXT,
    apartamento TEXT, bloco TEXT, email TEXT, tipo_perfil_id INT, status TEXT);
  CREATE TABLE ${S}.tb_manutencao_tipo_rotina (id_tipo_rotina SERIAL PRIMARY KEY, nome_tipo VARCHAR(100) NOT NULL, descricao VARCHAR(255),
    ativo CHAR(1) NOT NULL DEFAULT 'S' CHECK (ativo IN ('S','N')));
  CREATE TABLE ${S}.tb_fin_fornecedor (id SERIAL PRIMARY KEY, id_condominio INT, nome TEXT, cnpj TEXT, telefone TEXT, chave_pix TEXT,
    banco TEXT, agencia TEXT, conta TEXT);
  -- DDL real da migration 20260719161647.
  CREATE TABLE ${S}.tb_manutencao_rotina (
    id_rotina_manutencao SERIAL PRIMARY KEY, id_condominio INTEGER NOT NULL, id_tipo_rotina INTEGER NOT NULL, id_fornecedor INTEGER,
    nome_rotina VARCHAR(150) NOT NULL, descricao TEXT, local_rotina VARCHAR(150),
    frequencia VARCHAR(20) NOT NULL DEFAULT 'MENSAL' CHECK (frequencia IN ('DIARIA','SEMANAL','QUINZENAL','MENSAL','BIMESTRAL','TRIMESTRAL','SEMESTRAL','ANUAL')),
    intervalo_execucao INTEGER NOT NULL DEFAULT 1, unidade_tempo VARCHAR(10) NOT NULL DEFAULT 'MES' CHECK (unidade_tempo IN ('DIA','SEMANA','MES','ANO')),
    data_inicio DATE NOT NULL DEFAULT '2026-01-01', proxima_execucao DATE NOT NULL, ultima_execucao DATE, custo_estimado NUMERIC(10,2) DEFAULT 0.00,
    ativo CHAR(1) NOT NULL DEFAULT 'S' CHECK (ativo IN ('S','N')),
    status_rotina VARCHAR(20) NOT NULL DEFAULT 'EM_DIA' CHECK (status_rotina IN ('EM_DIA','PENDENTE','ATRASADA','EM_EXECUCAO','CONCLUIDA','CANCELADA')),
    observacao TEXT, criado_por INTEGER, data_criacao TIMESTAMP NOT NULL DEFAULT NOW(), atualizado_por INTEGER, data_atualizacao TIMESTAMP DEFAULT NOW());
  CREATE TABLE ${S}.tb_mensagens_fila (
    id SERIAL PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    id_condominio INTEGER NOT NULL, id_usuario_criacao INTEGER, id_usuario_destino INTEGER,
    tipo VARCHAR(20) NOT NULL CHECK (tipo IN ('whatsapp','telegram','email')),
    mensagem_bruta VARCHAR(2000) NOT NULL, mensagem_tratada_ia TEXT, modulo VARCHAR(100), data_cron_execucao TIMESTAMPTZ,
    status INTEGER NOT NULL DEFAULT 1, falha VARCHAR(800), assunto VARCHAR(150) NULL);
  -- Privilégios MÍNIMOS que a rotina precisa (tb_cron_envio vem da migration).
  GRANT USAGE ON SCHEMA ${S} TO ${ROLE};
  GRANT SELECT ON ${S}."tb-condominios", ${S}."tb-usuarios", ${S}.tb_manutencao_tipo_rotina, ${S}.tb_fin_fornecedor, ${S}.tb_manutencao_rotina TO ${ROLE};
  GRANT SELECT, INSERT ON ${S}.tb_mensagens_fila TO ${ROLE};
  GRANT USAGE ON SEQUENCE ${S}.tb_mensagens_fila_id_seq TO ${ROLE};
`;

const DADOS = `
  INSERT INTO ${S}."tb-condominios" VALUES (1,'Ed. Alfa','Torre',true),(2,'Ed. Beta','Bloco',true),(3,'Ed. Inativo','Bloco',false);
  INSERT INTO ${S}."tb-usuarios" (id,id_condominio,nome,cpf,telefone,email,tipo_perfil_id,status) VALUES
    (10,1,'Sind','111','3199','  Sindico@Alfa.invalid ',3,'ativo'),
    (11,1,'Sub','112','3198','sub@alfa.invalid',4,'Ativo'),
    (12,1,'Dup','113','3197','sindico@alfa.invalid',4,'ativo'),
    (13,1,'Inativo','114','3196','inativo@alfa.invalid',3,'inativo'),
    (14,1,'Morador','115','3195','morador@alfa.invalid',1,'ativo'),
    (15,1,'Invalido','116','3194','nao-e-email',3,'ativo'),
    (16,1,'Vazio','117','3193','',3,'ativo'),
    (20,2,'Sind','211','3299','sindico@beta.invalid',3,'ativo'),
    (30,3,'Sind','311','3399','sindico@inativo.invalid',3,'ativo');
  INSERT INTO ${S}.tb_manutencao_tipo_rotina (id_tipo_rotina,nome_tipo) VALUES (1,'Hidráulica'),(2,'Elétrica');
  INSERT INTO ${S}.tb_fin_fornecedor (id,id_condominio,nome,cnpj,telefone,chave_pix,banco,agencia,conta) VALUES
    (1,1,'Hidro Alfa','00.000.000/0001-00','3100','pix-alfa','001','1','1'),
    (2,2,'Forn Beta','11.111.111/0001-11','3200','pix-beta','001','2','2'),
    (3,NULL,'Sem Condominio','22.222.222/0001-22','3300','pix-sem','001','3','3');
  SELECT setval('${S}.tb_fin_fornecedor_id_seq', 10);
  INSERT INTO ${S}.tb_manutencao_rotina (id_rotina_manutencao,id_condominio,id_tipo_rotina,id_fornecedor,nome_rotina,local_rotina,proxima_execucao,ativo,status_rotina) VALUES
    (1,1,1,1,'Caixa d''água','Cobertura','2026-12-31','S','EM_DIA'),
    (2,1,2,2,'Gerador',NULL,'2026-12-16','S','PENDENTE'),
    (3,1,1,3,'Bombas','Subsolo','2026-12-04','S','ATRASADA'),
    (4,1,1,1,'Inativa',NULL,'2026-12-31','N','EM_DIA'),
    (5,1,1,1,'Concluída',NULL,'2026-12-31','S','CONCLUIDA'),
    (6,1,1,1,'Cancelada',NULL,'2026-12-31','S','CANCELADA'),
    (7,1,1,1,'29 dias',NULL,'2026-12-30','S','EM_DIA'),
    (8,1,1,1,'31 dias',NULL,'2027-01-01','S','EM_DIA'),
    (9,1,1,1,'Hoje',NULL,'2026-12-01','S','EM_DIA'),
    (10,3,1,NULL,'Condomínio inativo',NULL,'2026-12-31','S','EM_DIA'),
    (11,2,2,2,'Portão','Garagem','2026-12-04','S','EM_EXECUCAO'),
    (12,2,1,1,'Fornecedor de outro condomínio',NULL,'2026-12-16','S','EM_DIA');
  SELECT setval(pg_get_serial_sequence('${S}.tb_manutencao_rotina', 'id_rotina_manutencao'), 100);
  INSERT INTO ${S}.tb_mensagens_fila (id_condominio,id_usuario_destino,tipo,mensagem_bruta,status) VALUES (1,10,'email','antiga',2);
`;

descrever('lembrete de manutenção em PostgreSQL real', () => {
  let admin;
  let app;
  const q = async (sql) => (await admin.query(sql)).rows;
  const filaDoModulo = () => q(`SELECT id_condominio, id_usuario_destino, modulo, assunto, mensagem_bruta, payload, status FROM ${S}.tb_mensagens_fila WHERE modulo = 'cron_lembrete_manutencao' ORDER BY id`);
  const contarFila = async () => Number((await q(`SELECT count(*) FROM ${S}.tb_mensagens_fila WHERE modulo = 'cron_lembrete_manutencao'`))[0].count);
  const contarDedup = async () => Number((await q(`SELECT count(*) FROM ${S}.tb_cron_envio WHERE rotina = 'lembrete_manutencao'`))[0].count);
  const snapshotRotinas = () => q(`SELECT id_rotina_manutencao, proxima_execucao::text, status_rotina, ativo, frequencia, ultima_execucao::text, data_atualizacao::text FROM ${S}.tb_manutencao_rotina ORDER BY 1`);
  let silencio;

  beforeAll(async () => {
    if (/neon\.tech|amazonaws|vercel|prod/i.test(URL_PG)) throw new Error('TEST_PG_URL parece remoto/produção. Abortado.');
    admin = new Pool({ connectionString: URL_PG, max: 3 });
    await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
    await admin.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN EXECUTE 'DROP OWNED BY ${ROLE}'; DROP ROLE ${ROLE}; END IF; END $$`);
    await admin.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${SENHA_ROLE}'`);
    await admin.query(ESQUEMA);
    await admin.query(DADOS);
    await admin.query(migration._montarSql(ROLE)); // tb_cron_envio (SELECT, INSERT, DELETE) + payload
    const u = new URL(URL_PG);
    u.username = ROLE;
    u.password = SENHA_ROLE;
    app = new Sequelize(u.toString(), { dialect: 'postgres', logging: false, pool: { max: 12 } });
    fakeDb._fake.delegarPara(app);
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    silencio = () => { log.mockRestore(); erro.mockRestore(); };
  });

  afterAll(async () => {
    if (silencio) silencio();
    fakeDb._fake.delegarPara(null);
    if (app) await app.close();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
      await admin.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN EXECUTE 'DROP OWNED BY ${ROLE}'; DROP ROLE ${ROLE}; END IF; END $$`);
      await admin.end();
    }
  });

  test('privilégios: a rotina roda só com SELECT nas fontes, SELECT/INSERT na fila e SELECT/INSERT/DELETE na deduplicação', async () => {
    const privs = await q(`SELECT has_table_privilege('${ROLE}', '${S}.tb_manutencao_rotina', 'UPDATE') AS upd_rotina,
      has_table_privilege('${ROLE}', '${S}.tb_mensagens_fila', 'UPDATE') AS upd_fila,
      has_table_privilege('${ROLE}', '${S}.tb_cron_envio', 'UPDATE') AS upd_dedup,
      has_table_privilege('${ROLE}', '${S}.tb_cron_envio', 'DELETE') AS del_dedup`);
    expect(privs).toEqual([{ upd_rotina: false, upd_fila: false, upd_dedup: false, del_dedup: true }]);
  });

  test('virada de dia em SP (simulação): 23:59 de 30/11 x 00:00 de 01/12', async () => {
    const antes = await q(`SELECT count(*) FROM ${S}.tb_mensagens_fila`);
    const r3059 = await rotina.executar({ ...em('2026-12-01T02:59:00Z'), simular: true });
    // 30/11 → alvo 30/12 (rotina 7) para 2 e-mails únicos do condomínio 1.
    expect(r3059).toMatchObject({ data_local: '2026-11-30', manutencoes_avaliadas: 1, mensagens_previstas: 2 });
    const r0000 = await rotina.executar({ ...em('2026-12-01T03:00:00Z'), simular: true });
    expect(r0000).toMatchObject({ data_local: '2026-12-01', manutencoes_avaliadas: 5, mensagens_previstas: 8, ignoradas_dedup: 0, completo: true });
    expect(await q(`SELECT count(*) FROM ${S}.tb_mensagens_fila`)).toEqual(antes);
    expect(await contarDedup()).toBe(0);
  });

  test('SQL real: marcos, ativo/status, condomínio inativo, fornecedor do mesmo condomínio, perfis e isolamento', async () => {
    const antes = await snapshotRotinas();
    const r = await rotina.executar(DIA1);
    expect(r).toMatchObject({
      completo: true, proximo_cursor: null, manutencoes_avaliadas: 5, manutencoes_sem_destinatario: 0,
      mensagens_enfileiradas: 8, ignoradas_dedup: 0, falhas: 0
    });
    const fila = await filaDoModulo();
    expect(fila.map((m) => [m.id_condominio, m.id_usuario_destino, m.payload.rotina_nome, m.payload.dias_restantes, m.payload.fornecedor_nome])).toEqual([
      [1, 10, 'Caixa d\'água', 30, 'Hidro Alfa'],
      [1, 11, 'Caixa d\'água', 30, 'Hidro Alfa'],
      [1, 10, 'Gerador', 15, null], // fornecedor 2 é do condomínio 2
      [1, 11, 'Gerador', 15, null],
      [1, 10, 'Bombas', 3, null], // fornecedor 3 não tem condomínio
      [1, 11, 'Bombas', 3, null],
      [2, 20, 'Portão', 3, 'Forn Beta'],
      [2, 20, 'Fornecedor de outro condomínio', 15, null]
    ]);
    expect(fila[0].payload).toEqual({
      versao: 1, condominio_nome: 'Ed. Alfa', rotina_nome: 'Caixa d\'água', tipo_nome: 'Hidráulica', local: 'Cobertura',
      fornecedor_nome: 'Hidro Alfa', data_prevista: '31/12/2026', dias_restantes: 30, titulo: 'Manutenção programada se aproxima',
      mensagem: 'A manutenção "Caixa d\'água" está programada para 31/12/2026. Você tem 30 dias para planejar e acionar Hidro Alfa.',
      link: 'https://emorador.com.br/manutencao/lista'
    });
    expect(fila[0]).toMatchObject({ modulo: 'cron_lembrete_manutencao', status: 1, assunto: '🔧 Manutenção "Caixa d\'água" em 30 dias' });
    expect(fila[4].assunto).toBe('🔧 Manutenção "Bombas" em 3 dias - Ação necessária');
    expect(fila.every((m) => resolverTemplateFila(m.modulo, m.payload) && resolverTemplateFila(m.modulo, m.payload).template === 'manutencao_lembrete')).toBe(true);
    // Nenhum dado sensível do fornecedor/usuário no que foi gravado.
    expect(JSON.stringify(fila)).not.toMatch(/pix|0001-|3100|3199|@/);
    const dedup = await q(`SELECT destinatario_digest, data_local::text FROM ${S}.tb_cron_envio`);
    expect(dedup.every((d) => !d.destinatario_digest.includes('@') && d.data_local === '2026-12-01')).toBe(true);
    // A rotina não altera manutenções.
    expect(await snapshotRotinas()).toEqual(antes);
  });

  test('reexecução no mesmo dia: nada novo', async () => {
    const antes = await contarFila();
    expect(await rotina.executar(em('2026-12-01T20:00:00Z'))).toMatchObject({ mensagens_enfileiradas: 0, ignoradas_dedup: 8 });
    expect(await contarFila()).toBe(antes);
  });

  test('simulação após o envio: tudo previsto como já enviado, sem escrita', async () => {
    const fila = await contarFila();
    const dedup = await contarDedup();
    expect(await rotina.executar({ ...DIA1, simular: true })).toMatchObject({ mensagens_previstas: 0, ignoradas_dedup: 8 });
    expect(await contarFila()).toBe(fila);
    expect(await contarDedup()).toBe(dedup);
  });

  test('concorrência: 10 execuções simultâneas → uma mensagem por (manutenção × e-mail)', async () => {
    const antes = await contarFila();
    // 02/12 → alvo 01/01/2027 (rotina 8), 2 e-mails do condomínio 1.
    const resultados = await Promise.all(Array.from({ length: 10 }, () => rotina.executar(em('2026-12-02T09:00:00Z'))));
    expect(resultados.reduce((s, r) => s + r.mensagens_enfileiradas, 0)).toBe(2);
    expect(resultados.reduce((s, r) => s + r.ignoradas_dedup, 0)).toBe(18);
    expect(resultados.every((r) => r.falhas === 0)).toBe(true);
    expect(await contarFila()).toBe(antes + 2);
  });

  test('falha ao enfileirar desfaz a deduplicação daquele envio (rollback) e não afeta os demais', async () => {
    await admin.query(`INSERT INTO ${S}.tb_manutencao_rotina (id_rotina_manutencao,id_condominio,id_tipo_rotina,nome_rotina,proxima_execucao) VALUES (13,1,1,'Rollback','2027-01-02')`);
    await admin.query(`ALTER TABLE ${S}.tb_mensagens_fila ADD CONSTRAINT ck_teste_falha CHECK (id_usuario_destino <> 11) NOT VALID`);
    const dedupAntes = await contarDedup();
    try {
      expect(await rotina.executar(em('2026-12-03T09:00:00Z'))).toMatchObject({ mensagens_enfileiradas: 1, falhas: 1 });
      expect(await contarDedup()).toBe(dedupAntes + 1);
    } finally {
      await admin.query(`ALTER TABLE ${S}.tb_mensagens_fila DROP CONSTRAINT ck_teste_falha`);
    }
    expect(await rotina.executar(em('2026-12-03T10:00:00Z'))).toMatchObject({ mensagens_enfileiradas: 1, ignoradas_dedup: 1, falhas: 0 });
  });

  test('volume e paginação: 120 manutenções com teto de 25 mensagens por chamada, sem pular nem repetir', async () => {
    await admin.query(`INSERT INTO ${S}.tb_manutencao_rotina (id_condominio,id_tipo_rotina,nome_rotina,proxima_execucao)
      SELECT 2, 1, 'Lote ' || g, DATE '2027-01-04' FROM generate_series(1,120) g`);
    process.env.CRON_MANUTENCAO_MAX_MENSAGENS = '25';
    const cursores = [];
    let total = 0;
    try {
      let cursor;
      for (let i = 0; i < 20; i += 1) {
        const r = await rotina.executar({ ...em('2026-12-05T09:00:00Z'), cursor });
        total += r.mensagens_enfileiradas;
        expect(r.mensagens_enfileiradas).toBeLessThanOrEqual(25);
        if (r.completo) break;
        cursores.push(r.proximo_cursor);
        cursor = r.proximo_cursor;
      }
    } finally {
      delete process.env.CRON_MANUTENCAO_MAX_MENSAGENS;
    }
    expect(total).toBe(120);
    expect(cursores).toHaveLength(4);
    const ids = cursores.map((c) => Number(c.split(':')[1]));
    expect([...ids].sort((a, b) => a - b)).toEqual(ids); // estritamente crescentes
    const lote = await q(`SELECT count(DISTINCT payload->>'rotina_nome') AS n, count(*) AS t FROM ${S}.tb_mensagens_fila WHERE payload->>'rotina_nome' LIKE 'Lote %'`);
    expect(lote).toEqual([{ n: '120', t: '120' }]);
  });

  test('retenção: apaga só registros antigos DESTA rotina', async () => {
    await admin.query(`INSERT INTO ${S}.tb_cron_envio (rotina,id_condominio,destinatario_digest,data_local,created_at) VALUES
      ('lembrete_manutencao',1,'antigo-manut','2026-09-01', now() - interval '40 days'),
      ('lembrete_aprovacao',1,'antigo-aprov','2026-09-01', now() - interval '40 days')`);
    await rotina.executar(em('2026-12-06T09:00:00Z'));
    expect(await q(`SELECT destinatario_digest FROM ${S}.tb_cron_envio WHERE destinatario_digest LIKE 'antigo-%'`)).toEqual([{ destinatario_digest: 'antigo-aprov' }]);
  });

  test('UTF-8 no limite: emojis nos campos máximos são gravados no jsonb e aceitos pelo validador', async () => {
    await admin.query(`INSERT INTO ${S}.tb_fin_fornecedor (id,id_condominio,nome) VALUES (20,2,$1)`, [`${'f'.repeat(149)}🔧`]);
    await admin.query(`INSERT INTO ${S}.tb_manutencao_rotina (id_rotina_manutencao,id_condominio,id_tipo_rotina,id_fornecedor,nome_rotina,local_rotina,proxima_execucao)
      VALUES (500,2,1,20,$1,$2,'2027-01-06')`, ['😀'.repeat(150), `${'l'.repeat(149)}📍`]);
    const r = await rotina.executar(em('2026-12-07T09:00:00Z'));
    expect(r).toMatchObject({ mensagens_enfileiradas: 1, falhas: 0 });
    const [m] = await q(`SELECT payload, assunto FROM ${S}.tb_mensagens_fila WHERE payload->>'rotina_nome' LIKE '😀%'`);
    expect(Array.from(m.payload.rotina_nome)).toHaveLength(150);
    expect(m.payload.fornecedor_nome.endsWith('🔧')).toBe(true);
    expect(m.payload.local.endsWith('📍')).toBe(true);
    expect(Array.from(m.assunto).length).toBeLessThanOrEqual(150);
    expect(resolverTemplateFila('cron_lembrete_manutencao', m.payload)).toMatchObject({ template: 'manutencao_lembrete' });
  });

  test('erro de infraestrutura (permissão) não é mascarado: a chamada falha', async () => {
    await admin.query(`REVOKE SELECT ON ${S}.tb_manutencao_tipo_rotina FROM ${ROLE}`);
    try {
      await expect(rotina.executar(DIA1)).rejects.toThrow(/permission denied/);
    } finally {
      await admin.query(`GRANT SELECT ON ${S}.tb_manutencao_tipo_rotina TO ${ROLE}`);
    }
  });
});
