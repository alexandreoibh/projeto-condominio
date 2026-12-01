'use strict';

// Revalidação do destinatário NO MOMENTO DO ENVIO para mensagens enfileiradas
// pelos crons de lembrete (aprovação pendente e manutenção). Entre o
// enfileiramento e o processamento da fila o usuário pode ter sido desativado,
// rebaixado de perfil ou o condomínio desativado: nesses casos não se envia.
//
// Critérios IDÊNTICOS aos da seleção das duas rotinas
// (lembreteAprovacaoPendente._destinatarios e manutencaoConsultas.consultarDestinatarios):
// mesmo condomínio, condomínio ativo, perfil 3/4, status ativo, e-mail válido.
// Os demais módulos da fila não passam por aqui.

const { QueryTypes } = require('sequelize');
const postgres = require('../database/postgres');
const { _internos: { normalizarEmail } } = require('../task/cron/lembreteAprovacaoPendente');

const MODULOS_REVALIDADOS = Object.freeze(new Set(['cron_aprovacao_pendente', 'cron_lembrete_manutencao', 'cron_lembrete_reserva']));

function exigeRevalidacao(modulo) {
  return MODULOS_REVALIDADOS.has(modulo);
}

/** E-mail atual normalizado, se o destinatário continua autorizado; senão null. */
async function emailAutorizado(item) {
  const linhas = await postgres.query(
    `SELECT tu.email
       FROM "condominio-bh"."tb-usuarios" tu
       JOIN "condominio-bh"."tb-condominios" c
         ON c.id = tu.id_condominio
        AND c.ativo = true
      WHERE tu.id = :id
        AND tu.id_condominio = :id_condominio
        AND COALESCE(tu.tipo_perfil_id::text, '0') IN ('3', '4')
        AND COALESCE(tu.status, '') IN ('ativo', 'Ativo')
        AND tu.email IS NOT NULL AND tu.email <> ''
      LIMIT 1`,
    { replacements: { id: item.id_usuario_destino, id_condominio: item.id_condominio }, type: QueryTypes.SELECT }
  );
  const linha = linhas && linhas[0];
  return linha ? normalizarEmail(linha.email) : null;
}

/**
 * Revalidação por módulo: { email } se pode enviar, ou { falha } (código sanitizado).
 * - aprovação e manutenção: exatamente o critério acima (DESTINATARIO_NAO_AUTORIZADO);
 * - reserva: reserva, detalhes e papel do destinatário (lembreteReserva.revalidar).
 */
async function revalidar(item) {
  if (item.modulo === 'cron_lembrete_reserva') {
    // require tardio: evita carregar a rotina de reserva para os demais módulos.
    return require('../task/cron/lembreteReserva').revalidar(item);
  }
  const email = await emailAutorizado(item);
  return email ? { email } : { falha: 'DESTINATARIO_NAO_AUTORIZADO' };
}

module.exports = { MODULOS_REVALIDADOS, exigeRevalidacao, emailAutorizado, revalidar };
