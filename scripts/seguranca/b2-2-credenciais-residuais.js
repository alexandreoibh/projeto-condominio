#!/usr/bin/env node
'use strict';

// B2.2 → B2.2.3 — procedimento para credenciais RESIDUAIS: linhas NÃO ativas
// (ativo false ou NULL) que ainda guardam client_id, segredo, certificado,
// chave privada, token cifrado ou metadados sensíveis (expiração/geração do
// token, ultimo_erro de antes da B2.1.1).
//
// NÃO EXECUTAR EM PRODUÇÃO sem autorização explícita e janela combinada.
// Pré-requisito: migration 20261202000001-b2-2-eliminacao-credenciais aplicada.
//
// Fluxo em DUAS etapas: a eliminação atinge EXATAMENTE as linhas aprovadas no
// inventário, na MESMA versão em que foram inventariadas.
//
//   1) Inventário (padrão; não altera nada, nunca imprime valores nem hashes de credencial):
//        node scripts/seguranca/b2-2-credenciais-residuais.js --salvar-manifesto=residuos.json
//      → grava { versao, itens: [{ id, geracao, versao, sinais }], assinatura }.
//        versao = xmin da linha (qualquer UPDATE a altera — inclusive só em
//        ultimo_erro ou na expiração do token); sinais = 8 bits de presença.
//
//   2) Eliminação (UMA transação para o conjunto inteiro):
//        CONFIRMAR_ELIMINACAO=ELIMINAR-CREDENCIAIS-RESIDUAIS \
//        node scripts/seguranca/b2-2-credenciais-residuais.js --eliminar \
//             --manifesto=residuos.json --assinatura=<assinatura do passo 1> --alvo-confirmado=<host do banco>
//      → lock_timeout 5 s, statement_timeout 30 s, LOCK TABLE SHARE ROW EXCLUSIVE;
//        aborta se houver risco de efeito colateral (session_replication_role
//        ≠ origin, trigger adicional habilitado na integração ou na auditoria,
//        RULE, trigger/função da B2.2 divergentes); igualdade EXATA com o
//        manifesto; UPDATE; auditoria na mesma transação; VALIDAÇÃO DO ESTADO
//        FINAL de cada linha e da sua auditoria. Qualquer divergência → ROLLBACK.
//
// Equivalente SQL para DBeaver: src/database/sql/20261202000002-b2-2-credenciais-residuais.sql
// Remoção LÓGICA: backups/PITR/WAL continuam com os cifrados antigos (ver docs).

const crypto = require('crypto');
const fs = require('fs');
const { QueryTypes } = require('sequelize');
const postgres = require('../../src/database/postgres');
const { SQL_SET_REVOGACAO, SQL_RESIDUO, LOCK_TIMEOUT_PADRAO_MS } = require('../../src/integrations/shared/revogacaoCredenciais');
const migracaoB22 = require('../../src/database/migrations/20261202000001-b2-2-eliminacao-credenciais');

const FRASE_CONFIRMACAO = 'ELIMINAR-CREDENCIAIS-RESIDUAIS';
const VERSAO_MANIFESTO = 'b2.2.3';
const STATEMENT_TIMEOUT_PADRAO_MS = 30000;
const ACAO_AUDITORIA = 'integracao_credenciais_residuais_eliminadas';

// 8 bits de presença (mesmo texto do marcador SINAIS no SQL do DBeaver).
const SQL_SINAIS = `concat((client_id IS NOT NULL)::int, (client_secret_cifrado IS NOT NULL)::int,
       (certificado_cifrado IS NOT NULL)::int, (chave_privada_cifrada IS NOT NULL)::int,
       (access_token_cifrado IS NOT NULL)::int, (access_token_expira_em IS NOT NULL)::int,
       (access_token_geracao IS NOT NULL)::int, (ultimo_erro IS NOT NULL)::int)`;

const SQL_INVENTARIO = `
  SELECT id, id_condominio, provider, ambiente, credenciais_geracao::text AS geracao,
         xmin::text AS versao, ${SQL_SINAIS} AS sinais,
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

// Riscos de efeito colateral, avaliados DEPOIS do LOCK (estado congelado).
const SQL_EFEITOS_COLATERAIS = `
  WITH fn AS (
    SELECT p.* FROM pg_proc p
     WHERE p.pronamespace = '"condominio-bh"'::regnamespace AND p.proname = 'fn_fin_integracao_geracao'
  )
  SELECT current_setting('session_replication_role') AS replication_role,
         (SELECT count(*) FROM fn)::int AS funcoes,
         (SELECT count(*) FROM fn
           WHERE prosrc = :corpo AND prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
             AND prorettype = 'trigger'::regtype AND pronargs = 0 AND NOT prosecdef AND proconfig IS NULL
             AND provolatile = 'v' AND NOT proisstrict AND prokind = 'f')::int AS funcoes_conformes,
         (SELECT count(*) FROM pg_trigger t JOIN fn ON fn.oid = t.tgfoid
           WHERE t.tgrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND NOT t.tgisinternal
             AND t.tgname = 'trg_fin_integracao_geracao' AND t.tgenabled = 'O')::int AS trigger_proprio,
         (SELECT count(*) FROM pg_trigger t
           WHERE t.tgrelid = '"condominio-bh".tb_fin_integracao_bancaria'::regclass AND NOT t.tgisinternal
             AND t.tgenabled <> 'D'
             AND NOT (t.tgname = 'trg_fin_integracao_geracao' AND t.tgfoid IN (SELECT oid FROM fn)))::int AS triggers_adicionais,
         (SELECT count(*) FROM pg_trigger t
           WHERE t.tgrelid = '"condominio-bh".tb_auditoria_seguranca'::regclass AND NOT t.tgisinternal
             AND t.tgenabled <> 'D')::int AS triggers_auditoria,
         (SELECT count(*) FROM pg_rewrite r
           WHERE r.ev_class IN ('"condominio-bh".tb_fin_integracao_bancaria'::regclass, '"condominio-bh".tb_auditoria_seguranca'::regclass)
             AND r.rulename <> '_RETURN')::int AS regras`;

class ManifestoError extends Error {
  constructor(codigo, mensagem, detalhes = {}) {
    super(mensagem);
    this.name = 'ManifestoError';
    this.codigo = codigo;
    this.detalhes = detalhes; // só ids, contagens, SQLSTATE e nomes de checagens — nunca valores
  }
}

function _canonico(itens) {
  return [...itens]
    .map((i) => [Number(i.id), String(i.geracao), String(i.versao), String(i.sinais)])
    .sort((a, b) => a[0] - b[0]);
}

function assinar(itens) {
  return crypto.createHash('sha256').update(JSON.stringify(_canonico(itens))).digest('hex');
}

/** Inventário: só metadados, flags booleanas e o manifesto assinado (nunca valores nem hashes de credencial). */
async function inventariar() {
  const linhas = await postgres.query(SQL_INVENTARIO, { type: QueryTypes.SELECT });
  const porProvider = {};
  for (const l of linhas) {
    const chave = `${l.provider}/${l.ambiente}`;
    porProvider[chave] = (porProvider[chave] || 0) + 1;
  }
  const itens = linhas.map((l) => ({ id: Number(l.id), geracao: String(l.geracao), versao: String(l.versao), sinais: String(l.sinais) }));
  return { total: linhas.length, porProvider, linhas, manifesto: { versao: VERSAO_MANIFESTO, itens, assinatura: assinar(itens) } };
}

function _validarManifesto(manifesto, assinaturaInformada) {
  if (!manifesto || manifesto.versao !== VERSAO_MANIFESTO || !Array.isArray(manifesto.itens) || manifesto.itens.length === 0) {
    throw new ManifestoError('MANIFESTO_INVALIDO', 'Manifesto ausente, vazio ou de outra versão (refaça o inventário).');
  }
  const ids = new Set();
  for (const i of manifesto.itens) {
    const id = Number(i && i.id);
    if (!Number.isInteger(id) || id <= 0 || ids.has(id) || !/^\d{1,19}$/.test(String(i.geracao))
      || !/^\d{1,20}$/.test(String(i.versao)) || !/^[01]{8}$/.test(String(i.sinais))) {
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

function _checarEfeitosColaterais(r) {
  const problemas = [];
  if (r.replication_role !== 'origin') problemas.push('session_replication_role');
  if (r.funcoes !== 1 || r.funcoes_conformes !== 1) problemas.push('funcao_geracao_divergente');
  if (r.trigger_proprio !== 1) problemas.push('trigger_geracao_ausente_ou_desabilitado');
  if (r.triggers_adicionais > 0) problemas.push('trigger_adicional_integracao');
  if (r.triggers_auditoria > 0) problemas.push('trigger_adicional_auditoria');
  if (r.regras > 0) problemas.push('regra_na_tabela');
  if (problemas.length) {
    throw new ManifestoError('EFEITO_COLATERAL_POSSIVEL', 'Ambiente com risco de efeito colateral na eliminação; nada foi alterado.', { problemas });
  }
}

/**
 * Elimina EXATAMENTE os itens do manifesto, numa única transação.
 * @param {object} p
 * @param {{versao: string, itens: Array<{id: number, geracao: string, versao: string, sinais: string}>, assinatura: string}} p.manifesto
 * @param {string} p.assinatura assinatura aprovada (do inventário)
 * @param {string} p.confirmacao deve ser exatamente FRASE_CONFIRMACAO
 * @param {string} p.alvoConfirmado deve ser igual a p.hostAtual
 * @param {string} p.hostAtual host da conexão em uso
 * @param {number} [p.lockTimeoutMs]
 * @param {number} [p.statementTimeoutMs]
 * @param {(transaction: object) => Promise<void>} [p._aposBloqueio] gancho SÓ para testes (após o LOCK)
 * @param {(transaction: object) => Promise<void>} [p._aposAtualizar] gancho SÓ para testes (antes da validação final)
 */
async function eliminarResiduos({
  manifesto, assinatura, confirmacao, alvoConfirmado, hostAtual,
  lockTimeoutMs = LOCK_TIMEOUT_PADRAO_MS, statementTimeoutMs = STATEMENT_TIMEOUT_PADRAO_MS,
  _aposBloqueio = null, _aposAtualizar = null
} = {}) {
  if (confirmacao !== FRASE_CONFIRMACAO) throw new ManifestoError('SEM_CONFIRMACAO', 'Confirmação ausente: defina CONFIRMAR_ELIMINACAO com a frase exata.');
  if (!hostAtual || alvoConfirmado !== hostAtual) throw new ManifestoError('ALVO_NAO_CONFIRMADO', 'Alvo não confirmado: --alvo-confirmado deve ser igual ao host da conexão.');
  _validarManifesto(manifesto, assinatura);

  const esperado = new Map(_canonico(manifesto.itens).map(([id, geracao, versao, sinais]) => [id, { geracao, versao, sinais }]));
  const ids = [...esperado.keys()];
  const marcaManifesto = `sha256:${manifesto.assinatura.slice(0, 16)}`;

  const transaction = await postgres.transaction();
  try {
    await postgres.query(`SET LOCAL lock_timeout = '${_ms(lockTimeoutMs, LOCK_TIMEOUT_PADRAO_MS)}ms'`, { transaction });
    await postgres.query(`SET LOCAL statement_timeout = '${_ms(statementTimeoutMs, STATEMENT_TIMEOUT_PADRAO_MS)}ms'`, { transaction });
    // Congela as escritas na tabela até o fim da transação (leituras seguem).
    await postgres.query('LOCK TABLE "condominio-bh".tb_fin_integracao_bancaria IN SHARE ROW EXCLUSIVE MODE', { transaction });
    if (typeof _aposBloqueio === 'function') await _aposBloqueio(transaction);

    // 1) Nenhum trigger/regra/modo de replicação que possa produzir efeito colateral.
    const [efeitos] = await postgres.query(SQL_EFEITOS_COLATERAIS, {
      replacements: { corpo: migracaoB22._corpoFuncaoGeracao() }, type: QueryTypes.SELECT, transaction
    });
    _checarEfeitosColaterais(efeitos);

    // 2) Estado atual = manifesto (id, geração, versão da linha e sinais).
    const atuais = await postgres.query(
      `SELECT id, ativo, credenciais_geracao::text AS geracao, xmin::text AS versao, ${SQL_SINAIS} AS sinais,
              (${SQL_RESIDUO}) AS residuo,
              (client_id IS NOT NULL OR client_secret_cifrado IS NOT NULL OR certificado_cifrado IS NOT NULL
               OR chave_privada_cifrada IS NOT NULL) AS tem_credencial
         FROM "condominio-bh".tb_fin_integracao_bancaria
        WHERE (${SQL_RESIDUO}) OR id IN (:ids)
        ORDER BY id`,
      { replacements: { ids }, type: QueryTypes.SELECT, transaction }
    );

    const porId = new Map(atuais.map((l) => [Number(l.id), l]));
    const divergencias = {
      fora_do_manifesto: [], ausentes: [], reativadas: [], geracao_alterada: [], versao_alterada: [], sinais_alterados: [], sem_dados_sensiveis: []
    };
    for (const l of atuais) {
      if (l.residuo === true && !esperado.has(Number(l.id))) divergencias.fora_do_manifesto.push(Number(l.id));
    }
    for (const [id, e] of esperado) {
      const l = porId.get(id);
      if (!l) divergencias.ausentes.push(id);
      else if (l.ativo === true) divergencias.reativadas.push(id);
      else if (String(l.geracao) !== e.geracao) divergencias.geracao_alterada.push(id);
      else if (String(l.versao) !== e.versao) divergencias.versao_alterada.push(id);
      else if (String(l.sinais) !== e.sinais) divergencias.sinais_alterados.push(id);
      else if (l.residuo !== true) divergencias.sem_dados_sensiveis.push(id);
    }
    if (Object.values(divergencias).some((v) => v.length)) {
      throw new ManifestoError('MANIFESTO_DIVERGENTE', 'Resíduos atuais divergem do manifesto aprovado; nada foi alterado.', divergencias);
    }

    // Geração esperada depois do UPDATE (imposta pelo trigger): +1 se havia
    // credencial principal ou ativo NULL (ambos mudam); igual se só metadado.
    const geracaoFinal = (id) => {
      const l = porId.get(id);
      return (BigInt(esperado.get(id).geracao) + ((l.tem_credencial === true || l.ativo !== false) ? 1n : 0n)).toString();
    };

    // 3) Eliminação.
    const atualizadas = await postgres.query(
      `UPDATE "condominio-bh".tb_fin_integracao_bancaria
          SET ${SQL_SET_REVOGACAO}
        WHERE id IN (:ids) AND (${SQL_RESIDUO})
        RETURNING id`,
      { replacements: { ids, idUsuario: null }, type: QueryTypes.SELECT, transaction }
    );
    if (atualizadas.length !== ids.length) {
      throw new ManifestoError('RETORNO_DIVERGENTE', 'A eliminação não atingiu exatamente os itens do manifesto; nada foi alterado.',
        { esperados: ids.length, atualizadas: atualizadas.length });
    }

    // 4) Auditoria NA MESMA transação: uma linha por integração; ator e IP NULL.
    await postgres.query(
      `INSERT INTO "condominio-bh".tb_auditoria_seguranca
         (id_usuario_ator, id_condominio, acao, entidade, entidade_id, detalhes, ip, created_at)
       SELECT NULL, id_condominio, :acao, 'integracao_bancaria', id::text,
              json_build_object('provider', provider, 'ambiente', ambiente,
                                'geracao_eliminada', CAST(:mapa AS jsonb) ->> id::text,
                                'manifesto', :marca, 'origem', 'procedimento_residuos')::text,
              NULL, NOW()
         FROM "condominio-bh".tb_fin_integracao_bancaria
        WHERE id IN (:ids)
        ORDER BY id`,
      {
        replacements: { ids, acao: ACAO_AUDITORIA, marca: marcaManifesto, mapa: JSON.stringify(Object.fromEntries([...esperado].map(([id, e]) => [id, e.geracao]))) },
        type: QueryTypes.INSERT, transaction
      }
    );

    if (typeof _aposAtualizar === 'function') await _aposAtualizar(transaction);

    // 5) ESTADO FINAL de cada linha do manifesto e da sua auditoria, antes do COMMIT.
    const finais = await postgres.query(
      `SELECT t.id, t.id_condominio, t.ativo, t.status_conexao, t.credenciais_geracao::text AS geracao,
              (t.client_id IS NULL AND t.client_secret_cifrado IS NULL AND t.certificado_cifrado IS NULL
               AND t.chave_privada_cifrada IS NULL AND t.access_token_cifrado IS NULL AND t.access_token_expira_em IS NULL
               AND t.access_token_geracao IS NULL AND t.ultimo_erro IS NULL) AS limpo,
              (t.credenciais_eliminadas_em = now()) AS eliminada_nesta_transacao,
              (t.credenciais_eliminadas_por IS NULL) AS sem_ator,
              (SELECT count(*)::int FROM "condominio-bh".tb_auditoria_seguranca a
                WHERE a.entidade = 'integracao_bancaria' AND a.entidade_id = t.id::text AND a.acao = :acao AND a.created_at = now()) AS auditorias,
              (SELECT count(*)::int FROM "condominio-bh".tb_auditoria_seguranca a
                WHERE a.entidade = 'integracao_bancaria' AND a.entidade_id = t.id::text AND a.acao = :acao AND a.created_at = now()
                  AND a.id_usuario_ator IS NULL AND a.ip IS NULL AND a.id_condominio IS NOT DISTINCT FROM t.id_condominio
                  AND (a.detalhes::jsonb ->> 'geracao_eliminada') = (CAST(:mapa AS jsonb) ->> t.id::text)
                  AND (a.detalhes::jsonb ->> 'manifesto') = :marca
                  AND (a.detalhes::jsonb ->> 'origem') = 'procedimento_residuos'
                  AND (a.detalhes::jsonb ->> 'provider') IS NOT DISTINCT FROM t.provider) AS auditorias_conformes
         FROM "condominio-bh".tb_fin_integracao_bancaria t
        WHERE t.id IN (:ids)
        ORDER BY t.id`,
      {
        replacements: { ids, acao: ACAO_AUDITORIA, marca: marcaManifesto, mapa: JSON.stringify(Object.fromEntries([...esperado].map(([id, e]) => [id, e.geracao]))) },
        type: QueryTypes.SELECT, transaction
      }
    );
    const divergentes = [];
    for (const id of ids) {
      const f = finais.find((x) => Number(x.id) === id);
      const ok = f && f.ativo === false && f.status_conexao === 'revogada' && f.limpo === true
        && f.eliminada_nesta_transacao === true && f.sem_ator === true
        && String(f.geracao) === geracaoFinal(id) && f.auditorias === 1 && f.auditorias_conformes === 1;
      if (!ok) divergentes.push(id);
    }
    if (divergentes.length) {
      throw new ManifestoError('ESTADO_FINAL_DIVERGENTE', 'O estado final não confere com o esperado; nada foi alterado.', { ids: divergentes });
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
  FRASE_CONFIRMACAO, VERSAO_MANIFESTO, SQL_INVENTARIO, SQL_SINAIS, SQL_EFEITOS_COLATERAIS, ACAO_AUDITORIA, STATEMENT_TIMEOUT_PADRAO_MS
};
