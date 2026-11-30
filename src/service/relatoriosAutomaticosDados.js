'use strict';

// Dados dos relatórios automáticos (cron /api/cron/relatorios-automaticos).
//
// Reproduz EXATAMENTE os filtros e campos que o cron PHP legado consumia
// (app/cron/enviar_relatorios_automaticos.php), com o condomínio e o período
// decididos pelo backend — nunca pelo cliente:
//   - consumo: GET /api/condominio/consumo/registros (listarConsumoRegistros):
//     status ATIVO, created_at no período, ordem competencia DESC, id DESC;
//   - reserva: GET /api/condominio/espacos/agenda (listarSalasReservadas):
//     data_agendamento::date no período, status 1..5, ordem
//     COALESCE(data_agendamento, created_at) DESC, id DESC; e o filtro "só
//     concluídas" que o PHP aplicava ("Reservado" com evento <= hoje vira
//     "Concluido"; só elas entram).
// Projeção mínima: só as colunas que o layout PDF/CSV usa (sem e-mail, CPF
// ou telefone de morador). As rotas existentes não são alteradas; a paridade
// é coberta por teste em PostgreSQL real.

const { QueryTypes } = require('sequelize');
const postgres = require('../database/postgres');

const FROM_CONSUMO = `
  FROM "condominio-bh".tb_consumo_registros cr
  LEFT JOIN "condominio-bh".tb_consumo_tipo ct ON ct.id = cr.id_tipo_consumo
  LEFT JOIN "condominio-bh"."tb-usuarios" tu ON tu.id = cr.id_usuario
  LEFT JOIN "condominio-bh"."tb-condominios" c ON c.id = cr.id_condominio
 WHERE cr.id_condominio = :id_condominio
   AND UPPER(COALESCE(cr.status, '')) = 'ATIVO'
   AND cr.created_at >= CAST(:periodo_inicio AS date)
   AND cr.created_at < (CAST(:periodo_fim AS date) + INTERVAL '1 day')`;

// "Concluido" como no PHP: descricao_status 'Reservado' com evento até hoje
// (data local de SP), ou um status já chamado "Concluído/Concluido".
const STATUS_RESERVA_NORMALIZADO = `lower(translate(COALESCE(tt.descricao_status, ''), 'íÍ', 'ii'))`;
const FROM_RESERVA = `
  FROM "condominio-bh".tb_espaco_agenda ea
  INNER JOIN "condominio-bh".tb_espaco e ON e.id = ea.id_espaco
  INNER JOIN "condominio-bh"."tb-usuarios" tu ON tu.id = ea.id_usuario
  LEFT JOIN "condominio-bh"."tb-usuarios" tuc ON tuc.id::text = ea.id_usuario_cadastro::text
  LEFT JOIN "condominio-bh"."tb-condominios" c ON c.id = ea.id_condominio
  LEFT JOIN "condominio-bh".tb_status_tratamento tt ON tt.id = ea.status
 WHERE ea.id_condominio = :id_condominio
   AND ea.data_agendamento::date BETWEEN CAST(:periodo_inicio AS date) AND CAST(:periodo_fim AS date)
   AND ea.status IN (1, 2, 3, 4, 5)
   AND (
     (${STATUS_RESERVA_NORMALIZADO} = 'reservado' AND ea.data_agendamento::date <= CAST(:hoje AS date))
     OR ${STATUS_RESERVA_NORMALIZADO} = 'concluido'
   )`;

const CONSULTAS = {
  consumo: {
    contar: `SELECT COUNT(*)::int AS total ${FROM_CONSUMO}`,
    listar: `SELECT cr.id,
                    c.nome AS nome_condominio,
                    c.cnpj AS cnpj_condominio,
                    c.email AS email_condominio,
                    tu.nome AS nome_usuario,
                    tu.bloco AS torre,
                    tu.apartamento,
                    ct.nome AS nome_tipo_consumo,
                    cr.created_at,
                    cr.leitura_anterior,
                    cr.leitura_atual,
                    cr.competencia,
                    cr.valor_unitario,
                    cr.valor_total
             ${FROM_CONSUMO}
             ORDER BY cr.competencia DESC, cr.id DESC
             LIMIT :limite`
  },
  reserva: {
    contar: `SELECT COUNT(*)::int AS total ${FROM_RESERVA}`,
    listar: `SELECT ea.id,
                    tu.nome,
                    tu.bloco,
                    tu.apartamento,
                    e.nome AS espaco_nome,
                    COALESCE(ea.taxa_reserva, e.taxa_reserva) AS taxa_reserva,
                    COALESCE(ea.custo_limpeza, e.custo_limpeza) AS custo_limpeza,
                    TRIM(COALESCE(tuc.nome, '') || ' ' || COALESCE(tuc.sobrenome, '')) AS usuario_cadastro_nome_completo,
                    ea.created_at,
                    ea.data_agendamento,
                    CASE WHEN ${STATUS_RESERVA_NORMALIZADO} = 'reservado' THEN 'Concluido' ELSE tt.descricao_status END AS descricao_status,
                    ea.observacoes,
                    ea.periodo_manha,
                    ea.periodo_tarde,
                    ea.periodo_noite,
                    c.nome AS nome_condominio
             ${FROM_RESERVA}
             ORDER BY COALESCE(ea.data_agendamento, ea.created_at) DESC, ea.id DESC
             LIMIT :limite`
  }
};

function _parametros({ idCondominio, periodoInicio, periodoFim, hoje }) {
  if (!Number.isInteger(idCondominio) || idCondominio <= 0) throw new Error('idCondominio inválido');
  for (const data of [periodoInicio, periodoFim, hoje]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(data))) throw new Error('data inválida');
  }
  return { id_condominio: idCondominio, periodo_inicio: periodoInicio, periodo_fim: periodoFim, hoje };
}

function _consulta(relatorio) {
  const consulta = CONSULTAS[relatorio];
  if (!consulta) throw new Error(`relatório não suportado: ${relatorio}`);
  return consulta;
}

/** Quantidade de registros do relatório para o condomínio/período. */
async function contarRegistros(relatorio, filtro) {
  const [linha] = await postgres.query(_consulta(relatorio).contar, {
    replacements: _parametros(filtro),
    type: QueryTypes.SELECT
  });
  return Number.parseInt(linha && linha.total, 10) || 0;
}

/**
 * Registros do relatório (no máximo `limite` + 1, para detectar excesso sem
 * truncar em silêncio: quem chama compara o tamanho com o limite).
 */
async function listarRegistros(relatorio, filtro, limite) {
  return postgres.query(_consulta(relatorio).listar, {
    replacements: { ..._parametros(filtro), limite: limite + 1 },
    type: QueryTypes.SELECT
  });
}

module.exports = { contarRegistros, listarRegistros, RELATORIOS_SUPORTADOS: Object.keys(CONSULTAS) };
