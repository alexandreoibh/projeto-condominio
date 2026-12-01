'use strict';

// Crons centralizados (30/11/2026). Cada rotina: POST dedicado, credencial
// exclusiva (cronServiceGuard), sem JWT e sem acesso às rotas administrativas.
// O crontab da VPS só dispara; todo o processamento é no backend.
//
// Rotinas: lembrete-aprovacao-pendente, relatorios-automaticos,
// lembrete-manutencao-rotina e lembrete-reserva.

const express = require('express');
const { criarCronServiceGuard } = require('../helpers/cronServiceGuard');
const lembreteAprovacaoPendente = require('../task/cron/lembreteAprovacaoPendente');
const relatoriosAutomaticos = require('../task/cron/relatoriosAutomaticos');
const lembreteManutencaoRotina = require('../task/cron/lembreteManutencaoRotina');
const lembreteReserva = require('../task/cron/lembreteReserva');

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

// ------------------------------------------------- relatórios automáticos
// Worker PHP: pede UM trabalho por vez e confirma o resultado com o token do
// trabalho. O cliente nunca informa condomínio, destinatário, período, filtros
// nem conteúdo do relatório: tudo vem da reserva feita pelo backend.
const guardaRelatorios = criarCronServiceGuard('relatorios');
const _chavesSomente = (corpo, permitidas) => corpo && typeof corpo === 'object' && !Array.isArray(corpo)
  && Object.keys(corpo).every((campo) => permitidas.includes(campo));

router.post('/relatorios-automaticos', guardaRelatorios, async (req, res) => {
  const corpo = req.body === undefined || req.body === null ? {} : req.body;
  if (!_chavesSomente(corpo, ['simular']) || (corpo.simular !== undefined && typeof corpo.simular !== 'boolean')) {
    return res.status(400).json({ message: 'Parâmetros inválidos. Aceito apenas: simular (boolean).' });
  }
  try {
    return res.status(200).json(await relatoriosAutomaticos.executar({ simular: corpo.simular === true }));
  } catch (erro) {
    console.error(`[cron:relatorios] falha na execução (${erro && erro.name ? erro.name : 'erro'})`);
    return res.status(500).json({ message: 'Falha ao processar relatórios automáticos.', rotina: 'relatorios' });
  }
});

router.post('/relatorios-automaticos/resultado', guardaRelatorios, async (req, res) => {
  const corpo = req.body;
  const valido = _chavesSomente(corpo, ['id_trabalho', 'token', 'status', 'codigo'])
    && Number.isSafeInteger(corpo.id_trabalho) && corpo.id_trabalho > 0
    && typeof corpo.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(corpo.token)
    && relatoriosAutomaticos.STATUS_RESULTADO.has(corpo.status)
    && (corpo.codigo === undefined || corpo.codigo === null || (typeof corpo.codigo === 'string' && /^[A-Z0-9_]{1,60}$/.test(corpo.codigo)));
  if (!valido) {
    return res.status(400).json({ message: 'Parâmetros inválidos.', codigo: 'parametros_invalidos' });
  }
  try {
    const resultado = await relatoriosAutomaticos.registrarResultado({
      id_trabalho: corpo.id_trabalho, token: corpo.token, status: corpo.status, codigo: corpo.codigo || null
    });
    return res.status(200).json(resultado);
  } catch (erro) {
    if (erro instanceof relatoriosAutomaticos.ErroResultado) {
      return res.status(erro.status).json({ codigo: erro.codigo });
    }
    console.error(`[cron:relatorios] falha ao registrar resultado (${erro && erro.name ? erro.name : 'erro'})`);
    return res.status(500).json({ message: 'Falha ao registrar resultado.', codigo: 'erro_interno' });
  }
});

// ------------------------------------------- lembrete de manutenção preventiva
// Corpo opcional: { simular?: boolean, cursor?: "idCondominio:idRotina" }.
// Sem data, condomínio, destinatário ou force: tudo é decidido no backend.
router.post('/lembrete-manutencao-rotina', criarCronServiceGuard('lembrete_manutencao'), async (req, res) => {
  const corpo = req.body === undefined || req.body === null ? {} : req.body;
  const valido = _chavesSomente(corpo, ['simular', 'cursor'])
    && (corpo.simular === undefined || typeof corpo.simular === 'boolean')
    && (corpo.cursor === undefined || (typeof corpo.cursor === 'string' && corpo.cursor.length <= 21
      && lembreteManutencaoRotina.lerCursor(corpo.cursor) !== null));
  if (!valido) {
    return res.status(400).json({ message: 'Parâmetros inválidos. Aceitos: simular (boolean) e cursor (string "idCondominio:idRotina").' });
  }
  try {
    const resumo = await lembreteManutencaoRotina.executar({ simular: corpo.simular === true, cursor: corpo.cursor });
    return res.status(200).json(resumo);
  } catch (erro) {
    console.error(`[cron:lembrete_manutencao] falha na execução (${erro && erro.name ? erro.name : 'erro'})`);
    return res.status(500).json({
      message: 'Falha ao processar lembretes de manutenção. Repita a partir do cursor informado (a deduplicação evita duplicidade).',
      rotina: lembreteManutencaoRotina.ROTINA,
      cursor: corpo.cursor || null
    });
  }
});

// ------------------------------------------------------ lembrete de reserva
// Corpo opcional: { simular?: boolean, cursor?: "idCondominio:idReserva" }.
// Sem data, condomínio, destinatário ou force: tudo é decidido no backend.
router.post('/lembrete-reserva', criarCronServiceGuard('lembrete_reserva'), async (req, res) => {
  const corpo = req.body === undefined || req.body === null ? {} : req.body;
  const valido = _chavesSomente(corpo, ['simular', 'cursor'])
    && (corpo.simular === undefined || typeof corpo.simular === 'boolean')
    && (corpo.cursor === undefined || (typeof corpo.cursor === 'string' && corpo.cursor.length <= 21
      && lembreteReserva.lerCursor(corpo.cursor) !== null));
  if (!valido) {
    return res.status(400).json({ message: 'Parâmetros inválidos. Aceitos: simular (boolean) e cursor (string "idCondominio:idReserva").' });
  }
  try {
    const resumo = await lembreteReserva.executar({ simular: corpo.simular === true, cursor: corpo.cursor });
    return res.status(200).json(resumo);
  } catch (erro) {
    console.error(`[cron:lembrete_reserva] falha na execução (${erro && erro.name ? erro.name : 'erro'})`);
    return res.status(500).json({
      message: 'Falha ao processar lembretes de reserva. Repita a partir do cursor informado (a deduplicação evita duplicidade).',
      rotina: lembreteReserva.ROTINA,
      cursor: corpo.cursor || null
    });
  }
});

module.exports = router;
