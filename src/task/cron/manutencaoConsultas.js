'use strict';

// Consultas do cron "lembrete de manutenção preventiva" (somente leitura).
//
// - Elegível: proxima_execucao (DATE) a exatamente 30, 15 ou 3 dias da data
//   civil de hoje em São Paulo; rotina ativa ('S'), status fora de CONCLUIDA e
//   CANCELADA; condomínio ativo.
// - Paginação por chave (id_condominio, id_rotina_manutencao): determinística,
//   sem OFFSET, retomável pelo cursor.
// - Fornecedor só do MESMO condomínio (id E id_condominio); fornecedor sem
//   condomínio ou de outro condomínio → nome nulo, sem impedir o lembrete.
// - Nenhum CPF/CNPJ/telefone/dado bancário/Pix é lido.

const { QueryTypes } = require('sequelize');
const postgres = require('../../database/postgres');

const MARCOS = Object.freeze([30, 15, 3]);
const LOTE_MANUTENCOES = 50;
const MAX_INT4 = 2147483647;
const RE_DATA_ISO = /^\d{4}-\d{2}-\d{2}$/;

function _idValido(id, { zero = false } = {}) {
  return Number.isSafeInteger(id) && id >= (zero ? 0 : 1) && id <= MAX_INT4;
}

/**
 * Próxima página de manutenções elegíveis APÓS o cursor, em ordem
 * (id_condominio, id_rotina_manutencao). `lote` ∈ [1, 50].
 */
async function consultarManutencoes(dataLocal, cursor, lote = LOTE_MANUTENCOES) {
  if (typeof dataLocal !== 'string' || !RE_DATA_ISO.test(dataLocal)) {
    throw new Error('Data local invalida');
  }
  if (!cursor || !_idValido(cursor.idCondominio, { zero: true }) || !_idValido(cursor.idRotina, { zero: true })) {
    throw new Error('Cursor invalido');
  }
  if (!Number.isInteger(lote) || lote < 1 || lote > LOTE_MANUTENCOES) {
    throw new Error('Lote invalido');
  }

  return postgres.query(
    `SELECT r.id_rotina_manutencao,
            r.id_condominio,
            c.nome AS condominio_nome,
            r.nome_rotina,
            r.local_rotina,
            t.nome_tipo,
            ff.nome AS fornecedor_nome,
            to_char(r.proxima_execucao, 'YYYY-MM-DD') AS data_prevista_iso,
            to_char(r.proxima_execucao, 'DD/MM/YYYY') AS data_prevista,
            (r.proxima_execucao - CAST(:data_local AS date)) AS marco_dias
       FROM "condominio-bh".tb_manutencao_rotina r
       JOIN "condominio-bh"."tb-condominios" c
         ON c.id = r.id_condominio
        AND c.ativo = true
       LEFT JOIN "condominio-bh".tb_manutencao_tipo_rotina t
         ON t.id_tipo_rotina = r.id_tipo_rotina
       LEFT JOIN "condominio-bh".tb_fin_fornecedor ff
         ON ff.id = r.id_fornecedor
        AND ff.id_condominio = r.id_condominio
      WHERE r.ativo = 'S'
        AND r.status_rotina NOT IN ('CONCLUIDA', 'CANCELADA')
        AND r.proxima_execucao IN (
              SELECT CAST(:data_local AS date) + m
                FROM unnest(CAST(ARRAY[:marcos] AS integer[])) AS m)
        AND (r.id_condominio, r.id_rotina_manutencao) > (CAST(:cursor_condominio AS integer), CAST(:cursor_rotina AS integer))
      ORDER BY r.id_condominio, r.id_rotina_manutencao
      LIMIT CAST(:lote AS integer)`,
    {
      replacements: {
        data_local: dataLocal,
        marcos: [...MARCOS],
        cursor_condominio: cursor.idCondominio,
        cursor_rotina: cursor.idRotina,
        lote
      },
      type: QueryTypes.SELECT
    }
  );
}

/**
 * Síndicos/subsíndicos (perfis 3/4) ativos dos condomínios, com e-mail não
 * vazio — mesmo critério do lembrete de aprovação. Até `max + 1` linhas por
 * condomínio: a linha extra só sinaliza que o limite foi excedido.
 */
async function consultarDestinatarios(ids, max) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  if (ids.length > LOTE_MANUTENCOES || ids.some((id) => !_idValido(id))) {
    throw new Error('Lote de condominios invalido');
  }
  if (!Number.isInteger(max) || max < 1 || max > 1000) throw new Error('Limite invalido');

  return postgres.query(
    `SELECT d.id, d.id_condominio, d.email
       FROM (
         SELECT tu.id, tu.id_condominio, tu.email,
                row_number() OVER (PARTITION BY tu.id_condominio ORDER BY tu.id) AS ordem
           FROM "condominio-bh"."tb-usuarios" tu
          WHERE tu.id_condominio IN (:ids)
            AND COALESCE(tu.tipo_perfil_id::text, '0') IN ('3', '4')
            AND COALESCE(tu.status, '') IN ('ativo', 'Ativo')
            AND tu.email IS NOT NULL AND tu.email <> ''
       ) d
      WHERE d.ordem <= CAST(:max AS integer) + 1
      ORDER BY d.id_condominio, d.id`,
    { replacements: { ids, max }, type: QueryTypes.SELECT }
  );
}

module.exports = {
  MARCOS,
  LOTE_MANUTENCOES,
  consultarManutencoes,
  consultarDestinatarios
};
