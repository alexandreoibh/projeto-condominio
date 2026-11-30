'use strict';

// Lembrete de aprovação pendente contra um PostgreSQL REAL, isolado e
// descartável: SQL da seleção (status normalizado, perfis, fuso), migration
// (GRANT mínimo, coluna payload), deduplicação sequencial/concorrente e
// rollback da deduplicação quando a fila falha. Só roda com TEST_PG_URL
// (superusuário de um cluster LOCAL). NUNCA aponte para produção.
//
//   TEST_PG_URL=postgres://postgres@127.0.0.1:55432/postgres npx jest --runInBand tests/pg/cronEnvio.pg.test.js
//
// A aplicação conecta como app_emorador (como em produção), via Sequelize
// real (fakeDb delega para ele).

const { Pool } = require('pg');
const { Sequelize } = require('sequelize');
const fakeDb = require('../helpers/fakeDb');
const migration = require('../../src/database/migrations/20261130000001-cron-envio-e-payload-fila');
const rotina = require('../../src/task/cron/lembreteAprovacaoPendente');
const { resolverTemplateFila } = require('../../src/helpers/templatesFila');

const URL_PG = process.env.TEST_PG_URL;
const descrever = URL_PG ? describe : describe.skip;
const ROLE = 'app_emorador';
const SENHA_ROLE = 'senha-local-de-teste';
const S = '"condominio-bh"';

const ESQUEMA = `
  CREATE SCHEMA ${S};
  CREATE TABLE ${S}."tb-condominios" (id INT PRIMARY KEY, nome TEXT, escrita_bloco TEXT, ativo BOOLEAN);
  CREATE TABLE ${S}."tb-usuarios" (id INT PRIMARY KEY, id_condominio INT, nome TEXT, sobrenome TEXT,
    apartamento TEXT, bloco TEXT, email TEXT, tipo_perfil_id INT, status TEXT);
  CREATE TABLE ${S}.tb_status_tratamento (id INT PRIMARY KEY, descricao_status TEXT);
  CREATE TABLE ${S}.tb_espaco (id INT PRIMARY KEY, nome TEXT, taxa_reserva NUMERIC(10,2), custo_limpeza NUMERIC(10,2));
  CREATE TABLE ${S}.tb_espaco_agenda (id SERIAL PRIMARY KEY, id_condominio INT, id_espaco INT, id_usuario INT, status INT,
    data_agendamento TIMESTAMP, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), taxa_reserva NUMERIC(10,2), custo_limpeza NUMERIC(10,2));
  CREATE TABLE ${S}.tb_mensagens_fila (
    id SERIAL PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    id_condominio INTEGER NOT NULL, id_usuario_criacao INTEGER, id_usuario_destino INTEGER,
    tipo VARCHAR(20) NOT NULL CONSTRAINT tb_mensagens_fila_tipo_check CHECK (tipo IN ('whatsapp','telegram','email')),
    mensagem_bruta VARCHAR(2000) NOT NULL, mensagem_tratada_ia TEXT, modulo VARCHAR(100), data_cron_execucao TIMESTAMPTZ,
    status INTEGER NOT NULL DEFAULT 1, falha VARCHAR(800), assunto VARCHAR(150) NULL);
  GRANT USAGE ON SCHEMA ${S} TO ${ROLE};
  GRANT SELECT ON ${S}."tb-condominios", ${S}."tb-usuarios", ${S}.tb_status_tratamento, ${S}.tb_espaco, ${S}.tb_espaco_agenda TO ${ROLE};
  GRANT SELECT, INSERT, UPDATE ON ${S}.tb_mensagens_fila TO ${ROLE};
  GRANT USAGE ON SEQUENCE ${S}.tb_mensagens_fila_id_seq TO ${ROLE};
`;

const DADOS = `
  -- Valores reais do Neon (30/11/2026). Tipos de coluna também espelham o Neon:
  -- created_at timestamptz NOT NULL, data_agendamento timestamp SEM fuso.
  INSERT INTO ${S}.tb_status_tratamento VALUES
    (1,'Em andamento'),(2,'Em Reserva'),(3,'Reservado'),(4,'Reprovado'),(5,'Cancelado');
  INSERT INTO ${S}."tb-condominios" VALUES (1,'Ed. Alfa','Torre',true),(2,'Ed. Beta','Bloco',true),(3,'Ed. Inativo','Bloco',false);
  INSERT INTO ${S}."tb-usuarios" VALUES
    (10,1,'Sind','Alfa',null,null,' Sindico@Alfa.com ',3,'ativo'),
    (11,1,'Sub','Alfa',null,null,'sub@alfa.com',4,'Ativo'),
    (12,1,'Dup','Alfa',null,null,'sindico@alfa.com',4,'ativo'),
    (13,1,'Inativo','Alfa',null,null,'inativo@alfa.com',3,'inativo'),
    (14,1,'Morador','Alfa','101','A','maria@alfa.com',1,'ativo'),
    (20,2,'Sind','Beta',null,null,'sindico@beta.com',3,'ativo'),
    (30,3,'Sind','Inativo',null,null,'sindico@inativo.com',3,'ativo');
  INSERT INTO ${S}.tb_espaco VALUES (1,'Salão de Festas',150,50),(2,'Churrasqueira',0,null),(3,'Sala Beta',80,20);
  -- Condomínio 1: status 1 e 2 entram (inclusive evento passado); 3, 4 e 5 não.
  -- Bordas de data: evento às 23:30 e 00:15 (sem fuso) mantêm a data civil;
  -- solicitação às 01:30Z vira o dia anterior em São Paulo.
  INSERT INTO ${S}.tb_espaco_agenda (id_condominio,id_espaco,id_usuario,status,data_agendamento,created_at,taxa_reserva,custo_limpeza) VALUES
    (1,1,14,1,'2026-12-05 23:30:00','2026-11-28T01:30:00Z',null,null),
    (1,2,14,2,'2026-10-01 00:00:00','2026-09-20T12:00:00Z',null,null),
    (1,1,14,2,'2026-12-10 00:15:00','2026-11-29T15:00:00Z',200,null),
    (1,1,14,3,'2026-12-06 00:00:00','2026-11-28T10:00:00Z',null,null),
    (1,1,14,4,'2026-12-07 00:00:00','2026-11-28T10:00:00Z',null,null),
    (1,1,14,5,'2026-12-08 00:00:00','2026-11-28T10:00:00Z',null,null),
    (2,3,20,2,'2026-12-20 00:00:00','2026-11-30T10:00:00Z',null,null),
    (3,3,30,2,'2026-12-20 00:00:00','2026-11-30T10:00:00Z',null,null);
  -- Mensagem antiga (sem payload).
  INSERT INTO ${S}.tb_mensagens_fila (id_condominio,id_usuario_destino,tipo,mensagem_bruta,status) VALUES (1,10,'email','antiga',2);
`;

descrever('lembrete de aprovação pendente em PostgreSQL real', () => {
  let admin;
  let app;

  const dia = (iso) => ({ agora: new Date(iso) });
  const filaDoModulo = async () => (await admin.query(
    `SELECT f.id_condominio, f.id_usuario_destino, f.payload, f.assunto, f.modulo FROM ${S}.tb_mensagens_fila f
      WHERE f.modulo = 'cron_aprovacao_pendente' ORDER BY f.id`
  )).rows;
  const contarFila = async () => Number((await admin.query(`SELECT count(*) FROM ${S}.tb_mensagens_fila WHERE modulo = 'cron_aprovacao_pendente'`)).rows[0].count);
  const contarDedup = async () => Number((await admin.query(`SELECT count(*) FROM ${S}.tb_cron_envio`)).rows[0].count);

  beforeAll(async () => {
    if (/neon\.tech|amazonaws|vercel|prod/i.test(URL_PG)) throw new Error('TEST_PG_URL parece remoto/produção. Abortado.');
    admin = new Pool({ connectionString: URL_PG, max: 2 });
    await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
    await admin.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN EXECUTE 'DROP OWNED BY ${ROLE}'; DROP ROLE ${ROLE}; END IF; END $$`);
    await admin.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${SENHA_ROLE}'`);
    await admin.query(ESQUEMA);
    await admin.query(DADOS);
    // Migration exatamente como o .sql (role de teste = app_emorador), rodada pelo dono.
    await admin.query(migration._montarSql(ROLE));

    const u = new URL(URL_PG);
    u.username = ROLE;
    u.password = SENHA_ROLE;
    app = new Sequelize(u.toString(), { dialect: 'postgres', logging: false, pool: { max: 10 } });
    fakeDb._fake.delegarPara(app);
  });

  afterAll(async () => {
    fakeDb._fake.delegarPara(null);
    if (app) await app.close();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
      await admin.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN EXECUTE 'DROP OWNED BY ${ROLE}'; DROP ROLE ${ROLE}; END IF; END $$`);
      await admin.end();
    }
  });

  test('migration: GRANT mínimo em tb_cron_envio, payload JSONB nulo e mensagens antigas intactas', async () => {
    const privs = await admin.query(
      `SELECT p, has_table_privilege('${ROLE}', '${S}.tb_cron_envio', p) AS tem FROM unnest(ARRAY['SELECT','INSERT','DELETE','UPDATE','TRUNCATE']) p`
    );
    expect(Object.fromEntries(privs.rows.map((r) => [r.p, r.tem]))).toEqual({ SELECT: true, INSERT: true, DELETE: true, UPDATE: false, TRUNCATE: false });
    const publico = await admin.query(`SELECT count(*) FROM information_schema.role_table_grants WHERE table_name = 'tb_cron_envio' AND grantee = 'PUBLIC'`);
    expect(publico.rows[0].count).toBe('0');
    const coluna = await admin.query(`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'tb_mensagens_fila' AND column_name = 'payload'`);
    expect(coluna.rows[0]).toEqual({ data_type: 'jsonb', is_nullable: 'YES' });
    const antiga = await admin.query(`SELECT mensagem_bruta, payload, status FROM ${S}.tb_mensagens_fila WHERE mensagem_bruta = 'antiga'`);
    expect(antiga.rows).toEqual([{ mensagem_bruta: 'antiga', payload: null, status: 2 }]);
    // Reaplicar a migration é idempotente.
    await admin.query(migration._montarSql(ROLE));
  });

  test('seleção real: status 1 e 2, eventos passados, perfis 3/4 ativos, fuso e isolamento', async () => {
    const resumo = await rotina.executar(dia('2026-11-30T22:00:00Z'));
    expect(resumo).toMatchObject({
      completo: true, condominios_avaliados: 2, condominios_com_pendencia: 2, mensagens_enfileiradas: 3, ignoradas_dedup: 0, falhas: 0
    });
    const fila = await filaDoModulo();
    expect(fila.map((m) => [m.id_condominio, m.id_usuario_destino])).toEqual([[1, 10], [1, 11], [2, 20]]);

    const alfa = fila[0].payload;
    expect(alfa.total_pendentes).toBe(3); // só status 1 e 2
    // Data civil do evento preservada (23:30 e 00:15 sem fuso não mudam de dia).
    expect(alfa.pedidos.map((p) => p.data_evento)).toEqual(['01/10/2026', '05/12/2026', '10/12/2026']);
    expect(alfa.pedidos[1]).toEqual({
      unidade_rotulo: 'Torre', bloco: 'A', apartamento: '101', morador_nome: 'Morador Alfa', espaco_nome: 'Salão de Festas',
      taxa_reserva: 'R$ 150,00', custo_limpeza: 'R$ 50,00',
      data_solicitacao: '27/11/2026', // 01:30Z = 22:30 do dia anterior em São Paulo
      data_evento: '05/12/2026'
    });
    expect(alfa.pedidos[0]).toMatchObject({ espaco_nome: 'Churrasqueira', taxa_reserva: null, custo_limpeza: null });
    expect(alfa.pedidos[2]).toMatchObject({ taxa_reserva: 'R$ 200,00' }); // valor da reserva tem precedência
    expect(fila[2].payload.pedidos.map((p) => p.espaco_nome)).toEqual(['Sala Beta']);
    expect(fila[0].assunto).toBe('⏳ 3 pedido(s) de reserva aguardando aprovação - Ed. Alfa');
    // O que a fila lê do banco é aceito pelo validador do processador.
    expect(resolverTemplateFila(fila[0].modulo, fila[0].payload)).toMatchObject({ template: 'aprovacao_pendente' });
    // tb_cron_envio sem e-mail em claro.
    const dedup = await admin.query(`SELECT destinatario_digest, data_local::text FROM ${S}.tb_cron_envio`);
    expect(dedup.rows.every((r) => !r.destinatario_digest.includes('@') && r.data_local === '2026-11-30')).toBe(true);
  });

  test('datas não dependem do fuso da sessão (GMT como no Neon x America/Sao_Paulo)', async () => {
    const sessao = async (fuso) => {
      const u = new URL(URL_PG);
      u.username = ROLE;
      u.password = SENHA_ROLE;
      const s = new Sequelize(u.toString(), { dialect: 'postgres', logging: false, timezone: fuso });
      const [linha] = await s.query('SELECT current_setting(\'TimeZone\') AS tz', { type: 'SELECT' });
      fakeDb._fake.delegarPara(s);
      try {
        const antes = await contarFila();
        await rotina.executar(dia(fuso === '+00:00' ? '2026-12-06T22:00:00Z' : '2026-12-07T22:00:00Z'));
        const nova = (await filaDoModulo()).slice(antes);
        return { tz: linha.tz, pedidos: nova.find((m) => m.id_condominio === 1).payload.pedidos };
      } finally {
        fakeDb._fake.delegarPara(app);
        await s.close();
      }
    };
    const gmt = await sessao('+00:00');
    const sp = await sessao('America/Sao_Paulo');
    expect(gmt.tz).not.toBe(sp.tz);
    const datas = (r) => r.pedidos.map((p) => [p.data_solicitacao, p.data_evento]);
    expect(datas(gmt)).toEqual([['20/09/2026', '01/10/2026'], ['27/11/2026', '05/12/2026'], ['29/11/2026', '10/12/2026']]);
    expect(datas(sp)).toEqual(datas(gmt));
  });

  test('deduplicação sequencial: mesma data local não reenvia, mesmo com nova pendência', async () => {
    const antes = await contarFila();
    await admin.query(`INSERT INTO ${S}.tb_espaco_agenda (id_condominio,id_espaco,id_usuario,status,data_agendamento) VALUES (1,1,14,1,'2026-12-24T00:00:00Z')`);
    const resumo = await rotina.executar(dia('2026-11-30T23:59:00Z')); // ainda 30/11 em SP
    expect(resumo).toMatchObject({ mensagens_enfileiradas: 0, ignoradas_dedup: 3 });
    expect(await contarFila()).toBe(antes);
  });

  test('deduplicação concorrente: 10 execuções simultâneas → uma mensagem por destinatário', async () => {
    const antes = await contarFila();
    const resultados = await Promise.all(Array.from({ length: 10 }, () => rotina.executar(dia('2026-12-01T22:00:00Z'))));
    const enfileiradas = resultados.reduce((s, r) => s + r.mensagens_enfileiradas, 0);
    expect(enfileiradas).toBe(3);
    expect(resultados.reduce((s, r) => s + r.ignoradas_dedup, 0)).toBe(27);
    expect(await contarFila()).toBe(antes + 3);
  });

  test('falha ao enfileirar desfaz a deduplicação do destinatário (rollback) e não afeta os demais', async () => {
    await admin.query(`ALTER TABLE ${S}.tb_mensagens_fila ADD CONSTRAINT ck_teste_falha CHECK (id_usuario_destino <> 11) NOT VALID`);
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const dedupAntes = await contarDedup();
      const resumo = await rotina.executar(dia('2026-12-02T22:00:00Z'));
      expect(resumo).toMatchObject({ mensagens_enfileiradas: 2, falhas: 1 });
      expect(await contarDedup()).toBe(dedupAntes + 2); // o do 11 foi desfeito junto
    } finally {
      erro.mockRestore();
      await admin.query(`ALTER TABLE ${S}.tb_mensagens_fila DROP CONSTRAINT ck_teste_falha`);
    }
    // Com a fila de volta, a próxima execução do mesmo dia envia só ao 11.
    const resumo = await rotina.executar(dia('2026-12-02T23:00:00Z'));
    expect(resumo).toMatchObject({ mensagens_enfileiradas: 1, ignoradas_dedup: 2, falhas: 0 });
  });

  test('simulação: nenhuma escrita (fila e deduplicação inalteradas)', async () => {
    const fila = await contarFila();
    const dedup = await contarDedup();
    const resumo = await rotina.executar({ ...dia('2026-12-03T22:00:00Z'), simular: true });
    expect(resumo).toMatchObject({ simulacao: true, mensagens_previstas: 3, mensagens_enfileiradas: 0 });
    expect(await contarFila()).toBe(fila);
    expect(await contarDedup()).toBe(dedup);
  });

  test('retenção: registros com mais de 30 dias são apagados pelo role da aplicação', async () => {
    await admin.query(`INSERT INTO ${S}.tb_cron_envio (rotina,id_condominio,destinatario_digest,data_local,created_at)
                       VALUES ('lembrete_aprovacao',1,'antigo','2026-09-01', now() - interval '40 days')`);
    await rotina.executar(dia('2026-12-04T22:00:00Z'));
    const restante = await admin.query(`SELECT count(*) FROM ${S}.tb_cron_envio WHERE destinatario_digest = 'antigo'`);
    expect(restante.rows[0].count).toBe('0');
  });
});
