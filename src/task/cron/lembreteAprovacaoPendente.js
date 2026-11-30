'use strict';

// Cron "lembrete de aprovação pendente" (POST /api/cron/lembrete-aprovacao-pendente).
// Disparado pelo crontab da VPS (diário 19h); o processamento é todo aqui.
//
// Para cada condomínio ativo, em lotes por id (cursor):
//   - todas as reservas pendentes (inclusive eventos passados): status 1
//     (Em andamento) e 2 (Em Reserva), como no cron original;
//   - síndicos/subsíndicos (perfis 3/4) ativos do PRÓPRIO condomínio, com
//     e-mail válido, sem duplicidade;
//   - um payload consolidado por condomínio e UMA mensagem por destinatário
//     em tb_mensagens_fila (processada pela fila existente, sem alterações).
//
// Deduplicação: tb_cron_envio (rotina, condomínio, HMAC do e-mail, data local
// de São Paulo), inserida no MESMO comando que a fila (CTE): conflito → nada
// é enfileirado; falha na fila → a deduplicação é desfeita junto. Não há
// parâmetro para ignorar a deduplicação. Entrega externa NÃO é exatamente uma
// vez: o reenvio/indeterminação continua regido pela fila.
//
// Sem dados pessoais na resposta e nos logs (só contadores).

const crypto = require('crypto');
const { QueryTypes } = require('sequelize');
const postgres = require('../../database/postgres');
const { getJwtSecret } = require('../../helpers/segredos');
const { textoSeguro, linkAprovacao, validarAprovacaoPendente, MAX_PEDIDOS, PAYLOAD_MAX_BYTES } = require('../../helpers/templatesFila');

const ROTINA = 'lembrete_aprovacao';
const MODULO_FILA = 'cron_aprovacao_pendente';
const FUSO = 'America/Sao_Paulo';
const LOTE_CONDOMINIOS = 50;
const RETENCAO_DIAS = 30;
const LOTE_RETENCAO = 500;
// tb_status_tratamento (confirmado no Neon em 30/11/2026): 1 Em andamento,
// 2 Em Reserva, 3 Reservado, 4 Reprovado, 5 Cancelado. Pendentes de
// aprovação = 1 e 2, como no cron PHP original.
const STATUS_PENDENTES = [1, 2];
const EMAIL_VALIDO = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]{2,}$/;

function tempoMaximoMs() {
  return Math.max(1000, Number.parseInt(process.env.CRON_TEMPO_MAX_MS, 10) || 20000);
}

// Data civil de hoje em São Paulo (YYYY-MM-DD).
function dataLocalHoje(agora = new Date()) {
  const partes = new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(agora);
  const get = (tipo) => partes.find((p) => p.type === tipo).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function normalizarEmail(email) {
  const valor = String(email || '').trim().toLowerCase();
  if (!valor || valor.length > 254 || !EMAIL_VALIDO.test(valor)) return null;
  return valor;
}

function digestDestinatario(emailNormalizado) {
  const chave = crypto.createHmac('sha256', getJwtSecret()).update('cron-dest:v1').digest();
  return crypto.createHmac('sha256', chave).update(emailNormalizado).digest('base64url').slice(0, 43);
}

const FORMATO_BRL = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
function brl(valor) {
  const numero = Number(valor);
  if (valor === null || valor === undefined || valor === '' || !Number.isFinite(numero) || numero <= 0) return null;
  return FORMATO_BRL.format(numero).replace(/\s/g, ' ');
}

function cortar(texto, max) {
  return Array.from(texto).slice(0, max).join('');
}

function montarPayload(condominio, pedidos, total) {
  const rotulo = textoSeguro(condominio.escrita_bloco, 20) || 'Bloco';
  const itens = pedidos.slice(0, MAX_PEDIDOS).map((p) => ({
    unidade_rotulo: rotulo,
    bloco: textoSeguro(p.bloco, 40),
    apartamento: textoSeguro(p.apartamento, 40),
    morador_nome: textoSeguro(p.morador_nome, 150) || 'Morador não identificado',
    espaco_nome: textoSeguro(p.espaco_nome, 150) || 'Espaço não identificado',
    taxa_reserva: brl(p.taxa_reserva),
    custo_limpeza: brl(p.custo_limpeza),
    data_solicitacao: /^\d{2}\/\d{2}\/\d{4}$/.test(p.data_solicitacao || '') ? p.data_solicitacao : null,
    data_evento: p.data_evento
  }));
  return _ajustarAoLimite({
    versao: 1,
    condominio_nome: textoSeguro(condominio.nome, 200) || 'Condomínio',
    total_pendentes: total,
    pedidos_omitidos: total - itens.length,
    link: linkAprovacao(),
    pedidos: itens
  });
}

const _bytes = (valor) => Buffer.byteLength(JSON.stringify(valor), 'utf8');

// Mantém o MAIOR prefixo de pedidos (mais antigos primeiro) cujo payload
// completo caiba em `limite` bytes UTF-8 de JSON.stringify — o mesmo critério
// do validador e do PHP. Sem serializar o payload a cada tentativa: mede a
// base uma vez e cada item uma vez; o tamanho com n itens é
//   base + Σ itens[0..n-1] + (n-1 vírgulas) + (dígitos(total-n) - 1),
// pois a base é medida com pedidos [] e pedidos_omitidos 0 (1 dígito).
// pedidos.length + pedidos_omitidos = total_pendentes sempre.
function _ajustarAoLimite(payload, limite = PAYLOAD_MAX_BYTES) {
  const itens = payload.pedidos;
  const total = payload.total_pendentes;
  const base = _bytes({ ...payload, pedidos: [], pedidos_omitidos: 0 });
  let soma = 0;
  let n = 0;
  for (let i = 0; i < itens.length; i += 1) {
    const candidato = soma + _bytes(itens[i]) + (i > 0 ? 1 : 0);
    if (base + candidato + String(total - (i + 1)).length - 1 > limite) break;
    soma = candidato;
    n = i + 1;
  }
  n = Math.max(n, 1); // o contrato exige ao menos 1 pedido (um item sozinho é sempre pequeno)
  let final = { ...payload, pedidos: itens.slice(0, n), pedidos_omitidos: total - n };
  // Conferência real (uma serialização); só repete se a conta divergir.
  while (final.pedidos.length > 1 && _bytes(final) > limite) {
    n -= 1;
    final = { ...payload, pedidos: itens.slice(0, n), pedidos_omitidos: total - n };
  }
  return final;
}

function assunto(total, condominioNome) {
  return cortar(`⏳ ${total} pedido(s) de reserva aguardando aprovação - ${condominioNome}`, 150);
}

async function _condominios(cursor) {
  return postgres.query(
    `SELECT c.id, c.nome, c.escrita_bloco
       FROM "condominio-bh"."tb-condominios" c
      WHERE c.ativo = true AND c.id > :cursor
      ORDER BY c.id
      LIMIT :lote`,
    { replacements: { cursor, lote: LOTE_CONDOMINIOS }, type: QueryTypes.SELECT }
  );
}

// Até MAX_PEDIDOS por condomínio (os mais antigos), com o total real.
// Datas (tipos confirmados no Neon em 30/11/2026, sessão em GMT):
//   - created_at é timestamptz → AT TIME ZONE 'America/Sao_Paulo' dá a data
//     civil da solicitação em São Paulo, qualquer que seja o fuso da sessão;
//   - data_agendamento é timestamp SEM fuso → ::date só trunca a data gravada
//     (data civil do evento), sem conversão de fuso.
async function _pendencias(ids) {
  return postgres.query(
    `SELECT * FROM (
       SELECT ea.id,
              ea.id_condominio,
              TRIM(COALESCE(tu.nome, '') || ' ' || COALESCE(tu.sobrenome, '')) AS morador_nome,
              tu.apartamento,
              tu.bloco,
              e.nome AS espaco_nome,
              COALESCE(ea.taxa_reserva, e.taxa_reserva) AS taxa_reserva,
              COALESCE(ea.custo_limpeza, e.custo_limpeza) AS custo_limpeza,
              to_char(ea.created_at AT TIME ZONE '${FUSO}', 'DD/MM/YYYY') AS data_solicitacao,
              to_char(ea.data_agendamento::date, 'DD/MM/YYYY') AS data_evento,
              count(*) OVER (PARTITION BY ea.id_condominio) AS total,
              row_number() OVER (PARTITION BY ea.id_condominio ORDER BY ea.created_at ASC, ea.id ASC) AS ordem
         FROM "condominio-bh".tb_espaco_agenda ea
         JOIN "condominio-bh".tb_espaco e ON e.id = ea.id_espaco
         LEFT JOIN "condominio-bh"."tb-usuarios" tu ON tu.id = ea.id_usuario
        WHERE ea.id_condominio IN (:ids)
          AND ea.data_agendamento IS NOT NULL
          AND ea.status IN (:status)
     ) p
     WHERE p.ordem <= :max
     ORDER BY p.id_condominio, p.ordem`,
    { replacements: { ids, status: STATUS_PENDENTES, max: MAX_PEDIDOS }, type: QueryTypes.SELECT }
  );
}

async function _destinatarios(ids) {
  return postgres.query(
    `SELECT tu.id, tu.id_condominio, tu.email
       FROM "condominio-bh"."tb-usuarios" tu
      WHERE tu.id_condominio IN (:ids)
        AND COALESCE(tu.tipo_perfil_id::text, '0') IN ('3', '4')
        AND COALESCE(tu.status, '') IN ('ativo', 'Ativo')
        AND tu.email IS NOT NULL AND tu.email <> ''
      ORDER BY tu.id_condominio, tu.id`,
    { replacements: { ids }, type: QueryTypes.SELECT }
  );
}

// Deduplicação + enfileiramento num único comando (atômico).
async function _enfileirar({ idCondominio, idUsuario, digest, dataLocal, assuntoMsg, mensagem, payload }) {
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
        assunto: assuntoMsg,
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

async function limparRetencao() {
  try {
    await postgres.query(
      `DELETE FROM "condominio-bh".tb_cron_envio
        WHERE ctid IN (
          SELECT ctid FROM "condominio-bh".tb_cron_envio
           WHERE created_at < now() - make_interval(days => CAST(:dias AS integer))
           LIMIT CAST(:lote AS integer)
        )`,
      { replacements: { dias: RETENCAO_DIAS, lote: LOTE_RETENCAO }, type: QueryTypes.DELETE }
    );
  } catch (erro) {
    console.error(`[cron:${ROTINA}] falha na retenção de tb_cron_envio (${erro && erro.name ? erro.name : 'erro'})`);
  }
}

// Destinatários válidos e únicos (por e-mail normalizado) de um condomínio.
function _destinatariosUnicos(linhas) {
  const porEmail = new Map();
  for (const linha of linhas) {
    const email = normalizarEmail(linha.email);
    if (!email || porEmail.has(email)) continue;
    porEmail.set(email, { idUsuario: Number(linha.id), digest: digestDestinatario(email) });
  }
  return [...porEmail.values()];
}

function _agrupar(linhas) {
  const mapa = new Map();
  for (const linha of linhas || []) {
    const id = Number(linha.id_condominio);
    if (!mapa.has(id)) mapa.set(id, []);
    mapa.get(id).push(linha);
  }
  return mapa;
}

/**
 * @param {{ simular?: boolean, cursor?: number, agora?: Date }} opcoes
 */
async function executar({ simular = false, cursor = 0, agora = new Date() } = {}) {
  const inicio = Date.now();
  const limiteMs = tempoMaximoMs();
  const dataLocal = dataLocalHoje(agora);
  const resumo = {
    rotina: ROTINA,
    simulacao: Boolean(simular),
    completo: false,
    proximo_cursor: null,
    condominios_avaliados: 0,
    condominios_com_pendencia: 0,
    condominios_sem_pendencia: 0,
    mensagens_enfileiradas: 0,
    mensagens_previstas: 0,
    ignoradas_dedup: 0,
    sem_destinatario: 0,
    falhas: 0
  };

  let posicao = Number(cursor) || 0;
  // Progresso garantido: o orçamento de tempo só interrompe depois de concluir
  // ao menos um condomínio NESTA chamada. Assim, com completo:false, o
  // proximo_cursor é sempre maior que o recebido (o PHP recusa cursor
  // repetido) e não há laço infinito. Excesso máximo: um lote de consultas +
  // um condomínio.
  const cursorInicial = posicao;
  const estourou = () => posicao > cursorInicial && Date.now() - inicio >= limiteMs;

  // Erro ao listar condomínios é erro de consulta (não "sem pendências"):
  // propaga para a rota responder 500 com o cursor atual.
  for (;;) {
    if (estourou()) {
      resumo.proximo_cursor = posicao;
      break;
    }
    const condominios = await _condominios(posicao);
    if (!condominios || condominios.length === 0) {
      resumo.completo = true;
      break;
    }

    const ids = condominios.map((c) => Number(c.id));
    let pendenciasPorCondominio;
    let destinatariosPorCondominio;
    try {
      pendenciasPorCondominio = _agrupar(await _pendencias(ids));
      destinatariosPorCondominio = _agrupar(await _destinatarios(ids));
    } catch (erro) {
      // Lote sem consulta confiável: conta como falha (não como "sem
      // pendência") e segue para o próximo lote.
      console.error(`[cron:${ROTINA}] falha ao consultar lote de ${ids.length} condomínio(s) (${erro && erro.name ? erro.name : 'erro'})`);
      resumo.condominios_avaliados += ids.length;
      resumo.falhas += ids.length;
      posicao = ids[ids.length - 1];
      if (condominios.length < LOTE_CONDOMINIOS) { resumo.completo = true; break; }
      continue;
    }

    let interrompido = false;
    for (const condominio of condominios) {
      if (estourou()) { interrompido = true; break; }
      const idCondominio = Number(condominio.id);
      resumo.condominios_avaliados += 1;

      const pedidos = pendenciasPorCondominio.get(idCondominio) || [];
      if (pedidos.length === 0) {
        resumo.condominios_sem_pendencia += 1;
        posicao = idCondominio;
        continue;
      }
      resumo.condominios_com_pendencia += 1;

      const destinatarios = _destinatariosUnicos(destinatariosPorCondominio.get(idCondominio) || []);
      if (destinatarios.length === 0) {
        resumo.sem_destinatario += 1;
        posicao = idCondominio;
        continue;
      }

      const total = Number.parseInt(pedidos[0].total, 10) || pedidos.length;
      const payload = montarPayload(condominio, pedidos, total);
      if (!validarAprovacaoPendente(payload)) {
        // Nunca deveria ocorrer (montagem sanitizada); não enfileira lixo.
        console.error(`[cron:${ROTINA}] payload inválido para condomínio id=${idCondominio}`);
        resumo.falhas += 1;
        posicao = idCondominio;
        continue;
      }
      const assuntoMsg = assunto(total, payload.condominio_nome);
      const mensagem = `${total} pedido(s) de reserva aguardando aprovação.`;

      for (const destinatario of destinatarios) {
        try {
          if (simular) {
            if (await _jaEnviado({ idCondominio, digest: destinatario.digest, dataLocal })) resumo.ignoradas_dedup += 1;
            else resumo.mensagens_previstas += 1;
            continue;
          }
          const enfileirou = await _enfileirar({
            idCondominio,
            idUsuario: destinatario.idUsuario,
            digest: destinatario.digest,
            dataLocal,
            assuntoMsg,
            mensagem,
            payload
          });
          if (enfileirou) resumo.mensagens_enfileiradas += 1;
          else resumo.ignoradas_dedup += 1;
        } catch (erro) {
          console.error(`[cron:${ROTINA}] falha ao enfileirar (condomínio id=${idCondominio}, ${erro && erro.name ? erro.name : 'erro'})`);
          resumo.falhas += 1;
        }
      }
      posicao = idCondominio;
    }

    if (interrompido) {
      resumo.proximo_cursor = posicao;
      break;
    }
    if (condominios.length < LOTE_CONDOMINIOS) {
      resumo.completo = true;
      break;
    }
  }

  if (!simular) await limparRetencao();

  console.log(`[cron:${ROTINA}] ${JSON.stringify({ ...resumo, rotina: undefined })}`);
  return resumo;
}

module.exports = {
  executar,
  ROTINA,
  MODULO_FILA,
  LOTE_CONDOMINIOS,
  STATUS_PENDENTES,
  _internos: { dataLocalHoje, normalizarEmail, digestDestinatario, brl, montarPayload, assunto, _ajustarAoLimite }
};
