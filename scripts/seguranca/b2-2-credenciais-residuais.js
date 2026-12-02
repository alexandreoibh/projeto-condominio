#!/usr/bin/env node
'use strict';

// B2.2 / B2.2.1 — procedimento para credenciais RESIDUAIS: integrações
// desativadas ANTES da B2.2 (só ativo = false) que ainda guardam client_id,
// segredo, certificado, chave privada ou token cifrados.
//
// NÃO EXECUTAR EM PRODUÇÃO sem autorização explícita e janela combinada.
// Pré-requisito: migration 20261202000001-b2-2-eliminacao-credenciais aplicada.
//
// Fluxo em DUAS etapas (B2.2.1): a eliminação atinge EXATAMENTE os ids e as
// versões (credenciais_geracao) aprovados no inventário — nunca "o que houver
// agora" e nunca só pela contagem.
//
//   1) Inventário (padrão; não altera nada, nunca imprime valores):
//        node scripts/seguranca/b2-2-credenciais-residuais.js --salvar-manifesto=residuos.json
//      → grava { itens: [{ id, geracao }], assinatura } e imprime a assinatura.
//
//   2) Eliminação (UMA transação para o conjunto inteiro):
//        CONFIRMAR_ELIMINACAO=ELIMINAR-CREDENCIAIS-RESIDUAIS \
//        node scripts/seguranca/b2-2-credenciais-residuais.js --eliminar \
//             --manifesto=residuos.json --assinatura=<assinatura do passo 1> --alvo-confirmado=<host do banco>
//      → trava as linhas, exige igualdade EXATA entre os resíduos atuais e o
//        manifesto (ids e gerações; todas inativas), elimina e confere o
//        RETURNING. Qualquer divergência → ROLLBACK integral.
//
// Equivalente SQL para DBeaver: src/database/sql/20261202000002-b2-2-credenciais-residuais.sql
// Remoção LÓGICA: backups/PITR/WAL continuam com os cifrados antigos (ver docs).

const crypto = require('crypto');
const fs = require('fs');
const { QueryTypes } = require('sequelize');
const postgres = require('../../src/database/postgres');
const { registrarAuditoria } = require('../../src/helpers/auditoria');
const { SQL_SET_REVOGACAO, SQL_POSSUI_CREDENCIAIS, LOCK_TIMEOUT_PADRAO_MS } = require('../../src/integrations/shared/revogacaoCredenciais');

const FRASE_CONFIRMACAO = 'ELIMINAR-CREDENCIAIS-RESIDUAIS';
const VERSAO_MANIFESTO = 'b2.2.1';

const SQL_INVENTARIO = `
  SELECT id, id_condominio, provider, ambiente, credenciais_geracao::text AS geracao,
         (client_id IS NOT NULL)              AS client_id,
         (client_secret_cifrado IS NOT NULL)  AS client_secret,
         (certificado_cifrado IS NOT NULL)    AS certificado,
         (chave_privada_cifrada IS NOT NULL)  AS chave_privada,
         (access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL) AS token,
         updated_at
    FROM "condominio-bh".tb_fin_integracao_bancaria
   WHERE ativo IS NOT TRUE AND ${SQL_POSSUI_CREDENCIAIS}
   ORDER BY id`;

class ManifestoError extends Error {
  constructor(codigo, mensagem, detalhes = {}) {
    super(mensagem);
    this.name = 'ManifestoError';
    this.codigo = codigo;
    this.detalhes = detalhes; // só ids e contagens — nunca valores
  }
}

function _canonico(itens) {
  return [...itens]
    .map((i) => [Number(i.id), String(i.geracao)])
    .sort((a, b) => a[0] - b[0]);
}

function assinar(itens) {
  return crypto.createHash('sha256').update(JSON.stringify(_canonico(itens))).digest('hex');
}

/** Inventário: só metadados, flags booleanas e o manifesto assinado (nunca valores). */
async function inventariar() {
  const linhas = await postgres.query(SQL_INVENTARIO, { type: QueryTypes.SELECT });
  const porProvider = {};
  for (const l of linhas) {
    const chave = `${l.provider}/${l.ambiente}`;
    porProvider[chave] = (porProvider[chave] || 0) + 1;
  }
  const itens = linhas.map((l) => ({ id: Number(l.id), geracao: String(l.geracao) }));
  return { total: linhas.length, porProvider, linhas, manifesto: { versao: VERSAO_MANIFESTO, itens, assinatura: assinar(itens) } };
}

function _validarManifesto(manifesto, assinaturaInformada) {
  if (!manifesto || manifesto.versao !== VERSAO_MANIFESTO || !Array.isArray(manifesto.itens) || manifesto.itens.length === 0) {
    throw new ManifestoError('MANIFESTO_INVALIDO', 'Manifesto ausente, vazio ou de outra versão.');
  }
  const ids = new Set();
  for (const i of manifesto.itens) {
    const id = Number(i && i.id);
    if (!Number.isInteger(id) || id <= 0 || !/^\d{1,19}$/.test(String(i.geracao)) || ids.has(id)) {
      throw new ManifestoError('MANIFESTO_INVALIDO', 'Manifesto com item inválido ou repetido.');
    }
    ids.add(id);
  }
  const calculada = assinar(manifesto.itens);
  if (calculada !== manifesto.assinatura || calculada !== assinaturaInformada) {
    throw new ManifestoError('ASSINATURA_DIVERGENTE', 'Assinatura do manifesto não confere com a informada.');
  }
}

/**
 * Elimina EXATAMENTE os itens do manifesto, numa única transação.
 * @param {object} p
 * @param {{versao: string, itens: Array<{id: number, geracao: string}>, assinatura: string}} p.manifesto
 * @param {string} p.assinatura assinatura aprovada (do inventário)
 * @param {string} p.confirmacao deve ser exatamente FRASE_CONFIRMACAO
 * @param {string} p.alvoConfirmado deve ser igual a p.hostAtual
 * @param {string} p.hostAtual host da conexão em uso
 * @param {number} [p.lockTimeoutMs]
 */
async function eliminarResiduos({ manifesto, assinatura, confirmacao, alvoConfirmado, hostAtual, lockTimeoutMs = LOCK_TIMEOUT_PADRAO_MS } = {}) {
  if (confirmacao !== FRASE_CONFIRMACAO) throw new ManifestoError('SEM_CONFIRMACAO', 'Confirmação ausente: defina CONFIRMAR_ELIMINACAO com a frase exata.');
  if (!hostAtual || alvoConfirmado !== hostAtual) throw new ManifestoError('ALVO_NAO_CONFIRMADO', 'Alvo não confirmado: --alvo-confirmado deve ser igual ao host da conexão.');
  _validarManifesto(manifesto, assinatura);

  const esperado = new Map(_canonico(manifesto.itens).map(([id, g]) => [id, g]));
  const ids = [...esperado.keys()];
  const ms = Number.isInteger(lockTimeoutMs) && lockTimeoutMs >= 50 && lockTimeoutMs <= 60000 ? lockTimeoutMs : LOCK_TIMEOUT_PADRAO_MS;

  const transaction = await postgres.transaction();
  try {
    await postgres.query(`SET LOCAL lock_timeout = '${ms}ms'`, { transaction });
    // Trava os resíduos atuais E as linhas do manifesto (ainda que tenham mudado).
    const atuais = await postgres.query(
      `SELECT id, ativo, credenciais_geracao::text AS geracao, ${SQL_POSSUI_CREDENCIAIS} AS possui
         FROM "condominio-bh".tb_fin_integracao_bancaria
        WHERE (ativo IS NOT TRUE AND ${SQL_POSSUI_CREDENCIAIS}) OR id IN (:ids)
        ORDER BY id
        FOR UPDATE`,
      { replacements: { ids }, type: QueryTypes.SELECT, transaction }
    );

    const porId = new Map(atuais.map((l) => [Number(l.id), l]));
    const divergencias = { fora_do_manifesto: [], ausentes: [], geracao_alterada: [], reativadas: [], sem_credenciais: [] };
    for (const l of atuais) {
      if (l.ativo !== true && l.possui === true && !esperado.has(Number(l.id))) divergencias.fora_do_manifesto.push(Number(l.id));
    }
    for (const [id, geracao] of esperado) {
      const l = porId.get(id);
      if (!l) divergencias.ausentes.push(id);
      else if (l.ativo !== false) divergencias.reativadas.push(id);
      else if (String(l.geracao) !== geracao) divergencias.geracao_alterada.push(id);
      else if (l.possui !== true) divergencias.sem_credenciais.push(id);
    }
    if (Object.values(divergencias).some((v) => v.length)) {
      throw new ManifestoError('MANIFESTO_DIVERGENTE', 'Resíduos atuais divergem do manifesto aprovado; nada foi alterado.', divergencias);
    }

    const atualizadas = await postgres.query(
      `UPDATE "condominio-bh".tb_fin_integracao_bancaria
          SET ${SQL_SET_REVOGACAO}
        WHERE id IN (:ids) AND ativo = false
        RETURNING id, credenciais_geracao::text AS geracao_nova`,
      { replacements: { ids, idUsuario: null }, type: QueryTypes.SELECT, transaction }
    );
    const devolvidos = atualizadas.map((l) => Number(l.id)).sort((a, b) => a - b);
    const conferem = devolvidos.length === ids.length && devolvidos.every((id, i) => id === ids[i])
      && atualizadas.every((l) => BigInt(l.geracao_nova) === BigInt(esperado.get(Number(l.id))) + 1n);
    if (!conferem) {
      throw new ManifestoError('RETORNO_DIVERGENTE', 'A eliminação não atingiu exatamente os itens do manifesto; nada foi alterado.', { esperados: ids, devolvidos });
    }

    await transaction.commit();
  } catch (error) {
    if (!transaction.finished) await transaction.rollback().catch(() => {});
    if (error instanceof ManifestoError) throw error;
    const sqlstate = (error && (error.parent || error.original || error).code) || null;
    throw new ManifestoError(sqlstate === '55P03' ? 'LINHAS_EM_USO' : 'FALHA_SQL', 'Falha na eliminação; nada foi alterado.', { sqlstate });
  }

  await registrarAuditoria({
    acao: 'integracao_credenciais_residuais_eliminadas',
    entidade: 'integracao_bancaria',
    detalhes: { total: ids.length, ids, assinatura_manifesto: manifesto.assinatura.slice(0, 16) }
  });
  return { eliminadas: ids };
}

function _hostAtual() {
  return (postgres.config && postgres.config.host) || null;
}

function _arg(argv, nome) {
  const a = argv.find((x) => x.startsWith(`--${nome}=`));
  return a ? a.slice(nome.length + 3) : null;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  try {
    if (!argv.includes('--eliminar')) {
      const inv = await inventariar();
      const arquivo = _arg(argv, 'salvar-manifesto');
      if (arquivo) fs.writeFileSync(arquivo, JSON.stringify(inv.manifesto, null, 2), { flag: 'wx' });
      console.log(JSON.stringify({ modo: 'inventario', host: _hostAtual(), total: inv.total, porProvider: inv.porProvider,
        linhas: inv.linhas, assinatura: inv.manifesto.assinatura, manifesto_salvo_em: arquivo }, null, 2));
      return 0;
    }
    const arquivo = _arg(argv, 'manifesto');
    if (!arquivo) throw new ManifestoError('MANIFESTO_INVALIDO', 'Informe --manifesto=<arquivo do inventário>.');
    const manifesto = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    const r = await eliminarResiduos({
      manifesto, assinatura: _arg(argv, 'assinatura'), confirmacao: env.CONFIRMAR_ELIMINACAO,
      alvoConfirmado: _arg(argv, 'alvo-confirmado'), hostAtual: _hostAtual()
    });
    console.log(JSON.stringify({ modo: 'eliminacao', host: _hostAtual(), ...r }, null, 2));
    return 0;
  } catch (error) {
    console.error(`[b2-2-residuais] ${error.codigo || 'ERRO'}: ${error.message} ${JSON.stringify(error.detalhes || {})}`);
    return 1;
  } finally {
    if (typeof postgres.close === 'function') await postgres.close().catch(() => {});
  }
}

if (require.main === module) {
  main().then((codigo) => { process.exitCode = codigo; });
}

module.exports = { inventariar, eliminarResiduos, assinar, main, ManifestoError, FRASE_CONFIRMACAO, VERSAO_MANIFESTO, SQL_INVENTARIO };
