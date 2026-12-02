'use strict';

// B2.2 — revogação de uma integração bancária: desativa E elimina as
// credenciais persistidas numa ÚNICA transação.
//
// Eliminado (NULL): client_id, client_secret_cifrado, certificado_cifrado,
// chave_privada_cifrada, access_token_cifrado, access_token_expira_em e
// ultimo_erro. status_conexao = 'revogada'; credenciais_eliminadas_em marca o
// momento da última eliminação (repetições sem credenciais não alteram nada).
// Preservado: id, id_condominio, provider, ambiente, conta_corrente, agencia,
// chave_pix (conciliação), multa/juros, id_usuario_cadastro, created_at e TODAS
// as tabelas de histórico (cobranças, receitas, webhook log, auditoria).
//
// Remoção LÓGICA: não equivale a destruição física (backups/PITR do Neon, WAL,
// tuplas mortas até o VACUUM — ver docs/seguranca/banking-contencao-b2-1.md).
//
// Não depende do interruptor global (operação local) e nunca decifra nada.

const { QueryTypes } = require('sequelize');
const postgres = require('../../database/postgres');

const LOCK_TIMEOUT_PADRAO_MS = 5000;

// Trecho ÚNICO da eliminação (usado pela API e pelo procedimento de resíduos).
// credenciais_geracao NÃO aparece aqui: o trigger trg_fin_integracao_geracao a
// incrementa (e zera o token) porque credenciais e ativo mudam.
const SQL_SET_REVOGACAO = `ativo = false,
              client_id = NULL,
              client_secret_cifrado = NULL,
              certificado_cifrado = NULL,
              chave_privada_cifrada = NULL,
              access_token_cifrado = NULL,
              access_token_expira_em = NULL,
              access_token_geracao = NULL,
              ultimo_erro = NULL,
              status_conexao = 'revogada',
              credenciais_eliminadas_em = NOW(),
              credenciais_eliminadas_por = :idUsuario,
              updated_at = NOW()`;

// B2.2.2: linha que ainda guarda algum dado de autenticação OU metadado
// sensível (geração do token; ultimo_erro de linhas anteriores à B2.1.1 pode
// conter texto bruto do banco). Mesmo texto do predicado /*RESIDUO*/ de
// src/database/sql/20261202000002-b2-2-credenciais-residuais.sql (conferido em teste).
const SQL_POSSUI_DADOS_SENSIVEIS = `(client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
        OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL
        OR access_token_geracao IS NOT NULL OR ultimo_erro IS NOT NULL)`;

// Resíduo: linha NÃO ativa (inclui ativo NULL) com dado sensível. Predicado
// único para inventário, manifesto, comparação e UPDATE.
const SQL_RESIDUO = `ativo IS NOT TRUE
   AND ${SQL_POSSUI_DADOS_SENSIVEIS}`;

const ERROS = Object.freeze({
  EM_ANDAMENTO: { status: 409, codigo: 'BANKING_OPERACAO_EM_ANDAMENTO', message: 'Há uma operação em andamento nesta integração. Tente novamente em instantes.' },
  INDISPONIVEL: { status: 503, codigo: 'BANKING_REVOCATION_UNAVAILABLE', message: 'Não foi possível desativar a integração agora. Tente novamente mais tarde.' },
  INTERNO: { status: 500, codigo: 'BANKING_INTERNAL_ERROR', message: 'Falha ao desativar integração bancária.' }
});

class RevogacaoError extends Error {
  constructor(tipo, causa) {
    super(tipo.message);
    this.name = 'RevogacaoError';
    this.status = tipo.status;
    this.codigo = tipo.codigo;
    this.sqlstate = _sqlstate(causa);
  }
}

function _sqlstate(error) {
  return (error && (error.parent || error.original || error).code) || null;
}

function _classificar(error) {
  const sqlstate = _sqlstate(error);
  if (sqlstate === '55P03') return ERROS.EM_ANDAMENTO; // lock_timeout: operação concorrente segurando a linha
  // Schema sem a migration B2.2 (coluna NOT NULL / coluna inexistente): fail closed.
  if (sqlstate === '23502' || sqlstate === '42703') return ERROS.INDISPONIVEL;
  return ERROS.INTERNO;
}

async function _rollbackSeguro(transaction) {
  if (transaction && !transaction.finished) await transaction.rollback().catch(() => {});
}

function _idUsuario(valor) {
  const n = Number.parseInt(valor, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function _lockTimeoutMs(valor) {
  const n = Number.parseInt(valor, 10);
  return Number.isInteger(n) && n >= 50 && n <= 60000 ? n : LOCK_TIMEOUT_PADRAO_MS;
}

/**
 * @param {object} p
 * @param {number|string} p.id
 * @param {number|string} p.idCondominio escopo obrigatório (outro condomínio → não encontrada)
 * @param {number|null} [p.idUsuario] ator (gravado em credenciais_eliminadas_por)
 * @param {number} [p.lockTimeoutMs]
 * @param {boolean} [p.somenteInativa] procedimento de resíduos: nunca revoga uma
 *   integração que esteja ATIVA no momento do lock (reconectada depois do inventário).
 * @returns {Promise<{encontrada: false} | {encontrada: true, efeito: 'revogada'|'ja_revogada'|'ignorada_ativa', provider: string}>}
 * @throws {RevogacaoError}
 */
async function revogarIntegracao({ id, idCondominio, idUsuario = null, lockTimeoutMs, somenteInativa = false } = {}) {
  if (id === null || id === undefined || idCondominio === null || idCondominio === undefined) {
    return { encontrada: false };
  }
  let transaction = null;
  try {
    transaction = await postgres.transaction();
    await postgres.query(`SET LOCAL lock_timeout = '${_lockTimeoutMs(lockTimeoutMs)}ms'`, { transaction });

    const [linha] = await postgres.query(
      `SELECT id, provider, ativo, ${SQL_POSSUI_DADOS_SENSIVEIS} AS possui_credenciais
         FROM "condominio-bh".tb_fin_integracao_bancaria
        WHERE id = :id AND id_condominio = :idCondominio
        FOR UPDATE`,
      { replacements: { id, idCondominio }, type: QueryTypes.SELECT, transaction }
    );

    if (!linha) {
      await _rollbackSeguro(transaction);
      return { encontrada: false };
    }

    if (somenteInativa && linha.ativo === true) {
      await _rollbackSeguro(transaction);
      return { encontrada: true, efeito: 'ignorada_ativa', provider: linha.provider };
    }

    if (linha.ativo === false && linha.possui_credenciais === false) {
      await transaction.commit(); // idempotente: nada a eliminar
      return { encontrada: true, efeito: 'ja_revogada', provider: linha.provider };
    }

    const [atualizadas] = await postgres.query(
      `UPDATE "condominio-bh".tb_fin_integracao_bancaria
          SET ${SQL_SET_REVOGACAO}
        WHERE id = :id AND id_condominio = :idCondominio
        RETURNING id`,
      { replacements: { id, idCondominio, idUsuario: _idUsuario(idUsuario) }, type: QueryTypes.UPDATE, transaction }
    );
    if (!Array.isArray(atualizadas) || atualizadas.length !== 1) {
      throw new Error('revogação não atualizou exatamente uma linha');
    }

    await transaction.commit();
    return { encontrada: true, efeito: 'revogada', provider: linha.provider };
  } catch (error) {
    await _rollbackSeguro(transaction);
    throw new RevogacaoError(_classificar(error), error);
  } finally {
    invalidarCachesLocais(id);
  }
}

/** Descarta tokens em memória desta instância (as demais revalidam no banco a cada operação). */
function invalidarCachesLocais(idIntegracao) {
  // require tardio: evita ciclo de carga (auth clients → guard → ...).
  for (const modulo of ['../inter/interAuthClient', '../itau/itauAuthClient', '../bradesco/bradescoAuthClient']) {
    try {
      require(modulo).invalidarCache(idIntegracao);
    } catch (_) { /* módulo indisponível: nada em cache nele */ }
  }
}

module.exports = {
  revogarIntegracao, invalidarCachesLocais, RevogacaoError, ERROS, LOCK_TIMEOUT_PADRAO_MS,
  SQL_SET_REVOGACAO, SQL_POSSUI_DADOS_SENSIVEIS, SQL_RESIDUO, _idUsuario
};
