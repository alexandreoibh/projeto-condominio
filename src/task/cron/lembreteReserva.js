'use strict';

// Cron "lembrete de reserva" (POST /api/cron/lembrete-reserva). Disparado pelo
// crontab da VPS (diário 11:30, São Paulo); é a ÚNICA origem do lembrete (o
// node-cron legado src/task/lembreteReserva.js foi removido).
//
// - Elegíveis: reservas com data civil = hoje (SP) + 3 dias, status 1/2/3,
//   condomínio ativo, espaço e morador do mesmo condomínio (reservaConsultas.js).
// - Destinatários: o morador responsável (obrigatório: sem e-mail válido a
//   reserva é ignorada, como no legado) e os síndicos/subsíndicos ativos do
//   mesmo condomínio. UMA mensagem por e-mail normalizado, sem CC/BCC.
// - Deduplicação em tb_cron_envio (HMAC com namespace próprio da tupla
//   [reserva, condomínio, data da reserva, antecedência, e-mail]) no MESMO
//   comando que a fila (CTE). Sem bypass; entrega SMTP não é exatamente uma vez.
// - Uma reserva nunca é dividida entre chamadas: o orçamento de tempo e de
//   mensagens só é verificado entre reservas.
// - Antes do envio, a fila revalida reserva, detalhes e destinatário
//   (revalidar(), chamado via helpers/destinatarioCron.js).
//
// Sem dados pessoais na resposta e nos logs (só contadores e ids).

const crypto = require('crypto');
const { QueryTypes } = require('sequelize');
const postgres = require('../../database/postgres');
const { getJwtSecret } = require('../../helpers/segredos');
const { textoSeguro, linkReserva, validarReservaLembrete, separarReservaInterno } = require('../../helpers/templatesFila');
const { _internos: { dataLocalHoje, normalizarEmail } } = require('./lembreteAprovacaoPendente');
const { consultarDestinatarios } = require('./manutencaoConsultas');
const consultas = require('./reservaConsultas');

const ROTINA = 'lembrete_reserva';
const MODULO_FILA = 'cron_lembrete_reserva';
const DIAS_ANTECEDENCIA = 3;
const MAX_SINDICOS_POR_CONDOMINIO = 50;
const MAX_MENSAGENS_POR_CHAMADA = 500;
const RETENCAO_DIAS = 30;
const LOTE_RETENCAO = 500;
const RE_CURSOR = /^(\d{1,10}):(\d{1,10})$/;
const MAX_INT4 = 2147483647;

// Overrides por env só podem REDUZIR os limites (usados em testes).
function _limiteEnv(nome, padrao) {
  const valor = Number.parseInt(process.env[nome], 10);
  return Number.isInteger(valor) && valor > 0 && valor < padrao ? valor : padrao;
}
const loteReservas = () => _limiteEnv('CRON_RESERVA_LOTE', consultas.LOTE_RESERVAS);
const maxMensagens = () => _limiteEnv('CRON_RESERVA_MAX_MENSAGENS', MAX_MENSAGENS_POR_CHAMADA);
// Orçamento por chamada: 1–20 s. A env só pode REDUZIR (sem env, 0 ou inválida → 20 s).
const TEMPO_MAX_PADRAO_MS = 20000;
function tempoMaximoMs() {
  const valor = Number.parseInt(process.env.CRON_TEMPO_MAX_MS, 10) || TEMPO_MAX_PADRAO_MS;
  return Math.min(TEMPO_MAX_PADRAO_MS, Math.max(1000, valor));
}

// Relógio da revalidação (substituível só em testes).
const relogio = { agora: () => new Date() };

/** Data civil ISO + n dias (aritmética em UTC sobre a data, sem fuso). */
function somarDias(iso, dias) {
  const [a, m, d] = iso.split('-').map(Number);
  const data = new Date(Date.UTC(a, m - 1, d + dias));
  return data.toISOString().slice(0, 10);
}

/** "idCondominio:idReserva" → { idCondominio, idReserva } ou null. Vazio → início. */
function lerCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return { idCondominio: 0, idReserva: 0 };
  const m = typeof cursor === 'string' ? RE_CURSOR.exec(cursor) : null;
  if (!m) return null;
  const idCondominio = Number(m[1]);
  const idReserva = Number(m[2]);
  if (idCondominio > MAX_INT4 || idReserva > MAX_INT4) return null;
  return { idCondominio, idReserva };
}
const escreverCursor = (c) => `${c.idCondominio}:${c.idReserva}`;

function erroDeDados(erro) {
  const codigo = String((erro && ((erro.original && erro.original.code) || (erro.parent && erro.parent.code))) || '');
  return /^2[23][0-9A-Z]{3}$/.test(codigo) ? codigo : null;
}

function digestLembrete({ idReserva, idCondominio, dataReservaIso, email }) {
  const chave = crypto.createHmac('sha256', getJwtSecret()).update('cron-reserva-dest:v1').digest();
  const canonico = JSON.stringify(['v1', Number(idReserva), Number(idCondominio), String(dataReservaIso), DIAS_ANTECEDENCIA, String(email)]);
  return crypto.createHmac('sha256', chave).update(canonico).digest('base64url').slice(0, 43);
}

const cortar = (texto, max) => Array.from(texto).slice(0, max).join('');
// Texto seguro cortado em `max` CODE POINTS sem quebrar par surrogate.
function _texto(valor, max) {
  const limpo = textoSeguro(valor, max * 4);
  return limpo === null ? null : cortar(limpo, max);
}

const _flag = (v) => v === true || v === 1 || v === '1' || v === 't' || v === 'true';
/** Regras legadas: "Dia inteiro" se modo_sala = dia_inteiro, os 3 períodos ou nenhum. */
function periodoTexto(linha) {
  const periodos = [];
  if (_flag(linha.periodo_manha)) periodos.push('Manhã');
  if (_flag(linha.periodo_tarde)) periodos.push('Tarde');
  if (_flag(linha.periodo_noite)) periodos.push('Noite');
  if (String(linha.modo_sala || '').trim().toLowerCase() === 'dia_inteiro' || periodos.length === 0 || periodos.length === 3) return 'Dia inteiro';
  return periodos.join(', ');
}

function unidadeTexto(linha) {
  const bloco = _texto(linha.morador_bloco, 20);
  const apto = _texto(linha.morador_apartamento, 20);
  const rotulo = _texto(linha.escrita_bloco, 15) || 'Bloco';
  const partes = [];
  if (bloco) partes.push(`${rotulo} ${bloco}`);
  if (apto) partes.push(`Apto ${apto}`);
  return partes.length ? partes.join(' ') : null;
}

function textos(papel, situacao, { espaco, data, periodo, morador, unidade }) {
  const quem = unidade ? `${morador} (${unidade})` : morador;
  if (papel === 'morador') {
    return situacao === 'confirmada'
      ? {
        titulo: `Sua reserva está próxima, dia ${data}!`,
        mensagem: `Olá, ${morador}! Passando para lembrar que sua reserva de ${espaco} está marcada para ${data} (${periodo}). Confira os detalhes e respeite as regras do espaço.`
      }
      : {
        titulo: `Sua solicitação de reserva para ${data} aguarda aprovação`,
        mensagem: `Olá, ${morador}! Sua solicitação de reserva de ${espaco} para ${data} (${periodo}) ainda aguarda aprovação do síndico.`
      };
  }
  return situacao === 'confirmada'
    ? {
      titulo: `Reserva confirmada para ${data}`,
      mensagem: `A reserva de ${espaco} feita por ${quem} está marcada para ${data} (${periodo}).`
    }
    : {
      titulo: `Reserva aguardando aprovação para ${data}`,
      mensagem: `A solicitação de reserva de ${espaco} feita por ${quem} para ${data} (${periodo}) ainda aguarda aprovação.`
    };
}

/** Payload v1 (sanitizado) + assunto, ou null se inválido. Usado no enfileiramento E na revalidação. */
function montarMensagem(linha, papel) {
  const data = /^\d{2}\/\d{2}\/\d{4}$/.test(linha.data_reserva || '') ? linha.data_reserva : null;
  const codigo = Number(linha.id_reserva);
  const status = Number(linha.status);
  if (!data || !Number.isSafeInteger(codigo) || !consultas.STATUS_ELEGIVEIS.includes(status)) return null;
  if (papel !== 'morador' && papel !== 'sindico') return null;
  const situacao = status === consultas.STATUS_CONFIRMADA ? 'confirmada' : 'aguardando_aprovacao';
  const espaco = _texto(linha.espaco_nome, 150) || 'Espaço comum';
  const morador = _texto([linha.morador_nome, linha.morador_sobrenome].filter(Boolean).join(' '), 150) || 'Morador';
  const unidade = unidadeTexto(linha);
  const periodo = periodoTexto(linha);
  const t = textos(papel, situacao, { espaco, data, periodo, morador, unidade });
  const payload = {
    versao: 1,
    papel,
    situacao,
    condominio_nome: _texto(linha.condominio_nome, 200) || 'Condomínio',
    espaco_nome: espaco,
    data_reserva: data,
    periodo,
    morador_nome: morador,
    unidade,
    codigo_reserva: codigo,
    dias_restantes: DIAS_ANTECEDENCIA,
    titulo: _texto(t.titulo, 120),
    mensagem: _texto(t.mensagem, 600),
    link: linkReserva()
  };
  if (!validarReservaLembrete(payload)) return null;
  const assunto = papel === 'morador'
    ? `Lembrete de reserva ${data}: sua data se aproxima - ${espaco}`
    : `Lembrete de reserva ${data} - ${espaco}`;
  return { payload, assunto: cortar(assunto, 150), mensagem: payload.mensagem };
}

/** Payload ARMAZENADO na fila: externo + _controle; null se não passar na validação interna. */
function payloadArmazenado(payloadExterno, linha) {
  const interno = {
    ...payloadExterno,
    _controle: { versao: 1, id_espaco: Number(linha.id_espaco), id_usuario: Number(linha.id_usuario) }
  };
  return separarReservaInterno(interno) ? interno : null;
}

async function _enfileirar({ idCondominio, idUsuario, digest, dataLocal, assunto, mensagem, payload }) {
  const linhas = await postgres.query(
    `WITH dedup AS (
       INSERT INTO "condominio-bh".tb_cron_envio (rotina, id_condominio, destinatario_digest, data_local)
       VALUES (:rotina, :id_condominio, :digest, CAST(:data_local AS date))
       ON CONFLICT DO NOTHING
       RETURNING 1
     ), fila AS (
       INSERT INTO "condominio-bh".tb_mensagens_fila (
         id_condominio, id_usuario_criacao, id_usuario_destino, tipo, mensagem_bruta,
         modulo, assunto, payload, status, created_at, updated_at
       )
       SELECT :id_condominio, NULL, :id_usuario_destino, 'email', :mensagem_bruta,
              :modulo, :assunto, CAST(:payload AS jsonb), 1, NOW(), NOW()
         FROM dedup
       RETURNING id
     )
     SELECT id FROM fila`,
    {
      replacements: {
        rotina: ROTINA, id_condominio: idCondominio, digest, data_local: dataLocal, id_usuario_destino: idUsuario,
        mensagem_bruta: mensagem, modulo: MODULO_FILA, assunto, payload: JSON.stringify(payload)
      },
      type: QueryTypes.SELECT
    }
  );
  return Boolean(linhas && linhas[0]);
}

async function _jaEnviado({ idCondominio, digest, dataLocal }) {
  const linhas = await postgres.query(
    `SELECT 1 AS existe FROM "condominio-bh".tb_cron_envio
      WHERE rotina = :rotina AND id_condominio = :id_condominio
        AND destinatario_digest = :digest AND data_local = CAST(:data_local AS date)`,
    { replacements: { rotina: ROTINA, id_condominio: idCondominio, digest, data_local: dataLocal }, type: QueryTypes.SELECT }
  );
  return Boolean(linhas && linhas[0]);
}

// Retenção SÓ desta rotina: a tupla (reserva, data, antecedência) só é elegível num dia.
async function limparRetencao() {
  try {
    await postgres.query(
      `DELETE FROM "condominio-bh".tb_cron_envio
        WHERE ctid IN (
          SELECT ctid FROM "condominio-bh".tb_cron_envio
           WHERE rotina = :rotina
             AND created_at < now() - make_interval(days => CAST(:dias AS integer))
           LIMIT CAST(:lote AS integer)
        )`,
      { replacements: { rotina: ROTINA, dias: RETENCAO_DIAS, lote: LOTE_RETENCAO }, type: QueryTypes.DELETE }
    );
  } catch (erro) {
    console.error(`[cron:${ROTINA}] falha na retenção de tb_cron_envio (${erro && erro.name ? erro.name : 'erro'})`);
  }
}

function _sindicosPorCondominio(linhas) {
  const brutos = new Map();
  for (const linha of linhas || []) {
    const id = Number(linha.id_condominio);
    if (!brutos.has(id)) brutos.set(id, []);
    brutos.get(id).push(linha);
  }
  const resultado = new Map();
  for (const [id, lista] of brutos) {
    if (lista.length > MAX_SINDICOS_POR_CONDOMINIO) { resultado.set(id, { excedido: true, lista: [] }); continue; }
    resultado.set(id, { excedido: false, lista: lista.map((l) => ({ idUsuario: Number(l.id), email: normalizarEmail(l.email) })).filter((s) => s.email) });
  }
  return resultado;
}

/** Destinatários únicos por e-mail; o morador vem primeiro e prevalece. */
function destinatariosDaReserva(linha, grupo) {
  const emailMorador = normalizarEmail(linha.morador_email);
  if (!emailMorador) return null;
  const lista = [{ papel: 'morador', idUsuario: Number(linha.id_usuario), email: emailMorador }];
  const vistos = new Set([emailMorador]);
  for (const s of (grupo && !grupo.excedido ? grupo.lista : [])) {
    if (vistos.has(s.email)) continue;
    vistos.add(s.email);
    lista.push({ papel: 'sindico', idUsuario: s.idUsuario, email: s.email });
  }
  return lista;
}

/**
 * @param {{ simular?: boolean, cursor?: string, agora?: Date }} opcoes
 * `agora` existe só para testes; a rota nunca o repassa.
 */
async function executar({ simular = false, cursor, agora = new Date() } = {}) {
  const posicaoInicial = lerCursor(cursor);
  if (!posicaoInicial) throw new TypeError('Cursor inválido');
  const inicio = Date.now();
  const limiteMs = tempoMaximoMs();
  const limiteMensagens = maxMensagens();
  const lote = loteReservas();
  const dataLocal = dataLocalHoje(agora);
  const dataAlvo = somarDias(dataLocal, DIAS_ANTECEDENCIA);
  const resumo = {
    rotina: ROTINA,
    simulacao: Boolean(simular),
    data_local: dataLocal,
    data_reserva_alvo: dataAlvo,
    completo: false,
    proximo_cursor: null,
    reservas_avaliadas: 0,
    reservas_sem_morador_email: 0,
    reservas_sindicos_excedidos: 0,
    mensagens_enfileiradas: 0,
    mensagens_previstas: 0,
    ignoradas_dedup: 0,
    falhas: 0
  };

  let posicao = { ...posicaoInicial };
  let tentativas = 0;
  let processou = false;
  const deveParar = (proximas) => processou
    && (Date.now() - inicio >= limiteMs || tentativas + proximas > limiteMensagens);

  for (;;) {
    if (deveParar(0)) { resumo.proximo_cursor = escreverCursor(posicao); break; }
    const pagina = await consultas.consultarReservas(dataAlvo, posicao, lote);
    if (!pagina || pagina.length === 0) { resumo.completo = true; break; }

    const ids = [...new Set(pagina.map((r) => Number(r.id_condominio)))];
    const sindicos = _sindicosPorCondominio(await consultarDestinatarios(ids, MAX_SINDICOS_POR_CONDOMINIO));

    let interrompido = false;
    for (const linha of pagina) {
      const idCondominio = Number(linha.id_condominio);
      const idReserva = Number(linha.id_reserva);
      const grupo = sindicos.get(idCondominio) || { excedido: false, lista: [] };
      const destinatarios = destinatariosDaReserva(linha, grupo);
      if (deveParar(destinatarios ? destinatarios.length : 0)) { interrompido = true; break; }
      resumo.reservas_avaliadas += 1;

      if (!destinatarios) {
        resumo.reservas_sem_morador_email += 1;
      } else {
        if (grupo.excedido) {
          resumo.reservas_sindicos_excedidos += 1;
          console.error(`[cron:${ROTINA}] condomínio id=${idCondominio} com mais de ${MAX_SINDICOS_POR_CONDOMINIO} síndicos; reserva id=${idReserva} só para o morador`);
        }
        const mensagens = { morador: montarMensagem(linha, 'morador'), sindico: montarMensagem(linha, 'sindico') };
        for (const destinatario of destinatarios) {
          tentativas += 1;
          const msg = mensagens[destinatario.papel];
          // Formato armazenado: 14 campos externos + bloco interno _controle (nunca vai ao PHP).
          const payloadInterno = msg ? payloadArmazenado(msg.payload, linha) : null;
          if (!msg || !payloadInterno) {
            console.error(`[cron:${ROTINA}] payload inválido (reserva id=${idReserva})`);
            resumo.falhas += 1;
            continue;
          }
          const digest = digestLembrete({ idReserva, idCondominio, dataReservaIso: linha.data_reserva_iso, email: destinatario.email });
          try {
            if (simular) {
              if (await _jaEnviado({ idCondominio, digest, dataLocal })) resumo.ignoradas_dedup += 1;
              else resumo.mensagens_previstas += 1;
              continue;
            }
            const enfileirou = await _enfileirar({
              idCondominio, idUsuario: destinatario.idUsuario, digest, dataLocal,
              assunto: msg.assunto, mensagem: msg.mensagem, payload: payloadInterno
            });
            if (enfileirou) resumo.mensagens_enfileiradas += 1;
            else resumo.ignoradas_dedup += 1;
          } catch (erro) {
            const sqlstate = erroDeDados(erro);
            if (!sqlstate) throw erro;
            console.error(`[cron:${ROTINA}] falha ao enfileirar (reserva id=${idReserva}, SQLSTATE ${sqlstate})`);
            resumo.falhas += 1;
          }
        }
      }
      posicao = { idCondominio, idReserva };
      processou = true;
    }

    if (interrompido) { resumo.proximo_cursor = escreverCursor(posicao); break; }
    if (pagina.length < lote) { resumo.completo = true; break; }
  }

  if (!simular) await limparRetencao();

  console.log(`[cron:${ROTINA}] ${JSON.stringify({ ...resumo, rotina: undefined })}`);
  return resumo;
}

// ------------------------------------------------- revalidação antes do envio
const CAMPOS_COMPARADOS = [
  'versao', 'papel', 'situacao', 'condominio_nome', 'espaco_nome', 'data_reserva', 'periodo',
  'morador_nome', 'unidade', 'codigo_reserva', 'dias_restantes', 'titulo', 'mensagem', 'link'
];

/**
 * Revalida um item da fila deste módulo. Retorna { email } (e-mail ATUAL normalizado)
 * ou { falha } com código sanitizado. Erros de banco propagam (a fila marca
 * ERRO_PREPARACAO, sem envio).
 */
async function revalidar(item) {
  // Fail closed: sem bloco _controle válido (ou externo inválido) não há envio.
  const separado = separarReservaInterno(item.payload);
  if (!separado) return { falha: 'PAYLOAD_INVALIDO' };
  const { dados, controle } = separado;
  // Reserva no dia atual (SP) ou no passado: o lembrete perdeu o sentido; não envia.
  const [dia, mes, ano] = dados.data_reserva.split('/');
  if (`${ano}-${mes}-${dia}` <= dataLocalHoje(relogio.agora())) return { falha: 'RESERVA_LEMBRETE_EXPIRADO' };
  const idCondominio = Number(item.id_condominio);
  const idDestino = Number(item.id_usuario_destino);
  const linha = await consultas.consultarReservaAtual(dados.codigo_reserva, idCondominio);
  if (!linha || !normalizarEmail(linha.morador_email)) return { falha: 'RESERVA_NAO_ELEGIVEL' };
  // Espaço ou morador responsável trocados (mesmo com nomes/unidade idênticos).
  if (controle.id_espaco !== Number(linha.id_espaco) || controle.id_usuario !== Number(linha.id_usuario)) {
    return { falha: 'RESERVA_ALTERADA' };
  }

  let email;
  if (dados.papel === 'morador') {
    if (Number(linha.id_usuario) !== idDestino) return { falha: 'DESTINATARIO_NAO_AUTORIZADO' };
    email = normalizarEmail(linha.morador_email);
  } else {
    const sindico = await consultas.consultarSindicoAtual(idDestino, idCondominio);
    email = sindico ? normalizarEmail(sindico.email) : null;
    if (!email) return { falha: 'DESTINATARIO_NAO_AUTORIZADO' };
  }

  const atual = montarMensagem(linha, dados.papel);
  if (!atual || CAMPOS_COMPARADOS.some((campo) => atual.payload[campo] !== dados[campo])) {
    return { falha: 'RESERVA_ALTERADA' };
  }
  return { email };
}

module.exports = {
  executar,
  revalidar,
  lerCursor,
  ROTINA,
  MODULO_FILA,
  MAX_SINDICOS_POR_CONDOMINIO,
  MAX_MENSAGENS_POR_CHAMADA,
  _internos: { somarDias, digestLembrete, montarMensagem, payloadArmazenado, periodoTexto, unidadeTexto, destinatariosDaReserva, erroDeDados, maxMensagens, tempoMaximoMs, relogio }
};
