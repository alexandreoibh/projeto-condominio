'use strict';

// Contenção das integrações bancárias (B2.1, após o incidente de 22/11/2026).
//
// Interruptor global FAIL-CLOSED: só o valor exato "true" em
// BANKING_INTEGRATIONS_ENABLED habilita qualquer comunicação bancária
// (OAuth, saldo, extrato, cobrança, PDF, cancelamento, reconciliação,
// webhook). Ausente, vazio, "false", "TRUE", "1", " true"... → desabilitado.
// Não existe outra forma de habilitar (nem parâmetro HTTP, nem banco, nem
// configuração do condomínio).
//
// Também exige integração ATIVA (ativo === true) para qualquer operação que
// use as credenciais de uma integração.
//
// As mensagens são neutras: nunca expõem configuração interna.
// Sem dependências (importado por clients, registry, cipher e rotas).

const CODIGO_DESABILITADO = 'BANKING_DISABLED';
const CODIGO_INATIVA = 'BANKING_INTEGRATION_INACTIVE';

class BankingDisabledError extends Error {
  constructor() {
    super('Integração bancária temporariamente indisponível.');
    this.name = 'BankingDisabledError';
    this.codigo = CODIGO_DESABILITADO;
    this.status = 503;
  }
}

class BankingIntegrationInactiveError extends Error {
  constructor() {
    super('Integração bancária inativa.');
    this.name = 'BankingIntegrationInactiveError';
    this.codigo = CODIGO_INATIVA;
    this.status = 409;
  }
}

function habilitado() {
  return process.env.BANKING_INTEGRATIONS_ENABLED === 'true';
}

function exigirHabilitado() {
  if (!habilitado()) throw new BankingDisabledError();
}

function exigirIntegracaoAtiva(credencial) {
  if (!credencial || typeof credencial !== 'object' || credencial.ativo !== true) {
    throw new BankingIntegrationInactiveError();
  }
}

// B2.2 / B2.2.1 / B2.2.2: credenciais completas — MESMA regra do CHECK
// ck_fin_integracao_ativa_credenciais (migration 20261202000001, versão
// 'b2.2.2'): provider conhecido (inter, itau, bradesco); valor presente com
// ao menos um caractere fora de [:space:] do
// POSIX (espaço, \t, \n, \r, \f, \v) — vazio ou só espaços não conta. Itaú:
// certificado e chave opcionais, mas em PAR. Provider ausente ou desconhecido
// nunca é completo. Integração revogada ou incompleta nunca opera.
const COM_CONTEUDO = /[^ \t\n\r\f\v]/;

function _temConteudo(v) {
  return v !== null && v !== undefined && COM_CONTEUDO.test(String(v));
}

const PROVIDERS_CONHECIDOS = new Set(['inter', 'itau', 'bradesco']);

function credenciaisCompletas(linha) {
  if (!linha || typeof linha !== 'object') return false;
  if (!PROVIDERS_CONHECIDOS.has(linha.provider)) return false;
  if (!_temConteudo(linha.client_id) || !_temConteudo(linha.client_secret_cifrado)) return false;
  const temCert = _temConteudo(linha.certificado_cifrado);
  const temChave = _temConteudo(linha.chave_privada_cifrada);
  if (linha.provider === 'itau') {
    const semNenhum = (linha.certificado_cifrado === null || linha.certificado_cifrado === undefined)
      && (linha.chave_privada_cifrada === null || linha.chave_privada_cifrada === undefined);
    return semNenhum || (temCert && temChave);
  }
  return temCert && temChave;
}

/**
 * Réplica do CHECK inteiro: ativo nunca NULL; inativa sempre aceita; ativa só
 * com credenciais completas. (Usada para conferir a paridade JS × SQL.)
 */
function linhaAceitaPeloCheck(linha) {
  if (!linha || typeof linha !== 'object' || typeof linha.ativo !== 'boolean') return false;
  return linha.ativo === false || credenciaisCompletas(linha);
}

function exigirCredenciaisCompletas(linha) {
  if (!credenciaisCompletas(linha)) throw new BankingIntegrationInactiveError();
}

function ehErroBancarioDeBloqueio(err) {
  return err instanceof BankingDisabledError || err instanceof BankingIntegrationInactiveError;
}

/** Responde 503/409 para erros de bloqueio; devolve false para qualquer outro erro. */
function responderErroBancario(res, err) {
  if (!ehErroBancarioDeBloqueio(err)) return false;
  res.status(err.status).json({ message: err.message, codigo: err.codigo });
  return true;
}

/** Middleware: 503 BANKING_DISABLED antes de qualquer processamento bancário. */
function bloquearSeDesabilitado(req, res, next) {
  if (!habilitado()) {
    const erro = new BankingDisabledError();
    return res.status(erro.status).json({ message: erro.message, codigo: erro.codigo });
  }
  return next();
}

module.exports = {
  CODIGO_DESABILITADO,
  CODIGO_INATIVA,
  BankingDisabledError,
  BankingIntegrationInactiveError,
  habilitado,
  exigirHabilitado,
  exigirIntegracaoAtiva,
  credenciaisCompletas,
  linhaAceitaPeloCheck,
  exigirCredenciaisCompletas,
  PROVIDERS_CONHECIDOS,
  ehErroBancarioDeBloqueio,
  responderErroBancario,
  bloquearSeDesabilitado
};
