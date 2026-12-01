#!/usr/bin/env node
'use strict';

// B2.2 — procedimento para credenciais RESIDUAIS: integrações desativadas
// ANTES da B2.2 (só ativo = false) que ainda guardam client_id, segredo,
// certificado, chave privada ou token cifrados.
//
// NÃO EXECUTAR EM PRODUÇÃO sem autorização explícita e janela combinada.
// Pré-requisito: migration 20261202000001-b2-2-eliminacao-credenciais aplicada.
//
// Uso (conexão = variáveis de ambiente da aplicação, src/database/config_postgres.js):
//   node scripts/seguranca/b2-2-credenciais-residuais.js
//       → SOMENTE inventário (padrão): ids e quais colunas estão preenchidas.
//         Nunca imprime valores. Não altera nada.
//   CONFIRMAR_ELIMINACAO=ELIMINAR-CREDENCIAIS-RESIDUAIS \
//   node scripts/seguranca/b2-2-credenciais-residuais.js --eliminar --alvo-confirmado=<host do banco>
//       → elimina, UMA transação por integração (mesma rotina do DELETE da API,
//         revogarIntegracao, com somenteInativa: uma integração reconectada
//         depois do inventário é ignorada, nunca revogada).
//
// Equivalente SQL para DBeaver: src/database/sql/20261202000002-b2-2-credenciais-residuais.sql
// Remoção LÓGICA: backups/PITR/WAL continuam com os cifrados antigos (ver docs).

const { QueryTypes } = require('sequelize');
const postgres = require('../../src/database/postgres');
const { revogarIntegracao } = require('../../src/integrations/shared/revogacaoCredenciais');

const FRASE_CONFIRMACAO = 'ELIMINAR-CREDENCIAIS-RESIDUAIS';

const SQL_INVENTARIO = `
  SELECT id, id_condominio, provider, ambiente,
         (client_id IS NOT NULL)              AS client_id,
         (client_secret_cifrado IS NOT NULL)  AS client_secret,
         (certificado_cifrado IS NOT NULL)    AS certificado,
         (chave_privada_cifrada IS NOT NULL)  AS chave_privada,
         (access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL) AS token,
         updated_at
    FROM "condominio-bh".tb_fin_integracao_bancaria
   WHERE ativo = false
     AND (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
          OR chave_privada_cifrada IS NOT NULL OR access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL)
   ORDER BY id`;

/** Inventário: só metadados e flags booleanas (nunca valores). */
async function inventariar() {
  const linhas = await postgres.query(SQL_INVENTARIO, { type: QueryTypes.SELECT });
  const porProvider = {};
  for (const l of linhas) {
    const chave = `${l.provider}/${l.ambiente}`;
    porProvider[chave] = (porProvider[chave] || 0) + 1;
  }
  return { total: linhas.length, porProvider, linhas };
}

/**
 * @param {object} p
 * @param {string} p.confirmacao deve ser exatamente FRASE_CONFIRMACAO
 * @param {string} p.alvoConfirmado deve ser igual a p.hostAtual
 * @param {string} p.hostAtual host da conexão em uso
 */
async function eliminarResiduos({ confirmacao, alvoConfirmado, hostAtual } = {}) {
  if (confirmacao !== FRASE_CONFIRMACAO) throw new Error('Confirmação ausente: defina CONFIRMAR_ELIMINACAO com a frase exata.');
  if (!hostAtual || alvoConfirmado !== hostAtual) throw new Error('Alvo não confirmado: --alvo-confirmado deve ser igual ao host da conexão.');

  const { linhas } = await inventariar();
  const resultado = { revogadas: [], ja_revogadas: [], ignoradas_ativas: [], nao_encontradas: [], falhas: [] };
  for (const l of linhas) {
    try {
      const r = await revogarIntegracao({ id: l.id, idCondominio: l.id_condominio, somenteInativa: true });
      if (!r.encontrada) resultado.nao_encontradas.push(l.id);
      else if (r.efeito === 'revogada') resultado.revogadas.push(l.id);
      else if (r.efeito === 'ignorada_ativa') resultado.ignoradas_ativas.push(l.id);
      else resultado.ja_revogadas.push(l.id);
    } catch (error) {
      resultado.falhas.push({ id: l.id, codigo: error.codigo || 'ERRO', sqlstate: error.sqlstate || null });
    }
  }
  return resultado;
}

function _hostAtual() {
  return (postgres.config && postgres.config.host) || null;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const eliminar = argv.includes('--eliminar');
  const alvo = (argv.find((a) => a.startsWith('--alvo-confirmado=')) || '').split('=')[1] || null;
  try {
    if (!eliminar) {
      const inv = await inventariar();
      console.log(JSON.stringify({ modo: 'inventario', host: _hostAtual(), ...inv }, null, 2));
      return 0;
    }
    const r = await eliminarResiduos({ confirmacao: env.CONFIRMAR_ELIMINACAO, alvoConfirmado: alvo, hostAtual: _hostAtual() });
    console.log(JSON.stringify({ modo: 'eliminacao', host: _hostAtual(), ...r }, null, 2));
    return r.falhas.length ? 2 : 0;
  } catch (error) {
    console.error(`[b2-2-residuais] ${error.message}`);
    return 1;
  } finally {
    if (typeof postgres.close === 'function') await postgres.close().catch(() => {});
  }
}

if (require.main === module) {
  main().then((codigo) => { process.exitCode = codigo; });
}

module.exports = { inventariar, eliminarResiduos, main, FRASE_CONFIRMACAO, SQL_INVENTARIO };
