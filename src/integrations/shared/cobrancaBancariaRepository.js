'use strict';

const { QueryTypes } = require('sequelize');
const postgres = require('../../database/postgres');
const { despacharEmail } = require('../../service/emailDispatchService');

/**
 * Busca os dados da receita/unidade/condomínio e dispara os e-mails de
 * "cobrança paga" para moradores da unidade e para síndico/sub-síndico do
 * condomínio. Chamado a partir de aplicarSituacao — portanto cobre webhook
 * (qualquer provider: Inter, Itaú, Bradesco, futuros) e o cron de
 * reconciliação, sem duplicar lógica em nenhum dos dois call-sites. Cada
 * disparo é isolado em try/catch: falha de e-mail nunca deve reverter ou
 * mascarar a baixa financeira, que já foi aplicada com sucesso antes desta
 * chamada.
 *
 * @param {object} cobranca Linha de tb_fin_cobranca_bancaria (já com a baixa aplicada).
 * @param {number|null} [valorRecebido] Total pago confirmado pelo banco.
 */
async function _notificarCobrancaPaga(cobranca, valorRecebido = null) {
  let receita;
  try {
    [receita] = await postgres.query(
      `SELECT r.id, r.id_unidade, r.valor, r.valor_fundo_reserva, r.competencia, r.data_vencimento,
              tcu.unidades_bloco AS unidade_texto,
              COALESCE(tcu.bloco::text, '') AS bloco,
              c.nome AS condominio_nome
         FROM "condominio-bh".tb_fin_receitas r
         LEFT JOIN "condominio-bh".tb_condominios_unidades tcu
           ON tcu.id = r.id_unidade AND tcu.id_condominio = r.id_condominio
         LEFT JOIN "condominio-bh"."tb-condominios" c ON c.id = r.id_condominio
        WHERE r.id = :idReceita AND r.id_condominio = :idCondominio`,
      { replacements: { idReceita: cobranca.id_receita, idCondominio: cobranca.id_condominio }, type: QueryTypes.SELECT }
    );
  } catch (err) {
    console.error(`[cobrancaBancariaRepository] Erro ao buscar dados da receita id=${cobranca.id_receita} para notificação de pagamento:`, err?.message);
    return;
  }

  if (!receita) return;

  const dadosCobranca = {
    condominio_nome: receita.condominio_nome,
    unidade_texto: receita.unidade_texto,
    bloco: receita.bloco,
    // Valor efetivamente pago (com juros/multa, se houve); sem ele, o total
    // da receita já baixada (condomínio + fundo de reserva).
    valor: valorRecebido ?? (Number(receita.valor || 0) + Number(receita.valor_fundo_reserva || 0)),
    competencia: receita.competencia,
    data_pagamento: new Date().toISOString(),
  };

  try {
    const moradoresUnidade = receita.id_unidade
      ? await postgres.query(
          `SELECT tu.nome, tu.email
             FROM "condominio-bh"."tb-usuarios" tu
            WHERE tu.id_unidade_predio = :id_unidade
              AND tu.id_condominio = :id_condominio
              AND tu.status IN ('ativo', 'Ativo')
            ORDER BY tu.created_at ASC`,
          { replacements: { id_unidade: receita.id_unidade, id_condominio: cobranca.id_condominio }, type: QueryTypes.SELECT }
        )
      : [];

    const emailsMoradores = moradoresUnidade.map((m) => m.email).filter(Boolean);
    if (emailsMoradores.length > 0) {
      await despacharEmail({
        _ref: `cobranca_paga_morador_${cobranca.id}`,
        template: 'cobranca_paga_morador',
        emails: emailsMoradores,
        cobranca: dadosCobranca,
      });
    }
  } catch (err) {
    console.error(`[cobrancaBancariaRepository] Erro ao notificar moradores do pagamento da cobrança id=${cobranca.id}:`, err?.message);
  }

  try {
    const gestores = await postgres.query(
      `SELECT email FROM "condominio-bh"."tb-usuarios"
        WHERE id_condominio = :id_condominio
          AND COALESCE(tipo_perfil_id::text, '0') IN ('3', '4')
          AND COALESCE(status, '') IN ('ativo', 'Ativo')
          AND email IS NOT NULL AND email <> ''`,
      { replacements: { id_condominio: cobranca.id_condominio }, type: QueryTypes.SELECT }
    );

    const emailsGestores = gestores.map((g) => g.email).filter(Boolean);
    if (emailsGestores.length > 0) {
      await despacharEmail({
        _ref: `cobranca_paga_sindico_${cobranca.id}`,
        template: 'cobranca_paga_sindico',
        emails: emailsGestores,
        cobranca: { ...dadosCobranca, provider: cobranca.provider },
      });
    }
  } catch (err) {
    console.error(`[cobrancaBancariaRepository] Erro ao notificar síndico do pagamento da cobrança id=${cobranca.id}:`, err?.message);
  }
}

// Valor monetário vindo da API do banco: número finito > 0, 2 casas; senão null.
function _valorMonetario(valor) {
  if (valor === null || valor === undefined || valor === '') return null;
  const numero = Number(valor);
  if (!Number.isFinite(numero) || numero <= 0) return null;
  return Math.round(numero * 100) / 100;
}

/**
 * Aplica uma mudança de situação (vinda do webhook ou de uma reconciliação
 * ativa) em tb_fin_cobranca_bancaria + tb_fin_receitas — extraído de
 * routes/webhookBancario.js para ser reaproveitado também pelo cron de
 * reconciliação (task/reconciliarCobrancasBancarias.js), evitando duplicar
 * a lógica de baixa em dois lugares.
 *
 * @param {object} cobranca Linha atual de tb_fin_cobranca_bancaria.
 * @param {'pago'|'cancelado'|'em_aberto'|'atrasado'|'desconhecida'} situacaoNormalizada
 * @param {object} [opcoes]
 * @param {number|string} [opcoes.valorRecebido] Total pago informado pela API
 *   do banco na reconsulta (Inter: cobranca.valorTotalRecebido), nunca pelo
 *   corpo do webhook. Se superar valor + fundo de reserva (juros/multa), o
 *   valor do condomínio passa a ser recebido − fundo de reserva.
 * @param {object} [opcoes.resultado] Preenchido com { valorRecebido,
 *   valorAnterior, valorNovo } quando a baixa é aplicada (para auditoria).
 * @returns {Promise<boolean>} true se alguma atualização foi aplicada.
 */
async function aplicarSituacao(cobranca, situacaoNormalizada, { valorRecebido, resultado } = {}) {
  if (situacaoNormalizada === 'pago' && cobranca.situacao !== 'paga') {
    const recebido = _valorMonetario(valorRecebido);
    // Baixa da cobrança + receita numa única transação. O UPDATE condicional
    // é atômico (lock de linha; um concorrente reavalia o WHERE e afeta 0
    // linhas), então dois webhooks/reconciliações só baixam uma vez. A receita
    // e o condomínio vêm da própria linha da cobrança (RETURNING), nunca do
    // payload recebido.
    const transaction = await postgres.transaction();
    let baixada;
    try {
      const baixadas = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_cobranca_bancaria
            SET situacao = 'paga', data_pagamento = NOW(),
                valor_pago = COALESCE(CAST(:valorRecebido AS numeric), valor), updated_at = NOW()
          WHERE id = :id AND situacao <> 'paga'
          RETURNING id, id_receita, id_condominio`,
        { replacements: { id: cobranca.id, valorRecebido: recebido }, type: QueryTypes.SELECT, transaction }
      );
      baixada = baixadas && baixadas[0];
      if (!baixada) {
        await transaction.rollback();
        return false;
      }

      // Mesmo padrão de baixa manual de financeiroController.atualizarReceita.
      // Pago acima de valor + fundo de reserva (juros/multa): o excedente
      // entra no valor do condomínio (valor = recebido − fundo de reserva);
      // o fundo de reserva nunca muda. "ant" é a mesma linha antes do UPDATE.
      const receitas = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_receitas r
            SET situacao = 'pago', data_pagamento = NOW(), updated_at = NOW(),
                valor = CASE
                  WHEN CAST(:valorRecebido AS numeric) IS NOT NULL
                   AND CAST(:valorRecebido AS numeric) > ant.valor + COALESCE(ant.valor_fundo_reserva, 0)
                  THEN CAST(:valorRecebido AS numeric) - COALESCE(ant.valor_fundo_reserva, 0)
                  ELSE ant.valor
                END
           FROM "condominio-bh".tb_fin_receitas ant
          WHERE ant.id = r.id AND r.id = :idReceita AND r.id_condominio = :idCondominio
          RETURNING ant.valor AS valor_anterior, r.valor AS valor_novo`,
        {
          replacements: {
            idReceita: baixada.id_receita ?? cobranca.id_receita,
            idCondominio: baixada.id_condominio ?? cobranca.id_condominio,
            valorRecebido: recebido,
          },
          type: QueryTypes.SELECT,
          transaction,
        }
      );
      await transaction.commit();
      const receita = receitas && receitas[0];
      if (resultado && typeof resultado === 'object') {
        resultado.valorRecebido = recebido;
        resultado.valorAnterior = receita ? Number(receita.valor_anterior) : null;
        resultado.valorNovo = receita ? Number(receita.valor_novo) : null;
      }
    } catch (erro) {
      if (!transaction.finished) await transaction.rollback();
      throw erro;
    }

    // Notificação por e-mail (morador + síndico, conteúdos distintos) —
    // roda para qualquer provider bancário, pois aplicarSituacao já é o
    // ponto único de baixa financeira chamado tanto pelo webhook quanto
    // pelo cron de reconciliação. Isolada em função própria para não
    // poluir esta função com lógica de resolução de destinatários.
    await _notificarCobrancaPaga(cobranca, recebido);

    return true;
  }

  if (situacaoNormalizada === 'cancelado' && cobranca.situacao !== 'cancelada') {
    const canceladas = await postgres.query(
      `UPDATE "condominio-bh".tb_fin_cobranca_bancaria
          SET situacao = 'cancelada', updated_at = NOW()
        WHERE id = :id AND situacao <> 'cancelada'
        RETURNING id`,
      { replacements: { id: cobranca.id }, type: QueryTypes.SELECT }
    );
    return Boolean(canceladas && canceladas.length > 0);
  }

  return false;
}

module.exports = { aplicarSituacao };
