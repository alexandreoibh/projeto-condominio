'use strict';

// Cron "lembrete de manutenção preventiva" (POST /api/cron/lembrete-manutencao-rotina).
// Disparado pelo crontab da VPS (diário 06:00, São Paulo); o processamento é todo aqui.
//
// - Elegíveis: rotinas ativas, fora de CONCLUIDA/CANCELADA, de condomínio
//   ativo, com proxima_execucao a exatamente 30, 15 ou 3 dias da data civil
//   de hoje em São Paulo (manutencaoConsultas.js). Nada na rotina é alterado.
// - Destinatários: síndicos/subsíndicos (perfis 3/4) ativos do PRÓPRIO
//   condomínio, e-mail válido, sem repetição (e-mail normalizado).
// - UMA mensagem por (manutenção elegível × e-mail) em tb_mensagens_fila
//   (módulo cron_lembrete_manutencao, template manutencao_lembrete).
//
// Deduplicação: tb_cron_envio (rotina, condomínio, digest, data local). O
// digest é um HMAC (namespace próprio) da tupla canônica [manutenção,
// condomínio, data prevista, marco, e-mail]: duas manutenções do mesmo
// condomínio geram lembretes distintos ao mesmo destinatário. Inserção da
// deduplicação e da fila no MESMO comando (CTE): conflito → nada enfileirado;
// falha na fila → deduplicação desfeita junto. Sem parâmetro de bypass. Entrega
// SMTP NÃO é exatamente uma vez (regida pela fila).
//
// Paginação: cursor "idCondominio:idRotina" (opaco para o PHP). Cada chamada
// processa até o orçamento de tempo ou de mensagens, sempre concluindo ao
// menos uma manutenção (progresso garantido); nenhuma manutenção elegível é
// pulada: o cursor só avança sobre manutenções já tratadas.
//
// Sem dados pessoais na resposta e nos logs (só contadores).

const crypto = require('crypto');
const { QueryTypes } = require('sequelize');
const postgres = require('../../database/postgres');
const { getJwtSecret } = require('../../helpers/segredos');
const { textoSeguro, linkManutencao, validarManutencaoLembrete } = require('../../helpers/templatesFila');
const { _internos: { dataLocalHoje, normalizarEmail } } = require('./lembreteAprovacaoPendente');
const consultas = require('./manutencaoConsultas');

const ROTINA = 'lembrete_manutencao';
const MODULO_FILA = 'cron_lembrete_manutencao';
const MAX_DESTINATARIOS_POR_CONDOMINIO = 50;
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
const loteManutencoes = () => _limiteEnv('CRON_MANUTENCAO_LOTE', consultas.LOTE_MANUTENCOES);
const maxMensagens = () => _limiteEnv('CRON_MANUTENCAO_MAX_MENSAGENS', MAX_MENSAGENS_POR_CHAMADA);
function tempoMaximoMs() {
  return Math.max(1000, Number.parseInt(process.env.CRON_TEMPO_MAX_MS, 10) || 20000);
}

/** "idCondominio:idRotina" → { idCondominio, idRotina } ou null. "" / undefined → início. */
function lerCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return { idCondominio: 0, idRotina: 0 };
  const m = typeof cursor === 'string' ? RE_CURSOR.exec(cursor) : null;
  if (!m) return null;
  const idCondominio = Number(m[1]);
  const idRotina = Number(m[2]);
  if (idCondominio > MAX_INT4 || idRotina > MAX_INT4) return null;
  return { idCondominio, idRotina };
}
const escreverCursor = (c) => `${c.idCondominio}:${c.idRotina}`;

/**
 * Erro específico dos DADOS de um envio (SQLSTATE classe 22 = data exception,
 * 23 = integridade). Só esses são isolados; conexão, permissão, schema,
 * recursos e erros de código derrubam a chamada (500).
 */
function erroDeDados(erro) {
  const codigo = String((erro && ((erro.original && erro.original.code) || (erro.parent && erro.parent.code))) || '');
  return /^2[23][0-9A-Z]{3}$/.test(codigo) ? codigo : null;
}

// HMAC com namespace próprio sobre a tupla canônica (JSON de array: sem
// ambiguidade de separadores). Mesmo formato de saída da aprovação (43 chars).
function digestLembrete({ idRotina, idCondominio, dataPrevistaIso, marco, email }) {
  const chave = crypto.createHmac('sha256', getJwtSecret()).update('cron-manutencao-dest:v1').digest();
  const canonico = JSON.stringify(['v1', Number(idRotina), Number(idCondominio), String(dataPrevistaIso), Number(marco), String(email)]);
  return crypto.createHmac('sha256', chave).update(canonico).digest('base64url').slice(0, 43);
}

const cortar = (texto, max) => Array.from(texto).slice(0, max).join('');
// Texto seguro cortado em `max` CODE POINTS (= mb_strlen do PHP) sem quebrar
// par surrogate: o corte UTF-16 de textoSeguro, com folga de 4×max, fica
// sempre além do ponto de corte final.
function _texto(valor, max) {
  const limpo = textoSeguro(valor, max * 4);
  return limpo === null ? null : cortar(limpo, max);
}

// Textos do cron PHP legado (compose_marco_mensagem), com acentuação.
function textos(marco, rotinaNome, fornecedorNome, dataPrevista) {
  const fornecedor = fornecedorNome || 'o fornecedor responsável';
  if (marco === 30) {
    return {
      assunto: `🔧 Manutenção "${rotinaNome}" em 30 dias`,
      titulo: 'Manutenção programada se aproxima',
      mensagem: `A manutenção "${rotinaNome}" está programada para ${dataPrevista}. Você tem 30 dias para planejar e acionar ${fornecedor}.`
    };
  }
  if (marco === 15) {
    return {
      assunto: `🔧 Manutenção "${rotinaNome}" em 15 dias`,
      titulo: 'Faltam 15 dias para a manutenção',
      mensagem: `Faltam 15 dias para a manutenção "${rotinaNome}" (prevista para ${dataPrevista}). Certifique-se de que ${fornecedor} já foi contatado.`
    };
  }
  return {
    assunto: `🔧 Manutenção "${rotinaNome}" em 3 dias - Ação necessária`,
    titulo: 'Atenção: manutenção em 3 dias',
    mensagem: `Atenção: a manutenção "${rotinaNome}" está prevista para ${dataPrevista} — faltam apenas 3 dias. Confirme com urgência o agendamento com ${fornecedor}.`
  };
}

/** Payload v1 (sanitizado) + assunto da fila, ou null se inválido. */
function montarMensagem(linha) {
  const marco = Number(linha.marco_dias);
  const rotinaNome = _texto(linha.nome_rotina, 150) || 'Rotina de manutenção';
  const fornecedorNome = _texto(linha.fornecedor_nome, 200);
  const dataPrevista = /^\d{2}\/\d{2}\/\d{4}$/.test(linha.data_prevista || '') ? linha.data_prevista : null;
  if (!consultas.MARCOS.includes(marco) || !dataPrevista) return null;
  const t = textos(marco, rotinaNome, fornecedorNome, dataPrevista);
  const payload = {
    versao: 1,
    condominio_nome: _texto(linha.condominio_nome, 200) || 'Condomínio',
    rotina_nome: rotinaNome,
    tipo_nome: _texto(linha.nome_tipo, 100),
    local: _texto(linha.local_rotina, 150),
    fornecedor_nome: fornecedorNome,
    data_prevista: dataPrevista,
    dias_restantes: marco,
    titulo: t.titulo,
    mensagem: _texto(t.mensagem, 600),
    link: linkManutencao()
  };
  if (!validarManutencaoLembrete(payload)) return null;
  return { payload, assunto: cortar(t.assunto, 150), mensagem: payload.mensagem };
}

// Deduplicação + enfileiramento num único comando (atômico).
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
        rotina: ROTINA,
        id_condominio: idCondominio,
        digest,
        data_local: dataLocal,
        id_usuario_destino: idUsuario,
        mensagem_bruta: mensagem,
        modulo: MODULO_FILA,
        assunto,
        payload: JSON.stringify(payload)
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

// Retenção SÓ desta rotina. Seguro: a tupla (manutenção, data prevista, marco)
// só é elegível num único dia, então apagar após 30 dias não permite reenvio.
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

// Por condomínio: { excedido, destinatarios: [{ idUsuario, email }] } únicos por e-mail normalizado.
function _destinatariosPorCondominio(linhas, max) {
  const brutos = new Map();
  for (const linha of linhas || []) {
    const id = Number(linha.id_condominio);
    if (!brutos.has(id)) brutos.set(id, []);
    brutos.get(id).push(linha);
  }
  const resultado = new Map();
  for (const [id, lista] of brutos) {
    if (lista.length > max) {
      resultado.set(id, { excedido: true, destinatarios: [] });
      continue;
    }
    const porEmail = new Map();
    for (const linha of lista) {
      const email = normalizarEmail(linha.email);
      if (email && !porEmail.has(email)) porEmail.set(email, { idUsuario: Number(linha.id), email });
    }
    resultado.set(id, { excedido: false, destinatarios: [...porEmail.values()] });
  }
  return resultado;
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
  const lote = loteManutencoes();
  const dataLocal = dataLocalHoje(agora);
  const resumo = {
    rotina: ROTINA,
    simulacao: Boolean(simular),
    data_local: dataLocal,
    completo: false,
    proximo_cursor: null,
    manutencoes_avaliadas: 0,
    manutencoes_sem_destinatario: 0,
    manutencoes_destinatarios_excedidos: 0,
    mensagens_enfileiradas: 0,
    mensagens_previstas: 0,
    ignoradas_dedup: 0,
    falhas: 0
  };

  let posicao = { ...posicaoInicial };
  let tentativas = 0;
  let processou = false;
  // Só interrompe depois de concluir ao menos uma manutenção nesta chamada:
  // com completo:false, proximo_cursor é sempre maior que o recebido.
  const deveParar = (proximas) => processou
    && (Date.now() - inicio >= limiteMs || tentativas + proximas > limiteMensagens);

  // Erro de consulta (página ou destinatários) não é "nada elegível":
  // propaga para a rota responder 500 com o cursor recebido.
  for (;;) {
    if (deveParar(0)) { resumo.proximo_cursor = escreverCursor(posicao); break; }
    const pagina = await consultas.consultarManutencoes(dataLocal, posicao, lote);
    if (!pagina || pagina.length === 0) { resumo.completo = true; break; }

    const ids = [...new Set(pagina.map((m) => Number(m.id_condominio)))];
    const porCondominio = _destinatariosPorCondominio(
      await consultas.consultarDestinatarios(ids, MAX_DESTINATARIOS_POR_CONDOMINIO),
      MAX_DESTINATARIOS_POR_CONDOMINIO
    );

    let interrompido = false;
    for (const linha of pagina) {
      const idCondominio = Number(linha.id_condominio);
      const idRotina = Number(linha.id_rotina_manutencao);
      const grupo = porCondominio.get(idCondominio) || { excedido: false, destinatarios: [] };
      if (deveParar(grupo.destinatarios.length)) { interrompido = true; break; }
      resumo.manutencoes_avaliadas += 1;

      if (grupo.excedido) {
        // Anomalia: não envia a uma parte dos destinatários. Explícito no resumo e no log.
        resumo.manutencoes_destinatarios_excedidos += 1;
        console.error(`[cron:${ROTINA}] condomínio id=${idCondominio} com mais de ${MAX_DESTINATARIOS_POR_CONDOMINIO} destinatários; manutenção id=${idRotina} não enviada`);
      } else if (grupo.destinatarios.length === 0) {
        resumo.manutencoes_sem_destinatario += 1;
      } else {
        const msg = montarMensagem(linha);
        if (!msg) {
          console.error(`[cron:${ROTINA}] payload inválido (manutenção id=${idRotina})`);
          resumo.falhas += 1;
        } else {
          for (const destinatario of grupo.destinatarios) {
            tentativas += 1;
            const digest = digestLembrete({
              idRotina, idCondominio, dataPrevistaIso: linha.data_prevista_iso, marco: Number(linha.marco_dias), email: destinatario.email
            });
            try {
              if (simular) {
                if (await _jaEnviado({ idCondominio, digest, dataLocal })) resumo.ignoradas_dedup += 1;
                else resumo.mensagens_previstas += 1;
                continue;
              }
              const enfileirou = await _enfileirar({
                idCondominio, idUsuario: destinatario.idUsuario, digest, dataLocal,
                assunto: msg.assunto, mensagem: msg.mensagem, payload: msg.payload
              });
              if (enfileirou) resumo.mensagens_enfileiradas += 1;
              else resumo.ignoradas_dedup += 1;
            } catch (erro) {
              const sqlstate = erroDeDados(erro);
              if (!sqlstate) throw erro;
              console.error(`[cron:${ROTINA}] falha ao enfileirar (manutenção id=${idRotina}, SQLSTATE ${sqlstate})`);
              resumo.falhas += 1;
            }
          }
        }
      }
      posicao = { idCondominio, idRotina };
      processou = true;
    }

    if (interrompido) { resumo.proximo_cursor = escreverCursor(posicao); break; }
    if (pagina.length < lote) { resumo.completo = true; break; }
  }

  if (!simular) await limparRetencao();

  console.log(`[cron:${ROTINA}] ${JSON.stringify({ ...resumo, rotina: undefined })}`);
  return resumo;
}

module.exports = {
  executar,
  lerCursor,
  ROTINA,
  MODULO_FILA,
  MAX_DESTINATARIOS_POR_CONDOMINIO,
  MAX_MENSAGENS_POR_CHAMADA,
  _internos: { digestLembrete, montarMensagem, textos, erroDeDados, escreverCursor, maxMensagens, loteManutencoes }
};
