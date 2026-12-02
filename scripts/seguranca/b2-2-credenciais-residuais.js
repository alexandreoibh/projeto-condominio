#!/usr/bin/env node
'use strict';

// B2.2 / B2.2.1 / B2.2.2 — procedimento para credenciais RESIDUAIS: linhas NÃO
// ativas (ativo false ou NULL) que ainda guardam client_id, segredo,
// certificado, chave privada, token cifrado ou metadados sensíveis
// (access_token_geracao, ultimo_erro de antes da B2.1.1).
//
// NÃO EXECUTAR EM PRODUÇÃO sem autorização explícita e janela combinada.
// Pré-requisito: migration 20261202000001-b2-2-eliminacao-credenciais aplicada.
//
// Fluxo em DUAS etapas: a eliminação atinge EXATAMENTE os ids e as versões
// (credenciais_geracao) aprovados no inventário — nunca "o que houver agora" e
// nunca só pela contagem.
//
//   1) Inventário (padrão; não altera nada, nunca imprime valores):
//        node scripts/seguranca/b2-2-credenciais-residuais.js --salvar-manifesto=residuos.json
//      → grava { itens: [{ id, geracao }], assinatura } e imprime a assinatura.
//
//   2) Eliminação (UMA transação para o conjunto inteiro):
//        CONFIRMAR_ELIMINACAO=ELIMINAR-CREDENCIAIS-RESIDUAIS \
//        node scripts/seguranca/b2-2-credenciais-residuais.js --eliminar \
//             --manifesto=residuos.json --assinatura=<assinatura do passo 1> --alvo-confirmado=<host do banco>
//      → lock_timeout 5 s e statement_timeout 30 s; LOCK TABLE em SHARE ROW
//        EXCLUSIVE (bloqueia INSERT/UPDATE/DELETE concorrentes até o fim, as
//        leituras seguem): nenhum resíduo novo, reativação ou mudança de
//        geração aparece durante a transação. Igualdade EXATA entre resíduos e
//        manifesto; UPDATE e RETURNING conferidos; auditoria (uma linha por
//        integração, ator NULL) na MESMA transação. Qualquer divergência ou
//        falha → ROLLBACK integral.
//
// Equivalente SQL para DBeaver: src/database/sql/20261202000002-b2-2-credenciais-residuais.sql
// Remoção LÓGICA: backups/PITR/WAL continuam com os cifrados antigos (ver docs).

const crypto = require('crypto');
const fs = require('fs');
const { QueryTypes } = require('sequelize');
const postgres = require('../../src/database/postgres');
const { SQL_SET_REVOGACAO, SQL_RESIDUO, LOCK_TIMEOUT_PADRAO_MS } = require('../../src/integrations/shared/revogacaoCredenciais');

const FRASE_CONFIRMACAO = 'ELIMINAR-CREDENCIAIS-RESIDUAIS';
const VERSAO_MANIFESTO = 'b2.2.1';
const STATEMENT_TIMEOUT_PADRAO_MS = 30000;
const ACAO_AUDITORIA = 'integracao_credenciais_residuais_eliminadas';

const SQL_INVENTARIO = `
  SELECT id, id_condominio, provider, ambiente, credenciais_geracao::text AS geracao,
         (client_id IS NOT NULL)              AS client_id,
         (client_secret_cifrado IS NOT NULL)  AS client_secret,
         (certificado_cifrado IS NOT NULL)    AS certificado,
         (chave_privada_cifrada IS NOT NULL)  AS chave_privada,
         (access_token_cifrado IS NOT NULL OR access_token_expira_em IS NOT NULL OR access_token_geracao IS NOT NULL) AS token,
         (ultimo_erro IS NOT NULL)            AS ultimo_erro,
         updated_at
    FROM "condominio-bh".tb_fin_integracao_bancaria
   WHERE ${SQL_RESIDUO}
   ORDER BY id`;

class ManifestoError extends Error {
  constructor(codigo, mensagem, detalhes = {}) {
    super(mensagem);
    this.name = 'ManifestoError';
    this.codigo = codigo;
    this.detalhes = detalhes; // só ids, contagens e SQLSTATE — nunca valores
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

const _ms = (v, padrao) => (Number.isInteger(v) && v >= 50 && v <= 120000 ? v : padrao);

/**
 * Elimina EXATAMENTE os itens do manifesto, numa única transação.
 * @param {object} p
 * @param {{versao: string, itens: Array<{id: number, geracao: string}>, assinatura: string}} p.manifesto
 * @param {string} p.assinatura assinatura aprovada (do inventário)
 * @param {string} p.confirmacao deve ser exatamente FRASE_CONFIRMACAO
 * @param {string} p.alvoConfirmado deve ser igual a p.hostAtual
 * @param {string} p.hostAtual host da conexão em uso
 * @param {number} [p.lockTimeoutMs]
 * @param {number} [p.statementTimeoutMs]
 * @param {(transaction: object) => Promise<void>} [p._aposBloqueio] gancho SÓ para testes (concorrência)
 */
async function eliminarResiduos({
  manifesto, assinatura, confirmacao, alvoConfirmado, hostAtual,
  lockTimeoutMs = LOCK_TIMEOUT_PADRAO_MS, statementTimeoutMs = STATEMENT_TIMEOUT_PADRAO_MS, _aposBloqueio = null
} = {}) {
  if (confirmacao !== FRASE_CONFIRMACAO) throw new ManifestoError('SEM_CONFIRMACAO', 'Confirmação ausente: defina CONFIRMAR_ELIMINACAO com a frase exata.');
  if (!hostAtual || alvoConfirmado !== hostAtual) throw new ManifestoError('ALVO_NAO_CONFIRMADO', 'Alvo não confirmado: --alvo-confirmado deve ser igual ao host da conexão.');
  _validarManifesto(manifesto, assinatura);

  const esperado = new Map(_canonico(manifesto.itens).map(([id, g]) => [id, g]));
  const ids = [...esperado.keys()];
  const marcaManifesto = `sha256:${manifesto.assinatura.slice(0, 16)}`;

  const transaction = await postgres.transaction();
  try {
    await postgres.query(`SET LOCAL lock_timeout = '${_ms(lockTimeoutMs, LOCK_TIMEOUT_PADRAO_MS)}ms'`, { transaction });
    await postgres.query(`SET LOCAL statement_timeout = '${_ms(statementTimeoutMs, STATEMENT_TIMEOUT_PADRAO_MS)}ms'`, { transaction });
    // Congela as escritas na tabela até o fim da transação (leituras seguem).
    await postgres.query('LOCK TABLE "condominio-bh".tb_fin_integracao_bancaria IN SHARE ROW EXCLUSIVE MODE', { transaction });
    if (typeof _aposBloqueio === 'function') await _aposBloqueio(transaction);

    const atuais = await postgres.query(
      `SELECT id, ativo, credenciais_geracao::text AS geracao, (${SQL_RESIDUO}) AS residuo,
              (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
               OR chave_privada_cifrada IS NOT NULL) AS tem_credencial
         FROM "condominio-bh".tb_fin_integracao_bancaria
        WHERE (${SQL_RESIDUO}) OR id IN (:ids)
        ORDER BY id`,
      { replacements: { ids }, type: QueryTypes.SELECT, transaction }
    );

    const porId = new Map(atuais.map((l) => [Number(l.id), l]));
    const divergencias = { fora_do_manifesto: [], ausentes: [], geracao_alterada: [], reativadas: [], sem_dados_sensiveis: [] };
    for (const l of atuais) {
      if (l.residuo === true && !esperado.has(Number(l.id))) divergencias.fora_do_manifesto.push(Number(l.id));
    }
    for (const [id, geracao] of esperado) {
      const l = porId.get(id);
      if (!l) divergencias.ausentes.push(id);
      else if (l.ativo === true) divergencias.reativadas.push(id);
      else if (String(l.geracao) !== geracao) divergencias.geracao_alterada.push(id);
      else if (l.residuo !== true) divergencias.sem_dados_sensiveis.push(id);
    }
    if (Object.values(divergencias).some((v) => v.length)) {
      throw new ManifestoError('MANIFESTO_DIVERGENTE', 'Resíduos atuais divergem do manifesto aprovado; nada foi alterado.', divergencias);
    }

    const atualizadas = await postgres.query(
      `UPDATE "condominio-bh".tb_fin_integracao_bancaria
          SET ${SQL_SET_REVOGACAO}
        WHERE id IN (:ids) AND (${SQL_RESIDUO})
        RETURNING id, credenciais_geracao::text AS geracao_nova`,
      { replacements: { ids, idUsuario: null }, type: QueryTypes.SELECT, transaction }
    );
    // Geração nova esperada (imposta pelo trigger): +1 se a linha tinha
    // credencial principal ou ativo NULL (ambos mudam); igual se só havia
    // metadado sensível (token/ultimo_erro), que não define a geração.
    const geracaoNova = (id) => {
      const l = porId.get(id);
      const muda = l.tem_credencial === true || l.ativo !== false;
      return BigInt(esperado.get(id)) + (muda ? 1n : 0n);
    };
    const devolvidos = atualizadas.map((l) => Number(l.id)).sort((a, b) => a - b);
    const conferem = devolvidos.length === ids.length && devolvidos.every((id, i) => id === ids[i])
      && atualizadas.every((l) => BigInt(l.geracao_nova) === geracaoNova(Number(l.id)));
    if (!conferem) {
      throw new ManifestoError('RETORNO_DIVERGENTE', 'A eliminação não atingiu exatamente os itens do manifesto; nada foi alterado.', { esperados: ids, devolvidos });
    }

    // Auditoria NA MESMA transação: uma linha por integração; ator e IP NULL
    // (procedimento manual — nenhum identificador de usuário é inventado).
    const auditadas = await postgres.query(
      `INSERT INTO "condominio-bh".tb_auditoria_seguranca
         (id_usuario_ator, id_condominio, acao, entidade, entidade_id, detalhes, ip, created_at)
       SELECT NULL, id_condominio, :acao, 'integracao_bancaria', id::text,
              json_build_object('provider', provider, 'ambiente', ambiente,
                                'geracao_eliminada', CAST(:mapa AS jsonb) ->> id::text,
                                'manifesto', :marca, 'origem', 'procedimento_residuos')::text,
              NULL, NOW()
         FROM "condominio-bh".tb_fin_integracao_bancaria
        WHERE id IN (:ids)
       RETURNING entidade_id`,
      { replacements: { ids, acao: ACAO_AUDITORIA, marca: marcaManifesto, mapa: JSON.stringify(Object.fromEntries(esperado)) }, type: QueryTypes.SELECT, transaction }
    );
    if (auditadas.length !== ids.length) {
      throw new ManifestoError('AUDITORIA_DIVERGENTE', 'Auditoria não registrou todas as integrações; nada foi alterado.', { esperados: ids.length, auditadas: auditadas.length });
    }

    await transaction.commit();
  } catch (error) {
    if (!transaction.finished) await transaction.rollback().catch(() => {});
    if (error instanceof ManifestoError) throw error;
    const sqlstate = (error && (error.parent || error.original || error).code) || null;
    const codigo = sqlstate === '55P03' ? 'TABELA_EM_USO' : sqlstate === '57014' ? 'TEMPO_ESGOTADO' : 'FALHA_SQL';
    throw new ManifestoError(codigo, 'Falha na eliminação; nada foi alterado.', { sqlstate });
  }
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

module.exports = {
  inventariar, eliminarResiduos, assinar, main, ManifestoError,
  FRASE_CONFIRMACAO, VERSAO_MANIFESTO, SQL_INVENTARIO, ACAO_AUDITORIA, STATEMENT_TIMEOUT_PADRAO_MS
};
