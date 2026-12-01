'use strict';

// Reautenticação para operações de alto impacto (incidente 22/11/2026): um
// JWT roubado não basta para trocar as credenciais da integração bancária,
// que decidem para qual conta vão os pagamentos dos boletos. A requisição
// precisa trazer `senha_atual` do próprio usuário autenticado.
//
// B2.1.2: limite persistente de tentativas (helpers/reautenticacaoLimite.js).
// A tentativa é RESERVADA antes de ler o hash e rodar o bcrypt; bloqueado →
// 429 com Retry-After; mecanismo indisponível → 503 (fail closed: a operação
// bancária não prossegue).
//
// Use depois de `auth` (e do multer, nas rotas multipart, para o body existir).

const bcrypt = require('bcryptjs');
const { QueryTypes } = require('sequelize');
const postgres = require('../database/postgres');
const { registrarAuditoria } = require('./auditoria');
const bruteForce = require('./loginBruteForce');
const { diagnosticoErro } = require('./rateLimit');
const { dimensoesReautenticacao } = require('./reautenticacaoLimite');

const MENSAGEM_BLOQUEIO = 'Muitas tentativas de confirmação de senha. Tente novamente em alguns minutos.';
const MENSAGEM_INDISPONIVEL = 'Não foi possível confirmar a senha agora. Tente novamente.';

// Só operação, tipo e SQLSTATE (lista permitida de rateLimit.diagnosticoErro).
function _diagnostico(error, operacao) {
  return JSON.stringify(error && error.diagnostico ? error.diagnostico : diagnosticoErro(error, operacao));
}

function _ehHashBcrypt(valor) {
  return /^\$2[aby]\$\d{2}\$/.test(String(valor || ''));
}

function _responderBloqueado(res, retryAfter) {
  const segundos = Math.max(1, Number.parseInt(retryAfter, 10) || bruteForce.LIMITES.BLOQUEIO_SEG);
  res.set('Retry-After', String(segundos));
  return res.status(429).json({
    message: MENSAGEM_BLOQUEIO,
    error_code: 'current_password_rate_limited',
    codigo: 'REAUTH_RATE_LIMITED',
    retry_after: segundos
  });
}

function _responderIndisponivel(res) {
  return res.status(503).json({
    message: MENSAGEM_INDISPONIVEL,
    error_code: 'current_password_check_unavailable',
    codigo: 'REAUTH_UNAVAILABLE'
  });
}

function exigirSenhaAtual(contexto) {
  return async (req, res, next) => {
    const senhaAtual = req.body?.senha_atual;
    // A senha nunca segue para o controller nem para logs.
    if (req.body && typeof req.body === 'object') delete req.body.senha_atual;

    // Ausente: não é tentativa (não conta).
    if (senhaAtual === undefined || senhaAtual === null || String(senhaAtual) === '') {
      return res.status(422).json({
        message: 'Confirme a sua senha (senha_atual) para esta operação.',
        error_code: 'current_password_required'
      });
    }

    let reserva;
    try {
      const dims = dimensoesReautenticacao(req);
      if (!dims) return _responderIndisponivel(res);
      reserva = await bruteForce.reservar(dims);
    } catch (error) {
      console.error('[reautenticacao] Limite de tentativas indisponível:', _diagnostico(error, 'reservar'));
      return _responderIndisponivel(res);
    }
    if (!reserva.permitido) return _responderBloqueado(res, reserva.retryAfter);

    let confere;
    try {
      const idUsuario = Number.parseInt(req.idcliente, 10);
      const [usuario] = await postgres.query(
        `SELECT senha_hash FROM "condominio-bh"."tb-usuarios" WHERE id = :id LIMIT 1`,
        { replacements: { id: Number.isInteger(idUsuario) ? idUsuario : 0 }, type: QueryTypes.SELECT }
      );
      const hash = usuario ? usuario.senha_hash : null;
      confere = _ehHashBcrypt(hash) ? await bcrypt.compare(String(senhaAtual), hash) : false;
    } catch (error) {
      // A reserva continua contada (fail closed): falha ao conferir não libera tentativa extra.
      console.error('[reautenticacao] Falha ao conferir senha:', _diagnostico(error));
      return _responderIndisponivel(res);
    }

    await bruteForce.limparOportunista();

    if (!confere) {
      await registrarAuditoria({
        req,
        acao: 'reautenticacao_falhou',
        entidade: contexto,
        detalhes: { rota: req.originalUrl ? String(req.originalUrl).split('?')[0] : null }
      });
      if (reserva.bloqueouAgora) return _responderBloqueado(res, reserva.retryAfterBloqueio);
      return res.status(422).json({ message: 'Senha atual incorreta.', error_code: 'current_password_invalid' });
    }

    // Senha correta: zera a contagem do usuário e devolve a reserva do IP. Falha
    // aqui não impede a operação (a senha já foi validada) e não abre brecha.
    try {
      await bruteForce.sucesso(reserva);
    } catch (error) {
      console.error('[reautenticacao] Falha ao limpar tentativas após sucesso:', _diagnostico(error, 'sucesso'));
    }
    return next();
  };
}

module.exports = { exigirSenhaAtual, MENSAGEM_BLOQUEIO };
