'use strict';

// Crons centralizados (30/11/2026). Cada rotina: POST dedicado, credencial
// exclusiva (cronServiceGuard), sem JWT e sem acesso às rotas administrativas.
// O crontab da VPS só dispara; todo o processamento é no backend.
//
// Rotinas reservadas (sem rota até sua implementação):
//   POST /lembrete-manutencao-rotina  (CRON_SERVICE_KEY_LEMBRETE_MANUTENCAO)
//   POST /lembrete-reserva-amanha     (CRON_SERVICE_KEY_LEMBRETE_RESERVA)
//   POST /relatorios-automaticos      (CRON_SERVICE_KEY_RELATORIOS)

const express = require('express');
const { criarCronServiceGuard } = require('../helpers/cronServiceGuard');
const lembreteAprovacaoPendente = require('../task/cron/lembreteAprovacaoPendente');

const router = express.Router();

// Corpo opcional: { simular?: boolean, cursor?: inteiro >= 0 }. Qualquer outro
// campo (ex.: force) é recusado: não existe bypass da deduplicação.
const CAMPOS_PERMITIDOS = new Set(['simular', 'cursor']);

function validarCorpo(corpo) {
  const dados = corpo === undefined || corpo === null ? {} : corpo;
  if (typeof dados !== 'object' || Array.isArray(dados)) return null;
  for (const campo of Object.keys(dados)) {
    if (!CAMPOS_PERMITIDOS.has(campo)) return null;
  }
  if (dados.simular !== undefined && typeof dados.simular !== 'boolean') return null;
  if (dados.cursor !== undefined && (!Number.isInteger(dados.cursor) || dados.cursor < 0 || dados.cursor > 2147483647)) return null;
  return { simular: dados.simular === true, cursor: dados.cursor || 0 };
}

router.post(
  '/lembrete-aprovacao-pendente',
  criarCronServiceGuard('lembrete_aprovacao'),
  async (req, res) => {
    const opcoes = validarCorpo(req.body);
    if (!opcoes) {
      return res.status(400).json({ message: 'Parâmetros inválidos. Aceitos: simular (boolean) e cursor (inteiro >= 0).' });
    }
    try {
      const resumo = await lembreteAprovacaoPendente.executar(opcoes);
      return res.status(200).json(resumo);
    } catch (erro) {
      console.error(`[cron:lembrete_aprovacao] falha na consulta de condomínios (${erro && erro.name ? erro.name : 'erro'})`);
      return res.status(500).json({
        message: 'Falha ao consultar condomínios. Nada foi concluído a partir do cursor informado.',
        rotina: lembreteAprovacaoPendente.ROTINA,
        cursor: opcoes.cursor
      });
    }
  }
);

module.exports = router;
