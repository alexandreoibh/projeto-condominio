'use strict';

// Lembrete de reserva contra PostgreSQL REAL, isolado e descartável, com a
// aplicação conectada como app_emorador e privilégios mínimos: SQL real
// (status, timestamp sem fuso nas bordas do dia, isolamento entre
// condomínios), simulação, deduplicação sequencial e concorrente, rollback,
// paginação sem dividir reservas, retenção restrita à rotina, erro de
// infraestrutura e REVALIDAÇÃO no processamento real da fila. Só roda com
// TEST_PG_URL (superusuário de um cluster LOCAL). NUNCA aponte para produção.
//
//   TEST_PG_URL=postgres://postgres@127.0.0.1:55436/postgres npx jest --runInBand tests/pg/cronReserva.pg.test.js

const { Pool } = require('pg');
const { Sequelize } = require('sequelize');
const fakeDb = require('../helpers/fakeDb');
const migration = require('../../src/database/migrations/20261130000001-cron-envio-e-payload-fila');
const rotina = require('../../src/task/cron/lembreteReserva');
const emailService = require('../../src/service/emailDispatchService');

const URL_PG = process.env.TEST_PG_URL;
const descrever = URL_PG ? describe : describe.skip;
const ROLE = 'app_emorador';
const SENHA_ROLE = 'senha-local-de-teste';
const S = '"condominio-bh"';
const em = (iso) => ({ agora: new Date(iso) });
const DIA1 = em('2026-12-01T14:30:00Z'); // 11:30 de 01/12 em SP → alvo 04/12

const ESQUEMA = `
  CREATE SCHEMA ${S};
  CREATE TABLE ${S}."tb-condominios" (id INT PRIMARY KEY, nome TEXT, escrita_bloco TEXT, ativo BOOLEAN);
  CREATE TABLE ${S}."tb-usuarios" (id INT PRIMARY KEY, id_condominio INT, nome TEXT, sobrenome TEXT, cpf TEXT, telefone TEXT,
    chat_id_telegram TEXT, apartamento TEXT, bloco TEXT, email TEXT, tipo_perfil_id INT, status TEXT);
  CREATE TABLE ${S}.tb_status_tratamento (id INT PRIMARY KEY, descricao_status TEXT);
  CREATE TABLE ${S}.tb_espaco (id INT PRIMARY KEY, id_condominio INT, nome TEXT, ativo BOOLEAN DEFAULT true, taxa_reserva NUMERIC(10,2));
  CREATE TABLE ${S}.tb_espaco_agenda (id SERIAL PRIMARY KEY, id_condominio INT, id_espaco INT, id_usuario INT, id_usuario_cadastro INT,
    status INT, data_agendamento TIMESTAMP, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), observacoes TEXT,
    periodo_manha BOOLEAN, periodo_tarde BOOLEAN, periodo_noite BOOLEAN, modo_sala TEXT, taxa_reserva NUMERIC(10,2));
  CREATE TABLE ${S}.tb_mensagens_fila (
    id SERIAL PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    id_condominio INTEGER NOT NULL, id_usuario_criacao INTEGER, id_usuario_destino INTEGER,
    tipo VARCHAR(20) NOT NULL CHECK (tipo IN ('whatsapp','telegram','email')),
    mensagem_bruta VARCHAR(2000) NOT NULL, mensagem_tratada_ia TEXT, modulo VARCHAR(100), data_cron_execucao TIMESTAMPTZ,
    status INTEGER NOT NULL DEFAULT 1, falha VARCHAR(800), assunto VARCHAR(150) NULL);
  GRANT USAGE ON SCHEMA ${S} TO ${ROLE};
  GRANT SELECT ON ${S}."tb-condominios", ${S}."tb-usuarios", ${S}.tb_espaco, ${S}.tb_espaco_agenda TO ${ROLE};
  -- UPDATE na fila: exigido pelo PROCESSADOR (status), já existente em produção.
  GRANT SELECT, INSERT, UPDATE ON ${S}.tb_mensagens_fila TO ${ROLE};
  GRANT USAGE ON SEQUENCE ${S}.tb_mensagens_fila_id_seq TO ${ROLE};
`;

const DADOS = `
  INSERT INTO ${S}."tb-condominios" VALUES (1,'Ed. Alfa','Torre',true),(2,'Ed. Beta','Bloco',true),(3,'Ed. Inativo','Bloco',false);
  INSERT INTO ${S}."tb-usuarios" (id,id_condominio,nome,sobrenome,cpf,telefone,apartamento,bloco,email,tipo_perfil_id,status) VALUES
    (10,1,'Maria','Souza','111','3199','101','A','  Maria@Alfa.invalid ',1,'ativo'),
    (11,1,'Sind','Alfa','112','3198',NULL,NULL,'sind@alfa.invalid',3,'ativo'),
    (12,1,'Sub','Alfa','113','3197',NULL,NULL,'sub@alfa.invalid',4,'Ativo'),
    (13,1,'Inativo','Alfa','114','3196',NULL,NULL,'inativo@alfa.invalid',3,'inativo'),
    (14,1,'SemEmail','Alfa','115','3195','102','A','',1,'ativo'),
    (15,1,'Invalido','Alfa','116','3194','103','A','nao-e-email',1,'ativo'),
    (20,2,'Joao','Beta','211','3299','201','B','joao@beta.invalid',1,'ativo'),
    (21,2,'Sind','Beta','212','3298',NULL,NULL,'sind@beta.invalid',3,'ativo'),
    (30,3,'Ana','Inativo','311','3399','301','C','ana@inativo.invalid',1,'ativo');
  INSERT INTO ${S}.tb_status_tratamento VALUES (1,'Em andamento'),(2,'Em Reserva'),(3,'Reservado'),(4,'Reprovado'),(5,'Cancelado');
  INSERT INTO ${S}.tb_espaco (id,id_condominio,nome) VALUES (1,1,'Salão de Festas'),(2,2,'Piscina'),(3,3,'Quadra');
  INSERT INTO ${S}.tb_espaco_agenda (id,id_condominio,id_espaco,id_usuario,status,data_agendamento,periodo_manha,periodo_tarde,periodo_noite,modo_sala,observacoes) VALUES
    (1,1,1,10,3,'2026-12-04 00:00:00',true,false,false,NULL,'Convidados: tel 31 99999-0000'),
    (2,1,1,10,1,'2026-12-04 23:59:59',false,true,false,NULL,NULL),
    (3,1,1,10,2,'2026-12-04 12:00:00',true,true,true,NULL,NULL),
    (4,1,1,10,4,'2026-12-04 10:00:00',true,false,false,NULL,NULL),
    (5,1,1,10,5,'2026-12-04 10:00:00',true,false,false,NULL,NULL),
    (6,1,1,10,9,'2026-12-04 10:00:00',true,false,false,NULL,NULL),
    (7,1,1,10,3,'2026-12-03 23:59:59',true,false,false,NULL,NULL),
    (8,1,1,10,3,'2026-12-05 00:00:00',false,false,true,'dia_inteiro',NULL),
    (9,1,2,10,3,'2026-12-04 10:00:00',true,false,false,NULL,NULL),
    (10,1,1,20,3,'2026-12-04 10:00:00',true,false,false,NULL,NULL),
    (11,3,3,30,3,'2026-12-04 10:00:00',true,false,false,NULL,NULL),
    (12,1,1,14,3,'2026-12-04 10:00:00',true,false,false,NULL,NULL),
    (13,2,2,20,3,'2026-12-04 18:00:00',false,false,true,NULL,NULL),
    (14,1,1,15,3,'2026-12-04 10:00:00',true,false,false,NULL,NULL);
  SELECT setval(pg_get_serial_sequence('${S}.tb_espaco_agenda','id'), 1000);
`;

function criarRes() {
  return { statusCode: null, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

descrever('lembrete de reserva em PostgreSQL real', () => {
  let admin;
  let app;
  let controller;
  let silencio;
  const q = async (sql) => (await admin.query(sql)).rows;
  const fila = () => q(`SELECT id, id_condominio, id_usuario_destino, assunto, payload, status, falha FROM ${S}.tb_mensagens_fila WHERE modulo = 'cron_lembrete_reserva' ORDER BY id`);
  const contarFila = async () => Number((await q(`SELECT count(*) FROM ${S}.tb_mensagens_fila WHERE modulo = 'cron_lembrete_reserva'`))[0].count);
  const contarDedup = async () => Number((await q(`SELECT count(*) FROM ${S}.tb_cron_envio WHERE rotina = 'lembrete_reserva'`))[0].count);
  const { relogio } = rotina._internos;
  const agoraOriginal = relogio.agora;
  const processarTudo = async () => {
    for (let i = 0; i < 10; i += 1) {
      const res = criarRes();
      await controller.processarFilaMensagens({}, res);
      if (res.body.processadas === 0) break;
    }
  };

  beforeAll(async () => {
    if (/neon\.tech|amazonaws|vercel|prod/i.test(URL_PG)) throw new Error('TEST_PG_URL parece remoto/produção. Abortado.');
    admin = new Pool({ connectionString: URL_PG, max: 3 });
    await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
    await admin.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN EXECUTE 'DROP OWNED BY ${ROLE}'; DROP ROLE ${ROLE}; END IF; END $$`);
    await admin.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${SENHA_ROLE}'`);
    await admin.query(ESQUEMA);
    await admin.query(DADOS);
    await admin.query(migration._montarSql(ROLE));
    const u = new URL(URL_PG);
    u.username = ROLE;
    u.password = SENHA_ROLE;
    app = new Sequelize(u.toString(), { dialect: 'postgres', logging: false, pool: { max: 12 } });
    fakeDb._fake.delegarPara(app);
    const CondominioController = require('../../src/controllers/condominioController');
    controller = new CondominioController();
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

  test('privilégios mínimos: só leitura nas fontes da reserva', async () => {
    const r = await q(`SELECT has_table_privilege('${ROLE}', '${S}.tb_espaco_agenda', 'UPDATE') AS a,
      has_table_privilege('${ROLE}', '${S}.tb_espaco', 'UPDATE') AS b, has_table_privilege('${ROLE}', '${S}."tb-usuarios"', 'UPDATE') AS c,
      has_table_privilege('${ROLE}', '${S}.tb_cron_envio', 'DELETE') AS d`);
    expect(r).toEqual([{ a: false, b: false, c: false, d: true }]);
  });

  test('simulação: SQL real (status, bordas do dia, isolamento) sem gravar nada', async () => {
    const r = await rotina.executar({ ...DIA1, simular: true });
    // Elegíveis: 1, 2, 3 (cond. 1) e 13 (cond. 2); 12 e 14 sem e-mail válido do morador.
    expect(r).toMatchObject({ data_local: '2026-12-01', data_reserva_alvo: '2026-12-04', reservas_avaliadas: 6, reservas_sem_morador_email: 2, mensagens_previstas: 11, completo: true });
    expect(await contarFila()).toBe(0);
    expect(await contarDedup()).toBe(0);
  });

  test('execução real: morador + síndicos, situação, período e sem dados sensíveis', async () => {
    const r = await rotina.executar(DIA1);
    expect(r).toMatchObject({ reservas_avaliadas: 6, mensagens_enfileiradas: 11, falhas: 0 });
    const f = await fila();
    expect(f.map((m) => [m.payload.codigo_reserva, m.id_usuario_destino, m.payload.papel, m.payload.situacao, m.payload.periodo])).toEqual([
      [1, 10, 'morador', 'confirmada', 'Manhã'], [1, 11, 'sindico', 'confirmada', 'Manhã'], [1, 12, 'sindico', 'confirmada', 'Manhã'],
      [2, 10, 'morador', 'aguardando_aprovacao', 'Tarde'], [2, 11, 'sindico', 'aguardando_aprovacao', 'Tarde'], [2, 12, 'sindico', 'aguardando_aprovacao', 'Tarde'],
      [3, 10, 'morador', 'aguardando_aprovacao', 'Dia inteiro'], [3, 11, 'sindico', 'aguardando_aprovacao', 'Dia inteiro'], [3, 12, 'sindico', 'aguardando_aprovacao', 'Dia inteiro'],
      [13, 20, 'morador', 'confirmada', 'Noite'], [13, 21, 'sindico', 'confirmada', 'Noite']
    ]);
    expect(f[0].payload).toMatchObject({ data_reserva: '04/12/2026', unidade: 'Torre A Apto 101', morador_nome: 'Maria Souza', espaco_nome: 'Salão de Festas', condominio_nome: 'Ed. Alfa' });
    expect(f[0].assunto).toBe('Lembrete de reserva 04/12/2026: sua data se aproxima - Salão de Festas');
    expect(f[0].payload._controle).toEqual({ versao: 1, id_espaco: 1, id_usuario: 10 });
    expect(f[10].payload._controle).toEqual({ versao: 1, id_espaco: 2, id_usuario: 20 });
    expect(JSON.stringify(f)).not.toMatch(/99999|@|111|3199|Convidados/);
    expect(await contarDedup()).toBe(11);
  });

  test('reexecução no mesmo dia: nada novo', async () => {
    expect(await rotina.executar(em('2026-12-01T20:00:00Z'))).toMatchObject({ mensagens_enfileiradas: 0, ignoradas_dedup: 11 });
  });

  test('concorrência: 10 execuções simultâneas → uma mensagem por destinatário', async () => {
    const antes = await contarFila();
    const rs = await Promise.all(Array.from({ length: 10 }, () => rotina.executar(em('2026-12-02T14:30:00Z')))); // alvo 05/12: reserva 8
    expect(rs.reduce((s, r) => s + r.mensagens_enfileiradas, 0)).toBe(3);
    expect(rs.reduce((s, r) => s + r.ignoradas_dedup, 0)).toBe(27);
    expect(await contarFila()).toBe(antes + 3);
    expect((await fila()).filter((m) => m.payload.codigo_reserva === 8).every((m) => m.payload.periodo === 'Dia inteiro')).toBe(true);
  });

  test('falha ao enfileirar desfaz a deduplicação daquele envio (rollback); a reexecução recupera', async () => {
    await admin.query(`INSERT INTO ${S}.tb_espaco_agenda (id,id_condominio,id_espaco,id_usuario,status,data_agendamento,periodo_manha) VALUES (20,1,1,10,3,'2026-12-06 09:00:00',true)`);
    await admin.query(`ALTER TABLE ${S}.tb_mensagens_fila ADD CONSTRAINT ck_teste_falha CHECK (id_usuario_destino <> 11) NOT VALID`);
    const dedup = await contarDedup();
    try {
      expect(await rotina.executar(em('2026-12-03T14:30:00Z'))).toMatchObject({ mensagens_enfileiradas: 2, falhas: 1 });
      expect(await contarDedup()).toBe(dedup + 2);
    } finally {
      await admin.query(`ALTER TABLE ${S}.tb_mensagens_fila DROP CONSTRAINT ck_teste_falha`);
    }
    expect(await rotina.executar(em('2026-12-03T15:00:00Z'))).toMatchObject({ mensagens_enfileiradas: 1, ignoradas_dedup: 2, falhas: 0 });
  });

  test('paginação: 60 reservas com teto de 9 mensagens, sem dividir reservas, sem pular nem repetir', async () => {
    await admin.query(`INSERT INTO ${S}.tb_espaco_agenda (id_condominio,id_espaco,id_usuario,status,data_agendamento,periodo_tarde)
      SELECT 2, 2, 20, 3, TIMESTAMP '2026-12-07 08:00:00' + (g || ' minutes')::interval, true FROM generate_series(1,60) g`);
    process.env.CRON_RESERVA_MAX_MENSAGENS = '9';
    let total = 0;
    const cursores = [];
    try {
      let cursor;
      for (let i = 0; i < 40; i += 1) {
        const r = await rotina.executar({ ...em('2026-12-04T14:30:00Z'), cursor });
        expect(r.mensagens_enfileiradas % 2).toBe(0); // morador + síndico por reserva, nunca parcial
        total += r.mensagens_enfileiradas;
        if (r.completo) break;
        cursores.push(r.proximo_cursor);
        cursor = r.proximo_cursor;
      }
    } finally {
      delete process.env.CRON_RESERVA_MAX_MENSAGENS;
    }
    expect(total).toBe(120);
    const ids = cursores.map((c) => Number(c.split(':')[1]));
    expect([...ids].sort((a, b) => a - b)).toEqual(ids);
    expect(await q(`SELECT count(*) AS t, count(DISTINCT (payload->>'codigo_reserva', id_usuario_destino)) AS u FROM ${S}.tb_mensagens_fila
      WHERE payload->>'data_reserva' = '07/12/2026'`)).toEqual([{ t: '120', u: '120' }]);
  });

  test('revalidação REAL no processamento da fila: cancelada, reagendada, rebaixado e e-mail alterado', async () => {
    // Estado após o enfileiramento do dia 1:
    await admin.query(`UPDATE ${S}.tb_espaco_agenda SET status = 5 WHERE id = 2`);                               // cancelada
    await admin.query(`UPDATE ${S}.tb_espaco_agenda SET data_agendamento = '2026-12-05 12:00:00' WHERE id = 3`); // reagendada
    await admin.query(`UPDATE ${S}."tb-usuarios" SET tipo_perfil_id = 1 WHERE id = 12`);                         // subsíndico rebaixado
    await admin.query(`UPDATE ${S}."tb-usuarios" SET email = ' Nova.Maria@Alfa.invalid ' WHERE id = 10`);       // e-mail alterado
    emailService.enviarEmailFila.mockClear();
    relogio.agora = () => new Date('2026-12-01T15:00:00Z'); // reservas de 04/12 ainda futuras
    try {
      await processarTudo();
    } finally {
      relogio.agora = agoraOriginal;
    }
    const dia1 = (await fila()).filter((m) => [1, 2, 3, 13].includes(m.payload.codigo_reserva) && m.payload.data_reserva === '04/12/2026');
    expect(dia1.map((m) => [m.payload.codigo_reserva, m.id_usuario_destino, m.status, m.falha])).toEqual([
      [1, 10, 2, null], [1, 11, 2, null], [1, 12, 3, 'DESTINATARIO_NAO_AUTORIZADO'],
      [2, 10, 3, 'RESERVA_NAO_ELEGIVEL'], [2, 11, 3, 'RESERVA_NAO_ELEGIVEL'], [2, 12, 3, 'RESERVA_NAO_ELEGIVEL'],
      // 12 também foi rebaixado: a autorização é verificada antes dos detalhes.
      [3, 10, 3, 'RESERVA_ALTERADA'], [3, 11, 3, 'RESERVA_ALTERADA'], [3, 12, 3, 'DESTINATARIO_NAO_AUTORIZADO'],
      [13, 20, 2, null], [13, 21, 2, null]
    ]);
    const enviados = emailService.enviarEmailFila.mock.calls.map((c) => c[0]).filter((e) => e.dados.codigo_reserva === 1);
    expect(enviados.map((e) => [e.template, e.emails])).toEqual([['reserva_lembrete_cron', ['nova.maria@alfa.invalid']], ['reserva_lembrete_cron', ['sind@alfa.invalid']]]);
  });

  test('troca de espaço ou morador com nomes e unidade IDÊNTICOS → RESERVA_ALTERADA (ids internos), sem envio', async () => {
    await admin.query(`INSERT INTO ${S}.tb_espaco (id,id_condominio,nome) VALUES (4,1,'Salão de Festas')`);
    await admin.query(`INSERT INTO ${S}."tb-usuarios" (id,id_condominio,nome,sobrenome,apartamento,bloco,email,tipo_perfil_id,status)
      VALUES (16,1,'Maria','Souza','101','A','maria.outra@alfa.invalid',1,'ativo')`);
    await admin.query(`INSERT INTO ${S}.tb_espaco_agenda (id,id_condominio,id_espaco,id_usuario,status,data_agendamento,periodo_manha) VALUES
      (50,1,1,10,3,'2026-12-11 10:00:00',true),(51,1,1,10,3,'2026-12-11 15:00:00',true)`);
    expect(await rotina.executar(em('2026-12-08T14:30:00Z'))).toMatchObject({ data_reserva_alvo: '2026-12-11', mensagens_enfileiradas: 4 });
    await admin.query(`UPDATE ${S}.tb_espaco_agenda SET id_espaco = 4 WHERE id = 50`);   // mesmo nome de espaço
    await admin.query(`UPDATE ${S}.tb_espaco_agenda SET id_usuario = 16 WHERE id = 51`); // mesmo nome e unidade
    emailService.enviarEmailFila.mockClear();
    relogio.agora = () => new Date('2026-12-08T15:00:00Z');
    try {
      await processarTudo();
    } finally {
      relogio.agora = agoraOriginal;
    }
    const linhas = (await fila()).filter((m) => [50, 51].includes(m.payload.codigo_reserva));
    expect(linhas.map((m) => [m.payload.codigo_reserva, m.payload.papel, m.status, m.falha])).toEqual([
      [50, 'morador', 3, 'RESERVA_ALTERADA'], [50, 'sindico', 3, 'RESERVA_ALTERADA'],
      [51, 'morador', 3, 'RESERVA_ALTERADA'], [51, 'sindico', 3, 'RESERVA_ALTERADA']
    ]);
    expect(emailService.enviarEmailFila).not.toHaveBeenCalled();
  });

  test('lembrete expirado: processado no dia da reserva (SP) → RESERVA_LEMBRETE_EXPIRADO, sem envio', async () => {
    await admin.query(`INSERT INTO ${S}.tb_espaco_agenda (id,id_condominio,id_espaco,id_usuario,status,data_agendamento,periodo_manha) VALUES (40,2,2,20,3,'2026-12-09 10:00:00',true)`);
    expect(await rotina.executar(em('2026-12-06T14:30:00Z'))).toMatchObject({ data_reserva_alvo: '2026-12-09', mensagens_enfileiradas: 2 });
    emailService.enviarEmailFila.mockClear();
    relogio.agora = () => new Date('2026-12-09T03:00:00Z'); // 00:00 de 09/12 em SP
    try {
      await processarTudo();
    } finally {
      relogio.agora = agoraOriginal;
    }
    const linhas = (await fila()).filter((m) => m.payload.codigo_reserva === 40);
    expect(linhas.map((m) => [m.status, m.falha])).toEqual([[3, 'RESERVA_LEMBRETE_EXPIRADO'], [3, 'RESERVA_LEMBRETE_EXPIRADO']]);
    expect(emailService.enviarEmailFila).not.toHaveBeenCalled();
  });

  test('retenção: apaga só registros antigos DESTA rotina', async () => {
    await admin.query(`INSERT INTO ${S}.tb_cron_envio (rotina,id_condominio,destinatario_digest,data_local,created_at) VALUES
      ('lembrete_reserva',1,'antigo-res','2026-09-01', now() - interval '40 days'),
      ('lembrete_manutencao',1,'antigo-manut','2026-09-01', now() - interval '40 days')`);
    await rotina.executar(em('2026-12-10T14:30:00Z'));
    expect(await q(`SELECT destinatario_digest FROM ${S}.tb_cron_envio WHERE destinatario_digest LIKE 'antigo-%'`)).toEqual([{ destinatario_digest: 'antigo-manut' }]);
  });

  test('erro de infraestrutura (permissão) não é mascarado', async () => {
    await admin.query(`REVOKE SELECT ON ${S}.tb_espaco FROM ${ROLE}`);
    try {
      await expect(rotina.executar(DIA1)).rejects.toThrow(/permission denied/);
    } finally {
      await admin.query(`GRANT SELECT ON ${S}.tb_espaco TO ${ROLE}`);
    }
  });
});
