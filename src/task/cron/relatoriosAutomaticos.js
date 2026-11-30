'use strict';

// Cron de relatórios automáticos (POST /api/cron/relatorios-automaticos).
// O crontab da VPS chama no minuto 40 de cada hora; o worker PHP pede UM
// trabalho por vez, gera PDF/CSV com o layout atual, envia ao destinatário e
// confirma em /resultado. Toda decisão de negócio fica aqui:
//   - elegibilidade (dia e hora configurados, America/Sao_Paulo), competência
//     e períodos (consumo = mês corrente; reserva = mês anterior, só
//     concluídas), como no cron PHP legado;
//   - destinatários válidos, do MESMO condomínio da configuração;
//   - idempotência por (condomínio, configuração, competência) e por
//     destinatário (digest), com reserva atômica (FOR UPDATE SKIP LOCKED) e
//     token por trabalho (só o SHA-256 é gravado);
//   - histórico legado (tb_sgw_rel_envio_log) gravado UMA vez por ocorrência,
//     na mesma transação da conclusão.
// Reserva vencida sem confirmação vira "indeterminado" e nunca é reenviada.
// Entrega exatamente uma vez NÃO é garantida: o e-mail sai fora da transação.
// Logs técnicos: só ids, estados e contagens.

const crypto = require('crypto');
const { QueryTypes } = require('sequelize');
const postgres = require('../../database/postgres');
const dados = require('../../service/relatoriosAutomaticosDados');
const { _internos: { normalizarEmail, digestDestinatario } } = require('./lembreteAprovacaoPendente');

const ROTINA = 'relatorios';
const FUSO = 'America/Sao_Paulo';
// Teto operacional: o Dompdf do worker PHP (memory_limit 512M) morre com ~1.000 linhas;
// 500 usa ~256 MB e ~13 s de PDF. A env só pode reduzir.
const MAX_REGISTROS = 500;
const MAX_BYTES = 2 * 1024 * 1024;
const PRAZO_PADRAO_MIN = 15;
const JANELA_PENDENTE_HORAS = 6;
const RETENCAO_MESES = 12;
const LOTE_RETENCAO = 500;
const MAX_TENTATIVAS_RESERVA = 20;
const COMPETENCIA_INICIAL_PADRAO = '2026-12';
const STATUS_RESULTADO = new Set(['sucesso', 'falha', 'indeterminado']);
const ROTULOS = { consumo: 'Consumo', reserva: 'Reservas' };

// ------------------------------------------------------------ configuração
// Overrides por env só podem REDUZIR os limites (usados em testes).
function _limiteEnv(nome, padrao) {
  const valor = Number.parseInt(process.env[nome], 10);
  return Number.isInteger(valor) && valor > 0 && valor < padrao ? valor : padrao;
}
const maxRegistros = () => _limiteEnv('CRON_RELATORIOS_MAX_REGISTROS', MAX_REGISTROS);
const maxBytes = () => _limiteEnv('CRON_RELATORIOS_MAX_BYTES', MAX_BYTES);
/**
 * Erro específico dos DADOS de uma configuração (SQLSTATE classe 22 = data
 * exception, 23 = integridade). Só esses são isolados; conexão, permissão,
 * schema, recursos e erros de código continuam derrubando a chamada (500).
 */
function _erroDeConfig(erro) {
  const codigo = String((erro && ((erro.original && erro.original.code) || (erro.parent && erro.parent.code))) || '');
  return /^2[23][0-9A-Z]{3}$/.test(codigo) ? codigo : null;
}

function prazoMin() {
  const valor = Number.parseInt(process.env.CRON_RELATORIOS_PRAZO_MIN, 10);
  return Number.isInteger(valor) && valor >= 5 && valor <= 60 ? valor : PRAZO_PADRAO_MIN;
}
function competenciaInicial() {
  const valor = String(process.env.CRON_RELATORIOS_COMPETENCIA_INICIAL || '').trim();
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(valor) ? `${valor}-01` : `${COMPETENCIA_INICIAL_PADRAO}-01`;
}

// --------------------------------------------------------------- calendário
const _2 = (n) => String(n).padStart(2, '0');

/** Data/hora civil em São Paulo. */
function agoraLocal(agora = new Date()) {
  const partes = new Intl.DateTimeFormat('en-CA', {
    timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(agora);
  const p = (tipo) => Number.parseInt(partes.find((x) => x.type === tipo).value, 10);
  const local = { ano: p('year'), mes: p('month'), dia: p('day'), hora: p('hour'), minuto: p('minute'), segundo: p('second') };
  local.data = `${local.ano}-${_2(local.mes)}-${_2(local.dia)}`;
  local.texto = `${local.data}T${_2(local.hora)}:${_2(local.minuto)}:${_2(local.segundo)}`;
  return local;
}

function ultimoDia(ano, mes) {
  return new Date(Date.UTC(ano, mes, 0)).getUTCDate();
}

/** consumo|consumos → consumo; reserva|reservas → reserva; outros → null (como no legado). */
function normalizarRelatorio(valor) {
  const texto = String(valor || '').trim().toLowerCase();
  if (texto === 'consumo' || texto === 'consumos') return 'consumo';
  if (texto === 'reserva' || texto === 'reservas') return 'reserva';
  return null;
}

/** Hora de "HH:mm" / "HH:mm:ss"; inválido → null. */
function horaConfigurada(horario) {
  const m = /^\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(horario || ''));
  if (!m) return null;
  const hora = Number.parseInt(m[1], 10);
  return hora >= 0 && hora <= 23 && Number.parseInt(m[2], 10) <= 59 ? hora : null;
}

/**
 * Elegível nesta execução: dia_envio == dia local E hora(horario_envio) ==
 * hora local (tolerância: a hora inteira, o cron roda no minuto 40). Dia
 * inexistente no mês (ex.: 31 em novembro) nunca dispara — regra do legado.
 */
function elegivel(config, local) {
  const dia = Number.parseInt(config.dia_envio, 10);
  if (!Number.isInteger(dia) || dia < 1 || dia > 31) return false;
  return dia === local.dia && horaConfigurada(config.horario_envio) === local.hora;
}

/** Competência do agendamento = 1º dia do mês local. */
function competencia(local) {
  return `${local.ano}-${_2(local.mes)}-01`;
}

/** Período dos dados: consumo = mês corrente; reserva = mês anterior (fechado). */
function periodo(relatorio, local) {
  let { ano, mes } = local;
  if (relatorio === 'reserva') {
    mes -= 1;
    if (mes === 0) { mes = 12; ano -= 1; }
  }
  return {
    inicio: `${ano}-${_2(mes)}-01`,
    fim: `${ano}-${_2(mes)}-${_2(ultimoDia(ano, mes))}`,
    mesRef: `${_2(mes)}/${ano}`
  };
}

function assunto(relatorio, per) {
  return `📊 Relatorio automatico - ${ROTULOS[relatorio]} (${per.mesRef})`;
}

// ------------------------------------------------------------------- tokens
const _sha256 = (texto) => crypto.createHash('sha256').update(String(texto)).digest('hex');
function _tokenConfere(token, digestGravado) {
  if (typeof token !== 'string' || typeof digestGravado !== 'string' || digestGravado.length !== 64) return false;
  return crypto.timingSafeEqual(Buffer.from(_sha256(token)), Buffer.from(digestGravado));
}

// ------------------------------------------------------------ consultas base
async function _configsAtivas() {
  return postgres.query(
    `SELECT rc.id, rc.id_condominio, rc.dia_envio, rc.horario_envio::text AS horario_envio, rc.relatorio,
            c.nome AS nome_condominio
       FROM "condominio-bh".tb_sgw_rel_envio_config rc
       JOIN "condominio-bh"."tb-condominios" c ON c.id = rc.id_condominio AND c.ativo = true
      WHERE COALESCE(rc.ativo, true) = true
      ORDER BY rc.id`,
    { type: QueryTypes.SELECT }
  );
}

async function _destinatariosDe(idsConfig) {
  if (idsConfig.length === 0) return [];
  return postgres.query(
    `SELECT d.id, d.id_condominio, d.id_rel_config, d.email, COALESCE(d.ativo, true) AS ativo
       FROM "condominio-bh".tb_sgw_rel_destinatario d
      WHERE d.id_rel_config IN (:ids)
      ORDER BY d.id`,
    { replacements: { ids: idsConfig }, type: QueryTypes.SELECT }
  );
}

/** Classifica os destinatários de UMA configuração. Válidos: ativos, mesmo condomínio, e-mail válido, sem repetição. */
function classificarDestinatarios(config, linhas) {
  const resultado = { validos: [], inativos: 0, divergentes: 0, invalidos: 0, duplicados: 0 };
  const vistos = new Set();
  for (const d of linhas) {
    if (Number(d.id_rel_config) !== Number(config.id)) continue;
    if (Number(d.id_condominio) !== Number(config.id_condominio)) { resultado.divergentes += 1; continue; }
    if (d.ativo === false) { resultado.inativos += 1; continue; }
    const email = normalizarEmail(d.email);
    if (!email) { resultado.invalidos += 1; continue; }
    const digest = digestDestinatario(email);
    if (vistos.has(digest)) { resultado.duplicados += 1; continue; }
    vistos.add(digest);
    resultado.validos.push({ id: Number(d.id), digest });
  }
  return resultado;
}

async function _ocorrenciaExistente(config, comp) {
  const [linha] = await postgres.query(
    `SELECT id, status FROM "condominio-bh".tb_rel_envio_ocorrencia
      WHERE id_condominio = :id_condominio AND id_rel_config = :id_rel_config AND competencia = CAST(:competencia AS date)`,
    { replacements: { id_condominio: Number(config.id_condominio), id_rel_config: Number(config.id), competencia: comp }, type: QueryTypes.SELECT }
  );
  return linha || null;
}

// --------------------------------------------------------- histórico legado
function _mensagemHistorico(relatorioBruto, situacao, extra = {}) {
  const prefixo = `[${String(relatorioBruto || '').slice(0, 40)}] `;
  const rotulo = ROTULOS[normalizarRelatorio(relatorioBruto)] || '';
  switch (situacao) {
    case 'nao_suportado': return `${prefixo}Relatorio nao suportado para execucao automatica.`;
    case 'sem_destinatario': return `${prefixo}Nenhum e-mail destinatario valido no agendamento.`;
    case 'sem_dados':
      return normalizarRelatorio(relatorioBruto) === 'reserva'
        ? `${prefixo}Nao ha reservas concluidas no periodo para gerar o relatorio.`
        : `${prefixo}Nao ha dados para gerar o relatorio com os filtros selecionados.`;
    case 'excede_limite': return `${prefixo}Relatorio excede o limite de ${maxRegistros()} registros ou ${maxBytes()} bytes; nao enviado.`;
    default: {
      const { sucesso = 0, falha = 0, indeterminado = 0 } = extra;
      return falha === 0 && indeterminado === 0
        ? `${prefixo}Relatorio ${rotulo} enviado com anexos PDF/CSV para ${sucesso} destinatario(s).`
        : `${prefixo}Relatorio ${rotulo}: ${sucesso} enviado(s), ${falha} falha(s), ${indeterminado} indeterminado(s).`;
    }
  }
}

async function _gravarHistorico({ idCondominio, idRelConfig, status, mensagem, local }, transaction) {
  await postgres.query(
    `INSERT INTO "condominio-bh".tb_sgw_rel_envio_log (id_condominio, id_relatorio, data_envio, status, mensagem)
     VALUES (:id_condominio, :id_relatorio, CAST(:data_envio AS timestamp), :status, :mensagem)`,
    {
      replacements: { id_condominio: idCondominio, id_relatorio: idRelConfig, data_envio: local.texto, status, mensagem },
      type: QueryTypes.INSERT,
      transaction
    }
  );
}

/**
 * Conclui a ocorrência se todos os trabalhos estiverem finais: UPDATE
 * condicional (um único vencedor) + histórico, na transação recebida.
 */
async function _finalizarSeCompleta(idOcorrencia, local, transaction) {
  const [ocorrencia] = await postgres.query(
    `UPDATE "condominio-bh".tb_rel_envio_ocorrencia o
        SET status = 'concluida', historico_em = now()
      WHERE o.id = :id AND o.status = 'aberta' AND o.historico_em IS NULL
        AND NOT EXISTS (SELECT 1 FROM "condominio-bh".tb_rel_envio_trabalho t
                         WHERE t.id_ocorrencia = o.id AND t.status IN ('pendente', 'reservado'))
      RETURNING o.id, o.id_condominio, o.id_rel_config, o.relatorio`,
    { replacements: { id: idOcorrencia }, type: QueryTypes.SELECT, transaction }
  );
  if (!ocorrencia) return false;
  const contagens = await postgres.query(
    `SELECT status, count(*)::int AS total FROM "condominio-bh".tb_rel_envio_trabalho
      WHERE id_ocorrencia = :id GROUP BY status`,
    { replacements: { id: idOcorrencia }, type: QueryTypes.SELECT, transaction }
  );
  const extra = Object.fromEntries(contagens.map((c) => [c.status, Number(c.total)]));
  const ok = (extra.falha || 0) === 0 && (extra.indeterminado || 0) === 0;
  await _gravarHistorico({
    idCondominio: Number(ocorrencia.id_condominio),
    idRelConfig: Number(ocorrencia.id_rel_config),
    status: ok ? 'sucesso' : 'falha',
    mensagem: _mensagemHistorico(ocorrencia.relatorio, 'concluida', extra),
    local
  }, transaction);
  return true;
}

// Ocorrência que termina sem envio (sem dados/excesso), quando detectado na reserva.
async function _encerrarSemEnvio(idOcorrencia, situacao, local) {
  const transaction = await postgres.transaction();
  try {
    const [ocorrencia] = await postgres.query(
      `UPDATE "condominio-bh".tb_rel_envio_ocorrencia
          SET status = :situacao, historico_em = now()
        WHERE id = :id AND status = 'aberta' AND historico_em IS NULL
        RETURNING id, id_condominio, id_rel_config, relatorio`,
      { replacements: { id: idOcorrencia, situacao }, type: QueryTypes.SELECT, transaction }
    );
    await postgres.query(
      `UPDATE "condominio-bh".tb_rel_envio_trabalho
          SET status = 'falha', codigo = :codigo, concluido_em = now()
        WHERE id_ocorrencia = :id AND status IN ('pendente', 'reservado')`,
      { replacements: { id: idOcorrencia, codigo: situacao.toUpperCase() }, type: QueryTypes.UPDATE, transaction }
    );
    if (ocorrencia) {
      await _gravarHistorico({
        idCondominio: Number(ocorrencia.id_condominio),
        idRelConfig: Number(ocorrencia.id_rel_config),
        status: 'falha',
        mensagem: _mensagemHistorico(ocorrencia.relatorio, situacao),
        local
      }, transaction);
    }
    await transaction.commit();
  } catch (erro) {
    if (!transaction.finished) await transaction.rollback().catch(() => {});
    throw erro;
  }
}

// -------------------------------------------------------------- materialização
/**
 * Avalia uma configuração elegível: retorna a situação prevista e, fora da
 * simulação, materializa a ocorrência (idempotente por condomínio+config+competência).
 */
async function _avaliarConfig(config, destinatarios, local, comp, { simular }) {
  const relatorio = normalizarRelatorio(config.relatorio);
  const per = relatorio ? periodo(relatorio, local) : { inicio: null, fim: null };
  const classificados = classificarDestinatarios(config, destinatarios);
  const existente = await _ocorrenciaExistente(config, comp);
  const resumo = {
    id_rel_config: Number(config.id),
    id_condominio: Number(config.id_condominio),
    relatorio: relatorio || 'nao_suportado',
    competencia: comp,
    periodo_inicio: per.inicio,
    periodo_fim: per.fim,
    destinatarios_validos: classificados.validos.length,
    destinatarios_inativos: classificados.inativos,
    destinatarios_divergentes: classificados.divergentes,
    destinatarios_invalidos: classificados.invalidos,
    destinatarios_duplicados: classificados.duplicados,
    total_registros: null,
    ja_processada: Boolean(existente),
    situacao: existente ? existente.status : null
  };
  if (existente) return { resumo, materializou: false };

  let situacao = 'aberta';
  if (!relatorio) situacao = 'nao_suportado';
  else if (classificados.validos.length === 0) situacao = 'sem_destinatario';
  else {
    resumo.total_registros = await dados.contarRegistros(relatorio, {
      idCondominio: Number(config.id_condominio), periodoInicio: per.inicio, periodoFim: per.fim, hoje: local.data
    });
    if (resumo.total_registros === 0) situacao = 'sem_dados';
    else if (resumo.total_registros > maxRegistros()) situacao = 'excede_limite';
  }
  resumo.situacao = situacao;
  if (simular) return { resumo, materializou: false };

  const transaction = await postgres.transaction();
  try {
    const [ocorrencia] = await postgres.query(
      `INSERT INTO "condominio-bh".tb_rel_envio_ocorrencia
         (id_condominio, id_rel_config, relatorio, competencia, periodo_inicio, periodo_fim, total_registros, status, historico_em)
       VALUES (:id_condominio, :id_rel_config, :relatorio, CAST(:competencia AS date), CAST(:inicio AS date), CAST(:fim AS date),
               :total, :status, CASE WHEN :status = 'aberta' THEN NULL ELSE now() END)
       ON CONFLICT (id_condominio, id_rel_config, competencia) DO NOTHING
       RETURNING id`,
      {
        replacements: {
          id_condominio: Number(config.id_condominio), id_rel_config: Number(config.id),
          relatorio: String(config.relatorio || '').slice(0, 40), competencia: comp,
          inicio: per.inicio, fim: per.fim, total: resumo.total_registros, status: situacao
        },
        type: QueryTypes.SELECT,
        transaction
      }
    );
    if (!ocorrencia) {
      // Outra execução materializou ao mesmo tempo.
      await transaction.rollback();
      resumo.ja_processada = true;
      return { resumo, materializou: false };
    }
    if (situacao === 'aberta') {
      for (const destinatario of classificados.validos) {
        await postgres.query(
          `INSERT INTO "condominio-bh".tb_rel_envio_trabalho (id_ocorrencia, id_condominio, id_destinatario, destinatario_digest)
           VALUES (:id_ocorrencia, :id_condominio, :id_destinatario, :digest)
           ON CONFLICT (id_ocorrencia, destinatario_digest) DO NOTHING`,
          {
            replacements: { id_ocorrencia: ocorrencia.id, id_condominio: Number(config.id_condominio), id_destinatario: destinatario.id, digest: destinatario.digest },
            type: QueryTypes.INSERT,
            transaction
          }
        );
      }
    } else {
      await _gravarHistorico({
        idCondominio: Number(config.id_condominio),
        idRelConfig: Number(config.id),
        status: 'falha',
        mensagem: _mensagemHistorico(config.relatorio, situacao),
        local
      }, transaction);
    }
    await transaction.commit();
    return { resumo, materializou: true };
  } catch (erro) {
    if (!transaction.finished) await transaction.rollback().catch(() => {});
    throw erro;
  }
}

// ---------------------------------------------------------------- expiração
async function _expirar(local) {
  const reservasVencidas = await postgres.query(
    `UPDATE "condominio-bh".tb_rel_envio_trabalho
        SET status = 'indeterminado', codigo = 'RESERVA_EXPIRADA', concluido_em = now()
      WHERE status = 'reservado' AND expira_em < now()
      RETURNING id_ocorrencia`,
    { type: QueryTypes.SELECT }
  );
  const pendentesVencidos = await postgres.query(
    `UPDATE "condominio-bh".tb_rel_envio_trabalho t
        SET status = 'falha', codigo = 'NAO_PROCESSADO_NO_PRAZO', concluido_em = now()
       FROM "condominio-bh".tb_rel_envio_ocorrencia o
      WHERE t.id_ocorrencia = o.id AND t.status = 'pendente'
        AND (o.status <> 'aberta' OR o.created_at < now() - make_interval(hours => CAST(:horas AS integer)))
      RETURNING t.id_ocorrencia`,
    { replacements: { horas: JANELA_PENDENTE_HORAS }, type: QueryTypes.SELECT }
  );
  const abertas = await postgres.query(
    `SELECT o.id FROM "condominio-bh".tb_rel_envio_ocorrencia o
      WHERE o.status = 'aberta' AND o.historico_em IS NULL
        AND NOT EXISTS (SELECT 1 FROM "condominio-bh".tb_rel_envio_trabalho t
                         WHERE t.id_ocorrencia = o.id AND t.status IN ('pendente', 'reservado'))
      ORDER BY o.id LIMIT 100`,
    { type: QueryTypes.SELECT }
  );
  for (const { id } of abertas) {
    const transaction = await postgres.transaction();
    try {
      await _finalizarSeCompleta(Number(id), local, transaction);
      await transaction.commit();
    } catch (erro) {
      if (!transaction.finished) await transaction.rollback().catch(() => {});
      throw erro;
    }
  }
  return reservasVencidas.length + pendentesVencidos.length;
}

async function _limparRetencao() {
  try {
    await postgres.query(
      `DELETE FROM "condominio-bh".tb_rel_envio_ocorrencia
        WHERE id IN (SELECT id FROM "condominio-bh".tb_rel_envio_ocorrencia
                      WHERE created_at < now() - make_interval(months => CAST(:meses AS integer))
                      ORDER BY id LIMIT CAST(:lote AS integer))`,
      { replacements: { meses: RETENCAO_MESES, lote: LOTE_RETENCAO }, type: QueryTypes.DELETE }
    );
  } catch (erro) {
    console.error(`[cron:${ROTINA}] falha na retenção (${erro && erro.name ? erro.name : 'erro'})`);
  }
}

// ------------------------------------------------------------------ reserva
async function _reservarUm() {
  const token = crypto.randomBytes(32).toString('base64url');
  const [trabalho] = await postgres.query(
    `UPDATE "condominio-bh".tb_rel_envio_trabalho
        SET status = 'reservado', token_digest = :token_digest, reservado_em = now(),
            expira_em = now() + make_interval(mins => CAST(:prazo AS integer))
      WHERE id = (
              SELECT t.id FROM "condominio-bh".tb_rel_envio_trabalho t
                JOIN "condominio-bh".tb_rel_envio_ocorrencia o ON o.id = t.id_ocorrencia
               WHERE t.status = 'pendente' AND o.status = 'aberta'
                 AND o.created_at >= now() - make_interval(hours => CAST(:horas AS integer))
               ORDER BY t.id
               LIMIT 1
               FOR UPDATE OF t SKIP LOCKED)
        AND status = 'pendente'
      RETURNING id, id_ocorrencia, id_condominio, id_destinatario, destinatario_digest, expira_em`,
    { replacements: { token_digest: _sha256(token), prazo: prazoMin(), horas: JANELA_PENDENTE_HORAS }, type: QueryTypes.SELECT }
  );
  return trabalho ? { ...trabalho, token } : null;
}

async function _contextoTrabalho(trabalho) {
  const [linha] = await postgres.query(
    `SELECT o.id_rel_config, o.relatorio, o.competencia::text AS competencia, o.periodo_inicio::text AS periodo_inicio,
            o.periodo_fim::text AS periodo_fim,
            c.nome AS nome_condominio, (c.ativo = true) AS condominio_ativo,
            d.nome AS destinatario_nome, d.email AS destinatario_email, COALESCE(d.ativo, true) AS destinatario_ativo,
            d.id_condominio AS destinatario_condominio, d.id_rel_config AS destinatario_config
       FROM "condominio-bh".tb_rel_envio_ocorrencia o
       JOIN "condominio-bh"."tb-condominios" c ON c.id = o.id_condominio
       LEFT JOIN "condominio-bh".tb_sgw_rel_destinatario d ON d.id = :id_destinatario
      WHERE o.id = :id_ocorrencia AND o.id_condominio = :id_condominio`,
    {
      replacements: { id_ocorrencia: trabalho.id_ocorrencia, id_condominio: trabalho.id_condominio, id_destinatario: trabalho.id_destinatario },
      type: QueryTypes.SELECT
    }
  );
  return linha || null;
}

async function _falharTrabalho(idTrabalho, codigo, local) {
  const transaction = await postgres.transaction();
  try {
    const [t] = await postgres.query(
      `UPDATE "condominio-bh".tb_rel_envio_trabalho
          SET status = 'falha', codigo = :codigo, concluido_em = now()
        WHERE id = :id AND status = 'reservado'
        RETURNING id_ocorrencia`,
      { replacements: { id: idTrabalho, codigo }, type: QueryTypes.SELECT, transaction }
    );
    if (t) await _finalizarSeCompleta(Number(t.id_ocorrencia), local, transaction);
    await transaction.commit();
  } catch (erro) {
    if (!transaction.finished) await transaction.rollback().catch(() => {});
    throw erro;
  }
}

/** Reserva o próximo trabalho válido e monta o pacote para o worker (dados lidos FORA de transação). */
async function _proximoTrabalho(local) {
  for (let tentativa = 0; tentativa < MAX_TENTATIVAS_RESERVA; tentativa += 1) {
    const trabalho = await _reservarUm();
    if (!trabalho) return null;
    let ctx;
    let relatorio;
    let email;
    let registros;
    try {
      ctx = await _contextoTrabalho(trabalho);
      relatorio = ctx ? normalizarRelatorio(ctx.relatorio) : null;
      email = ctx ? normalizarEmail(ctx.destinatario_email) : null;
      // Revalida no momento do envio: condomínio ativo, destinatário ainda ativo,
      // do mesmo condomínio/configuração e com o mesmo e-mail normalizado.
      const destinatarioOk = ctx && ctx.condominio_ativo && ctx.destinatario_ativo !== false
        && Number(ctx.destinatario_condominio) === Number(trabalho.id_condominio)
        && Number(ctx.destinatario_config) === Number(ctx.id_rel_config)
        && email && digestDestinatario(email) === trabalho.destinatario_digest;
      if (!relatorio || !destinatarioOk) {
        await _falharTrabalho(Number(trabalho.id), ctx && !ctx.condominio_ativo ? 'CONDOMINIO_INATIVO' : 'DESTINATARIO_INVALIDO', local);
        continue;
      }
      const filtro = { idCondominio: Number(trabalho.id_condominio), periodoInicio: ctx.periodo_inicio, periodoFim: ctx.periodo_fim, hoje: local.data };
      registros = await dados.listarRegistros(relatorio, filtro, maxRegistros());
    } catch (erro) {
      const sqlstate = _erroDeConfig(erro);
      if (!sqlstate) throw erro;
      // Erro nos dados desta configuração: encerra SÓ este trabalho (nada foi enviado) e segue.
      console.error(`[cron:${ROTINA}] trabalho=${Number(trabalho.id)} falhou por dados (SQLSTATE ${sqlstate})`);
      await _falharTrabalho(Number(trabalho.id), 'ERRO_DADOS_RELATORIO', local);
      continue;
    }
    if (registros.length === 0) {
      await _encerrarSemEnvio(Number(trabalho.id_ocorrencia), 'sem_dados', local);
      continue;
    }
    if (registros.length > maxRegistros() || Buffer.byteLength(JSON.stringify(registros), 'utf8') > maxBytes()) {
      await _encerrarSemEnvio(Number(trabalho.id_ocorrencia), 'excede_limite', local);
      continue;
    }

    const per = periodo(relatorio, { ano: Number(ctx.competencia.slice(0, 4)), mes: Number(ctx.competencia.slice(5, 7)) });
    return {
      id: Number(trabalho.id),
      token: trabalho.token,
      expira_em: new Date(trabalho.expira_em).toISOString(),
      relatorio,
      rotulo: ROTULOS[relatorio],
      competencia: ctx.competencia,
      periodo_inicio: ctx.periodo_inicio,
      periodo_fim: ctx.periodo_fim,
      assunto: assunto(relatorio, per),
      condominio: { id: Number(trabalho.id_condominio), nome: ctx.nome_condominio || null },
      destinatario: { nome: ctx.destinatario_nome || null, email },
      executado_em: local.texto,
      total_registros: registros.length,
      registros
    };
  }
  return null;
}

async function _contarPendentes() {
  const [linha] = await postgres.query(
    `SELECT count(*)::int AS total FROM "condominio-bh".tb_rel_envio_trabalho t
       JOIN "condominio-bh".tb_rel_envio_ocorrencia o ON o.id = t.id_ocorrencia
      WHERE t.status = 'pendente' AND o.status = 'aberta'`,
    { type: QueryTypes.SELECT }
  );
  return Number.parseInt(linha && linha.total, 10) || 0;
}

// ------------------------------------------------------------------ entrada
/**
 * Execução real: expira reservas vencidas, materializa as ocorrências elegíveis
 * nesta hora, reserva UM trabalho e o devolve. Simulação: só leitura.
 */
async function executar({ simular = false, agora = new Date() } = {}) {
  const local = agoraLocal(agora);
  const comp = competencia(local);
  const permitida = comp >= competenciaInicial();
  const resposta = { rotina: ROTINA, simulacao: Boolean(simular), agora_local: local.texto, competencia: comp };

  const expirados = simular ? 0 : await _expirar(local);
  const configs = permitida ? (await _configsAtivas()).filter((c) => elegivel(c, local)) : [];
  const destinatarios = await _destinatariosDe(configs.map((c) => Number(c.id)));

  const avaliados = [];
  let materializadas = 0;
  for (const config of configs) {
    let avaliacao;
    try {
      avaliacao = await _avaliarConfig(config, destinatarios, local, comp, { simular });
    } catch (erro) {
      const sqlstate = _erroDeConfig(erro);
      if (!sqlstate) throw erro;
      // Erro nos dados desta configuração: nada materializado (rollback); as demais seguem
      // e a próxima chamada da mesma hora tenta de novo.
      console.error(`[cron:${ROTINA}] config=${Number(config.id)} ignorada nesta chamada (SQLSTATE ${sqlstate})`);
      continue;
    }
    const { resumo, materializou } = avaliacao;
    avaliados.push(resumo);
    if (materializou) materializadas += 1;
  }

  if (simular) {
    resposta.competencia_permitida = permitida;
    resposta.elegiveis = avaliados;
    resposta.pendentes = await _contarPendentes();
    console.log(`[cron:${ROTINA}] simulação elegiveis=${avaliados.length}`);
    return resposta;
  }

  const trabalho = await _proximoTrabalho(local);
  await _limparRetencao();
  resposta.materializadas = materializadas;
  resposta.expirados = expirados;
  resposta.trabalho = trabalho;
  resposta.pendentes = await _contarPendentes();
  console.log(`[cron:${ROTINA}] materializadas=${materializadas} expirados=${expirados} trabalho=${trabalho ? trabalho.id : 'nenhum'} pendentes=${resposta.pendentes}`);
  return resposta;
}

class ErroResultado extends Error {
  constructor(status, codigo) {
    super(codigo);
    this.status = status;
    this.codigo = codigo;
  }
}

/**
 * Confirmação do worker. Idempotente para a mesma confirmação; conflito → 409.
 * Conclusão da ocorrência + histórico na MESMA transação.
 */
async function registrarResultado({ id_trabalho: idTrabalho, token, status, codigo = null }, { agora = new Date() } = {}) {
  if (!STATUS_RESULTADO.has(status)) throw new ErroResultado(400, 'status_invalido');
  const local = agoraLocal(agora);
  const transaction = await postgres.transaction();
  try {
    const [trabalho] = await postgres.query(
      `SELECT id, id_ocorrencia, status, codigo, token_digest, (expira_em < now()) AS vencido
         FROM "condominio-bh".tb_rel_envio_trabalho
        WHERE id = :id
        FOR UPDATE`,
      { replacements: { id: idTrabalho }, type: QueryTypes.SELECT, transaction }
    );
    if (!trabalho) throw new ErroResultado(404, 'trabalho_inexistente');
    if (!_tokenConfere(token, trabalho.token_digest)) throw new ErroResultado(403, 'token_invalido');

    if (trabalho.status !== 'reservado') {
      const mesmo = trabalho.status === status && (trabalho.codigo || null) === (codigo || null);
      if (mesmo) {
        await transaction.commit();
        return { id_trabalho: Number(trabalho.id), status, idempotente: true };
      }
      throw new ErroResultado(409, trabalho.codigo === 'RESERVA_EXPIRADA' ? 'reserva_expirada' : 'resultado_conflitante');
    }
    if (trabalho.vencido) {
      await postgres.query(
        `UPDATE "condominio-bh".tb_rel_envio_trabalho
            SET status = 'indeterminado', codigo = 'RESERVA_EXPIRADA', concluido_em = now()
          WHERE id = :id AND status = 'reservado'`,
        { replacements: { id: trabalho.id }, type: QueryTypes.UPDATE, transaction }
      );
      await _finalizarSeCompleta(Number(trabalho.id_ocorrencia), local, transaction);
      await transaction.commit();
      throw new ErroResultado(409, 'reserva_expirada');
    }

    await postgres.query(
      `UPDATE "condominio-bh".tb_rel_envio_trabalho
          SET status = :status, codigo = :codigo, concluido_em = now()
        WHERE id = :id AND status = 'reservado'`,
      { replacements: { id: trabalho.id, status, codigo }, type: QueryTypes.UPDATE, transaction }
    );
    await _finalizarSeCompleta(Number(trabalho.id_ocorrencia), local, transaction);
    await transaction.commit();
    return { id_trabalho: Number(trabalho.id), status, idempotente: false };
  } catch (erro) {
    if (!transaction.finished) await transaction.rollback().catch(() => {});
    throw erro;
  }
}

module.exports = {
  executar,
  registrarResultado,
  ErroResultado,
  ROTINA,
  STATUS_RESULTADO,
  _internos: { agoraLocal, ultimoDia, normalizarRelatorio, horaConfigurada, elegivel, competencia, periodo, assunto, classificarDestinatarios, competenciaInicial, maxRegistros, maxBytes, prazoMin, erroDeConfig: _erroDeConfig }
};
