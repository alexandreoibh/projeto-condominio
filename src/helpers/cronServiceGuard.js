'use strict';

// Guarda das rotinas de cron centralizadas em /api/cron (30/11/2026).
// Cada rotina tem credencial EXCLUSIVA (env própria), enviada no header
// X-Cron-Key. Independente de cronQueueKeyGuard/CRON_QUEUE_KEY, que seguem
// intocados: uma chave não abre a rota da outra.
//
// - Comparação em tempo constante (SHA-256 dos dois lados: mesmo tamanho).
// - Fail closed: env ausente ou com menos de 32 caracteres → 401 sempre.
// - Chave ausente/inválida conta no rate limit persistente POR ESCOPO e IP;
//   acima do limite, 429. O caminho da chave válida não consulta o banco.
// - Log só com escopo e "ausente"/"inválida"; o valor da chave nunca aparece.

const crypto = require('crypto');
const { consumir } = require('./rateLimit');
const { ipEfetivo, ipObservado } = require('./ipCliente');

const TAMANHO_MINIMO_CHAVE = 32;
const LIMITE_INVALIDAS = 20;
const JANELA_SEG = 900;

// Registro das rotinas. Só as que têm rota em src/routes/cron.js estão
// ativas; as demais ficam reservadas (sem endpoint) até sua implementação.
const ROTINAS = Object.freeze({
  lembrete_aprovacao: { envVar: 'CRON_SERVICE_KEY_LEMBRETE_APROVACAO' },
  // Reservadas (fases futuras, sem rota):
  // lembrete_manutencao: { envVar: 'CRON_SERVICE_KEY_LEMBRETE_MANUTENCAO' },
  // lembrete_reserva:    { envVar: 'CRON_SERVICE_KEY_LEMBRETE_RESERVA' },
  // relatorios:          { envVar: 'CRON_SERVICE_KEY_RELATORIOS' },
});

const ESCOPO_VALIDO = /^[a-z][a-z0-9_]{1,40}$/;

function _digest(valor) {
  return crypto.createHash('sha256').update(String(valor)).digest();
}

function _chaveValida(esperada, recebida) {
  if (typeof esperada !== 'string' || esperada.length < TAMANHO_MINIMO_CHAVE) return false;
  if (typeof recebida !== 'string' || recebida.length === 0) return false;
  return crypto.timingSafeEqual(_digest(esperada), _digest(recebida));
}

function criarCronServiceGuard(escopo) {
  const rotina = ROTINAS[escopo];
  if (!ESCOPO_VALIDO.test(String(escopo)) || !rotina) {
    throw new Error(`Rotina de cron desconhecida: ${escopo}`);
  }

  return async function cronServiceGuard(req, res, next) {
    const esperada = process.env[rotina.envVar];
    const recebida = req.header('X-Cron-Key');

    if (_chaveValida(esperada, recebida)) {
      req.cronRotina = escopo;
      return next();
    }

    const configurada = typeof esperada === 'string' && esperada.length >= TAMANHO_MINIMO_CHAVE;
    console.warn(`[cronService] escopo=${escopo} chave ${recebida ? 'inválida' : 'ausente'}${configurada ? '' : ' (credencial não configurada)'}`);

    const ip = ipEfetivo(req).ip || ipObservado(req) || 'ip-desconhecido';
    try {
      const consumo = await consumir(`cron:svc:${escopo}:ip:${ip}`, LIMITE_INVALIDAS, JANELA_SEG);
      if (!consumo.permitido) {
        res.set('Retry-After', String(JANELA_SEG));
        return res.status(429).json({ message: 'Muitas tentativas. Tente mais tarde.' });
      }
    } catch (_) {
      // Rate limit indisponível: continua negando (401).
    }
    return res.status(401).json({ message: 'Não autorizado.' });
  };
}

module.exports = {
  criarCronServiceGuard,
  ROTINAS,
  LIMITE_INVALIDAS,
  TAMANHO_MINIMO_CHAVE
};
