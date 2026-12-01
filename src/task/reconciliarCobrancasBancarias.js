const cron = require('node-cron');
const { QueryTypes } = require('sequelize');
const postgres = require('../database/postgres');
const bankingProviderRegistry = require('../integrations/bankingProviderRegistry');
const bankingGuard = require('../integrations/shared/bankingGuard');
const { mensagemSegura, logSeguro } = require('../integrations/shared/erroBancario');
const cobrancaBancariaRepository = require('../integrations/shared/cobrancaBancariaRepository');

// Rede de segurança para o caso (raro, mas possível) de o webhook do banco
// nunca chegar — instabilidade de rede pontual, URL de webhook trocada sem
// reprocessar eventos antigos, etc. Reconsulta ativamente cada cobrança
// ainda "emitida" há mais de MARGEM_MINUTOS, comparando com a situação real
// no provider. Não substitui o webhook (que é a via rápida, quase
// instantânea) — só cobre a lacuna quando ele falha silenciosamente.
const MARGEM_MINUTOS = 30;

const SITUACOES_PAGAS = new Set(['RECEBIDO', 'PAGO', 'MARCADO_RECEBIDO']);
const SITUACOES_CANCELADAS = new Set(['CANCELADO', 'EXPIRADO']);

function _normalizarSituacaoInter(situacaoInter) {
  if (SITUACOES_PAGAS.has(situacaoInter)) return 'pago';
  if (SITUACOES_CANCELADAS.has(situacaoInter)) return 'cancelado';
  return 'em_aberto';
}

/**
 * @returns {Promise<{verificadas: number, atualizadas: number, erros: number}>}
 *   Resumo para o endpoint POST /api/webhook/bancario/reconciliar (o
 *   node-cron abaixo só roda em processo contínuo — não na Vercel serverless).
 */
async function reconciliarCobrancasBancarias() {
  const resumo = { verificadas: 0, atualizadas: 0, erros: 0 };
  // B2.1: interruptor global — vale para o node-cron e para a rota manual.
  // Nenhuma consulta ao banco de dados nem ao banco financeiro.
  if (!bankingGuard.habilitado()) {
    return { ...resumo, bloqueado: true, codigo: bankingGuard.CODIGO_DESABILITADO };
  }
  let cobrancasPendentes;
  try {
    cobrancasPendentes = await postgres.query(
      `SELECT cb.id AS id_cobranca, cb.id_condominio, cb.id_receita, cb.provider AS cb_provider,
              cb.situacao, cb.id_externo, cb.valor, cb.created_at,
              ib.*
         FROM "condominio-bh".tb_fin_cobranca_bancaria cb
         JOIN "condominio-bh".tb_fin_integracao_bancaria ib ON ib.id = cb.id_integracao_bancaria AND ib.ativo = true
        WHERE cb.situacao = 'emitida'
          AND cb.created_at < NOW() - INTERVAL '${MARGEM_MINUTOS} minutes'`,
      { type: QueryTypes.SELECT }
    );
  } catch (err) {
    logSeguro('reconciliarCobrancasBancarias', err, { etapa: 'buscar_pendentes' });
    throw err;
  }

  if (!cobrancasPendentes || cobrancasPendentes.length === 0) {
    console.log('[reconciliarCobrancasBancarias] Nenhuma cobrança pendente de reconciliação.');
    return resumo;
  }

  for (const linha of cobrancasPendentes) {
    // `linha` traz colunas de tb_fin_cobranca_bancaria (prefixadas/renomeadas
    // para evitar colisão com `id`/`provider` de tb_fin_integracao_bancaria)
    // e todas as colunas da credencial (ib.*) — o próprio objeto `linha`
    // serve como `credencial` para o provider (tem certificado/token etc).
    const cobranca = {
      id: linha.id_cobranca,
      id_condominio: linha.id_condominio,
      id_receita: linha.id_receita,
      provider: linha.cb_provider,
      situacao: linha.situacao,
    };

    resumo.verificadas += 1;
    try {
      const provider = bankingProviderRegistry.getProvider(cobranca.provider);
      const detalhado = await provider.consultarCobranca(linha, linha.id_externo);
      const situacaoNormalizada = _normalizarSituacaoInter(detalhado.cobranca?.situacao);

      const atualizou = await cobrancaBancariaRepository.aplicarSituacao(cobranca, situacaoNormalizada, {
        valorRecebido: detalhado.cobranca?.valorTotalRecebido,
      });
      if (atualizou) {
        resumo.atualizadas += 1;
        console.log(`[reconciliarCobrancasBancarias] Cobrança id=${cobranca.id} (receita id=${cobranca.id_receita}) atualizada para "${situacaoNormalizada}" via reconciliação ativa.`);
      }
    } catch (err) {
      resumo.erros += 1;
      logSeguro('reconciliarCobrancasBancarias', err, { id_cobranca: cobranca.id });
    }
  }

  return resumo;
}

// Executa a cada hora, no minuto 15 (evita coincidir exatamente com outros
// crons agendados no minuto 0, ex: gerarReceitasRotina às 6h em ponto).
cron.schedule(
  '15 * * * *',
  () => {
    console.log('[reconciliarCobrancasBancarias] Iniciando reconciliação de cobranças bancárias...');
    reconciliarCobrancasBancarias().catch((err) =>
      logSeguro('reconciliarCobrancasBancarias', err, { etapa: 'agendada' })
    );
  },
  { timezone: 'America/Sao_Paulo' }
);

console.log('[reconciliarCobrancasBancarias] Cron de reconciliação de cobranças bancárias agendado (a cada hora, minuto 15).');

module.exports = { reconciliarCobrancasBancarias, normalizarSituacaoProvider: _normalizarSituacaoInter };
