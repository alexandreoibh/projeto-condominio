'use strict';

// Consultas do cron "lembrete de reserva" (somente leitura).
//
// Status (tb_status_tratamento, confirmado no Neon em 30/11/2026):
//   1 Em andamento e 2 Em Reserva (aguardando aprovação), 3 Reservado (aprovada),
//   4 Reprovado, 5 Cancelado. Lembrete para 1, 2 e 3 (decisão de negócio,
//   igual aos crons legados); qualquer outro valor é ignorado.
// data_agendamento é TIMESTAMP SEM FUSO: o intervalo [alvo, alvo + 1 dia)
// preserva a data civil gravada e usa índice.
// Isolamento: espaço e morador do MESMO condomínio da reserva; condomínio ativo.
// Sem CPF, telefone, observações ou dados financeiros.

const { QueryTypes } = require('sequelize');
const postgres = require('../../database/postgres');

const STATUS_ELEGIVEIS = Object.freeze([1, 2, 3]);
const STATUS_CONFIRMADA = 3;
const LOTE_RESERVAS = 50;
const MAX_INT4 = 2147483647;
const RE_DATA_ISO = /^\d{4}-\d{2}-\d{2}$/;

const _id = (v, zero = false) => Number.isSafeInteger(v) && v >= (zero ? 0 : 1) && v <= MAX_INT4;

// Colunas comuns à seleção e à revalidação (mesmos critérios).
const SELECT_RESERVA = `
  SELECT ea.id AS id_reserva,
         ea.id_condominio,
         ea.id_usuario,
         ea.id_espaco,
         ea.status,
         ea.periodo_manha,
         ea.periodo_tarde,
         ea.periodo_noite,
         ea.modo_sala,
         to_char(ea.data_agendamento, 'YYYY-MM-DD') AS data_reserva_iso,
         to_char(ea.data_agendamento, 'DD/MM/YYYY') AS data_reserva,
         c.nome AS condominio_nome,
         c.escrita_bloco,
         e.nome AS espaco_nome,
         tu.nome AS morador_nome,
         tu.sobrenome AS morador_sobrenome,
         tu.bloco AS morador_bloco,
         tu.apartamento AS morador_apartamento,
         tu.email AS morador_email
    FROM "condominio-bh".tb_espaco_agenda ea
    JOIN "condominio-bh"."tb-condominios" c
      ON c.id = ea.id_condominio
     AND c.ativo = true
    JOIN "condominio-bh".tb_espaco e
      ON e.id = ea.id_espaco
     AND e.id_condominio = ea.id_condominio
    JOIN "condominio-bh"."tb-usuarios" tu
      ON tu.id = ea.id_usuario
     AND tu.id_condominio = ea.id_condominio
     AND COALESCE(tu.status, '') IN ('ativo', 'Ativo')
   WHERE ea.status IN (:status)`;

/** Próxima página de reservas do dia `dataAlvo` (YYYY-MM-DD) após o cursor. */
async function consultarReservas(dataAlvo, cursor, lote = LOTE_RESERVAS) {
  if (typeof dataAlvo !== 'string' || !RE_DATA_ISO.test(dataAlvo)) throw new Error('Data alvo invalida');
  if (!cursor || !_id(cursor.idCondominio, true) || !_id(cursor.idReserva, true)) throw new Error('Cursor invalido');
  if (!Number.isInteger(lote) || lote < 1 || lote > LOTE_RESERVAS) throw new Error('Lote invalido');
  return postgres.query(
    `${SELECT_RESERVA}
       AND ea.data_agendamento >= CAST(:alvo AS timestamp)
       AND ea.data_agendamento <  CAST(:alvo AS timestamp) + interval '1 day'
       AND (ea.id_condominio, ea.id) > (CAST(:cursor_condominio AS integer), CAST(:cursor_reserva AS integer))
     ORDER BY ea.id_condominio, ea.id
     LIMIT CAST(:lote AS integer)`,
    {
      replacements: {
        status: [...STATUS_ELEGIVEIS], alvo: dataAlvo,
        cursor_condominio: cursor.idCondominio, cursor_reserva: cursor.idReserva, lote
      },
      type: QueryTypes.SELECT
    }
  );
}

/** Revalidação: a reserva continua elegível (mesmos critérios, sem a data relativa a hoje)? */
async function consultarReservaAtual(idReserva, idCondominio) {
  if (!_id(idReserva) || !_id(idCondominio)) return null;
  const linhas = await postgres.query(
    `${SELECT_RESERVA}
       AND ea.id = :id_reserva
       AND ea.id_condominio = :id_condominio
     LIMIT 1`,
    { replacements: { status: [...STATUS_ELEGIVEIS], id_reserva: idReserva, id_condominio: idCondominio }, type: QueryTypes.SELECT }
  );
  return (linhas && linhas[0]) || null;
}

/** Revalidação do síndico/subsíndico: perfil 3/4, ativo, mesmo condomínio, e-mail não vazio. */
async function consultarSindicoAtual(idUsuario, idCondominio) {
  if (!_id(idUsuario) || !_id(idCondominio)) return null;
  const linhas = await postgres.query(
    `SELECT tu.email
       FROM "condominio-bh"."tb-usuarios" tu
      WHERE tu.id = :id
        AND tu.id_condominio = :id_condominio
        AND COALESCE(tu.tipo_perfil_id::text, '0') IN ('3', '4')
        AND COALESCE(tu.status, '') IN ('ativo', 'Ativo')
        AND tu.email IS NOT NULL AND tu.email <> ''
      LIMIT 1`,
    { replacements: { id: idUsuario, id_condominio: idCondominio }, type: QueryTypes.SELECT }
  );
  return (linhas && linhas[0]) || null;
}

module.exports = {
  STATUS_ELEGIVEIS,
  STATUS_CONFIRMADA,
  LOTE_RESERVAS,
  consultarReservas,
  consultarReservaAtual,
  consultarSindicoAtual
};
