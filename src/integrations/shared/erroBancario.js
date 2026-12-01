'use strict';

// Sanitização de erros das integrações bancárias.
//
// B2.1.2: NENHUM texto vindo de fora (banco, rede, Node, SQL, decifragem) chega
// a respostas HTTP, registros no banco ou logs. A saída é sempre uma mensagem
// LOCAL fixa + um código estável, escolhidos pela NATUREZA do erro (classe,
// status HTTP do banco) — não por expressões regulares sobre o texto recebido.
// (Até a B2.1.1 a recusa 4xx do banco repassava o texto limpo por regex.)

const BankingHttpError = require('./bankingHttpError');
const bankingGuard = require('./bankingGuard');

const MSG_COMUNICACAO = 'Falha de comunicação com o banco.';
const MSG_INTERNA = 'Falha interna na integração bancária.';
const MSG_RECUSA = 'O banco recusou a operação.';
const MSG_RECUSA_CREDENCIAIS = 'O banco recusou as credenciais.';
const MSG_ULTIMO_ERRO_GENERICO = 'Falha na última verificação com o banco.';

const CODIGOS = Object.freeze({
  PROVIDER_REJECTED: 'BANKING_PROVIDER_REJECTED',
  PROVIDER_AUTH: 'BANKING_PROVIDER_AUTH',
  COMMUNICATION: 'BANKING_COMMUNICATION_ERROR',
  INTERNAL: 'BANKING_INTERNAL_ERROR'
});

// Única lista de mensagens que podem ser exibidas a partir de valores gravados
// (ultimo_erro, payload de falha de emissão). Qualquer outro valor — inclusive
// registros anteriores à B2.1.2 — é substituído por mensagem genérica.
const MENSAGENS_LOCAIS = Object.freeze(new Set([
  MSG_COMUNICACAO, MSG_INTERNA, MSG_RECUSA, MSG_RECUSA_CREDENCIAIS, 'Destino bancário não autorizado.',
  'Integração bancária temporariamente indisponível.', 'Integração bancária inativa.'
]));

function _classificar(err) {
  if (bankingGuard.ehErroBancarioDeBloqueio(err)) return { mensagem: err.message, codigo: err.codigo };
  if (err instanceof BankingHttpError) {
    if (err.natureza) return { mensagem: err.message, codigo: CODIGOS.COMMUNICATION }; // rede/redirect/destino: já neutras
    if (err.status === 401 || err.status === 403) return { mensagem: MSG_RECUSA_CREDENCIAIS, codigo: CODIGOS.PROVIDER_AUTH };
    if (err.status && err.status >= 400 && err.status < 500) return { mensagem: MSG_RECUSA, codigo: CODIGOS.PROVIDER_REJECTED };
    return { mensagem: MSG_COMUNICACAO, codigo: CODIGOS.COMMUNICATION };
  }
  return { mensagem: MSG_INTERNA, codigo: CODIGOS.INTERNAL };
}

/** Mensagem local que pode ir para resposta, banco ou log. */
function mensagemSegura(err) {
  return _classificar(err).mensagem;
}

/** Código estável correspondente (BANKING_*). */
function codigoErroBancario(err) {
  return _classificar(err).codigo;
}

/** Valor gravado de ultimo_erro → só mensagem local conhecida; senão genérica. */
function ultimoErroExibivel(valor) {
  if (valor === null || valor === undefined) return null;
  return MENSAGENS_LOCAIS.has(valor) ? valor : MSG_ULTIMO_ERRO_GENERICO;
}

/** Linha de log sem mensagens livres: só classe, status, código local e contexto. */
function logSeguro(contexto, err, extras = {}) {
  const dados = {
    erro: err && typeof err.name === 'string' && /^[A-Za-z]{1,60}$/.test(err.name) ? err.name : 'Error',
    status: err && Number.isInteger(err.status) ? err.status : null,
    codigo: codigoErroBancario(err),
    natureza: err && typeof err.natureza === 'string' ? err.natureza : null,
    ...extras
  };
  console.error(`[${contexto}] ${JSON.stringify(dados)}`);
}

module.exports = {
  mensagemSegura,
  codigoErroBancario,
  ultimoErroExibivel,
  logSeguro,
  CODIGOS,
  MENSAGENS_LOCAIS,
  MSG_COMUNICACAO,
  MSG_INTERNA,
  MSG_RECUSA,
  MSG_RECUSA_CREDENCIAIS,
  MSG_ULTIMO_ERRO_GENERICO
};
