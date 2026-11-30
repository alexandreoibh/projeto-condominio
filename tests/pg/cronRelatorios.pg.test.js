'use strict';

// Relatórios automáticos contra PostgreSQL REAL, isolado e descartável:
// migration (GRANT mínimo), materialização idempotente, reserva concorrente,
// confirmação idempotente/conflitante, token, expiração, rollback, limites,
// isolamento entre condomínios, histórico legado único e paridade com as rotas
// legadas. Só roda com TEST_PG_URL (superusuário de um cluster LOCAL).
//
//   TEST_PG_URL=postgres://postgres@127.0.0.1:55436/postgres npx jest --runInBand tests/pg/cronRelatorios.pg.test.js

const { Pool } = require('pg');
const { Sequelize } = require('sequelize');
const fakeDb = require('../helpers/fakeDb');
const migration = require('../../src/database/migrations/20261201000001-rel-envio-automatico');
const rotina = require('../../src/task/cron/relatoriosAutomaticos');
const dados = require('../../src/service/relatoriosAutomaticosDados');

const URL_PG = process.env.TEST_PG_URL;
const descrever = URL_PG ? describe : describe.skip;
const ROLE = 'app_emorador';
const SENHA_ROLE = 'senha-local-de-teste';
const S = '"condominio-bh"';
// 04/12/2026 em SP: 17:40 (consumo 17:00) e 18:40 (reservas 18:00).
const AS_17_40 = new Date('2026-12-04T20:40:00Z');
const AS_18_40 = new Date('2026-12-04T21:40:00Z');

const ESQUEMA = `
  CREATE SCHEMA ${S};
  CREATE TABLE ${S}."tb-condominios" (id INT PRIMARY KEY, nome TEXT, ativo BOOLEAN, cnpj TEXT, email TEXT,
    escrita_bloco TEXT, qtde_ap_bloco INT, modelo_fatura TEXT, qtde_blocos INT);
  CREATE TABLE ${S}."tb-usuarios" (id INT PRIMARY KEY, id_condominio INT, nome TEXT, sobrenome TEXT, apartamento TEXT, bloco TEXT,
    email TEXT, tipo_perfil_id INT, status TEXT);
  CREATE TABLE ${S}.tb_sgw_rel_envio_config (id SERIAL PRIMARY KEY, id_condominio INT, dia_envio INT, horario_envio TIME,
    ativo BOOLEAN, criado_em TIMESTAMPTZ DEFAULT now(), relatorio VARCHAR(255));
  CREATE TABLE ${S}.tb_sgw_rel_destinatario (id SERIAL PRIMARY KEY, id_condominio INT, nome TEXT, email TEXT, ativo BOOLEAN,
    criado_em TIMESTAMPTZ DEFAULT now(), id_rel_config INT);
  CREATE TABLE ${S}.tb_sgw_rel_envio_log (id SERIAL PRIMARY KEY, id_condominio INT, id_relatorio INT, data_envio TIMESTAMP,
    status VARCHAR(20), mensagem TEXT);
  CREATE TABLE ${S}.tb_consumo_tipo (id INT PRIMARY KEY, nome TEXT);
  CREATE TABLE ${S}.tb_consumo_registros (id SERIAL PRIMARY KEY, id_condominio INT, id_tipo_consumo INT, id_usuario INT,
    competencia DATE, leitura_anterior NUMERIC(12,3), leitura_atual NUMERIC(12,3), consumo NUMERIC(12,3), valor_unitario NUMERIC(12,4),
    valor_total NUMERIC(12,2), cobr_valor_minimo BOOLEAN, observacao TEXT, status VARCHAR(20), id_usuario_cadastro INT,
    origem_imagem TEXT, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now());
  CREATE TABLE ${S}.tb_status_tratamento (id INT PRIMARY KEY, descricao_status TEXT);
  CREATE TABLE ${S}.tb_espaco (id INT PRIMARY KEY, nome TEXT, localizacao TEXT, sala_bloqueia_outras BOOLEAN,
    taxa_reserva NUMERIC(10,2), custo_limpeza NUMERIC(10,2));
  CREATE TABLE ${S}.tb_espaco_agenda (id SERIAL PRIMARY KEY, id_condominio INT, id_espaco INT, id_usuario INT, id_usuario_cadastro INT,
    status INT, data_agendamento TIMESTAMP, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), taxa_reserva NUMERIC(10,2),
    custo_limpeza NUMERIC(10,2), observacoes TEXT, periodo_manha BOOLEAN, periodo_tarde BOOLEAN, periodo_noite BOOLEAN, modo_sala TEXT);
  CREATE TABLE ${S}.tb_rate_limit (chave VARCHAR(200), janela TIMESTAMPTZ, contador INT, atualizado_em TIMESTAMPTZ, PRIMARY KEY (chave, janela));
  GRANT USAGE ON SCHEMA ${S} TO ${ROLE};
  GRANT SELECT ON ${S}."tb-condominios", ${S}."tb-usuarios", ${S}.tb_sgw_rel_envio_config, ${S}.tb_sgw_rel_destinatario,
    ${S}.tb_consumo_tipo, ${S}.tb_consumo_registros, ${S}.tb_status_tratamento, ${S}.tb_espaco, ${S}.tb_espaco_agenda TO ${ROLE};
  GRANT SELECT, INSERT ON ${S}.tb_sgw_rel_envio_log TO ${ROLE};
  GRANT USAGE ON SEQUENCE ${S}.tb_sgw_rel_envio_log_id_seq TO ${ROLE};
`;

const DADOS = `
  INSERT INTO ${S}."tb-condominios" VALUES (3,'Ed. Três',true,'00.000.000/0001-00','adm@tres.invalid',NULL,NULL,NULL,NULL),
    (4,'Ed. Quatro',true,NULL,NULL,NULL,NULL,NULL,NULL),(5,'Ed. Inativo',false,NULL,NULL,NULL,NULL,NULL,NULL);
  INSERT INTO ${S}."tb-usuarios" VALUES (30,3,'Maria','Souza','101','A','maria@tres.invalid',2,'ativo'),
    (31,3,'Síndico','Três','1','A','sind@tres.invalid',3,'ativo'), (40,4,'Pedro','Quatro','201','B','pedro@quatro.invalid',2,'ativo');
  INSERT INTO ${S}.tb_consumo_tipo VALUES (1,'Água'),(2,'Gás');
  INSERT INTO ${S}.tb_status_tratamento VALUES (1,'Em andamento'),(2,'Em Reserva'),(3,'Reservado'),(4,'Reprovado'),(5,'Cancelado');
  INSERT INTO ${S}.tb_espaco VALUES (1,'Salão de Festas',NULL,false,150,50),(2,'Churrasqueira',NULL,false,80,NULL);
  -- Consumo do condomínio 3: 3 registros ATIVOS de dez/2026 (cadastro), 1 inativo, 1 de nov; condomínio 4: 1 de dez.
  INSERT INTO ${S}.tb_consumo_registros (id_condominio,id_tipo_consumo,id_usuario,competencia,leitura_anterior,leitura_atual,valor_unitario,valor_total,status,created_at) VALUES
    (3,1,30,'2026-12-01',10,15,2.5,12.50,'ATIVO','2026-12-02T12:00:00Z'),
    (3,2,30,'2026-12-01',1,3,9.9,19.80,'ativo','2026-12-03T12:00:00Z'),
    (3,1,31,'2026-11-01',5,9,2.5,10.00,'ATIVO','2026-12-01T03:30:00Z'),
    (3,1,30,'2026-12-01',0,1,1,1,'INATIVO','2026-12-02T12:00:00Z'),
    (3,1,30,'2026-11-01',0,1,1,1,'ATIVO','2026-11-15T12:00:00Z'),
    (4,1,40,'2026-12-01',0,2,1,2,'ATIVO','2026-12-02T12:00:00Z');
  -- Reservas de nov/2026 no condomínio 3: 2 "Reservado" (concluídas), 1 em andamento, 1 cancelada; condomínio 4: 1 reservada.
  INSERT INTO ${S}.tb_espaco_agenda (id_condominio,id_espaco,id_usuario,id_usuario_cadastro,status,data_agendamento,created_at,taxa_reserva,custo_limpeza,observacoes,periodo_manha,periodo_tarde,periodo_noite) VALUES
    (3,1,30,31,3,'2026-11-10 00:00:00','2026-11-01T12:00:00Z',NULL,NULL,'Aniversário',true,false,false),
    (3,2,30,NULL,3,'2026-11-30 23:30:00','2026-11-02T12:00:00Z',90,NULL,NULL,false,false,true),
    (3,1,30,NULL,1,'2026-11-20 00:00:00','2026-11-03T12:00:00Z',NULL,NULL,NULL,false,true,false),
    (3,1,30,NULL,5,'2026-11-21 00:00:00','2026-11-03T12:00:00Z',NULL,NULL,NULL,false,true,false),
    (3,1,30,NULL,3,'2026-12-01 00:00:00','2026-11-04T12:00:00Z',NULL,NULL,NULL,false,true,false),
    (4,1,40,NULL,3,'2026-11-12 00:00:00','2026-11-05T12:00:00Z',NULL,NULL,NULL,true,false,false);
  -- Configurações: 1 consumo 17h (2 destinatários + duplicado + inativo + divergente + inválido), 2 reservas 18h,
  -- 3 consumo 17h do condomínio 4, 4 'usuarios' 17h, 5 consumo 17h sem destinatário, 6 inativa, 7 em condomínio inativo.
  INSERT INTO ${S}.tb_sgw_rel_envio_config (id_condominio,dia_envio,horario_envio,ativo,relatorio) VALUES
    (3,4,'17:00',true,'consumo'),(3,4,'18:00',true,'reservas'),(4,4,'17:00',true,'Consumos'),(3,4,'17:00',true,'usuarios'),
    (3,4,'17:30',true,'consumo'),(3,4,'17:00',false,'consumo'),(5,4,'17:00',true,'consumo');
  INSERT INTO ${S}.tb_sgw_rel_destinatario (id_condominio,nome,email,ativo,id_rel_config) VALUES
    (3,'Ana','ana@tres.invalid',true,1),(3,'Bia','BIA@tres.invalid ',true,1),(3,'Bia de novo','bia@tres.invalid',true,1),
    (3,'Inativo','inativo@tres.invalid',false,1),(4,'Divergente','div@quatro.invalid',true,1),(3,'Inválido','nao-e-email',true,1),
    (3,'Rita','rita@tres.invalid',true,2),(4,'Paulo','paulo@quatro.invalid',true,3),(3,'Uso','uso@tres.invalid',true,4),
    (3,'X','x@tres.invalid',true,6),(5,'Y','y@inativo.invalid',true,7);
`;

descrever('relatórios automáticos em PostgreSQL real', () => {
  let admin;
  let app;
  const q = async (sql, params) => (await admin.query(sql, params)).rows;
  const trabalhos = () => q(`SELECT t.id, t.status, t.codigo, o.id_rel_config, o.id_condominio FROM ${S}.tb_rel_envio_trabalho t JOIN ${S}.tb_rel_envio_ocorrencia o ON o.id = t.id_ocorrencia ORDER BY t.id`);
  const historico = () => q(`SELECT id_condominio, id_relatorio, status, mensagem, to_char(data_envio, 'YYYY-MM-DD"T"HH24:MI') AS data_envio FROM ${S}.tb_sgw_rel_envio_log ORDER BY id`);
  const contar = async (tabela) => Number((await q(`SELECT count(*) FROM ${S}.${tabela}`))[0].count);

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

  test('migration: privilégios mínimos, sem PUBLIC, idempotente; tabelas existentes intactas', async () => {
    for (const tabela of ['tb_rel_envio_ocorrencia', 'tb_rel_envio_trabalho']) {
      const privs = await q(`SELECT p, has_table_privilege('${ROLE}', '${S}.${tabela}', p) AS tem FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES']) p`);
      expect(Object.fromEntries(privs.map((r) => [r.p, r.tem]))).toEqual({ SELECT: true, INSERT: true, UPDATE: true, DELETE: true, TRUNCATE: false, REFERENCES: false });
    }
    expect((await q(`SELECT count(*) FROM information_schema.role_table_grants WHERE table_name LIKE 'tb_rel_envio_%' AND grantee = 'PUBLIC'`))[0].count).toBe('0');
    expect(await q(`SELECT has_table_privilege('${ROLE}', '${S}.tb_sgw_rel_envio_log', 'UPDATE') AS u`)).toEqual([{ u: false }]);
    await admin.query(migration._montarSql(ROLE)); // reaplicável
    // Homologação 30/11/2026: sem USAGE na sequência do id do histórico o INSERT falhava só em execução.
    await admin.query(`REVOKE USAGE ON SEQUENCE ${S}.tb_sgw_rel_envio_log_id_seq FROM ${ROLE}`);
    await expect(admin.query(migration._montarSql(ROLE))).rejects.toThrow(/sem USAGE na sequência/);
    await admin.query(`GRANT USAGE ON SEQUENCE ${S}.tb_sgw_rel_envio_log_id_seq TO ${ROLE}`);
    await admin.query(migration._montarSql(ROLE));
    expect(await contar('tb_sgw_rel_envio_config')).toBe(7);
  });

  test('simulação: elegíveis, períodos e contagens sem escrever nada nem expor e-mails', async () => {
    const r = await rotina.executar({ simular: true, agora: AS_17_40 });
    expect(r.elegiveis.map((e) => [e.id_rel_config, e.situacao])).toEqual([[1, 'aberta'], [3, 'aberta'], [4, 'nao_suportado'], [5, 'sem_destinatario']]);
    expect(r.elegiveis[0]).toMatchObject({ destinatarios_validos: 2, destinatarios_duplicados: 1, destinatarios_inativos: 1, destinatarios_divergentes: 1, destinatarios_invalidos: 1, total_registros: 3, periodo_inicio: '2026-12-01', periodo_fim: '2026-12-31' });
    expect(JSON.stringify(r)).not.toMatch(/@/);
    expect(await contar('tb_rel_envio_ocorrencia')).toBe(0);
    expect(await contar('tb_sgw_rel_envio_log')).toBe(0);
  });

  test('materialização idempotente + estados terminais com histórico legado único', async () => {
    const r1 = await rotina.executar({ agora: AS_17_40 });
    expect(r1.materializadas).toBe(4);
    expect(r1.trabalho).toMatchObject({ relatorio: 'consumo', competencia: '2026-12-01', periodo_inicio: '2026-12-01', periodo_fim: '2026-12-31', assunto: '📊 Relatorio automatico - Consumo (12/2026)' });
    const r2 = await rotina.executar({ agora: AS_17_40 });
    expect(r2.materializadas).toBe(0); // dedupe mensal: mesma competência não gera novos trabalhos
    const ocorr = await q(`SELECT id_rel_config, status FROM ${S}.tb_rel_envio_ocorrencia ORDER BY id_rel_config`);
    expect(ocorr).toEqual([{ id_rel_config: 1, status: 'aberta' }, { id_rel_config: 3, status: 'aberta' }, { id_rel_config: 4, status: 'nao_suportado' }, { id_rel_config: 5, status: 'sem_destinatario' }]);
    const h = await historico();
    expect(h).toEqual([
      expect.objectContaining({ id_relatorio: 4, status: 'falha', mensagem: '[usuarios] Relatorio nao suportado para execucao automatica.', data_envio: '2026-12-04T17:40' }),
      expect.objectContaining({ id_relatorio: 5, status: 'falha', mensagem: '[consumo] Nenhum e-mail destinatario valido no agendamento.' })
    ]);
    // 3 trabalhos: 2 do condomínio 3 (Ana, Bia deduplicada), 1 do condomínio 4. Config inativa e condomínio inativo ficaram de fora.
    const t = await trabalhos();
    expect(t.map((x) => [x.id_rel_config, x.id_condominio])).toEqual([[1, 3], [1, 3], [3, 4]]);
    expect(await q(`SELECT count(*) FROM ${S}.tb_rel_envio_trabalho WHERE destinatario_digest LIKE '%@%'`)).toEqual([{ count: '0' }]);
  });

  test('isolamento: cada trabalho traz só dados e destinatário do próprio condomínio', async () => {
    // Cenário limpo: cada chamada reserva um trabalho; coleta todos.
    await admin.query(`DELETE FROM ${S}.tb_rel_envio_ocorrencia; DELETE FROM ${S}.tb_sgw_rel_envio_log`);
    const vistos = [];
    for (;;) {
      const r = await rotina.executar({ agora: AS_17_40 });
      if (!r.trabalho) break;
      vistos.push(r.trabalho);
    }
    expect(vistos.map((v) => v.condominio.id).sort()).toEqual([3, 3, 4]);
    expect(new Set(vistos.map((v) => v.destinatario.email)).size).toBe(3);
    const tres = vistos.find((v) => v.condominio.id === 3);
    const quatro = vistos.find((v) => v.condominio.id === 4);
    expect(tres.destinatario.email).toMatch(/@tres\.invalid$/);
    expect(tres.registros.map((x) => x.nome_condominio)).toEqual(['Ed. Três', 'Ed. Três', 'Ed. Três']);
    expect(quatro.destinatario.email).toBe('paulo@quatro.invalid');
    expect(quatro.registros).toHaveLength(1);
    expect(quatro.registros[0].nome_condominio).toBe('Ed. Quatro');
    expect(Object.keys(tres.registros[0]).sort()).toEqual(['apartamento', 'cnpj_condominio', 'competencia', 'created_at', 'email_condominio', 'id', 'leitura_anterior', 'leitura_atual', 'nome_condominio', 'nome_tipo_consumo', 'nome_usuario', 'torre', 'valor_total', 'valor_unitario'].sort());
  });

  test('confirmação: idempotente, conflitante 409, token errado 403; histórico na conclusão', async () => {
    // Recria um cenário limpo para a config 1 com tokens conhecidos.
    await admin.query(`DELETE FROM ${S}.tb_rel_envio_ocorrencia`);
    await admin.query(`DELETE FROM ${S}.tb_sgw_rel_envio_log`);
    const a = (await rotina.executar({ agora: AS_17_40 })).trabalho;
    const b = (await rotina.executar({ agora: AS_17_40 })).trabalho;
    const c = (await rotina.executar({ agora: AS_17_40 })).trabalho;
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);

    await expect(rotina.registrarResultado({ id_trabalho: a.id, token: b.token, status: 'sucesso' })).rejects.toMatchObject({ status: 403, codigo: 'token_invalido' });
    expect(await rotina.registrarResultado({ id_trabalho: a.id, token: a.token, status: 'sucesso' })).toEqual({ id_trabalho: a.id, status: 'sucesso', idempotente: false });
    expect(await rotina.registrarResultado({ id_trabalho: a.id, token: a.token, status: 'sucesso' })).toEqual({ id_trabalho: a.id, status: 'sucesso', idempotente: true });
    await expect(rotina.registrarResultado({ id_trabalho: a.id, token: a.token, status: 'falha' })).rejects.toMatchObject({ status: 409, codigo: 'resultado_conflitante' });
    await expect(rotina.registrarResultado({ id_trabalho: 999999, token: a.token, status: 'falha' })).rejects.toMatchObject({ status: 404 });

    const daConfig1 = [a, b, c].filter((x) => x.condominio.id === 3);
    const outro = daConfig1.find((x) => x.id !== a.id) || null;
    if (outro) await rotina.registrarResultado({ id_trabalho: outro.id, token: outro.token, status: 'falha', codigo: 'SMTP_REJEITADO' });
    const q4 = [a, b, c].find((x) => x.condominio.id === 4);
    if (q4.id !== a.id) await rotina.registrarResultado({ id_trabalho: q4.id, token: q4.token, status: 'sucesso' });

    // As ocorrências terminais (4 e 5) foram rematerializadas após a limpeza; aqui interessam as concluídas.
    const h = (await historico()).filter((x) => [1, 3].includes(x.id_relatorio));
    expect(h).toHaveLength(2); // uma linha por ocorrência concluída
    const h1 = h.find((x) => x.id_relatorio === 1);
    expect(h1).toMatchObject({ status: 'falha', mensagem: '[consumo] Relatorio Consumo: 1 enviado(s), 1 falha(s), 0 indeterminado(s).' });
    expect(h.find((x) => x.id_relatorio === 3)).toMatchObject({ status: 'sucesso', mensagem: '[Consumos] Relatorio Consumo enviado com anexos PDF/CSV para 1 destinatario(s).' });
    expect(await q(`SELECT status FROM ${S}.tb_rel_envio_ocorrencia WHERE id_rel_config IN (1,3) ORDER BY id_rel_config`)).toEqual([{ status: 'concluida' }, { status: 'concluida' }]);
  });

  test('dois workers concorrentes nunca recebem o mesmo trabalho', async () => {
    await admin.query(`DELETE FROM ${S}.tb_rel_envio_ocorrencia`);
    const respostas = await Promise.all(Array.from({ length: 6 }, () => rotina.executar({ agora: AS_17_40 })));
    const ids = respostas.map((r) => r.trabalho && r.trabalho.id).filter(Boolean);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(await contar('tb_rel_envio_ocorrencia')).toBe(4); // materialização concorrente sem duplicar
  });

  test('reserva expirada → indeterminado, sem reenvio; confirmação tardia 409', async () => {
    const t = await trabalhos();
    const reservado = t.find((x) => x.status === 'reservado');
    await admin.query(`UPDATE ${S}.tb_rel_envio_trabalho SET expira_em = now() - interval '1 minute' WHERE status = 'reservado'`);
    const r = await rotina.executar({ agora: AS_17_40 });
    expect(r.expirados).toBe(3);
    expect(r.trabalho).toBeNull(); // nada é reenviado
    expect((await q(`SELECT DISTINCT status, codigo FROM ${S}.tb_rel_envio_trabalho`))).toEqual([{ status: 'indeterminado', codigo: 'RESERVA_EXPIRADA' }]);
    const tokenQualquer = 'b'.repeat(43);
    await expect(rotina.registrarResultado({ id_trabalho: reservado.id, token: tokenQualquer, status: 'sucesso' })).rejects.toMatchObject({ status: 403 });
    const h = await historico();
    expect(h.filter((x) => /indeterminado/.test(x.mensagem)).every((x) => x.status === 'falha')).toBe(true);
  });

  test('falha entre envio e confirmação e rollback: histórico que falha desfaz a confirmação', async () => {
    await admin.query(`DELETE FROM ${S}.tb_rel_envio_ocorrencia; DELETE FROM ${S}.tb_sgw_rel_envio_log`);
    const a = (await rotina.executar({ agora: AS_17_40 })).trabalho;
    // Força falha no INSERT do histórico (CHECK só para este teste).
    await admin.query(`ALTER TABLE ${S}.tb_sgw_rel_envio_log ADD CONSTRAINT ck_teste CHECK (id_relatorio <> ${a.condominio.id === 4 ? 3 : 1}) NOT VALID`);
    // O condomínio 4 tem 1 destinatário: concluir dispara o histórico. O 3 tem 2: conclui no 2º.
    let alvo = a;
    if (a.condominio.id === 3) {
      const b = (await rotina.executar({ agora: AS_17_40 })).trabalho;
      await rotina.registrarResultado({ id_trabalho: a.id, token: a.token, status: 'sucesso' });
      alvo = b.condominio.id === 3 ? b : (await rotina.executar({ agora: AS_17_40 })).trabalho;
    }
    await expect(rotina.registrarResultado({ id_trabalho: alvo.id, token: alvo.token, status: 'sucesso' })).rejects.toThrow();
    expect((await q(`SELECT status FROM ${S}.tb_rel_envio_trabalho WHERE id = $1`, [alvo.id]))[0].status).toBe('reservado');
    await admin.query(`ALTER TABLE ${S}.tb_sgw_rel_envio_log DROP CONSTRAINT ck_teste`);
    expect(await rotina.registrarResultado({ id_trabalho: alvo.id, token: alvo.token, status: 'sucesso' })).toMatchObject({ idempotente: false });
  });

  test('reservas: mês anterior, só concluídas, e sem dados sem envio', async () => {
    await admin.query(`DELETE FROM ${S}.tb_rel_envio_ocorrencia; DELETE FROM ${S}.tb_sgw_rel_envio_log`);
    const r = await rotina.executar({ agora: AS_18_40 });
    expect(r.trabalho).toMatchObject({ relatorio: 'reserva', periodo_inicio: '2026-11-01', periodo_fim: '2026-11-30', assunto: '📊 Relatorio automatico - Reservas (11/2026)' });
    expect(r.trabalho.registros.map((x) => x.descricao_status)).toEqual(['Concluido', 'Concluido']);
    expect(r.trabalho.registros.map((x) => x.espaco_nome)).toEqual(['Churrasqueira', 'Salão de Festas']);
    expect(r.trabalho.registros[1]).toMatchObject({ taxa_reserva: '150.00', custo_limpeza: '50.00', usuario_cadastro_nome_completo: 'Síndico Três' });
    // Sem dados: remove as concluídas e cria a ocorrência de outro mês.
    await admin.query(`UPDATE ${S}.tb_espaco_agenda SET status = 5 WHERE id_condominio = 3`);
    await admin.query(`DELETE FROM ${S}.tb_rel_envio_ocorrencia`);
    const vazio = await rotina.executar({ agora: AS_18_40 });
    expect(vazio.trabalho).toBeNull();
    expect((await q(`SELECT status FROM ${S}.tb_rel_envio_ocorrencia WHERE id_rel_config = 2`))[0].status).toBe('sem_dados');
    expect((await historico()).pop()).toMatchObject({ status: 'falha', mensagem: '[reservas] Nao ha reservas concluidas no periodo para gerar o relatorio.' });
    await admin.query(`UPDATE ${S}.tb_espaco_agenda SET status = 3 WHERE id_condominio = 3 AND id IN (1,2,5)`);
  });

  test('limites de registros e de bytes: excede_limite registrado, nada enviado', async () => {
    await admin.query(`DELETE FROM ${S}.tb_rel_envio_ocorrencia; DELETE FROM ${S}.tb_sgw_rel_envio_log`);
    process.env.CRON_RELATORIOS_MAX_REGISTROS = '2';
    try {
      const r = await rotina.executar({ agora: AS_17_40 });
      expect((await q(`SELECT status FROM ${S}.tb_rel_envio_ocorrencia WHERE id_rel_config = 1`))[0].status).toBe('excede_limite');
      expect(r.trabalho && r.trabalho.condominio.id).toBe(4); // o condomínio 4 (1 registro) segue normal
    } finally {
      delete process.env.CRON_RELATORIOS_MAX_REGISTROS;
    }
    await admin.query(`DELETE FROM ${S}.tb_rel_envio_ocorrencia`);
    process.env.CRON_RELATORIOS_MAX_BYTES = '200';
    try {
      const r = await rotina.executar({ agora: AS_17_40 });
      expect(r.trabalho).toBeNull();
      expect((await q(`SELECT DISTINCT status FROM ${S}.tb_rel_envio_ocorrencia WHERE id_rel_config IN (1,3)`))).toEqual([{ status: 'excede_limite' }]);
      expect((await q(`SELECT count(*) FROM ${S}.tb_rel_envio_trabalho WHERE status <> 'falha'`))[0].count).toBe('0');
    } finally {
      delete process.env.CRON_RELATORIOS_MAX_BYTES;
    }
  });

  test('erro de dados (SQLSTATE 22/23) isola só a configuração ou o trabalho; o resto continua 500', async () => {
    const erroSql = (code) => Object.assign(new Error(`erro simulado ${code}`), { original: { code } });
    await admin.query(`DELETE FROM ${S}.tb_rel_envio_ocorrencia; DELETE FROM ${S}.tb_sgw_rel_envio_log`);

    // Configuração: a contagem da config 1 falha; as demais (3, 4, 5) materializam na mesma chamada.
    const contar = jest.spyOn(dados, 'contarRegistros').mockRejectedValueOnce(erroSql('22P02'));
    try {
      const r = await rotina.executar({ agora: AS_17_40 });
      expect(r.materializadas).toBe(3);
      expect(r.trabalho && r.trabalho.condominio.id).toBe(4);
      expect((await q(`SELECT id_rel_config FROM ${S}.tb_rel_envio_ocorrencia ORDER BY id_rel_config`)).map((x) => x.id_rel_config)).toEqual([3, 4, 5]);
    } finally {
      contar.mockRestore();
    }
    // A próxima chamada da mesma hora tenta de novo.
    expect((await rotina.executar({ agora: AS_17_40 })).materializadas).toBe(1);

    // Trabalho: a leitura dos registros falha; ele vira falha ERRO_DADOS_RELATORIO e o próximo é entregue.
    await admin.query(`DELETE FROM ${S}.tb_rel_envio_ocorrencia; DELETE FROM ${S}.tb_sgw_rel_envio_log`);
    const listar = jest.spyOn(dados, 'listarRegistros').mockRejectedValueOnce(erroSql('22008'));
    try {
      const r = await rotina.executar({ agora: AS_17_40 });
      const falhos = (await trabalhos()).filter((t) => t.status === 'falha');
      expect(falhos).toHaveLength(1);
      expect(falhos[0].codigo).toBe('ERRO_DADOS_RELATORIO');
      expect(r.trabalho).not.toBeNull();
      expect(r.trabalho.id).not.toBe(Number(falhos[0].id));
    } finally {
      listar.mockRestore();
    }

    // Permissão, conexão etc. não são isolados.
    await admin.query(`DELETE FROM ${S}.tb_rel_envio_ocorrencia; DELETE FROM ${S}.tb_sgw_rel_envio_log`);
    const negado = jest.spyOn(dados, 'contarRegistros').mockRejectedValueOnce(erroSql('42501'));
    try {
      await expect(rotina.executar({ agora: AS_17_40 })).rejects.toThrow(/42501/);
    } finally {
      negado.mockRestore();
    }
    await admin.query(`DELETE FROM ${S}.tb_rel_envio_ocorrencia; DELETE FROM ${S}.tb_sgw_rel_envio_log`);
  });

  test('retenção de 12 meses não toca o histórico legado', async () => {
    const logs = await contar('tb_sgw_rel_envio_log');
    await admin.query(`INSERT INTO ${S}.tb_rel_envio_ocorrencia (id_condominio,id_rel_config,relatorio,competencia,status,created_at) VALUES (3,99,'consumo','2025-10-01','concluida', now() - interval '13 months')`);
    await rotina.executar({ agora: AS_17_40 });
    expect((await q(`SELECT count(*) FROM ${S}.tb_rel_envio_ocorrencia WHERE id_rel_config = 99`))[0].count).toBe('0');
    expect(await contar('tb_sgw_rel_envio_log')).toBeGreaterThanOrEqual(logs);
  });

  test('paridade com as rotas legadas (consumo/registros e espacos/agenda + filtro de concluídas)', async () => {
    const CondominioController = require('../../src/controllers/condominioController');
    const controller = new CondominioController();
    const chamar = async (metodo, query) => {
      const req = { IdPerfil: 3, id_condominio: 3, idcliente: 31, query, headers: {}, get: () => 'localhost', protocol: 'http' };
      const res = { status(c) { this.c = c; return this; }, json(b) { this.b = b; return this; } };
      await controller[metodo](req, res);
      if (res.c !== 200) throw new Error(`${metodo} → ${res.c}: ${JSON.stringify(res.b)}`);
      return res.b.data;
    };
    const legadoConsumo = await chamar('listarConsumoRegistros', { id_condominio: '3', periodo_inicio: '2026-12-01', periodo_fim: '2026-12-31', page: '1', pageSize: '1000' });
    const novoConsumo = await dados.listarRegistros('consumo', { idCondominio: 3, periodoInicio: '2026-12-01', periodoFim: '2026-12-31', hoje: '2026-12-04' }, 5000);
    const campos = ['id', 'nome_usuario', 'torre', 'apartamento', 'nome_tipo_consumo', 'leitura_anterior', 'leitura_atual', 'valor_unitario', 'valor_total', 'nome_condominio', 'cnpj_condominio', 'email_condominio'];
    const proj = (linhas) => linhas.map((l) => Object.fromEntries(campos.map((c) => [c, l[c] ?? null])));
    expect(proj(novoConsumo)).toEqual(proj(legadoConsumo));
    expect(novoConsumo.map((l) => new Date(l.created_at).toISOString())).toEqual(legadoConsumo.map((l) => new Date(l.created_at).toISOString()));

    const legadoAgenda = await chamar('listarSalasReservadas', { id_condominio: '3', data_inicio: '2026-11-01', data_fim: '2026-11-30' });
    const concluidasLegado = legadoAgenda.filter((l) => l.descricao_status === 'Reservado' && String(new Date(l.data_agendamento).toISOString()).slice(0, 10) <= '2026-12-04');
    const novoReserva = await dados.listarRegistros('reserva', { idCondominio: 3, periodoInicio: '2026-11-01', periodoFim: '2026-11-30', hoje: '2026-12-04' }, 5000);
    expect(novoReserva.map((l) => l.id)).toEqual(concluidasLegado.map((l) => l.id));
    const camposR = ['nome', 'bloco', 'apartamento', 'espaco_nome', 'taxa_reserva', 'custo_limpeza', 'usuario_cadastro_nome_completo', 'observacoes', 'periodo_manha', 'periodo_tarde', 'periodo_noite'];
    const projR = (linhas) => linhas.map((l) => Object.fromEntries(camposR.map((c) => [c, l[c] === '' ? null : (l[c] ?? null)])));
    expect(projR(novoReserva)).toEqual(projR(concluidasLegado));
  });
});
