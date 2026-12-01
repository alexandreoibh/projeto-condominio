'use strict';

// Sanitização de erros das integrações bancárias (B2.1.1).
//
// Nada que venha de exceções internas (decifragem, chave ausente, TLS, SQL,
// código) ou da rede (URLs, IPs, mensagens do Node) chega a respostas HTTP,
// registros no banco ou logs. Mensagem de NEGÓCIO devolvida pelo banco (4xx,
// ex.: "pagador.cpfCnpj: inválido") é preservada para o síndico corrigir o
// cadastro, mas limpa: sem controle, URLs, e-mails nem sequências numéricas
// longas (CPF, CNPJ, conta, chaves), e limitada a 200 caracteres.

const BankingHttpError = require('./bankingHttpError');
const bankingGuard = require('./bankingGuard');

const MSG_COMUNICACAO = 'Falha de comunicação com o banco.';
const MSG_INTERNA = 'Falha interna na integração bancária.';
const MAX = 200;

function limparTextoBanco(texto) {
  const limpo = String(texto || '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/[^\s@]+@[^\s@]+/g, '[email]')
    .replace(/\d[\d.\-/\s]{3,}\d/g, '[dado]')
    .replace(/\s+/g, ' ')
    .trim();
  return limpo.slice(0, MAX);
}

/** Mensagem que pode ir para resposta, banco ou log. */
function mensagemSegura(err) {
  if (bankingGuard.ehErroBancarioDeBloqueio(err)) return err.message;
  if (err instanceof BankingHttpError) {
    if (err.natureza) return err.message; // rede, redirecionamento, destino: já neutras
    if (err.status && err.status >= 400 && err.status < 500) {
      const texto = limparTextoBanco(err.message);
      return texto ? `O banco recusou a operação: ${texto}` : `O banco recusou a operação (HTTP ${err.status}).`;
    }
    return MSG_COMUNICACAO;
  }
  return MSG_INTERNA;
}

function _codigoSeguro(valor) {
  const s = String(valor || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 60);
  return s || null;
}

/** Linha de log sem mensagens livres: só tipo, status, código e contexto. */
function logSeguro(contexto, err, extras = {}) {
  const dados = {
    erro: err && err.name ? String(err.name).slice(0, 60) : 'Error',
    status: err && Number.isInteger(err.status) ? err.status : null,
    codigo: _codigoSeguro(err && (err.codigo || err.codigoProvider)),
    natureza: err && err.natureza ? err.natureza : null,
    ...extras
  };
  console.error(`[${contexto}] ${JSON.stringify(dados)}`);
}

module.exports = { mensagemSegura, logSeguro, limparTextoBanco, MSG_COMUNICACAO, MSG_INTERNA };
