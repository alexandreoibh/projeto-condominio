'use strict';

const { QueryTypes } = require('sequelize');
const permissoes = require('../helpers/permissoes');
const { parseUrlBlob, assinarLinkDownload, verificarLinkDownload } = require('../helpers/blobUrl');
const { registrarAuditoria } = require('../helpers/auditoria');
const { extractTokenFromRequest, verificarTokenDeSessao } = require('../helpers/auth');
const { put } = require('@vercel/blob');
const postgres = require('../database/postgres');
const pushNotificationService = require('../service/pushNotificationService');
const { despacharEmail } = require('../service/emailDispatchService');
const { waitUntil } = require('@vercel/functions');
const bankingProviderRegistry = require('../integrations/bankingProviderRegistry');
const bankingGuard = require('../integrations/shared/bankingGuard');
const { situacaoBancaria } = require('../integrations/shared/situacaoBancaria');
const {
  mensagemSegura: mensagemBancariaSegura,
  codigoErroBancario,
  logSeguro: logBancarioSeguro,
  MENSAGENS_LOCAIS: MENSAGENS_BANCARIAS_LOCAIS,
} = require('../integrations/shared/erroBancario');
const BankingHttpError = require('../integrations/shared/bankingHttpError');

const PERFIS_GESTAO = new Set(['Admin', 'Sindico', 'Sub-Sindico']);

// B2.1.2: mensagens da emissão de boleto (texto INALTERADO — o frontend F2.1.1
// compara por igualdade) com código estável. Também é a allowlist do que pode
// ser exibido em erro_emissao_boleto.mensagem (registros gravados).
const MSG_FALHA_EMISSAO = 'Falha ao emitir boleto bancário.';
const MSG_EMISSAO_GENERICA = 'Não foi possível emitir o boleto bancário.';
const EMISSAO = Object.freeze({
  RECEITA_NAO_ENCONTRADA: { status: 404, codigo: 'BOLETO_RECEITA_NAO_ENCONTRADA', message: 'Receita não encontrada.' },
  NAO_EM_ABERTO: { status: 422, codigo: 'BOLETO_RECEITA_NAO_EM_ABERTO', message: 'Só é possível emitir boleto para receitas em aberto.' },
  UNIDADE_SEM_CPF: { status: 422, codigo: 'BOLETO_UNIDADE_SEM_CPF', message: 'Nenhum morador ativo da unidade com CPF cadastrado — obrigatório para emissão de boleto.' },
  MORADOR_SEM_CPF: { status: 422, codigo: 'BOLETO_MORADOR_SEM_CPF', message: 'O morador vinculado a esta receita não possui CPF cadastrado — obrigatório para emissão de boleto.' },
  SEM_ENDERECO: { status: 422, codigo: 'BOLETO_CONDOMINIO_SEM_ENDERECO', message: 'O condomínio não possui endereço completo cadastrado — obrigatório para emissão de boleto.' },
  SEM_INTEGRACAO: { status: 422, codigo: 'BOLETO_SEM_INTEGRACAO', message: 'Nenhuma integração bancária ativa para este condomínio.' },
  INTEGRACAO_INATIVA: { status: 422, codigo: 'BOLETO_INTEGRACAO_INATIVA', message: 'Integração bancária inativa.' },
  BLOQUEADA: { status: 503, codigo: bankingGuard.CODIGO_DESABILITADO, message: 'Integração bancária temporariamente indisponível.' },
  SEM_MULTA_JUROS: { status: 422, codigo: 'BOLETO_MULTA_JUROS_NAO_CONFIGURADOS', message: 'Configure multa e juros na integração bancária antes de emitir boletos.' },
});
const CODIGO_VENCIMENTO_PASSADO = 'BOLETO_VENCIMENTO_PASSADO';
const REGEX_MSG_VENCIMENTO = /^Data de vencimento \(\d{4}-\d{2}-\d{2}\) está no passado — o banco não aceita emitir boleto com vencimento retroativo\.$/;
const MENSAGENS_EMISSAO_EXIBIVEIS = new Set([
  ...Object.values(EMISSAO).map((e) => e.message), MSG_FALHA_EMISSAO, ...MENSAGENS_BANCARIAS_LOCAIS,
]);

/** Mensagem gravada de falha de emissão → exibível só se for local conhecida. */
function mensagemEmissaoExibivel(mensagem) {
  if (mensagem === null || mensagem === undefined) return null;
  if (MENSAGENS_EMISSAO_EXIBIVEIS.has(mensagem) || REGEX_MSG_VENCIMENTO.test(mensagem)) return mensagem;
  return MSG_EMISSAO_GENERICA;
}

class FinanceiroController {
  _toInt(value, fallback) {
    const parsed = Number.parseInt(value, 10);
    return Number.isNaN(parsed) ? fallback : parsed;
  }

  _normalizarTextoOuNull(value) {
    if (value === undefined || value === null) return null;
    const text = String(value).trim();
    return text === '' ? null : text;
  }

  _parseDecimalOuNull(value) {
    if (value === undefined || value === null || String(value).trim() === '') return null;
    const parsed = Number(String(value).replace(',', '.'));
    return Number.isNaN(parsed) ? null : parsed;
  }

  _periodoAtual() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  _publicApiBaseUrl() {
    return process.env.PUBLIC_API_BASE_URL || 'https://back-projeto-condominio.vercel.app';
  }

  _normalizarPeriodo(valor) {
    if (!valor) return null;
    const match = String(valor).trim().match(/^(\d{4}-\d{2})/);
    return match ? match[1] : null;
  }

  _periodoDaQuery(req) {
    return this._normalizarPeriodo(req.query.competencia) || this._normalizarPeriodo(req.query.periodo);
  }

  // Por id numérico do perfil (JWT), não pelo nome — o nome deriva da coluna
  // editável "tb-usuarios".tipo.
  _isGestor(req) {
    return permissoes.ehGestor(req);
  }

  _clausulaOrdenacao(req, whitelist, desempate, padrao) {
    const sortKey = req.query.sort;
    const coluna = typeof sortKey === 'string' && Object.prototype.hasOwnProperty.call(whitelist, sortKey)
      ? whitelist[sortKey]
      : null;
    if (!coluna) return padrao;
    const order = String(req.query.order || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    return `${coluna} ${order}, ${desempate}`;
  }

  _calcularVencimentoRotina(diaVencimento, ano, mes) {
    const ultimoDiaMes = new Date(ano, mes, 0).getDate();
    const dia = diaVencimento === 'ultimo_dia'
      ? ultimoDiaMes
      : Math.min(this._toInt(diaVencimento, ultimoDiaMes), ultimoDiaMes);
    return `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
  }

  // ─── Grupo de Receita ───────────────────────────────────────────────────────

  async listarGrupoReceita(req, res) {
    try {
      const whereParts = ['ativo = true'];
      const replacements = {};

      if (req.query.origem) {
        whereParts.push('origem = :origem');
        replacements.origem = req.query.origem;
      }

      const data = await postgres.query(
        `SELECT id, codigo, nome, origem, descricao, grupo
           FROM "condominio-bh".tb_fin_grupo_receita
          WHERE ${whereParts.join(' AND ')}
          ORDER BY nome`,
        { replacements, type: QueryTypes.SELECT }
      );

      return res.status(200).json({ data });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar grupos de receita.', detail: error.message });
    }
  }

  // ─── Grupo de Despesa ───────────────────────────────────────────────────────

  async listarGrupoDespesa(req, res) {
    try {
      const whereParts = ['ativo = true'];
      const replacements = {};

      if (req.query.origem) {
        whereParts.push('origem = :origem');
        replacements.origem = req.query.origem;
      }

      const data = await postgres.query(
        `SELECT id, codigo, nome, origem, descricao, grupo
           FROM "condominio-bh".tb_fin_grupo_despesa
          WHERE ${whereParts.join(' AND ')}
          ORDER BY nome`,
        { replacements, type: QueryTypes.SELECT }
      );

      return res.status(200).json({ data });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar grupos de despesa.', detail: error.message });
    }
  }

  // ─── Receitas ───────────────────────────────────────────────────────────────

  async listarReceitas(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });

      const ehGestor = this._isGestor(req);
      const idUnidadeToken = this._toInt(req.id_unidade, null);
      if (!ehGestor && !idUnidadeToken) {
        return res.status(403).json({ message: 'Acesso negado.' });
      }

      const idUnidadeFiltro = this._toInt(req.query.id_unidade, null);
      if (idUnidadeFiltro && !ehGestor && idUnidadeFiltro !== idUnidadeToken) {
        return res.status(403).json({ message: 'Sem permissão para consultar receitas de outra unidade.' });
      }

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 200);
      const offset = (page - 1) * pageSize;

      const whereParts = ['r.id_condominio = :id_condominio'];
      const replacements = { id_condominio: idCondominio, limit: pageSize, offset };

      const periodoReceitas = this._periodoDaQuery(req);
      if (periodoReceitas) {
        whereParts.push("TO_CHAR(r.competencia, 'YYYY-MM') = :periodo");
        replacements.periodo = periodoReceitas;
      }
      if (req.query.categoria) {
        whereParts.push('r.categoria = :categoria');
        replacements.categoria = req.query.categoria;
      }
      if (req.query.situacao) {
        whereParts.push('r.situacao = :situacao');
        replacements.situacao = req.query.situacao;
      }
      if (req.query.id_grupo_receita) {
        whereParts.push('r.id_grupo_receita = :id_grupo_receita');
        replacements.id_grupo_receita = this._toInt(req.query.id_grupo_receita, null);
      }
      const idUnidadeAplicada = ehGestor ? idUnidadeFiltro : idUnidadeToken;
      if (idUnidadeAplicada) {
        whereParts.push('r.id_unidade = :id_unidade');
        replacements.id_unidade = idUnidadeAplicada;
      }

      const whereClause = whereParts.join(' AND ');

      const receitasSortWhitelist = {
        id: 'r.id',
        unidade: 'tcu.unidades_bloco',
        morador: 'us.nome',
        categoria: 'r.categoria',
        situacao: 'r.situacao',
        valor_total: '(r.valor + COALESCE(r.valor_fundo_reserva, 0))',
      };
      const desempate = req.query.sort === 'categoria'
        ? 'tcu.unidades_bloco ASC'
        : 'tcu.unidades_bloco DESC';
      const orderByClause = this._clausulaOrdenacao(
        req,
        receitasSortWhitelist,
        desempate,
        'r.data_vencimento DESC, r.id DESC'
      );

      const [totalRows, data] = await Promise.all([
        postgres.query(
          `SELECT COUNT(*)::int AS total FROM "condominio-bh".tb_fin_receitas r WHERE ${whereClause}`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT r.*,
                  us.nome,
                  COALESCE(us.bloco, tcu.bloco::text) AS bloco,
                  us.apartamento,
                  tcu.unidades_bloco AS unidade_bloco,
                  EXISTS (
                    SELECT 1 FROM "condominio-bh".tb_fin_receitas_documentos rd
                     WHERE rd.id_receita = r.id AND rd.tipo = 'boleto'
                  ) AS tem_anexo_boleto,
                  EXISTS (
                    SELECT 1 FROM "condominio-bh".tb_fin_receitas_documentos rd
                     WHERE rd.id_receita = r.id AND rd.tipo = 'comprovante'
                  ) AS tem_anexo_comprovante,
                  (
                    SELECT row_to_json(cb_sub)
                      FROM (
                        SELECT cb.provider::text AS provider,
                               cb.id_externo::text AS id_externo,
                               cb.situacao::text AS situacao,
                               cb.id_usuario_pagador::bigint AS pagador_id,
                               cb.pagador_nome::text AS pagador_nome
                          FROM "condominio-bh".tb_fin_cobranca_bancaria cb
                         WHERE cb.id_receita = r.id
                           AND cb.situacao IN ('emitida', 'paga', 'cancelada')
                         ORDER BY cb.id DESC
                         LIMIT 1
                      ) cb_sub
                  ) AS boleto_bancario,
                  (
                    -- Só expõe erro quando NÃO existe boleto válido mais
                    -- recente (se já reemitiu com sucesso depois de uma
                    -- falha, boleto_bancario acima prevalece e este campo
                    -- fica null — evita o front mostrar erro obsoleto).
                    -- payload_resposta é TEXT (não json/jsonb — Postgres 9.2
                    -- de produção nem tem json_extract_path_text, que é do
                    -- 9.3+), então devolvemos bruto e parseamos no Node.
                    SELECT row_to_json(err_sub)
                      FROM (
                        SELECT cb.id AS id_tentativa,
                               cb.payload_resposta AS payload_resposta_bruto,
                               cb.created_at AS tentativa_em
                          FROM "condominio-bh".tb_fin_cobranca_bancaria cb
                         WHERE cb.id_receita = r.id AND cb.situacao = 'erro'
                         ORDER BY cb.id DESC
                         LIMIT 1
                      ) err_sub
                     WHERE NOT EXISTS (
                       SELECT 1 FROM "condominio-bh".tb_fin_cobranca_bancaria cb2
                        WHERE cb2.id_receita = r.id
                          AND cb2.situacao IN ('emitida', 'paga', 'cancelada')
                     )
                  ) AS erro_emissao_boleto,
                  COALESCE(
                    (SELECT array_to_json(array_agg(row_to_json(sub) ORDER BY sub.created_at DESC))
                       FROM (
                         SELECT l.id, l.created_at, l.id_usuario_solicitante,
                                tu2.nome AS nome_solicitante
                           FROM "condominio-bh".tb_fin_2via_boleto_log l
                           LEFT JOIN "condominio-bh"."tb-usuarios" tu2 ON tu2.id = l.id_usuario_solicitante
                          WHERE l.id_receita = r.id
                       ) sub
                    ),
                    '[]'::json
                  ) AS solicitacoes_2via
             FROM "condominio-bh".tb_fin_receitas r
             LEFT JOIN "condominio-bh".tb_condominios_unidades tcu
               ON tcu.id = r.id_unidade AND tcu.id_condominio = r.id_condominio
             LEFT JOIN "condominio-bh"."tb-usuarios" us
               ON us.id = COALESCE(
                 r.id_usuario,
                 (SELECT tu.id
                    FROM "condominio-bh"."tb-usuarios" tu
                   WHERE tu.id_unidade_predio = r.id_unidade
                     AND tu.id_condominio = r.id_condominio
                     AND tu.status IN ('ativo', 'Ativo')
                   ORDER BY tu.created_at ASC
                   LIMIT 1)
               )
            WHERE ${whereClause}
            ORDER BY ${orderByClause}
            LIMIT :limit OFFSET :offset`,
          { replacements, type: QueryTypes.SELECT }
        ),
      ]);

      const total = totalRows[0]?.total || 0;
      const dataComErroParseado = data.map((receita) => {
        if (!receita.erro_emissao_boleto) return receita;
        let mensagem = null;
        try {
          mensagem = JSON.parse(receita.erro_emissao_boleto.payload_resposta_bruto || '{}').erro || null;
        } catch { /* payload malformado — segue com mensagem null */ }
        return {
          ...receita,
          erro_emissao_boleto: {
            id_tentativa: receita.erro_emissao_boleto.id_tentativa,
            tentativa_em: receita.erro_emissao_boleto.tentativa_em,
            // B2.1.2: allowlist de mensagens locais (registros antigos → genérica).
            mensagem: mensagemEmissaoExibivel(mensagem),
          },
        };
      });

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
        data: dataComErroParseado,
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar receitas.', detail: error.message });
    }
  }

  async criarReceita(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const {
        descricao, valor, valor_fundo_reserva, competencia, data_vencimento,
        data_pagamento, situacao, id_grupo_receita, id_usuario, id_unidade,
        numero_documento, observacao,
        is_rotina, rotina_dia_vencimento, rotina_data_fim,
      } = req.body;

      const grupoRows = await postgres.query(
        `SELECT id, nome, origem, grupo FROM "condominio-bh".tb_fin_grupo_receita WHERE id = :id LIMIT 1`,
        { replacements: { id: this._toInt(id_grupo_receita, null) }, type: QueryTypes.SELECT }
      );
      if (!grupoRows[0]) return res.status(422).json({ message: 'id_grupo_receita não encontrado.' });

      const grupo = grupoRows[0];
      const idUsuario = this._toInt(id_usuario, null);
      const idUnidade = this._toInt(id_unidade, null);

      // O morador/unidade da receita precisam ser do próprio condomínio (antes
      // aceitava id_usuario de outro condomínio e expunha nome/CPF dele).
      if (idUsuario) {
        const [usuarioDoCondominio] = await postgres.query(
          `SELECT id FROM "condominio-bh"."tb-usuarios" WHERE id = :id AND id_condominio = :id_condominio LIMIT 1`,
          { replacements: { id: idUsuario, id_condominio: idCondominio }, type: QueryTypes.SELECT }
        );
        if (!usuarioDoCondominio) {
          return res.status(422).json({ message: 'id_usuario não pertence a este condomínio.' });
        }
      }
      if (idUnidade) {
        const [unidadeDoCondominio] = await postgres.query(
          `SELECT id FROM "condominio-bh".tb_condominios_unidades WHERE id = :id AND id_condominio = :id_condominio LIMIT 1`,
          { replacements: { id: idUnidade, id_condominio: idCondominio }, type: QueryTypes.SELECT }
        );
        if (!unidadeDoCondominio) {
          return res.status(422).json({ message: 'id_unidade não pertence a este condomínio.' });
        }
      }

      const isRotina = is_rotina === true || is_rotina === 'true';
      let idRotina = null;

      if (isRotina) {
        const diaVencimentoTexto = String(rotina_dia_vencimento || '').trim();
        const diaValido = diaVencimentoTexto === 'ultimo_dia'
          || (/^\d{1,2}$/.test(diaVencimentoTexto) && this._toInt(diaVencimentoTexto, 0) >= 1 && this._toInt(diaVencimentoTexto, 0) <= 31);
        if (!diaValido) {
          return res.status(422).json({ message: 'rotina_dia_vencimento deve ser um número de 1 a 31 ou "ultimo_dia".' });
        }

        const [rotinaRows] = await postgres.query(
          `INSERT INTO "condominio-bh".tb_fin_receita_rotina (
              id_condominio, dia_vencimento, data_fim, ativo, id_usuario_cadastro, created_at, updated_at
            ) VALUES (
              :id_condominio, :dia_vencimento, :data_fim::date, true, :id_usuario_cadastro, now(), now()
            ) RETURNING id`,
          {
            replacements: {
              id_condominio: idCondominio,
              dia_vencimento: diaVencimentoTexto,
              data_fim: this._normalizarTextoOuNull(rotina_data_fim),
              id_usuario_cadastro: this._toInt(req.idcliente, null),
            },
          }
        );
        idRotina = rotinaRows[0].id;
      }

      const [rows] = await postgres.query(
        `INSERT INTO "condominio-bh".tb_fin_receitas (
            id_condominio, id_unidade, id_usuario, id_usuario_cadastro, categoria, descricao, valor,
            valor_fundo_reserva,
            competencia, data_vencimento, data_pagamento, situacao,
            id_grupo_receita, id_categoria, grupo_receita,
            numero_documento, observacao, id_rotina, created_at, updated_at
          ) VALUES (
            :id_condominio, :id_unidade, :id_usuario, :id_usuario_cadastro, :categoria, :descricao, :valor,
            :valor_fundo_reserva,
            :competencia::date, :data_vencimento::date, :data_pagamento::date, :situacao,
            :id_grupo_receita, :id_categoria, :grupo_receita,
            :numero_documento, :observacao, :id_rotina, now(), now()
          ) RETURNING *`,
        {
          replacements: {
            id_condominio: idCondominio,
            id_unidade: idUnidade,
            id_usuario: idUsuario,
            id_usuario_cadastro: this._toInt(req.idcliente, null),
            categoria: grupo.nome,
            descricao: this._normalizarTextoOuNull(descricao),
            valor: this._parseDecimalOuNull(valor),
            valor_fundo_reserva: this._parseDecimalOuNull(valor_fundo_reserva),
            competencia,
            data_vencimento,
            data_pagamento: this._normalizarTextoOuNull(data_pagamento),
            situacao: situacao || 'em_aberto',
            id_grupo_receita: grupo.id,
            id_categoria: String(grupo.id),
            grupo_receita: grupo.origem,
            numero_documento: this._normalizarTextoOuNull(numero_documento),
            observacao: this._normalizarTextoOuNull(observacao),
            id_rotina: idRotina,
          },
        }
      );

      const receitaCriada = rows[0];

      // Emissão automática de boleto bancário: toda receita com origem
      // MORADOR (qualquer grupo de receita) e com pagador definido
      // (id_usuario) dispara emissão automática — regra de produto, não
      // configurável por grupo. Best-effort: a receita SEMPRE é criada
      // mesmo se a emissão falhar (banco fora do ar, CPF do morador ou
      // endereço do condomínio incompletos) — o síndico ainda tem o fluxo
      // manual (upload de PDF) como fallback nesse caso.
      let boletoBancario = null;
      if (grupo.origem === 'MORADOR' && idUsuario) {
        const resultadoBoleto = await this._emitirBoletoBancarioParaReceita({
          idCondominio,
          idReceita: receitaCriada.id,
          idUsuarioSolicitante: this._toInt(req.idcliente, null),
        }).catch((error) => ({ ok: false, status: 502, message: mensagemBancariaSegura(error) }));

        if (resultadoBoleto.ok) {
          boletoBancario = resultadoBoleto.data;
        } else {
          console.warn(`[criarReceita] Emissão automática de boleto falhou para receita id=${receitaCriada.id}: ${resultadoBoleto.message}`);
        }

        // E-mail de cobrança ao morador (com PDF quando o boleto foi emitido;
        // se a emissão falhou com integração ativa, o helper não envia agora).
        waitUntil(this._enviarEmailCobrancaReceita({ idCondominio, idReceita: receitaCriada.id }));
      }

      return res.status(201).json({ ...receitaCriada, boleto_bancario: boletoBancario });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao criar receita.', detail: error.message });
    }
  }

  async listarRotinasReceita(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const data = await postgres.query(
        `SELECT rot.id, rot.dia_vencimento, rot.data_fim, rot.ativo, rot.created_at,
                r.categoria, r.descricao, r.valor, r.valor_fundo_reserva, r.id_usuario, r.id_unidade, r.id_grupo_receita,
                us.nome, COALESCE(us.bloco, tcu.bloco::text) AS bloco, us.apartamento
           FROM "condominio-bh".tb_fin_receita_rotina rot
           LEFT JOIN (
             SELECT DISTINCT ON (id_rotina) id_rotina, categoria, descricao, valor, valor_fundo_reserva, id_usuario, id_unidade, id_grupo_receita
               FROM "condominio-bh".tb_fin_receitas
              WHERE id_rotina IS NOT NULL
              ORDER BY id_rotina, id DESC
           ) r ON r.id_rotina = rot.id
           LEFT JOIN "condominio-bh".tb_condominios_unidades tcu
             ON tcu.id = r.id_unidade AND tcu.id_condominio = rot.id_condominio
           LEFT JOIN "condominio-bh"."tb-usuarios" us
             ON us.id = r.id_usuario
          WHERE rot.id_condominio = :id_condominio
          ORDER BY rot.ativo DESC, rot.created_at DESC`,
        { replacements: { id_condominio: idCondominio }, type: QueryTypes.SELECT }
      );

      return res.status(200).json({ data });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar rotinas de receita.', detail: error.message });
    }
  }

  async cancelarRotinaReceita(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const id = this._toInt(req.params.id, null);

      const [rows] = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_receita_rotina
            SET ativo = false, updated_at = now()
          WHERE id = :id AND id_condominio = :id_condominio
          RETURNING id`,
        { replacements: { id, id_condominio: idCondominio } }
      );
      if (!rows[0]) return res.status(404).json({ message: 'Rotina não encontrada.' });

      return res.status(200).json({ message: 'Rotina cancelada com sucesso.' });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao cancelar rotina de receita.', detail: error.message });
    }
  }

  async atualizarReceita(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const id = this._toInt(req.params.id, null);

      // Bloqueia mudança de valor/vencimento quando já existe boleto
      // emitido/pago no banco integrado — o backend não sincroniza edição
      // de receita com o boleto real (o Inter não permite alterar valor de
      // uma cobrança já registrada), então permitir editar aqui criaria
      // duas fontes de verdade divergentes sem nenhum aviso. O síndico
      // precisa cancelar o boleto bancário primeiro (DELETE
      // /receitas/:id/boleto-bancario) para poder alterar esses campos.
      const camposFinanceirosSensiveis = ['valor', 'valor_fundo_reserva', 'data_vencimento'];
      const tentandoAlterarCamposSensiveis = camposFinanceirosSensiveis.some((campo) => req.body[campo] !== undefined);

      if (tentandoAlterarCamposSensiveis) {
        const [cobrancaAtiva] = await postgres.query(
          `SELECT id, situacao FROM "condominio-bh".tb_fin_cobranca_bancaria
            WHERE id_receita = :id AND id_condominio = :id_condominio
              AND situacao IN ('emitida', 'paga')
            ORDER BY id DESC LIMIT 1`,
          { replacements: { id, id_condominio: idCondominio }, type: QueryTypes.SELECT }
        );

        if (cobrancaAtiva?.situacao === 'paga') {
          return res.status(422).json({
            message: 'Não é possível alterar valor ou data de vencimento: esta receita já foi paga via boleto bancário. Lance uma nova receita para o ajuste necessário.',
          });
        }
        if (cobrancaAtiva) {
          return res.status(422).json({
            message: `Não é possível alterar valor ou data de vencimento: esta receita já possui um boleto bancário "${cobrancaAtiva.situacao}". Cancele o boleto antes de editar esses campos.`,
          });
        }
      }

      const campos = ['updated_at = now()'];
      const replacements = { id, id_condominio: idCondominio };

      const camposDatas = new Set(['competencia', 'data_vencimento', 'data_pagamento']);
      const camposInt = new Set(['id_grupo_receita']);
      const camposDecimais = new Set(['valor', 'valor_fundo_reserva']);
      const camposPermitidos = [
        'categoria', 'descricao', 'valor', 'valor_fundo_reserva', 'competencia', 'data_vencimento', 'data_pagamento',
        'situacao', 'id_grupo_receita', 'id_categoria', 'grupo_receita', 'numero_documento', 'observacao',
      ];

      for (const campo of camposPermitidos) {
        if (req.body[campo] !== undefined) {
          if (camposDatas.has(campo)) {
            campos.push(`${campo} = :${campo}::date`);
            replacements[campo] = this._normalizarTextoOuNull(req.body[campo]);
          } else if (camposDecimais.has(campo)) {
            campos.push(`${campo} = :${campo}`);
            replacements[campo] = this._parseDecimalOuNull(req.body[campo]);
          } else if (camposInt.has(campo)) {
            campos.push(`${campo} = :${campo}`);
            replacements[campo] = this._toInt(req.body[campo], null);
          } else {
            campos.push(`${campo} = :${campo}`);
            replacements[campo] = this._normalizarTextoOuNull(req.body[campo]);
          }
        }
      }

      const [rows] = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_receitas
            SET ${campos.join(', ')}
          WHERE id = :id AND id_condominio = :id_condominio
          RETURNING *`,
        { replacements }
      );

      if (!rows[0]) return res.status(404).json({ message: 'Receita não encontrada.' });
      const receitaAtualizada = rows[0];

      if (req.body.situacao !== undefined || req.body.data_pagamento !== undefined || req.body.valor !== undefined) {
        await registrarAuditoria({
          req,
          acao: 'receita_editada',
          entidade: 'receita',
          entidadeId: receitaAtualizada.id,
          detalhes: {
            situacao: receitaAtualizada.situacao,
            data_pagamento: receitaAtualizada.data_pagamento,
            valor: receitaAtualizada.valor,
            campos: Object.keys(req.body || {}).filter((campo) => camposPermitidos.includes(campo))
          }
        });
      }

      // Auto-recuperação: se a receita é MORADOR, está em aberto, tem
      // pagador definido, e NÃO existe boleto válido vinculado (nunca
      // emitiu, ou só há tentativas com situacao='erro' — ex: a edição
      // acabou de corrigir o motivo do erro, como data_vencimento
      // retroativa), tenta emitir agora. Best-effort: nunca falha a
      // resposta principal do PUT por causa disso.
      let boletoBancario = null;
      if (receitaAtualizada.grupo_receita === 'MORADOR'
        && receitaAtualizada.situacao === 'em_aberto'
        && receitaAtualizada.id_usuario) {
        const [cobrancaValida] = await postgres.query(
          `SELECT id FROM "condominio-bh".tb_fin_cobranca_bancaria
            WHERE id_receita = :id AND id_condominio = :id_condominio
              AND situacao IN ('emitida', 'paga')
            LIMIT 1`,
          { replacements: { id, id_condominio: idCondominio }, type: QueryTypes.SELECT }
        );

        if (!cobrancaValida) {
          const resultadoBoleto = await this._emitirBoletoBancarioParaReceita({
            idCondominio,
            idReceita: id,
            idUsuarioSolicitante: this._toInt(req.idcliente, null),
          }).catch((error) => ({ ok: false, status: 502, message: mensagemBancariaSegura(error) }));

          if (resultadoBoleto.ok) {
            boletoBancario = resultadoBoleto.data;
            // Reemissão bem-sucedida: envia o e-mail de cobrança se ainda não saiu.
            waitUntil(this._enviarEmailCobrancaReceita({ idCondominio, idReceita: id }));
          } else {
            console.warn(`[atualizarReceita] Tentativa automática de emissão de boleto falhou para receita id=${id}: ${resultadoBoleto.message}`);
          }
        }
      }

      return res.status(200).json({ ...receitaAtualizada, boleto_bancario: boletoBancario });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao atualizar receita.', detail: error.message });
    }
  }

  async excluirReceita(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const id = this._toInt(req.params.id, null);

      const [rows] = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_receitas
            SET situacao = 'cancelado', updated_at = now()
          WHERE id = :id AND id_condominio = :id_condominio
          RETURNING id`,
        { replacements: { id, id_condominio: idCondominio } }
      );

      if (!rows[0]) return res.status(404).json({ message: 'Receita não encontrada.' });
      return res.status(200).json({ message: 'Receita cancelada.' });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao excluir receita.', detail: error.message });
    }
  }

  // ─── Boleto bancário (emissão real via API do banco conectado) ─────────────

  /**
   * Registra uma tentativa de emissão frustrada como linha em
   * tb_fin_cobranca_bancaria com situacao='erro' — sem isso, uma falha na
   * emissão automática (disparada em criarReceita/gerarReceitasRotina)
   * ficava visível só como console.warn efêmero, inconsultável em produção
   * (Vercel/serverless não persiste log em arquivo). Com o registro, toda
   * tentativa — sucesso ou falha — fica auditável na mesma tabela, e o
   * síndico/suporte consegue diagnosticar sem depender do painel de logs.
   *
   * id_externo é preenchido com um marcador sintético (nunca colide com um
   * codigoSolicitacao real do provider, que é sempre UUID) porque a coluna
   * é NOT NULL e não houve resposta do banco para extrair um id de verdade.
   *
   * @returns {Promise<{ok: false, status: number, message: string}>}
   */
  async _registrarFalhaEmissaoBoleto({ idCondominio, idReceita, idIntegracao, provider, valor, dataVencimento, payloadEmissao, status, message, codigo }) {
    try {
      await postgres.query(
        `INSERT INTO "condominio-bh".tb_fin_cobranca_bancaria
           (id_condominio, id_receita, id_integracao_bancaria, provider, tipo_cobranca, situacao,
            id_externo, valor, data_vencimento, payload_emissao, payload_resposta)
         VALUES (:idCondominio, :idReceita, :idIntegracao, :provider, 'boleto', 'erro',
                 :idExterno, :valor, :dataVencimento::date, :payloadEmissao, :payloadResposta)`,
        {
          replacements: {
            idCondominio,
            idReceita,
            idIntegracao: idIntegracao || null,
            provider: provider || 'desconhecido',
            idExterno: `erro-${idReceita}-${Date.now()}`,
            valor: valor || 0,
            dataVencimento: dataVencimento || new Date().toISOString().slice(0, 10),
            payloadEmissao: payloadEmissao ? JSON.stringify(payloadEmissao) : null,
            payloadResposta: JSON.stringify({ erro: message }),
          },
          type: QueryTypes.INSERT,
        }
      );
    } catch (logError) {
      logBancarioSeguro('registrar-falha-emissao', logError, { id_receita: idReceita });
    }
    return { ok: false, status, message, codigo };
  }

  /**
   * Lógica de negócio pura de emissão, reaproveitada tanto pelo endpoint
   * HTTP `emitirBoletoBancario` quanto pela emissão automática disparada em
   * `criarReceita`/`gerarReceitasRotina` — nunca escreve em `res`, sempre
   * retorna um resultado estruturado para o chamador decidir o que fazer.
   *
   * Timeout curto (8s): a emissão automática acontece dentro do ciclo de
   * criação da receita (síncrono, por decisão de produto) — se o Inter
   * demorar mais que isso, tratamos como falha best-effort em vez de travar
   * a criação da receita por um tempo indefinido.
   *
   * @param {object} params
   * @param {number} params.idCondominio
   * @param {number} params.idReceita
   * @param {number|null} params.idUsuarioSolicitante
   * @returns {Promise<{ok: true, data: object}|{ok: false, status: number, message: string}>}
   */
  /**
   * Escolhe em nome de quem o boleto é emitido. Com unidade na receita, só
   * considera moradores ATIVOS daquela unidade com CPF, nesta ordem:
   *   1. morador principal da unidade;
   *   2. o id_usuario da receita (se ativo e da mesma unidade);
   *   3. outro morador da unidade — proprietário antes, depois o cadastro mais antigo.
   * Sem unidade (receita avulsa/antiga), usa o id_usuario da receita.
   *
   * @returns {Promise<{id: number, nome: string, cpf: string, criterio: 'principal'|'receita'|'unidade'}|null>}
   */
  async _resolverPagadorBoleto(receita) {
    const nomeCompleto = (u) => [u.nome, u.sobrenome].filter(Boolean).join(' ').trim();
    const temCpf = (u) => String(u.cpf || '').replace(/\D/g, '').length > 0;

    if (!receita.id_unidade) {
      if (!receita.id_usuario || !temCpf({ cpf: receita.morador_cpf })) return null;
      return {
        id: this._toInt(receita.id_usuario, null),
        nome: nomeCompleto({ nome: receita.morador_nome, sobrenome: receita.morador_sobrenome }),
        cpf: receita.morador_cpf,
        criterio: 'receita',
      };
    }

    const moradores = await postgres.query(
      `SELECT u.id, u.nome, u.sobrenome, u.cpf, u.morador_principal, u.tipo_morador, u.created_at
         FROM "condominio-bh"."tb-usuarios" u
        WHERE u.id_condominio = :idCondominio
          AND u.id_unidade_predio = :idUnidade
          AND lower(trim(COALESCE(u.status, ''))) = 'ativo'
        ORDER BY CASE WHEN lower(trim(COALESCE(u.tipo_morador, ''))) = 'proprietario' THEN 0 ELSE 1 END,
                 u.created_at ASC,
                 u.id ASC`,
      {
        replacements: { idCondominio: receita.id_condominio, idUnidade: receita.id_unidade },
        type: QueryTypes.SELECT,
      }
    );

    const candidatos = moradores.filter(temCpf);
    const idUsuarioReceita = this._toInt(receita.id_usuario, null);

    const principal = candidatos.find((u) => u.morador_principal === true);
    const daReceita = idUsuarioReceita ? candidatos.find((u) => this._toInt(u.id, null) === idUsuarioReceita) : null;
    const escolhido = principal || daReceita || candidatos[0] || null;
    if (!escolhido) return null;

    return {
      id: this._toInt(escolhido.id, null),
      nome: nomeCompleto(escolhido),
      cpf: escolhido.cpf,
      criterio: escolhido === principal ? 'principal' : escolhido === daReceita ? 'receita' : 'unidade',
    };
  }

  /**
   * Nome do pagador enviado ao banco com a unidade no fim — ex.:
   * "Alexandre Silva - Torre 1 Ap 403". Aparece no PDF, no extrato do banco
   * e no comprovante Pix, facilitando a conciliação pelo síndico. O NOME é
   * truncado (nunca o sufixo) para caber no limite do provider (Inter v3:
   * pagador.nome até 100 caracteres). Sem bloco/unidade, devolve o nome intacto.
   */
  _montarNomePagadorBoleto(nome, { unidade_bloco, unidade_texto, rotuloBloco }, limite = 100) {
    const nomeLimpo = String(nome || '').trim();
    if (!unidade_bloco || !unidade_texto) return nomeLimpo.slice(0, limite);

    const sufixo = ` - ${rotuloBloco || 'Bloco'} ${unidade_bloco} Ap ${unidade_texto}`;
    const espacoNome = Math.max(limite - sufixo.length, 0);
    return `${nomeLimpo.slice(0, espacoNome).trimEnd()}${sufixo}`;
  }

  async _emitirBoletoBancarioParaReceita({ idCondominio, idReceita, idUsuarioSolicitante }) {
    const TIMEOUT_MS = 8000;

    // Endereço de envio do boleto é o do CONDOMÍNIO (tb-condominios), não do
    // morador — decisão de produto: o síndico cadastra um único endereço por
    // condomínio, e cada morador é identificado pelo complemento (bloco +
    // unidade), montado a partir de tb_condominios_unidades — mesma fonte já
    // usada em solicitar2ViaBoleto para bloco/unidade. Note o nome da coluna
    // com erro de digitação na tabela original: "logradrouro" (sem o 'g').
    const [receita] = await postgres.query(
      `SELECT r.id, r.id_condominio, r.valor, r.valor_fundo_reserva, r.data_vencimento, r.situacao,
              r.id_usuario, r.id_unidade,
              tu.nome AS morador_nome, tu.sobrenome AS morador_sobrenome, tu.cpf AS morador_cpf,
              tcu.bloco AS unidade_bloco, tcu.unidades_bloco AS unidade_texto,
              c.cep AS condominio_cep, c.logradrouro AS condominio_logradouro,
              c.numero AS condominio_numero, c.bairro AS condominio_bairro,
              c.cidade AS condominio_cidade, c.uf AS condominio_uf,
              c.escrita_bloco AS condominio_escrita_bloco
         FROM "condominio-bh".tb_fin_receitas r
         LEFT JOIN "condominio-bh"."tb-usuarios" tu ON tu.id = r.id_usuario
         LEFT JOIN "condominio-bh".tb_condominios_unidades tcu
           ON tcu.id = r.id_unidade AND tcu.id_condominio = r.id_condominio
         LEFT JOIN "condominio-bh"."tb-condominios" c ON c.id = r.id_condominio
        WHERE r.id = :idReceita AND r.id_condominio = :idCondominio`,
      { replacements: { idReceita, idCondominio }, type: QueryTypes.SELECT }
    );

    if (!receita) return { ok: false, ...EMISSAO.RECEITA_NAO_ENCONTRADA };
    if (receita.situacao !== 'em_aberto') {
      return { ok: false, ...EMISSAO.NAO_EM_ABERTO };
    }
    const pagador = await this._resolverPagadorBoleto(receita);
    if (!pagador) {
      return await this._registrarFalhaEmissaoBoleto({
        idCondominio, idReceita, valor: Number(receita.valor || 0) + Number(receita.valor_fundo_reserva || 0),
        dataVencimento: receita.data_vencimento,
        ...(receita.id_unidade ? EMISSAO.UNIDADE_SEM_CPF : EMISSAO.MORADOR_SEM_CPF),
      });
    }
    if (!receita.condominio_logradouro || !receita.condominio_cep || !receita.condominio_cidade || !receita.condominio_uf) {
      return await this._registrarFalhaEmissaoBoleto({
        idCondominio, idReceita, valor: Number(receita.valor || 0) + Number(receita.valor_fundo_reserva || 0),
        dataVencimento: receita.data_vencimento, ...EMISSAO.SEM_ENDERECO,
      });
    }
    // O Inter recusa dataVencimento no passado ("O valor deve ser igual ou
    // maior a data atual") — validamos aqui antes de gastar uma chamada ao
    // banco, já que receitas retroativas são comuns (ex: lançamento avulso
    // de um serviço já prestado, ou receita antiga sem boleto bancário).
    const hojeISO = new Date().toISOString().slice(0, 10);
    const vencimentoISO = new Date(receita.data_vencimento).toISOString().slice(0, 10);
    if (vencimentoISO < hojeISO) {
      return await this._registrarFalhaEmissaoBoleto({
        idCondominio, idReceita, valor: Number(receita.valor || 0) + Number(receita.valor_fundo_reserva || 0),
        dataVencimento: receita.data_vencimento, status: 422, codigo: CODIGO_VENCIMENTO_PASSADO,
        message: `Data de vencimento (${vencimentoISO}) está no passado — o banco não aceita emitir boleto com vencimento retroativo.`,
      });
    }

    // B2.1.1: situação ANTES de ler credenciais (só a coluna ativo) — distingue
    // condomínio sem integração, integração inativa e interruptor desligado.
    // Em todos os casos a falha é registrada localmente, sem chamar o banco.
    const situacaoBanco = await situacaoBancaria(idCondominio);
    if (situacaoBanco !== 'operacional') {
      const falha = {
        sem_integracao: EMISSAO.SEM_INTEGRACAO,
        inativa: EMISSAO.INTEGRACAO_INATIVA,
        bloqueada: EMISSAO.BLOQUEADA,
      }[situacaoBanco];
      return await this._registrarFalhaEmissaoBoleto({
        idCondominio, idReceita, valor: Number(receita.valor || 0) + Number(receita.valor_fundo_reserva || 0),
        dataVencimento: receita.data_vencimento, ...falha,
      });
    }

    const [credencial] = await postgres.query(
      `SELECT * FROM "condominio-bh".tb_fin_integracao_bancaria
        WHERE id_condominio = :idCondominio AND ativo = true AND status_conexao = 'ativo'
        ORDER BY id DESC LIMIT 1`,
      { replacements: { idCondominio }, type: QueryTypes.SELECT }
    );

    if (!credencial) {
      return await this._registrarFalhaEmissaoBoleto({
        idCondominio, idReceita, valor: Number(receita.valor || 0) + Number(receita.valor_fundo_reserva || 0),
        dataVencimento: receita.data_vencimento, ...EMISSAO.SEM_INTEGRACAO,
      });
    }

    // Multa/juros são obrigatórios na integração Inter (definidos no conectar
    // ou via PUT /integracao-bancaria/:id). Integrações antigas ficam NULL
    // (ou undefined se a migration 20260929000002 não rodou) — não emite
    // boleto sem essas regras. 0 configurado é válido (sai sem aquele item).
    if (credencial.provider === 'inter'
      && (credencial.multa_percentual == null || credencial.juros_mora_percentual_mes == null)) {
      return await this._registrarFalhaEmissaoBoleto({
        idCondominio, idReceita, idIntegracao: credencial.id, provider: credencial.provider,
        valor: Number(receita.valor || 0) + Number(receita.valor_fundo_reserva || 0),
        dataVencimento: receita.data_vencimento, ...EMISSAO.SEM_MULTA_JUROS,
      });
    }

    const valorTotal = Number(receita.valor || 0) + Number(receita.valor_fundo_reserva || 0);
    const cpfLimpo = String(pagador.cpf).replace(/\D/g, '');
    // Rótulo do bloco conforme o condomínio ("Torre", "Bloco", "Prédio"...).
    const rotuloBloco = String(receita.condominio_escrita_bloco || '').trim() || 'Bloco';
    const complementoUnidade = [
      receita.unidade_bloco ? `${rotuloBloco} ${receita.unidade_bloco}` : null,
      receita.unidade_texto ? `Apto ${receita.unidade_texto}` : null,
    ].filter(Boolean).join(', ');

    const dadosCobranca = {
      seuNumero: `REC${receita.id}`,
      valorNominal: valorTotal,
      dataVencimento: new Date(receita.data_vencimento).toISOString().slice(0, 10),
      numDiasAgenda: 60,
      pagador: {
        cpfCnpj: cpfLimpo,
        tipoPessoa: cpfLimpo.length > 11 ? 'JURIDICA' : 'FISICA',
        // Só no payload enviado ao banco — pagador_nome gravado/retornado segue limpo.
        nome: this._montarNomePagadorBoleto(pagador.nome || 'Morador', { ...receita, rotuloBloco }),
        endereco: [receita.condominio_logradouro, receita.condominio_numero].filter(Boolean).join(', '),
        complemento: complementoUnidade || undefined,
        bairro: receita.condominio_bairro || 'Não informado',
        cidade: receita.condominio_cidade,
        uf: receita.condominio_uf,
        cep: String(receita.condominio_cep).replace(/\D/g, ''),
      },
      // Multa/juros por atraso configurados na integração (PUT
      // /integracao-bancaria/:id). Formato do Inter v3;
      // TODO mapear para Itaú/Bradesco, que usam outros nomes de campo.
      ...(credencial.provider === 'inter' && Number(credencial.multa_percentual) > 0
        ? { multa: { codigo: 'PERCENTUAL', taxa: Number(credencial.multa_percentual) } }
        : {}),
      ...(credencial.provider === 'inter' && Number(credencial.juros_mora_percentual_mes) > 0
        ? { mora: { codigo: 'TAXAMENSAL', taxa: Number(credencial.juros_mora_percentual_mes) } }
        : {}),
    };

    const provider = bankingProviderRegistry.getProvider(credencial.provider);

    let idExterno;
    try {
      const resultadoEmissao = await Promise.race([
        provider.emitirCobranca(credencial, dadosCobranca),
        new Promise((_, reject) => setTimeout(() => reject(Object.assign(
          new BankingHttpError('Falha de comunicação com o banco.', { retryable: true }), { natureza: 'timeout' }
        )), TIMEOUT_MS)),
      ]);
      idExterno = resultadoEmissao.idExterno;
    } catch (error) {
      // B2.1.2: mensagem fixa (sem sufixo com texto do erro) + código estável.
      return await this._registrarFalhaEmissaoBoleto({
        idCondominio, idReceita, idIntegracao: credencial.id, provider: credencial.provider,
        valor: valorTotal, dataVencimento: dadosCobranca.dataVencimento,
        payloadEmissao: dadosCobranca, status: 502,
        message: MSG_FALHA_EMISSAO, codigo: codigoErroBancario(error),
      });
    }

    const detalhado = await provider.consultarCobranca(credencial, idExterno);

    const [rows] = await postgres.query(
      `INSERT INTO "condominio-bh".tb_fin_cobranca_bancaria
         (id_condominio, id_receita, id_integracao_bancaria, provider, tipo_cobranca, situacao,
          id_externo, nosso_numero, linha_digitavel, codigo_barras, pix_copia_cola, valor,
          data_vencimento, payload_emissao, payload_resposta, id_usuario_solicitante,
          id_usuario_pagador, pagador_nome)
       VALUES (:idCondominio, :idReceita, :idIntegracao, :provider, 'boleto', 'emitida',
               :idExterno, :nossoNumero, :linhaDigitavel, :codigoBarras, :pixCopiaECola, :valor,
               :dataVencimento::date, :payloadEmissao, :payloadResposta, :idUsuarioSolicitante,
               :idUsuarioPagador, :pagadorNome)
       RETURNING id`,
      {
        replacements: {
          idCondominio,
          idReceita,
          idIntegracao: credencial.id,
          provider: credencial.provider,
          idExterno,
          nossoNumero: detalhado.boleto?.nossoNumero || null,
          linhaDigitavel: detalhado.boleto?.linhaDigitavel || null,
          codigoBarras: detalhado.boleto?.codigoBarras || null,
          pixCopiaECola: detalhado.pix?.pixCopiaECola || null,
          valor: valorTotal,
          dataVencimento: dadosCobranca.dataVencimento,
          payloadEmissao: JSON.stringify(dadosCobranca),
          payloadResposta: JSON.stringify(detalhado),
          idUsuarioSolicitante: idUsuarioSolicitante || null,
          idUsuarioPagador: pagador.id,
          pagadorNome: pagador.nome || null,
        },
        type: QueryTypes.INSERT,
      }
    );

    return {
      ok: true,
      data: {
        id: rows[0].id,
        provider: credencial.provider,
        id_externo: idExterno,
        nosso_numero: detalhado.boleto?.nossoNumero || null,
        linha_digitavel: detalhado.boleto?.linhaDigitavel || null,
        codigo_barras: detalhado.boleto?.codigoBarras || null,
        pix_copia_cola: detalhado.pix?.pixCopiaECola || null,
        pagador_id: pagador.id,
        pagador_nome: pagador.nome || null,
        valor: valorTotal,
        data_vencimento: dadosCobranca.dataVencimento,
        situacao: 'emitida',
      },
    };
  }

  /**
   * E-mail de cobrança ao morador da receita (template receita_cobranca_morador).
   * Chamado após criar receita, reemitir boleto (manual), editar receita com
   * reemissão automática e na rotina mensal — no máximo 1 e-mail por receita
   * (tb_fin_receitas.email_cobranca_enviado_em, reservado atomicamente).
   * - Com integração bancária ativa: só envia se já houver boleto "emitida"
   *   (anexa PDF + linha digitável/Pix); se a emissão falhou, espera a reemissão.
   * - Sem integração: envia sem boleto.
   * Best-effort: nunca lança — falha aqui não afeta a receita nem o boleto.
   */
  async _enviarEmailCobrancaReceita({ idCondominio, idReceita }) {
    const ref = `receita-${idReceita}`;
    let reservou = false;
    try {
      const [receita] = await postgres.query(
        `SELECT r.id, r.grupo_receita, r.situacao, r.id_usuario, r.descricao, r.categoria,
                r.competencia, r.data_vencimento, r.valor, r.valor_fundo_reserva, r.email_cobranca_enviado_em,
                tu.nome AS morador_nome, tu.sobrenome AS morador_sobrenome, tu.email AS morador_email,
                COALESCE(tcu.unidades_bloco, tu.apartamento) AS unidade,
                COALESCE(tcu.bloco::text, tu.bloco) AS bloco,
                c.nome AS condominio_nome
           FROM "condominio-bh".tb_fin_receitas r
           LEFT JOIN "condominio-bh"."tb-usuarios" tu ON tu.id = r.id_usuario
           LEFT JOIN "condominio-bh".tb_condominios_unidades tcu
             ON tcu.id = r.id_unidade AND tcu.id_condominio = r.id_condominio
           LEFT JOIN "condominio-bh"."tb-condominios" c ON c.id = r.id_condominio
          WHERE r.id = :idReceita AND r.id_condominio = :idCondominio`,
        { replacements: { idReceita, idCondominio }, type: QueryTypes.SELECT }
      );

      if (!receita) return;
      if (receita.grupo_receita !== 'MORADOR' || receita.situacao !== 'em_aberto' || !receita.id_usuario) return;
      if (receita.email_cobranca_enviado_em) return;

      const email = String(receita.morador_email || '').trim();
      if (!email) {
        console.warn('[receitaCobrancaEmail] morador sem e-mail cadastrado — e-mail não enviado', JSON.stringify({
          id_receita: idReceita, id_usuario: receita.id_usuario,
        }));
        return;
      }

      const [credencial] = await postgres.query(
        `SELECT * FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id_condominio = :idCondominio AND ativo = true AND status_conexao = 'ativo'
          ORDER BY id DESC LIMIT 1`,
        { replacements: { idCondominio }, type: QueryTypes.SELECT }
      );

      let cobranca = null;
      if (credencial) {
        [cobranca] = await postgres.query(
          `SELECT id, id_externo, linha_digitavel, codigo_barras, pix_copia_cola
             FROM "condominio-bh".tb_fin_cobranca_bancaria
            WHERE id_receita = :idReceita AND id_condominio = :idCondominio AND situacao = 'emitida'
            ORDER BY id DESC LIMIT 1`,
          { replacements: { idReceita, idCondominio }, type: QueryTypes.SELECT }
        );
        // Emissão falhou (ou ainda não ocorreu): o e-mail sai na reemissão.
        if (!cobranca) return;
      }

      const [reserva] = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_receitas
            SET email_cobranca_enviado_em = now()
          WHERE id = :idReceita AND id_condominio = :idCondominio AND email_cobranca_enviado_em IS NULL
        RETURNING id`,
        { replacements: { idReceita, idCondominio } }
      );
      if (!reserva || reserva.length === 0) return; // outra chamada já enviou/está enviando
      reservou = true;

      const competencia = receita.competencia ? new Date(receita.competencia).toISOString().slice(0, 7) : '';
      const payload = {
        _ref: ref,
        template: 'receita_cobranca_morador',
        emails: [email],
        cobranca: {
          id_receita: Number(receita.id),
          morador_nome: [receita.morador_nome, receita.morador_sobrenome].filter(Boolean).join(' ').trim(),
          unidade: receita.unidade || '',
          bloco: receita.bloco || '',
          condominio_nome: receita.condominio_nome || '',
          descricao: receita.descricao || receita.categoria || '',
          competencia,
          valor: (Number(receita.valor || 0) + Number(receita.valor_fundo_reserva || 0)).toFixed(2),
          data_vencimento: receita.data_vencimento ? new Date(receita.data_vencimento).toISOString().slice(0, 10) : '',
        },
      };

      if (cobranca) {
        payload.boleto_bancario = {
          linha_digitavel: cobranca.linha_digitavel || null,
          codigo_barras: cobranca.codigo_barras || null,
          pix_copia_cola: cobranca.pix_copia_cola || null,
        };
        try {
          // B2.1: com o interruptor desligado, a barreira central recusa a chamada
          // antes de decifrar; o e-mail segue sem anexo (fluxo já existente).
          if (!credencial) throw new bankingGuard.BankingIntegrationInactiveError();
          const provider = bankingProviderRegistry.getProvider(credencial.provider);
          const pdfBuffer = await provider.consultarCobrancaPdf(credencial, cobranca.id_externo);
          payload.boleto_pdf_base64 = pdfBuffer.toString('base64');
          payload.boleto_pdf_nome = `boleto-${receita.unidade || idReceita}-${competencia || 'receita'}.pdf`;
        } catch (pdfErr) {
          console.warn(`[receitaCobrancaEmail] PDF do boleto indisponível para receita id=${idReceita}, enviando sem anexo: ${mensagemBancariaSegura(pdfErr)}`);
        }
      }

      const resultado = await despacharEmail(payload);
      if (!resultado?.ok) {
        // Libera para um próximo gatilho (ex.: reemissão) tentar de novo.
        await postgres.query(
          `UPDATE "condominio-bh".tb_fin_receitas SET email_cobranca_enviado_em = NULL WHERE id = :idReceita`,
          { replacements: { idReceita } }
        );
        console.error(`[receitaCobrancaEmail] Falha ao enviar e-mail da receita id=${idReceita}: ${resultado?.message}`);
      }
    } catch (error) {
      console.error(`[receitaCobrancaEmail] Erro ao processar e-mail da receita id=${idReceita}:`, error?.message);
      if (reservou) {
        await postgres.query(
          `UPDATE "condominio-bh".tb_fin_receitas SET email_cobranca_enviado_em = NULL WHERE id = :idReceita`,
          { replacements: { idReceita } }
        ).catch(() => {});
      }
    }
  }

  async emitirBoletoBancario(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });
      // B2.1: interruptor global (depois da autorização: 403/404 continuam iguais).
      if (!bankingGuard.habilitado()) return bankingGuard.responderErroBancario(res, new bankingGuard.BankingDisabledError()) && undefined;

      const idReceita = this._toInt(req.params.id, null);
      const resultado = await this._emitirBoletoBancarioParaReceita({
        idCondominio,
        idReceita,
        idUsuarioSolicitante: this._toInt(req.idcliente, null),
      });

      if (!resultado.ok) {
        return res.status(resultado.status).json({ message: resultado.message, ...(resultado.codigo ? { codigo: resultado.codigo } : {}) });
      }

      // Reemissão manual bem-sucedida: envia o e-mail de cobrança (com PDF)
      // se ainda não saiu — ex.: a emissão na criação da receita falhou.
      waitUntil(this._enviarEmailCobrancaReceita({ idCondominio, idReceita }));

      return res.status(200).json({ data: resultado.data });
    } catch (error) {
      if (bankingGuard.responderErroBancario(res, error)) return undefined;
      logBancarioSeguro('boleto-bancario', error, { operacao: 'emitir' });
      return res.status(502).json({ message: MSG_FALHA_EMISSAO, codigo: codigoErroBancario(error) });
    }
  }

  // Gestor acessa qualquer receita do condomínio; demais perfis só as da
  // própria unidade (id_unidade do token) ou as lançadas no próprio usuário.
  async _autorizarAcessoReceita(req, idReceita, idCondominio) {
    if (this._isGestor(req)) {
      return { ok: true };
    }
    const [receita] = await postgres.query(
      `SELECT id_unidade, id_usuario FROM "condominio-bh".tb_fin_receitas WHERE id = :id AND id_condominio = :id_condominio`,
      { replacements: { id: idReceita, id_condominio: idCondominio }, type: QueryTypes.SELECT }
    );
    if (!receita) {
      return { ok: false, status: 404, message: 'Receita não encontrada.' };
    }
    const idUnidadeToken = this._toInt(req.id_unidade, null);
    const idUsuarioToken = this._toInt(req.idcliente, null);
    const daUnidade = idUnidadeToken && this._toInt(receita.id_unidade, null) === idUnidadeToken;
    const doUsuario = idUsuarioToken && this._toInt(receita.id_usuario, null) === idUsuarioToken;
    if (!daUnidade && !doUsuario) {
      return { ok: false, status: 403, message: 'Sem permissão para consultar boleto de outra unidade.' };
    }
    return { ok: true };
  }

  async consultarBoletoBancario(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });

      const idReceita = this._toInt(req.params.id, null);

      const acesso = await this._autorizarAcessoReceita(req, idReceita, idCondominio);
      if (!acesso.ok) return res.status(acesso.status).json({ message: acesso.message });

      const [cobranca] = await postgres.query(
        `SELECT id, id_receita, provider, tipo_cobranca, situacao, id_externo, nosso_numero,
                linha_digitavel, codigo_barras, pix_copia_cola, url_pdf, valor,
                data_emissao, data_vencimento, data_pagamento,
                id_usuario_pagador AS pagador_id, pagador_nome
           FROM "condominio-bh".tb_fin_cobranca_bancaria
          WHERE id_receita = :idReceita AND id_condominio = :idCondominio
            AND situacao IN ('emitida', 'paga', 'cancelada')
          ORDER BY id DESC LIMIT 1`,
        { replacements: { idReceita, idCondominio }, type: QueryTypes.SELECT }
      );

      if (!cobranca) return res.status(404).json({ message: 'Nenhum boleto bancário emitido para esta receita.' });

      return res.status(200).json({ data: cobranca });
    } catch (error) {
      logBancarioSeguro('boleto-bancario', error, { operacao: 'consultar' });
      return res.status(500).json({ message: 'Falha ao consultar boleto bancário.' });
    }
  }

  /**
   * Gera o PDF sob demanda a cada chamada (sem cache no nosso lado) — o
   * volume esperado (cliques manuais de 2ª via) não justifica a
   * complexidade de invalidação de cache por ora.
   */
  async consultarBoletoBancarioPdf(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });

      const idReceita = this._toInt(req.params.id, null);

      const acesso = await this._autorizarAcessoReceita(req, idReceita, idCondominio);
      if (!acesso.ok) return res.status(acesso.status).json({ message: acesso.message });
      // B2.1: interruptor global (depois da autorização: 403/404 continuam iguais).
      if (!bankingGuard.habilitado()) return bankingGuard.responderErroBancario(res, new bankingGuard.BankingDisabledError()) && undefined;

      const [cobranca] = await postgres.query(
        `SELECT cb.id_externo, ib.*
           FROM "condominio-bh".tb_fin_cobranca_bancaria cb
           JOIN "condominio-bh".tb_fin_integracao_bancaria ib ON ib.id = cb.id_integracao_bancaria
          WHERE cb.id_receita = :idReceita AND cb.id_condominio = :idCondominio
            AND cb.situacao IN ('emitida', 'paga', 'cancelada')
          ORDER BY cb.id DESC LIMIT 1`,
        { replacements: { idReceita, idCondominio }, type: QueryTypes.SELECT }
      );

      if (!cobranca) return res.status(404).json({ message: 'Nenhum boleto bancário emitido para esta receita.' });
      // B2.1: integração desativada nunca é usada (sem decifrar credenciais).
      bankingGuard.exigirIntegracaoAtiva(cobranca);

      const provider = bankingProviderRegistry.getProvider(cobranca.provider);
      const pdfBuffer = await provider.consultarCobrancaPdf(cobranca, cobranca.id_externo);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="boleto-receita-${idReceita}.pdf"`);
      return res.status(200).send(pdfBuffer);
    } catch (error) {
      if (bankingGuard.responderErroBancario(res, error)) return undefined;
      logBancarioSeguro('boleto-bancario', error, { operacao: 'pdf' });
      return res.status(502).json({ message: 'Falha ao gerar PDF do boleto bancário.', codigo: codigoErroBancario(error) });
    }
  }

  async _rollbackSeguro(transaction) {
    if (transaction && !transaction.finished) await transaction.rollback().catch(() => {});
  }

  /**
   * B2.1.2: cancela SOMENTE o boleto válido e elegível da receita.
   * - Receita precisa existir no condomínio do token.
   * - Só cobranças situacao = 'emitida' (tentativas com 'erro' nunca são
   *   escolhidas), com a integração do MESMO condomínio e do MESMO provider.
   * - Mais de uma emitida → 409 BOLETO_AMBIGUO (nada é cancelado).
   * - Concorrência: a linha é travada (FOR UPDATE NOWAIT) até o fim; outra
   *   requisição simultânea recebe 409 BOLETO_OPERACAO_EM_ANDAMENTO. A marcação
   *   local só ocorre se a linha ainda estiver 'emitida'. Repetir → 422.
   */
  async cancelarBoletoBancario(req, res) {
    let transaction = null;
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });
      // B2.1: interruptor global (depois da autorização: 403/404 continuam iguais).
      if (!bankingGuard.habilitado()) return bankingGuard.responderErroBancario(res, new bankingGuard.BankingDisabledError()) && undefined;

      const idReceita = this._toInt(req.params.id, null);
      const motivo = this._normalizarTextoOuNull(req.body.motivo) || 'Cancelado pelo síndico';
      const replacements = { idReceita, idCondominio };

      const [receita] = await postgres.query(
        `SELECT id FROM "condominio-bh".tb_fin_receitas WHERE id = :idReceita AND id_condominio = :idCondominio`,
        { replacements, type: QueryTypes.SELECT }
      );
      if (!receita) {
        return res.status(404).json({ message: EMISSAO.RECEITA_NAO_ENCONTRADA.message, codigo: EMISSAO.RECEITA_NAO_ENCONTRADA.codigo });
      }

      transaction = await postgres.transaction();
      let emitidas;
      try {
        emitidas = await postgres.query(
          `SELECT cb.id AS id_cobranca, cb.situacao, cb.id_externo, cb.provider AS cb_provider, ib.id AS ib_id, ib.*
             FROM "condominio-bh".tb_fin_cobranca_bancaria cb
             LEFT JOIN "condominio-bh".tb_fin_integracao_bancaria ib
               ON ib.id = cb.id_integracao_bancaria
              AND ib.id_condominio = cb.id_condominio
              AND ib.provider = cb.provider
            WHERE cb.id_receita = :idReceita AND cb.id_condominio = :idCondominio
              AND cb.situacao = 'emitida'
            ORDER BY cb.id
            FOR UPDATE OF cb NOWAIT`,
          { replacements, type: QueryTypes.SELECT, transaction }
        );
      } catch (error) {
        const sqlstate = (error && (error.parent || error.original || error).code) || null;
        if (sqlstate === '55P03') {
          await this._rollbackSeguro(transaction);
          return res.status(409).json({ message: 'Já existe uma operação em andamento para este boleto. Tente novamente em instantes.', codigo: 'BOLETO_OPERACAO_EM_ANDAMENTO' });
        }
        throw error;
      }

      if (emitidas.length > 1) {
        await this._rollbackSeguro(transaction);
        return res.status(409).json({ message: 'Há mais de um boleto emitido para esta receita; nenhum foi cancelado.', codigo: 'BOLETO_AMBIGUO' });
      }
      if (emitidas.length === 0) {
        await this._rollbackSeguro(transaction);
        const [ultimaValida] = await postgres.query(
          `SELECT situacao FROM "condominio-bh".tb_fin_cobranca_bancaria
            WHERE id_receita = :idReceita AND id_condominio = :idCondominio
              AND situacao IN ('paga', 'cancelada')
            ORDER BY id DESC LIMIT 1`,
          { replacements, type: QueryTypes.SELECT }
        );
        if (ultimaValida) {
          return res.status(422).json({
            message: `Boleto já está com situação "${ultimaValida.situacao}", não pode ser cancelado.`,
            codigo: ultimaValida.situacao === 'paga' ? 'BOLETO_JA_PAGO' : 'BOLETO_JA_CANCELADO',
          });
        }
        return res.status(404).json({ message: 'Nenhum boleto bancário emitido para esta receita.', codigo: 'BOLETO_NAO_ENCONTRADO' });
      }

      const cobranca = emitidas[0];
      if (!cobranca.ib_id) {
        await this._rollbackSeguro(transaction);
        return res.status(409).json({ message: 'O boleto não está vinculado a uma integração bancária válida deste condomínio.', codigo: 'BOLETO_INTEGRACAO_DIVERGENTE' });
      }

      // B2.1: integração desativada nunca é usada (sem decifrar credenciais).
      bankingGuard.exigirIntegracaoAtiva(cobranca);
      const provider = bankingProviderRegistry.getProvider(cobranca.cb_provider);
      await provider.cancelarCobranca(cobranca, cobranca.id_externo, motivo);

      await postgres.query(
        `UPDATE "condominio-bh".tb_fin_cobranca_bancaria
            SET situacao = 'cancelada', updated_at = NOW()
          WHERE id = :id AND situacao = 'emitida'
          RETURNING id`,
        { replacements: { id: cobranca.id_cobranca }, type: QueryTypes.UPDATE, transaction }
      );
      await transaction.commit();

      await registrarAuditoria({
        req,
        acao: 'boleto_cancelado',
        entidade: 'cobranca_bancaria',
        entidadeId: cobranca.id_cobranca,
        detalhes: { id_receita: this._toInt(req.params.id, null), motivo: req.body?.motivo || null }
      });

      return res.status(200).json({ message: 'Boleto cancelado com sucesso.' });
    } catch (error) {
      await this._rollbackSeguro(transaction);
      if (bankingGuard.responderErroBancario(res, error)) return undefined;
      logBancarioSeguro('boleto-bancario', error, { operacao: 'cancelar' });
      return res.status(502).json({ message: 'Falha ao cancelar boleto bancário.', codigo: codigoErroBancario(error) });
    }
  }

  // ─── Documentos da receita ───────────────────────────────────────────────────

  async listarDocumentosReceita(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });

      const idReceita = this._toInt(req.params.id, null);

      const ehGestor = this._isGestor(req);
      const idUnidadeToken = this._toInt(req.id_unidade, null);
      if (!ehGestor && !idUnidadeToken) {
        return res.status(403).json({ message: 'Acesso negado.' });
      }

      const receitas = await postgres.query(
        `SELECT id, id_unidade FROM "condominio-bh".tb_fin_receitas WHERE id = :id AND id_condominio = :id_condominio`,
        { replacements: { id: idReceita, id_condominio: idCondominio }, type: QueryTypes.SELECT }
      );
      if (!receitas[0]) return res.status(404).json({ message: 'Receita não encontrada.' });

      if (!ehGestor && this._toInt(receitas[0].id_unidade, null) !== idUnidadeToken) {
        return res.status(403).json({ message: 'Sem permissão para consultar documentos de outra unidade.' });
      }

      const data = await postgres.query(
        `SELECT id, tipo, nome_arquivo, caminho_arquivo, data_envio
           FROM "condominio-bh".tb_fin_receitas_documentos
          WHERE id_receita = :id_receita
          ORDER BY data_envio DESC`,
        { replacements: { id_receita: idReceita }, type: QueryTypes.SELECT }
      );

      return res.status(200).json({ data });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar documentos da receita.', detail: error.message });
    }
  }

  async uploadDocumentoReceita(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });
      if (!req.file) return res.status(400).json({ message: 'Arquivo não enviado.' });

      const idReceita = this._toInt(req.params.id, null);
      const tipo = req.body.tipo;

      const receitas = await postgres.query(
        `SELECT id FROM "condominio-bh".tb_fin_receitas WHERE id = :id AND id_condominio = :id_condominio`,
        { replacements: { id: idReceita, id_condominio: idCondominio }, type: QueryTypes.SELECT }
      );
      if (!receitas[0]) return res.status(404).json({ message: 'Receita não encontrada.' });

      const arquivo = req.file;
      const ext = (arquivo.extensaoSegura || 'bin');
      const ambiente = process.env.NODE_ENV === 'production' ? 'prod' : 'dev';
      const nomeArquivo = `${Date.now()}_${Math.random().toString(36).substr(2, 8)}.${ext}`;
      const blobPath = `${ambiente}/condominios/${idCondominio}/financeiro/receitas/${idReceita}/${nomeArquivo}`;

      const uploadResult = await put(blobPath, arquivo.buffer, { access: 'private', contentType: arquivo.mimetype });
      const caminhoArquivo = uploadResult?.url || blobPath;

      const [docRows] = await postgres.query(
        `INSERT INTO "condominio-bh".tb_fin_receitas_documentos
            (id_receita, tipo, nome_arquivo, caminho_arquivo, id_usuario_cadastro, data_envio)
           VALUES (:id_receita, :tipo, :nome_arquivo, :caminho_arquivo, :id_usuario_cadastro, now())
           RETURNING *`,
        {
          replacements: {
            id_receita: idReceita,
            tipo,
            nome_arquivo: arquivo.originalname,
            caminho_arquivo: caminhoArquivo,
            id_usuario_cadastro: this._toInt(req.idcliente, null),
          },
        }
      );

      if (tipo === 'boleto') {
        waitUntil((async () => {
          try {
            const [receita] = await postgres.query(
              `SELECT r.id, r.id_unidade, r.valor, r.valor_fundo_reserva, r.competencia, r.data_vencimento,
                      tcu.unidades_bloco AS unidade_bloco,
                      COALESCE(us.bloco, tcu.bloco::text) AS bloco,
                      us.nome AS morador_nome,
                      c.nome AS condominio_nome
                 FROM "condominio-bh".tb_fin_receitas r
                 LEFT JOIN "condominio-bh".tb_condominios_unidades tcu
                   ON tcu.id = r.id_unidade AND tcu.id_condominio = r.id_condominio
                 LEFT JOIN "condominio-bh"."tb-usuarios" us
                   ON us.id = r.id_usuario
                 LEFT JOIN "condominio-bh"."tb-condominios" c ON c.id = r.id_condominio
                WHERE r.id = :id AND r.id_condominio = :id_condominio`,
              { replacements: { id: idReceita, id_condominio: idCondominio }, type: QueryTypes.SELECT }
            );
            if (!receita) return;

            const moradoresUnidade = receita.id_unidade
              ? await postgres.query(
                  `SELECT tu.nome, tu.email
                     FROM "condominio-bh"."tb-usuarios" tu
                    WHERE tu.id_unidade_predio = :id_unidade
                      AND tu.id_condominio = :id_condominio
                      AND tu.status IN ('ativo', 'Ativo')
                    ORDER BY tu.created_at ASC`,
                  { replacements: { id_unidade: receita.id_unidade, id_condominio: idCondominio }, type: QueryTypes.SELECT }
                )
              : [];

            const emails = [...new Set(moradoresUnidade.map((m) => m.email).filter(Boolean))];
            if (emails.length === 0) return;

            const valorTotal = Number(receita.valor || 0) + Number(receita.valor_fundo_reserva || 0);
            const competenciaFormatada = receita.competencia
              ? new Date(receita.competencia).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })
              : '';
            const dataVencimentoFormatada = receita.data_vencimento
              ? new Date(receita.data_vencimento).toISOString().slice(0, 10)
              : '';

            await despacharEmail({
              _ref: `boleto_anexado_${idCondominio}_${idReceita}`,
              template: 'boleto_anexado',
              emails,
              boleto: {
                morador_nome: receita.morador_nome || moradoresUnidade[0]?.nome || '',
                unidade: receita.unidade_bloco || '',
                bloco: receita.bloco || '',
                competencia: competenciaFormatada,
                valor: valorTotal,
                data_vencimento: dataVencimentoFormatada,
                condominio_nome: receita.condominio_nome || '',
              },
            });
          } catch (emailErr) {
            console.error('[uploadDocumentoReceita] Erro ao enviar e-mail boleto_anexado:', emailErr?.message);
          }
        })());
      }

      return res.status(201).json(docRows[0]);
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao fazer upload do documento.', detail: error.message });
    }
  }

  async excluirDocumentoReceita(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const idReceita = this._toInt(req.params.id, null);
      const idDoc = this._toInt(req.params.docId, null);

      const docs = await postgres.query(
        `SELECT doc.id, doc.caminho_arquivo
           FROM "condominio-bh".tb_fin_receitas_documentos doc
           JOIN "condominio-bh".tb_fin_receitas r ON r.id = doc.id_receita
          WHERE doc.id = :id_doc AND doc.id_receita = :id_receita AND r.id_condominio = :id_condominio`,
        { replacements: { id_doc: idDoc, id_receita: idReceita, id_condominio: idCondominio }, type: QueryTypes.SELECT }
      );

      if (!docs[0]) return res.status(404).json({ message: 'Documento não encontrado.' });

      try {
        const { del } = require('@vercel/blob');
        await del(docs[0].caminho_arquivo);
      } catch (_) {
        // remoção do blob é melhor esforço
      }

      await postgres.query(
        `DELETE FROM "condominio-bh".tb_fin_receitas_documentos WHERE id = :id`,
        { replacements: { id: idDoc } }
      );

      return res.status(200).json({ message: 'Documento removido.' });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao remover documento.', detail: error.message });
    }
  }

  async solicitar2ViaBoleto(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });

      const idReceita = this._toInt(req.params.id, null);

      const ehGestor = this._isGestor(req);
      const idUnidadeToken = this._toInt(req.id_unidade, null);
      if (!ehGestor && !idUnidadeToken) {
        return res.status(403).json({ message: 'Acesso negado.' });
      }

      const [receita] = await postgres.query(
        `SELECT r.id, r.id_unidade, r.descricao, r.valor, r.valor_fundo_reserva, r.competencia,
                tcu.unidades_bloco AS unidade_bloco,
                us.nome AS morador_nome,
                c.nome AS condominio_nome
           FROM "condominio-bh".tb_fin_receitas r
           LEFT JOIN "condominio-bh".tb_condominios_unidades tcu
             ON tcu.id = r.id_unidade AND tcu.id_condominio = r.id_condominio
           LEFT JOIN "condominio-bh"."tb-usuarios" us
             ON us.id = r.id_usuario
           LEFT JOIN "condominio-bh"."tb-condominios" c ON c.id = r.id_condominio
          WHERE r.id = :id AND r.id_condominio = :id_condominio`,
        { replacements: { id: idReceita, id_condominio: idCondominio }, type: QueryTypes.SELECT }
      );
      if (!receita) return res.status(404).json({ message: 'Receita não encontrada.' });

      if (!ehGestor && this._toInt(receita.id_unidade, null) !== idUnidadeToken) {
        return res.status(403).json({ message: 'Sem permissão para solicitar 2ª via de outra unidade.' });
      }

      const [ultimaSolicitacao] = await postgres.query(
        `SELECT created_at FROM "condominio-bh".tb_fin_2via_boleto_log
          WHERE id_receita = :id_receita
          ORDER BY created_at DESC LIMIT 1`,
        { replacements: { id_receita: idReceita }, type: QueryTypes.SELECT }
      );
      if (ultimaSolicitacao && new Date() - new Date(ultimaSolicitacao.created_at) < 24 * 60 * 60 * 1000) {
        return res.status(422).json({
          message: 'Já existe uma solicitação de 2ª via recente para esta receita. Tente novamente mais tarde.',
        });
      }

      const gestoresRows = await postgres.query(
        `SELECT email FROM "condominio-bh"."tb-usuarios"
          WHERE id_condominio = :id_condominio
            AND COALESCE(tipo_perfil_id::text, '0') IN ('3', '4')
            AND COALESCE(status, '') IN ('ativo', 'Ativo')
            AND email IS NOT NULL AND email <> ''`,
        { replacements: { id_condominio: idCondominio }, type: QueryTypes.SELECT }
      );
      const emailsGestores = [...new Set(gestoresRows.map((r) => r.email).filter(Boolean))];
      if (emailsGestores.length === 0) {
        return res.status(422).json({
          message: 'Este condomínio não possui síndico ou sub-síndico com e-mail cadastrado.',
        });
      }

      const idUsuarioSolicitante = this._toInt(req.idcliente, null);

      await postgres.query(
        `INSERT INTO "condominio-bh".tb_fin_2via_boleto_log
            (id_condominio, id_receita, id_usuario_solicitante, created_at)
          VALUES (:id_condominio, :id_receita, :id_usuario_solicitante, now())`,
        { replacements: { id_condominio: idCondominio, id_receita: idReceita, id_usuario_solicitante: idUsuarioSolicitante } }
      );

      res.status(200).json({ success: true, message: 'Solicitação enviada ao síndico.' });

      waitUntil((async () => {
        try {
          const valorTotal = Number(receita.valor || 0) + Number(receita.valor_fundo_reserva || 0);
          const competenciaFormatada = receita.competencia
            ? new Date(receita.competencia).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })
            : '';

          await despacharEmail({
            _ref: `2via_boleto_${idCondominio}_${idReceita}`,
            template: 'solicitacao_2via_boleto',
            emails: emailsGestores,
            solicitacao: {
              morador_nome: receita.morador_nome || '',
              unidade: receita.unidade_bloco || '',
              competencia: competenciaFormatada,
              valor: valorTotal,
              condominio_nome: receita.condominio_nome || '',
            },
          });
        } catch (emailErr) {
          console.error('[solicitar2ViaBoleto] Erro ao enviar e-mail:', emailErr?.message);
        }
      })());
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao solicitar 2ª via.', detail: error.message });
    }
  }

  async consolidadoReceitas(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      const ehGestor = this._isGestor(req);

      const periodoInicio = this._normalizarPeriodo(req.query.periodo_inicio);
      const periodoFim = this._normalizarPeriodo(req.query.periodo_fim);
      if (periodoInicio && periodoFim) {
        return this._consolidadoReceitasSerie(req, res, idCondominio, periodoInicio, periodoFim, ehGestor);
      }

      const whereParts = ['id_condominio = :id_condominio'];
      const replacements = { id_condominio: idCondominio };

      const periodo = this._periodoDaQuery(req);
      if (periodo) {
        whereParts.push("TO_CHAR(competencia, 'YYYY-MM') = :periodo");
        replacements.periodo = periodo;
      }
      if (req.query.categoria) {
        whereParts.push('categoria = :categoria');
        replacements.categoria = req.query.categoria;
      }
      if (req.query.id_grupo_receita) {
        whereParts.push('id_grupo_receita = :id_grupo_receita');
        replacements.id_grupo_receita = this._toInt(req.query.id_grupo_receita, null);
      }
      if (!ehGestor) {
        whereParts.push(`TO_CHAR(competencia, 'YYYY-MM') IN (
          SELECT TO_CHAR(competencia, 'YYYY-MM') FROM "condominio-bh".tb_fin_balancetes
           WHERE id_condominio = :id_condominio AND publicado = true
        )`);
      }

      const rows = await postgres.query(
        `SELECT
            COALESCE(SUM(CASE WHEN situacao = 'pago' THEN valor ELSE 0 END), 0)::numeric AS soma_pago,
            COALESCE(SUM(CASE WHEN situacao = 'em_aberto' THEN valor ELSE 0 END), 0)::numeric AS soma_em_aberto,
            COALESCE(MAX(CASE WHEN situacao = 'pago' THEN valor + COALESCE(valor_fundo_reserva, 0) END), 0)::numeric AS maior_pago,
            COALESCE(MAX(CASE WHEN situacao = 'em_aberto' THEN valor + COALESCE(valor_fundo_reserva, 0) END), 0)::numeric AS maior_em_aberto,
            COALESCE(SUM(CASE WHEN situacao = 'pago' THEN 1 ELSE 0 END), 0)::int AS qtd_pago,
            COALESCE(SUM(CASE WHEN situacao = 'em_aberto' THEN 1 ELSE 0 END), 0)::int AS qtd_em_aberto,
            COALESCE(SUM(CASE WHEN situacao = 'pago' THEN valor_fundo_reserva ELSE 0 END), 0)::numeric AS soma_fundo_reserva_pago,
            COALESCE(SUM(CASE WHEN situacao = 'em_aberto' THEN valor_fundo_reserva ELSE 0 END), 0)::numeric AS soma_fundo_reserva_em_aberto,
            COALESCE(SUM(CASE WHEN situacao = 'pago' AND DATE_TRUNC('month', data_pagamento) = DATE_TRUNC('month', competencia)
                           THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS recebido_no_periodo,
            COALESCE(SUM(CASE WHEN situacao = 'pago' AND DATE_TRUNC('month', data_pagamento) != DATE_TRUNC('month', competencia)
                           THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS recebido_fora_periodo,
            COALESCE(SUM(CASE WHEN situacao = 'pago' AND DATE_TRUNC('month', data_pagamento) = DATE_TRUNC('month', competencia)
                           THEN valor_fundo_reserva ELSE 0 END), 0)::numeric AS recebido_no_periodo_fundo_reserva,
            COALESCE(SUM(CASE WHEN situacao = 'pago' AND DATE_TRUNC('month', data_pagamento) != DATE_TRUNC('month', competencia)
                           THEN valor_fundo_reserva ELSE 0 END), 0)::numeric AS recebido_fora_periodo_fundo_reserva
           FROM "condominio-bh".tb_fin_receitas
          WHERE ${whereParts.join(' AND ')}`,
        { replacements, type: QueryTypes.SELECT }
      );

      const resumo = rows[0] || {};
      const receitaPago = Number(resumo.soma_pago || 0);
      const fundoReservaPago = Number(resumo.soma_fundo_reserva_pago || 0);
      const receitaEmAberto = Number(resumo.soma_em_aberto || 0);
      const fundoReservaEmAberto = Number(resumo.soma_fundo_reserva_em_aberto || 0);
      const totalPago = receitaPago + fundoReservaPago;
      const totalEmAberto = receitaEmAberto + fundoReservaEmAberto;

      return res.status(200).json({
        total_lancado: totalPago + totalEmAberto,
        pago: {
          quantidade: Number(resumo.qtd_pago || 0),
          receita: receitaPago,
          fundo_reserva: fundoReservaPago,
          total: totalPago,
          maior_valor: Number(resumo.maior_pago || 0),
          recebido_no_periodo: Number(resumo.recebido_no_periodo || 0),
          recebido_no_periodo_fundo_reserva: Number(resumo.recebido_no_periodo_fundo_reserva || 0),
          recebido_fora_periodo: Number(resumo.recebido_fora_periodo || 0),
          recebido_fora_periodo_fundo_reserva: Number(resumo.recebido_fora_periodo_fundo_reserva || 0),
        },
        em_aberto: {
          quantidade: Number(resumo.qtd_em_aberto || 0),
          receita: receitaEmAberto,
          fundo_reserva: fundoReservaEmAberto,
          total: totalEmAberto,
          maior_valor: Number(resumo.maior_em_aberto || 0),
        },
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao consolidar receitas.', detail: error.message });
    }
  }

  _mesesNoIntervalo(periodoInicio, periodoFim) {
    const [anoIni, mesIni] = periodoInicio.split('-').map(Number);
    const [anoFim, mesFim] = periodoFim.split('-').map(Number);
    return (anoFim - anoIni) * 12 + (mesFim - mesIni) + 1;
  }

  async _consolidadoReceitasSerie(req, res, idCondominio, periodoInicio, periodoFim, ehGestor) {
    try {
      if (periodoInicio > periodoFim) {
        return res.status(422).json({ message: 'periodo_inicio deve ser anterior ou igual a periodo_fim.' });
      }
      if (this._mesesNoIntervalo(periodoInicio, periodoFim) > 36) {
        return res.status(422).json({ message: 'Intervalo máximo permitido é de 36 meses.' });
      }

      const filtrosExtra = [];
      const replacements = { id_condominio: idCondominio, periodo_inicio: periodoInicio, periodo_fim: periodoFim };

      if (req.query.categoria) {
        filtrosExtra.push('AND r.categoria = :categoria');
        replacements.categoria = req.query.categoria;
      }
      if (req.query.id_grupo_receita) {
        filtrosExtra.push('AND r.id_grupo_receita = :id_grupo_receita');
        replacements.id_grupo_receita = this._toInt(req.query.id_grupo_receita, null);
      }
      if (!ehGestor) {
        filtrosExtra.push(`AND TO_CHAR(r.competencia, 'YYYY-MM') IN (
          SELECT TO_CHAR(competencia, 'YYYY-MM') FROM "condominio-bh".tb_fin_balancetes
           WHERE id_condominio = :id_condominio AND publicado = true
        )`);
      }

      const rows = await postgres.query(
        `SELECT
            TO_CHAR(meses.mes, 'YYYY-MM') AS mes,
            COALESCE(SUM(CASE WHEN r.situacao = 'pago' THEN r.valor + COALESCE(r.valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS soma_pago,
            COALESCE(SUM(CASE WHEN r.situacao = 'em_aberto' THEN r.valor + COALESCE(r.valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS soma_em_aberto,
            COALESCE(SUM(CASE WHEN r.situacao = 'pago' THEN r.valor_fundo_reserva ELSE 0 END), 0)::numeric AS soma_fundo_reserva_pago,
            COALESCE(SUM(CASE WHEN r.situacao = 'em_aberto' THEN r.valor_fundo_reserva ELSE 0 END), 0)::numeric AS soma_fundo_reserva_em_aberto,
            COALESCE(SUM(CASE WHEN r.situacao = 'pago' THEN 1 ELSE 0 END), 0)::int AS qtd_pago,
            COALESCE(SUM(CASE WHEN r.situacao = 'em_aberto' THEN 1 ELSE 0 END), 0)::int AS qtd_em_aberto
           FROM generate_series(TO_DATE(:periodo_inicio, 'YYYY-MM'), TO_DATE(:periodo_fim, 'YYYY-MM'), INTERVAL '1 month') AS meses(mes)
           LEFT JOIN "condominio-bh".tb_fin_receitas r
             ON r.id_condominio = :id_condominio
            AND (
                 (r.situacao = 'pago' AND DATE_TRUNC('month', r.data_pagamento) = meses.mes)
              OR (r.situacao != 'pago' AND DATE_TRUNC('month', r.competencia) = meses.mes)
            )
            ${filtrosExtra.join(' ')}
          GROUP BY meses.mes
          ORDER BY meses.mes`,
        { replacements, type: QueryTypes.SELECT }
      );

      return res.status(200).json({
        periodo_inicio: periodoInicio,
        periodo_fim: periodoFim,
        data: rows.map((item) => ({
          mes: item.mes,
          soma_pago: Number(item.soma_pago || 0),
          soma_em_aberto: Number(item.soma_em_aberto || 0),
          soma_fundo_reserva_pago: Number(item.soma_fundo_reserva_pago || 0),
          soma_fundo_reserva_em_aberto: Number(item.soma_fundo_reserva_em_aberto || 0),
          qtd_pago: Number(item.qtd_pago || 0),
          qtd_em_aberto: Number(item.qtd_em_aberto || 0),
        })),
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao consolidar série de receitas.', detail: error.message });
    }
  }

  // ─── Despesas ───────────────────────────────────────────────────────────────

  async listarDespesas(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 200);
      const offset = (page - 1) * pageSize;

      const whereParts = ['d.id_condominio = :id_condominio'];
      const replacements = { id_condominio: idCondominio, limit: pageSize, offset };

      const periodoDespesas = this._periodoDaQuery(req);
      if (periodoDespesas) {
        whereParts.push("TO_CHAR(d.competencia, 'YYYY-MM') = :periodo");
        replacements.periodo = periodoDespesas;
      }
      if (req.query.categoria) {
        whereParts.push('d.categoria = :categoria');
        replacements.categoria = req.query.categoria;
      }
      if (req.query.situacao) {
        whereParts.push('d.situacao = :situacao');
        replacements.situacao = req.query.situacao;
      }

      const whereClause = whereParts.join(' AND ');

      const despesasSortWhitelist = {
        id: 'd.id',
        fornecedor: 'd.fornecedor',
        categoria: 'g.nome',
        situacao: 'd.situacao',
        valor: 'd.valor',
      };
      const orderByClause = this._clausulaOrdenacao(
        req,
        despesasSortWhitelist,
        'd.id DESC',
        'd.data_despesa DESC, d.id DESC'
      );

      const [totalRows, data] = await Promise.all([
        postgres.query(
          `SELECT COUNT(*)::int AS total
             FROM "condominio-bh".tb_fin_despesas d
            LEFT JOIN "condominio-bh".tb_fin_grupo_despesa g ON g.codigo = d.categoria
            WHERE ${whereClause}`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT d.*,
                  g.codigo AS grupo_despesa_codigo,
                  g.nome AS grupo_despesa_nome,
                  g.descricao AS grupo_despesa_descricao,
                  g.origem AS grupo_despesa_origem,
                  g.grupo AS grupo_despesa_grupo,
                  COALESCE(
                    (SELECT array_to_json(array_agg(row_to_json(doc) ORDER BY doc.id))
                       FROM "condominio-bh".tb_fin_despesas_documentos doc
                      WHERE doc.id_despesa = d.id),
                    '[]'::json
                  ) AS documentos
             FROM "condominio-bh".tb_fin_despesas d
            LEFT JOIN "condominio-bh".tb_fin_grupo_despesa g ON g.codigo = d.categoria
            WHERE ${whereClause}
            ORDER BY ${orderByClause}
            LIMIT :limit OFFSET :offset`,
          { replacements, type: QueryTypes.SELECT }
        ),
      ]);

      const total = totalRows[0]?.total || 0;
      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
        data,
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar despesas.', detail: error.message });
    }
  }

  async consolidadoDespesas(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      const ehGestor = this._isGestor(req);

      const periodoInicio = this._normalizarPeriodo(req.query.periodo_inicio);
      const periodoFim = this._normalizarPeriodo(req.query.periodo_fim);
      if (periodoInicio && periodoFim) {
        return this._consolidadoDespesasSerie(req, res, idCondominio, periodoInicio, periodoFim, ehGestor);
      }

      const whereParts = ['d.id_condominio = :id_condominio'];
      const replacements = { id_condominio: idCondominio };

      const periodo = this._periodoDaQuery(req);
      if (periodo) {
        whereParts.push(`(
             (d.situacao = 'pago' AND TO_CHAR(d.data_pagamento, 'YYYY-MM') = :periodo)
          OR (d.situacao != 'pago' AND TO_CHAR(d.competencia, 'YYYY-MM') = :periodo)
        )`);
        replacements.periodo = periodo;
      }
      if (req.query.categoria) {
        whereParts.push('d.categoria = :categoria');
        replacements.categoria = req.query.categoria;
      }
      if (!ehGestor) {
        whereParts.push(`TO_CHAR(d.competencia, 'YYYY-MM') IN (
          SELECT TO_CHAR(competencia, 'YYYY-MM') FROM "condominio-bh".tb_fin_balancetes
           WHERE id_condominio = :id_condominio AND publicado = true
        )`);
      }

      const rows = await postgres.query(
        `SELECT
            COALESCE(SUM(CASE WHEN d.situacao = 'pago' THEN d.valor ELSE 0 END), 0)::numeric AS soma_pago,
            COALESCE(SUM(CASE WHEN d.situacao = 'a_pagar' THEN d.valor ELSE 0 END), 0)::numeric AS soma_em_aberto,
            COALESCE(MAX(CASE WHEN d.situacao = 'pago' THEN d.valor END), 0)::numeric AS maior_pago,
            COALESCE(MAX(CASE WHEN d.situacao = 'a_pagar' THEN d.valor END), 0)::numeric AS maior_em_aberto,
            COALESCE(SUM(CASE WHEN d.situacao = 'pago' THEN 1 ELSE 0 END), 0)::int AS qtd_pago,
            COALESCE(SUM(CASE WHEN d.situacao = 'a_pagar' THEN 1 ELSE 0 END), 0)::int AS qtd_em_aberto
           FROM "condominio-bh".tb_fin_despesas d
          LEFT JOIN "condominio-bh".tb_fin_grupo_despesa g ON g.codigo = d.categoria
          WHERE ${whereParts.join(' AND ')}`,
        { replacements, type: QueryTypes.SELECT }
      );

      const resumo = rows[0] || {};
      return res.status(200).json({
        soma_pago: Number(resumo.soma_pago || 0),
        soma_em_aberto: Number(resumo.soma_em_aberto || 0),
        maior_pago: Number(resumo.maior_pago || 0),
        maior_em_aberto: Number(resumo.maior_em_aberto || 0),
        qtd_pago: Number(resumo.qtd_pago || 0),
        qtd_em_aberto: Number(resumo.qtd_em_aberto || 0),
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao consolidar despesas.', detail: error.message });
    }
  }

  async _consolidadoDespesasSerie(req, res, idCondominio, periodoInicio, periodoFim, ehGestor) {
    try {
      if (periodoInicio > periodoFim) {
        return res.status(422).json({ message: 'periodo_inicio deve ser anterior ou igual a periodo_fim.' });
      }
      if (this._mesesNoIntervalo(periodoInicio, periodoFim) > 36) {
        return res.status(422).json({ message: 'Intervalo máximo permitido é de 36 meses.' });
      }

      const filtrosExtra = [];
      const replacements = { id_condominio: idCondominio, periodo_inicio: periodoInicio, periodo_fim: periodoFim };

      if (req.query.categoria) {
        filtrosExtra.push('AND d.categoria = :categoria');
        replacements.categoria = req.query.categoria;
      }
      if (!ehGestor) {
        filtrosExtra.push(`AND TO_CHAR(d.competencia, 'YYYY-MM') IN (
          SELECT TO_CHAR(competencia, 'YYYY-MM') FROM "condominio-bh".tb_fin_balancetes
           WHERE id_condominio = :id_condominio AND publicado = true
        )`);
      }

      const rows = await postgres.query(
        `SELECT
            TO_CHAR(meses.mes, 'YYYY-MM') AS mes,
            COALESCE(SUM(CASE WHEN d.situacao = 'pago' THEN d.valor ELSE 0 END), 0)::numeric AS soma_pago,
            COALESCE(SUM(CASE WHEN d.situacao = 'a_pagar' THEN d.valor ELSE 0 END), 0)::numeric AS soma_em_aberto,
            COALESCE(SUM(CASE WHEN d.situacao = 'pago' THEN 1 ELSE 0 END), 0)::int AS qtd_pago,
            COALESCE(SUM(CASE WHEN d.situacao = 'a_pagar' THEN 1 ELSE 0 END), 0)::int AS qtd_em_aberto
           FROM generate_series(TO_DATE(:periodo_inicio, 'YYYY-MM'), TO_DATE(:periodo_fim, 'YYYY-MM'), INTERVAL '1 month') AS meses(mes)
           LEFT JOIN "condominio-bh".tb_fin_despesas d
             ON d.id_condominio = :id_condominio
            AND (
                 (d.situacao = 'pago' AND DATE_TRUNC('month', d.data_pagamento) = meses.mes)
              OR (d.situacao != 'pago' AND DATE_TRUNC('month', d.competencia) = meses.mes)
            )
            ${filtrosExtra.join(' ')}
          GROUP BY meses.mes
          ORDER BY meses.mes`,
        { replacements, type: QueryTypes.SELECT }
      );

      return res.status(200).json({
        periodo_inicio: periodoInicio,
        periodo_fim: periodoFim,
        data: rows.map((item) => ({
          mes: item.mes,
          soma_pago: Number(item.soma_pago || 0),
          soma_em_aberto: Number(item.soma_em_aberto || 0),
          qtd_pago: Number(item.qtd_pago || 0),
          qtd_em_aberto: Number(item.qtd_em_aberto || 0),
        })),
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao consolidar série de despesas.', detail: error.message });
    }
  }

  async criarDespesa(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const {
        fornecedor, categoria, descricao, valor, competencia,
        data_despesa, data_pagamento, forma_pagamento, situacao,
        numero_documento, observacao,
      } = req.body;

      const [rows] = await postgres.query(
        `INSERT INTO "condominio-bh".tb_fin_despesas (
            id_condominio, fornecedor, categoria, descricao, valor,
            competencia, data_despesa, data_pagamento, forma_pagamento,
            situacao, numero_documento, observacao, created_at, updated_at
          ) VALUES (
            :id_condominio, :fornecedor, :categoria, :descricao, :valor,
            :competencia::date, :data_despesa::date, :data_pagamento::date,
            :forma_pagamento, :situacao, :numero_documento, :observacao, now(), now()
          ) RETURNING *`,
        {
          replacements: {
            id_condominio: idCondominio,
            fornecedor: this._normalizarTextoOuNull(fornecedor),
            categoria,
            descricao: this._normalizarTextoOuNull(descricao) ?? '',
            valor: this._parseDecimalOuNull(valor),
            competencia,
            data_despesa,
            data_pagamento: this._normalizarTextoOuNull(data_pagamento),
            forma_pagamento: this._normalizarTextoOuNull(forma_pagamento),
            situacao: situacao || 'a_pagar',
            numero_documento: this._normalizarTextoOuNull(numero_documento),
            observacao: this._normalizarTextoOuNull(observacao),
          },
        }
      );

      return res.status(201).json(rows[0]);
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao criar despesa.', detail: error.message });
    }
  }

  async atualizarDespesa(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const id = this._toInt(req.params.id, null);
      const campos = ['updated_at = now()'];
      const replacements = { id, id_condominio: idCondominio };

      const camposDatas = new Set(['competencia', 'data_despesa', 'data_pagamento']);
      const camposPermitidos = ['fornecedor', 'categoria', 'descricao', 'valor', 'competencia', 'data_despesa', 'data_pagamento', 'forma_pagamento', 'situacao', 'numero_documento', 'observacao'];

      for (const campo of camposPermitidos) {
        if (req.body[campo] !== undefined) {
          if (camposDatas.has(campo)) {
            campos.push(`${campo} = :${campo}::date`);
            replacements[campo] = this._normalizarTextoOuNull(req.body[campo]);
          } else if (campo === 'valor') {
            campos.push(`${campo} = :${campo}`);
            replacements[campo] = this._parseDecimalOuNull(req.body[campo]);
          } else if (campo === 'descricao') {
            campos.push(`${campo} = :${campo}`);
            replacements[campo] = this._normalizarTextoOuNull(req.body[campo]) ?? '';
          } else {
            campos.push(`${campo} = :${campo}`);
            replacements[campo] = this._normalizarTextoOuNull(req.body[campo]);
          }
        }
      }

      const [rows] = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_despesas
            SET ${campos.join(', ')}
          WHERE id = :id AND id_condominio = :id_condominio
          RETURNING *`,
        { replacements }
      );

      if (!rows[0]) return res.status(404).json({ message: 'Despesa não encontrada.' });
      return res.status(200).json(rows[0]);
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao atualizar despesa.', detail: error.message });
    }
  }

  async excluirDespesa(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const id = this._toInt(req.params.id, null);

      const [rows] = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_despesas
            SET situacao = 'cancelado', updated_at = now()
          WHERE id = :id AND id_condominio = :id_condominio
          RETURNING id`,
        { replacements: { id, id_condominio: idCondominio } }
      );

      if (!rows[0]) return res.status(404).json({ message: 'Despesa não encontrada.' });
      return res.status(200).json({ message: 'Despesa cancelada.' });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao excluir despesa.', detail: error.message });
    }
  }

  async listarDocumentosDespesa(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const idDespesa = this._toInt(req.params.id, null);

      const despesas = await postgres.query(
        `SELECT id FROM "condominio-bh".tb_fin_despesas WHERE id = :id AND id_condominio = :id_condominio`,
        { replacements: { id: idDespesa, id_condominio: idCondominio }, type: QueryTypes.SELECT }
      );
      if (!despesas[0]) return res.status(404).json({ message: 'Despesa não encontrada.' });

      const data = await postgres.query(
        `SELECT id, tipo, nome_arquivo, caminho_arquivo, data_envio
           FROM "condominio-bh".tb_fin_despesas_documentos
          WHERE id_despesa = :id_despesa
          ORDER BY data_envio DESC`,
        { replacements: { id_despesa: idDespesa }, type: QueryTypes.SELECT }
      );

      return res.status(200).json({ data });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar documentos da despesa.', detail: error.message });
    }
  }

  async uploadDocumentoDespesa(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      if (!req.file) return res.status(400).json({ message: 'Arquivo não enviado.' });

      const idDespesa = this._toInt(req.params.id, null);
      const tipo = req.body.tipo;

      const despesas = await postgres.query(
        `SELECT id FROM "condominio-bh".tb_fin_despesas WHERE id = :id AND id_condominio = :id_condominio`,
        { replacements: { id: idDespesa, id_condominio: idCondominio }, type: QueryTypes.SELECT }
      );
      if (!despesas[0]) return res.status(404).json({ message: 'Despesa não encontrada.' });

      const arquivo = req.file;
      const ext = (arquivo.extensaoSegura || 'bin');
      const ambiente = process.env.NODE_ENV === 'production' ? 'prod' : 'dev';
      const nomeArquivo = `${Date.now()}_${Math.random().toString(36).substr(2, 8)}.${ext}`;
      const blobPath = `${ambiente}/condominios/${idCondominio}/financeiro/despesas/${idDespesa}/${nomeArquivo}`;

      const uploadResult = await put(blobPath, arquivo.buffer, { access: 'private', contentType: arquivo.mimetype });
      const caminhoArquivo = uploadResult?.url || blobPath;

      const [docRows] = await postgres.query(
        `INSERT INTO "condominio-bh".tb_fin_despesas_documentos
            (id_despesa, tipo, nome_arquivo, caminho_arquivo, data_envio)
           VALUES (:id_despesa, :tipo, :nome_arquivo, :caminho_arquivo, now())
           RETURNING *`,
        {
          replacements: {
            id_despesa: idDespesa,
            tipo,
            nome_arquivo: arquivo.originalname,
            caminho_arquivo: caminhoArquivo,
          },
        }
      );

      return res.status(201).json(docRows[0]);
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao fazer upload do documento.', detail: error.message });
    }
  }

  async uploadBoletoCobranca(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });
      if (!req.file) return res.status(400).json({ message: 'Arquivo não enviado.' });

      const arquivo = req.file;
      const ext = (arquivo.extensaoSegura || 'bin');
      const anomes = this._periodoAtual().replace('-', '');
      const nomeArquivo = `${Date.now()}_${Math.random().toString(36).substr(2, 8)}.${ext}`;
      const blobPath = `cobranca/boletos/condominio-${idCondominio}/${anomes}/${nomeArquivo}`;

      const uploadResult = await put(blobPath, arquivo.buffer, { access: 'private', contentType: arquivo.mimetype });
      const url = uploadResult?.url || blobPath;

      return res.status(201).json({ url, blob_path: blobPath, nome_arquivo: arquivo.originalname });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao enviar boleto.', detail: error.message });
    }
  }

  // GET /financeiro/boletos/download?url=...&exp=...&sig=...
  // Sem `auth` porque é aberto pelo morador a partir do e-mail. A URL precisa
  // ser (1) do Blob configurado (host comparado após parse) e de
  // /cobranca/boletos/, e (2) vir com assinatura HMAC válida gerada pelo
  // backend no envio do e-mail — ou o chamador ser gestor autenticado do
  // condomínio dono do arquivo. Links antigos sem assinatura são recusados.
  async downloadBoletoCobranca(req, res) {
    try {
      const urlTexto = String(req.query.url || '');
      const blob = parseUrlBlob(urlTexto);
      const match = blob ? blob.pathname.match(/^\/cobranca\/boletos\/condominio-(\d+)\/[^/]+\/[^/]+$/) : null;
      if (!blob || !match) {
        return res.status(400).json({ message: 'Parâmetro url inválido.' });
      }
      const idCondominioArquivo = this._toInt(match[1], null);

      let autorizado = verificarLinkDownload(urlTexto, req.query.exp, req.query.sig);
      if (!autorizado) {
        const token = extractTokenFromRequest(req);
        if (token) {
          try {
            const sessao = await verificarTokenDeSessao(token);
            const reqSessao = { IdPerfil: sessao.IdPerfil, idcliente: sessao.id, authTipo: 'sessao' };
            autorizado =
              permissoes.ehSuperAdmin(reqSessao) ||
              (permissoes.ehGestor(reqSessao) && this._toInt(sessao.id_condominio, null) === idCondominioArquivo);
          } catch (_) {
            autorizado = false;
          }
        }
      }
      if (!autorizado) {
        return res.status(403).json({ message: 'Link de download inválido ou expirado.' });
      }

      const blobResponse = await fetch(blob.url.toString(), {
        headers: { Authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}` },
        redirect: 'error',
      });

      if (!blobResponse.ok) {
        return res.status(blobResponse.status === 404 ? 404 : 502).json({ message: 'Falha ao obter o boleto.' });
      }

      const nomeArquivo = (blob.pathname.split('/').pop() || 'boleto.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
      const buffer = Buffer.from(await blobResponse.arrayBuffer());

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', `attachment; filename="${nomeArquivo}"`);
      return res.status(200).send(buffer);
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao baixar boleto.', detail: error.message });
    }
  }

  _extrairIdReceitaDoPath(pathname) {
    const match = String(pathname || '').match(/\/financeiro\/receitas\/(\d+)\//);
    return match ? this._toInt(match[1], null) : null;
  }

  async downloadDocumentoFinanceiro(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });

      const ehGestor = this._isGestor(req);
      const idUnidadeToken = this._toInt(req.id_unidade, null);
      if (!ehGestor && !idUnidadeToken) {
        return res.status(403).json({ message: 'Acesso negado.' });
      }

      const blob = parseUrlBlob(String(req.query.url || ''));
      // Caminho: <ambiente>/condominios/<id do token>/financeiro/<tipo>/...
      const match = blob
        ? blob.pathname.match(/^\/[^/]+\/condominios\/(\d+)\/financeiro\/(despesas|competencias|receitas)\/.+/)
        : null;
      if (!blob || !match) {
        return res.status(400).json({ message: 'Parâmetro url inválido.' });
      }
      if (this._toInt(match[1], null) !== idCondominio) {
        return res.status(403).json({ message: 'Sem permissão para baixar documento de outro condomínio.' });
      }
      const ehDocumentoReceita = match[2] === 'receitas';
      const url = blob.url.toString();

      // Documentos de despesa/competência continuam gestor-only; documentos de
      // receita liberam Morador da própria unidade.
      if (!ehGestor && !ehDocumentoReceita) {
        return res.status(403).json({ message: 'Acesso negado.' });
      }

      if (!ehGestor && ehDocumentoReceita) {
        const idReceitaNaUrl = this._extrairIdReceitaDoPath(blob.pathname);
        const receitas = await postgres.query(
          `SELECT id_unidade FROM "condominio-bh".tb_fin_receitas WHERE id = :id AND id_condominio = :id_condominio`,
          { replacements: { id: idReceitaNaUrl, id_condominio: idCondominio }, type: QueryTypes.SELECT }
        );
        if (!receitas[0] || this._toInt(receitas[0].id_unidade, null) !== idUnidadeToken) {
          return res.status(403).json({ message: 'Sem permissão para baixar documento de outra unidade.' });
        }
      }

      const blobResponse = await fetch(url, {
        headers: { Authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}` },
        redirect: 'error',
      });

      if (!blobResponse.ok) {
        return res.status(blobResponse.status === 404 ? 404 : 502).json({ message: 'Falha ao obter o documento.' });
      }

      const nomeArquivo = (blob.pathname.split('/').pop() || 'documento').replace(/[^a-zA-Z0-9._-]/g, '_');
      const buffer = Buffer.from(await blobResponse.arrayBuffer());

      const tipoArquivo = String(blobResponse.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const tiposInline = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (tiposInline.has(tipoArquivo)) {
        res.setHeader('Content-Type', tipoArquivo);
        res.setHeader('Content-Disposition', `inline; filename="${nomeArquivo}"`);
      } else {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${nomeArquivo}"`);
      }
      return res.status(200).send(buffer);
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao baixar documento.', detail: error.message });
    }
  }

  async excluirDocumentoDespesa(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const idDespesa = this._toInt(req.params.id, null);
      const idDoc = this._toInt(req.params.docId, null);

      const docs = await postgres.query(
        `SELECT doc.id, doc.caminho_arquivo
           FROM "condominio-bh".tb_fin_despesas_documentos doc
           JOIN "condominio-bh".tb_fin_despesas d ON d.id = doc.id_despesa
          WHERE doc.id = :id_doc AND doc.id_despesa = :id_despesa AND d.id_condominio = :id_condominio`,
        { replacements: { id_doc: idDoc, id_despesa: idDespesa, id_condominio: idCondominio }, type: QueryTypes.SELECT }
      );

      if (!docs[0]) return res.status(404).json({ message: 'Documento não encontrado.' });

      try {
        const { del } = require('@vercel/blob');
        await del(docs[0].caminho_arquivo);
      } catch (_) {
        // remoção do blob é melhor esforço
      }

      await postgres.query(
        `DELETE FROM "condominio-bh".tb_fin_despesas_documentos WHERE id = :id`,
        { replacements: { id: idDoc } }
      );

      return res.status(200).json({ message: 'Documento removido.' });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao remover documento.', detail: error.message });
    }
  }

  // ─── Dashboard ───────────────────────────────────────────────────────────────

  async getDashboard(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const periodo = this._periodoDaQuery(req) || this._periodoAtual();
      const rpl = { id_condominio: idCondominio, periodo };

      const [kpisReceitas, kpisDespesas, ultimasDespesas, topInadimplentes, grafico, distribuicaoDespesas] = await Promise.all([
        postgres.query(
          `SELECT
              COALESCE(SUM(CASE WHEN situacao != 'cancelado' THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS total_receitas,
              COALESCE(SUM(CASE WHEN situacao = 'pago' THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS total_recebido,
              COALESCE(SUM(CASE WHEN situacao = 'em_aberto' AND data_vencimento < CURRENT_DATE THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS total_inadimplente
             FROM "condominio-bh".tb_fin_receitas
            WHERE id_condominio = :id_condominio
              AND TO_CHAR(competencia, 'YYYY-MM') = :periodo`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT
              COALESCE(SUM(CASE WHEN situacao != 'cancelado' THEN valor ELSE 0 END), 0)::numeric AS total_despesas,
              COALESCE(SUM(CASE WHEN situacao = 'pago' THEN valor ELSE 0 END), 0)::numeric AS total_pago
             FROM "condominio-bh".tb_fin_despesas
            WHERE id_condominio = :id_condominio
              AND TO_CHAR(competencia, 'YYYY-MM') = :periodo`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT d.id, d.descricao, d.categoria, d.valor, d.situacao, d.data_despesa, d.fornecedor,
                  g.nome AS grupo_despesa_nome,
                  g.descricao AS grupo_despesa_descricao
             FROM "condominio-bh".tb_fin_despesas d
            LEFT JOIN "condominio-bh".tb_fin_grupo_despesa g ON g.codigo = d.categoria
            WHERE d.id_condominio = :id_condominio
              AND TO_CHAR(d.competencia, 'YYYY-MM') = :periodo
              AND d.situacao != 'cancelado'
            ORDER BY d.data_despesa DESC
            LIMIT 5`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT r.id, r.descricao, r.valor, r.valor_fundo_reserva,
                  (r.valor + COALESCE(r.valor_fundo_reserva, 0)) AS valor_total,
                  r.data_vencimento, r.id_unidade, r.id_usuario,
                  (CURRENT_DATE - r.data_vencimento) AS dias_atraso,
                  un.unidades_bloco AS unidade,
                  COALESCE(us.bloco, un.bloco::text) AS bloco
             FROM "condominio-bh".tb_fin_receitas r
             LEFT JOIN "condominio-bh".tb_condominios_unidades un ON un.id = r.id_unidade AND un.id_condominio = r.id_condominio
             LEFT JOIN "condominio-bh"."tb-usuarios" us
               ON us.id = r.id_usuario
            WHERE r.id_condominio = :id_condominio
              AND r.situacao = 'em_aberto'
              AND r.data_vencimento < CURRENT_DATE
            ORDER BY (CURRENT_DATE - r.data_vencimento) DESC
            LIMIT 5`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT
              TO_CHAR(meses.mes, 'YYYY-MM') AS mes,
              COALESCE(r.total_receitas, 0)::numeric AS total_receitas,
              COALESCE(r.total_recebido, 0)::numeric AS total_recebido,
              COALESCE(d.total_despesas, 0)::numeric AS total_despesas,
              COALESCE(d.total_pago, 0)::numeric AS total_pago
             FROM generate_series(
                    DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '5 months',
                    DATE_TRUNC('month', CURRENT_DATE),
                    INTERVAL '1 month'
                  ) AS meses(mes)
             LEFT JOIN (
                 SELECT DATE_TRUNC('month', competencia) AS mes,
                        SUM(CASE WHEN situacao != 'cancelado' THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END) AS total_receitas,
                        SUM(CASE WHEN situacao = 'pago' THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END) AS total_recebido
                   FROM "condominio-bh".tb_fin_receitas
                  WHERE id_condominio = :id_condominio
                  GROUP BY DATE_TRUNC('month', competencia)
             ) r ON r.mes = meses.mes
             LEFT JOIN (
                 SELECT DATE_TRUNC('month', competencia) AS mes,
                        SUM(CASE WHEN situacao != 'cancelado' THEN valor ELSE 0 END) AS total_despesas,
                        SUM(CASE WHEN situacao = 'pago' THEN valor ELSE 0 END) AS total_pago
                   FROM "condominio-bh".tb_fin_despesas
                  WHERE id_condominio = :id_condominio
                  GROUP BY DATE_TRUNC('month', competencia)
             ) d ON d.mes = meses.mes
            ORDER BY meses.mes`,
          { replacements: { id_condominio: idCondominio }, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT g.codigo AS categoria,
                  g.nome AS grupo_despesa_nome,
                  g.descricao AS grupo_despesa_descricao,
                  COALESCE(SUM(d.valor), 0)::numeric AS total
             FROM "condominio-bh".tb_fin_despesas d
            LEFT JOIN "condominio-bh".tb_fin_grupo_despesa g ON g.codigo = d.categoria
            WHERE d.id_condominio = :id_condominio
              AND TO_CHAR(d.competencia, 'YYYY-MM') = :periodo
              AND d.situacao != 'cancelado'
            GROUP BY g.codigo, g.nome, g.descricao
            ORDER BY total DESC`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
      ]);

      const kr = kpisReceitas[0] || {};
      const kd = kpisDespesas[0] || {};

      return res.status(200).json({
        periodo,
        kpis: {
          total_receitas: Number(kr.total_receitas || 0),
          total_recebido: Number(kr.total_recebido || 0),
          total_inadimplente: Number(kr.total_inadimplente || 0),
          total_despesas: Number(kd.total_despesas || 0),
          total_pago: Number(kd.total_pago || 0),
          saldo: Number(kr.total_recebido || 0) - Number(kd.total_pago || 0),
        },
        ultimas_despesas: ultimasDespesas,
        top_inadimplentes: topInadimplentes,
        grafico_6meses: grafico,
        distribuicao_despesas: distribuicaoDespesas.map((item) => ({
          ...item,
          total: Number(item.total || 0),
        })),
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao carregar dashboard.', detail: error.message });
    }
  }

  async getOrcamentoDashboard(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const periodo = this._periodoDaQuery(req) || this._periodoAtual();
      const rpl = { id_condominio: idCondominio, periodo };

      const [previstoReceitas, previstoDespesas, realizadoReceitas, realizadoDespesas] = await Promise.all([
        postgres.query(
          `SELECT COALESCE(AVG(total_mes), 0)::numeric AS media, COUNT(*)::int AS meses_base
             FROM (
               SELECT DATE_TRUNC('month', competencia) AS mes,
                      SUM(CASE WHEN situacao != 'cancelado' THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END) AS total_mes
                 FROM "condominio-bh".tb_fin_receitas
                WHERE id_condominio = :id_condominio
                  AND competencia >= TO_DATE(:periodo, 'YYYY-MM') - INTERVAL '12 months'
                  AND competencia < TO_DATE(:periodo, 'YYYY-MM')
                GROUP BY DATE_TRUNC('month', competencia)
             ) t`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT COALESCE(AVG(total_mes), 0)::numeric AS media, COUNT(*)::int AS meses_base
             FROM (
               SELECT DATE_TRUNC('month', competencia) AS mes,
                      SUM(CASE WHEN situacao != 'cancelado' THEN valor ELSE 0 END) AS total_mes
                 FROM "condominio-bh".tb_fin_despesas
                WHERE id_condominio = :id_condominio
                  AND competencia >= TO_DATE(:periodo, 'YYYY-MM') - INTERVAL '12 months'
                  AND competencia < TO_DATE(:periodo, 'YYYY-MM')
                GROUP BY DATE_TRUNC('month', competencia)
             ) t`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT COALESCE(SUM(CASE WHEN situacao != 'cancelado' THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS total
             FROM "condominio-bh".tb_fin_receitas
            WHERE id_condominio = :id_condominio
              AND TO_CHAR(competencia, 'YYYY-MM') = :periodo`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT COALESCE(SUM(CASE WHEN situacao != 'cancelado' THEN valor ELSE 0 END), 0)::numeric AS total
             FROM "condominio-bh".tb_fin_despesas
            WHERE id_condominio = :id_condominio
              AND TO_CHAR(competencia, 'YYYY-MM') = :periodo`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
      ]);

      const receitasPrevisto = Number(previstoReceitas[0]?.media || 0);
      const despesasPrevisto = Number(previstoDespesas[0]?.media || 0);
      const receitasRealizado = Number(realizadoReceitas[0]?.total || 0);
      const despesasRealizado = Number(realizadoDespesas[0]?.total || 0);
      const mesesBaseCalculo = Math.min(
        Number(previstoReceitas[0]?.meses_base || 0),
        Number(previstoDespesas[0]?.meses_base || 0)
      );

      return res.status(200).json({
        periodo,
        orcamento: {
          total_receitas_previsto: receitasPrevisto,
          total_despesas_previsto: despesasPrevisto,
          total_receitas_realizado: receitasRealizado,
          total_despesas_realizado: despesasRealizado,
          percentual_realizado_receitas: receitasPrevisto > 0 ? (receitasRealizado / receitasPrevisto) * 100 : 0,
          percentual_realizado_despesas: despesasPrevisto > 0 ? (despesasRealizado / despesasPrevisto) * 100 : 0,
          meses_base_calculo: mesesBaseCalculo,
        },
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao carregar orçamento.', detail: error.message });
    }
  }

  async getFundoReserva(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const [metaRows, arrecadadoRows] = await Promise.all([
        postgres.query(
          `SELECT valor_meta
             FROM "condominio-bh".tb_fin_meta_fundo_reserva
            WHERE id_condominio = :id_condominio`,
          { replacements: { id_condominio: idCondominio }, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT COALESCE(SUM(CASE WHEN situacao = 'pago' THEN valor_fundo_reserva ELSE 0 END), 0)::numeric AS arrecadado
             FROM "condominio-bh".tb_fin_receitas
            WHERE id_condominio = :id_condominio`,
          { replacements: { id_condominio: idCondominio }, type: QueryTypes.SELECT }
        ),
      ]);

      const valorMeta = metaRows[0]?.valor_meta !== undefined ? Number(metaRows[0].valor_meta) : null;
      const valorArrecadado = Number(arrecadadoRows[0]?.arrecadado || 0);

      return res.status(200).json({
        valor_meta: valorMeta,
        valor_arrecadado: valorArrecadado,
        percentual_atingido: valorMeta ? (valorArrecadado / valorMeta) * 100 : 0,
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao carregar fundo de reserva.', detail: error.message });
    }
  }

  async atualizarMetaFundoReserva(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!permissoes.temPerfil(req, permissoes.PERFIL.ADMIN, permissoes.PERFIL.SINDICO)) return res.status(403).json({ message: 'Apenas Admin ou Síndico podem atualizar a meta do fundo de reserva.' });

      const valorMeta = this._parseDecimalOuNull(req.body.valor_meta);
      if (valorMeta === null || valorMeta < 0) return res.status(422).json({ message: 'valor_meta é obrigatório e deve ser um número maior ou igual a zero.' });

      const idUsuario = this._toInt(req.idcliente, null);

      const [, updatedRows] = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_meta_fundo_reserva
            SET valor_meta = :valor_meta, atualizado_por = :atualizado_por, updated_at = NOW()
          WHERE id_condominio = :id_condominio`,
        { replacements: { id_condominio: idCondominio, valor_meta: valorMeta, atualizado_por: idUsuario }, type: QueryTypes.UPDATE }
      );

      if (updatedRows === 0) {
        await postgres.query(
          `INSERT INTO "condominio-bh".tb_fin_meta_fundo_reserva (id_condominio, valor_meta, atualizado_por, created_at, updated_at)
           VALUES (:id_condominio, :valor_meta, :atualizado_por, NOW(), NOW())`,
          { replacements: { id_condominio: idCondominio, valor_meta: valorMeta, atualizado_por: idUsuario }, type: QueryTypes.INSERT }
        );
      }

      return res.status(200).json({ message: 'Meta do fundo de reserva atualizada.', valor_meta: valorMeta });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao atualizar meta do fundo de reserva.', detail: error.message });
    }
  }

  async getScoreFinanceiro(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const periodo = this._periodoDaQuery(req) || this._periodoAtual();
      const rpl = { id_condominio: idCondominio, periodo };

      const [kpisReceitas, kpisDespesas, saldoRows, despesasVencidasRows, metaRows, arrecadadoRows, pagamentosRows] = await Promise.all([
        postgres.query(
          `SELECT
              COALESCE(SUM(CASE WHEN situacao != 'cancelado' THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS total_receitas,
              COALESCE(SUM(CASE WHEN situacao = 'pago' THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS total_recebido,
              COALESCE(SUM(CASE WHEN situacao = 'em_aberto' AND data_vencimento < CURRENT_DATE THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS total_inadimplente
             FROM "condominio-bh".tb_fin_receitas
            WHERE id_condominio = :id_condominio
              AND TO_CHAR(competencia, 'YYYY-MM') = :periodo`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT
              COALESCE(SUM(CASE WHEN situacao != 'cancelado' THEN valor ELSE 0 END), 0)::numeric AS total_despesas,
              COALESCE(SUM(CASE WHEN situacao = 'pago' THEN valor ELSE 0 END), 0)::numeric AS total_pago,
              COUNT(CASE WHEN situacao != 'cancelado' THEN 1 END)::int AS qtd_total,
              COUNT(CASE WHEN situacao = 'pago' AND data_pagamento <= data_despesa THEN 1 END)::int AS qtd_pagas_no_prazo
             FROM "condominio-bh".tb_fin_despesas
            WHERE id_condominio = :id_condominio
              AND TO_CHAR(competencia, 'YYYY-MM') = :periodo`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT
              COALESCE(SUM(CASE WHEN situacao = 'pago' THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS recebido_acumulado,
              (SELECT COALESCE(SUM(valor), 0) FROM "condominio-bh".tb_fin_despesas
                WHERE id_condominio = :id_condominio AND situacao = 'pago'
                  AND COALESCE(data_pagamento, data_despesa) < (TO_DATE(:periodo, 'YYYY-MM') + INTERVAL '1 month'))::numeric AS pago_acumulado
             FROM "condominio-bh".tb_fin_receitas
            WHERE id_condominio = :id_condominio
              AND COALESCE(data_pagamento, competencia) < (TO_DATE(:periodo, 'YYYY-MM') + INTERVAL '1 month')`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT COALESCE(SUM(valor), 0)::numeric AS total
             FROM "condominio-bh".tb_fin_despesas
            WHERE id_condominio = :id_condominio
              AND situacao = 'a_pagar'
              AND data_despesa < CURRENT_DATE`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT valor_meta
             FROM "condominio-bh".tb_fin_meta_fundo_reserva
            WHERE id_condominio = :id_condominio`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT COALESCE(SUM(CASE WHEN situacao = 'pago' THEN valor_fundo_reserva ELSE 0 END), 0)::numeric AS arrecadado
             FROM "condominio-bh".tb_fin_receitas
            WHERE id_condominio = :id_condominio`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT COUNT(*)::int AS qtd_total,
                  COUNT(CASE WHEN situacao = 'pago' AND data_pagamento <= data_despesa THEN 1 END)::int AS qtd_pagas_no_prazo
             FROM "condominio-bh".tb_fin_despesas
            WHERE id_condominio = :id_condominio
              AND situacao != 'cancelado'
              AND TO_CHAR(competencia, 'YYYY-MM') = :periodo`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
      ]);

      const kr = kpisReceitas[0] || {};
      const kd = kpisDespesas[0] || {};
      const totalReceitas = Number(kr.total_receitas || 0);
      const totalRecebido = Number(kr.total_recebido || 0);
      const totalInadimplente = Number(kr.total_inadimplente || 0);
      const totalDespesas = Number(kd.total_despesas || 0);
      const totalPago = Number(kd.total_pago || 0);

      const saldoCaixa = Number(saldoRows[0]?.recebido_acumulado || 0) - Number(saldoRows[0]?.pago_acumulado || 0);
      const despesasVencidas = Number(despesasVencidasRows[0]?.total || 0);
      const valorMeta = metaRows[0]?.valor_meta !== undefined && metaRows[0]?.valor_meta !== null ? Number(metaRows[0].valor_meta) : null;
      const valorArrecadado = Number(arrecadadoRows[0]?.arrecadado || 0);
      const percentualMeta = valorMeta ? (valorArrecadado / valorMeta) * 100 : 0;
      const qtdTotalPagamentos = Number(pagamentosRows[0]?.qtd_total || 0);
      const qtdPagasNoPrazo = Number(pagamentosRows[0]?.qtd_pagas_no_prazo || 0);

      const mesesCobertura = totalDespesas > 0 ? saldoCaixa / totalDespesas : 5;
      const liquidez = Math.max(0, Math.min(10, mesesCobertura * 2));
      const endividamento = 10 - Math.max(0, Math.min(10, totalReceitas > 0 ? (despesasVencidas / totalReceitas) * 10 : 0));
      const inadimplencia = 10 - Math.max(0, Math.min(10, totalReceitas > 0 ? (totalInadimplente / totalReceitas) * 10 : 0));
      const fundoReserva = Math.max(0, Math.min(10, percentualMeta / 10));
      const receitaDespesa = totalPago > 0 ? Math.max(0, Math.min(10, (totalRecebido / totalPago) * 5)) : 10;
      const pagamentosEmDia = qtdTotalPagamentos > 0 ? (qtdPagasNoPrazo / qtdTotalPagamentos) * 10 : 10;

      const subIndicadores = {
        liquidez,
        endividamento,
        inadimplencia,
        fundo_reserva: fundoReserva,
        receita_despesa: receitaDespesa,
        pagamentos_em_dia: pagamentosEmDia,
      };
      const valores = Object.values(subIndicadores);
      const notaGeral = valores.reduce((acc, v) => acc + v, 0) / valores.length;

      return res.status(200).json({
        periodo,
        nota_geral: notaGeral,
        sub_indicadores: subIndicadores,
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao calcular score financeiro.', detail: error.message });
    }
  }

  async getInadimplenciaSerie(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const meses = Math.min(Math.max(this._toInt(req.query.meses, 12), 1), 24);

      const serie = await postgres.query(
        `SELECT
            TO_CHAR(meses.mes, 'YYYY-MM') AS mes,
            COALESCE(SUM(r.valor + COALESCE(r.valor_fundo_reserva, 0)), 0)::numeric AS total_inadimplente,
            COUNT(DISTINCT r.id_unidade)::int AS qtd_unidades
           FROM generate_series(
                  DATE_TRUNC('month', CURRENT_DATE) - (:meses || ' months')::interval,
                  DATE_TRUNC('month', CURRENT_DATE),
                  INTERVAL '1 month'
                ) AS meses(mes)
           LEFT JOIN "condominio-bh".tb_fin_receitas r
             ON r.id_condominio = :id_condominio
            AND r.situacao = 'em_aberto'
            AND r.data_vencimento < (meses.mes + INTERVAL '1 month')
            AND r.data_vencimento < CURRENT_DATE
          GROUP BY meses.mes
          ORDER BY meses.mes`,
        { replacements: { id_condominio: idCondominio, meses }, type: QueryTypes.SELECT }
      );

      return res.status(200).json({
        serie: serie.map((item) => ({
          mes: item.mes,
          total_inadimplente: Number(item.total_inadimplente || 0),
          qtd_unidades: Number(item.qtd_unidades || 0),
        })),
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao carregar série histórica de inadimplência.', detail: error.message });
    }
  }

  async getConsumoUtilidades(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const periodo = this._periodoDaQuery(req) || this._periodoAtual();
      const meses = Math.min(Math.max(this._toInt(req.query.meses, 6), 1), 24);
      const rpl = { id_condominio: idCondominio, periodo, meses };

      const [totais, serieHistorica] = await Promise.all([
        postgres.query(
          `SELECT g.codigo AS categoria, g.nome AS grupo_despesa_nome,
                  COALESCE(SUM(d.valor), 0)::numeric AS total
             FROM "condominio-bh".tb_fin_despesas d
             LEFT JOIN "condominio-bh".tb_fin_grupo_despesa g ON g.codigo = d.categoria
            WHERE d.id_condominio = :id_condominio
              AND d.categoria IN ('UT001', 'UT002')
              AND TO_CHAR(d.competencia, 'YYYY-MM') = :periodo
              AND d.situacao != 'cancelado'
            GROUP BY g.codigo, g.nome
            ORDER BY g.codigo`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT TO_CHAR(meses.mes, 'YYYY-MM') AS mes, cat.categoria,
                  COALESCE(d.total, 0)::numeric AS total
             FROM generate_series(
                    DATE_TRUNC('month', CURRENT_DATE) - (:meses || ' months')::interval,
                    DATE_TRUNC('month', CURRENT_DATE),
                    INTERVAL '1 month'
                  ) AS meses(mes)
             CROSS JOIN (VALUES ('UT001'), ('UT002')) AS cat(categoria)
             LEFT JOIN (
               SELECT DATE_TRUNC('month', competencia) AS mes, categoria,
                      SUM(valor) AS total
                 FROM "condominio-bh".tb_fin_despesas
                WHERE id_condominio = :id_condominio
                  AND categoria IN ('UT001', 'UT002')
                  AND situacao != 'cancelado'
                GROUP BY DATE_TRUNC('month', competencia), categoria
             ) d ON d.mes = meses.mes AND d.categoria = cat.categoria
            ORDER BY meses.mes, cat.categoria`,
          { replacements: rpl, type: QueryTypes.SELECT }
        ),
      ]);

      return res.status(200).json({
        periodo,
        tem_dados_periodo: totais.length > 0,
        totais: totais.map((item) => ({ ...item, total: Number(item.total || 0) })),
        serie_historica: serieHistorica.map((item) => ({ ...item, total: Number(item.total || 0) })),
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao carregar consumo de utilidades.', detail: error.message });
    }
  }

  async listarLancamentosRecentes(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const limit = Math.min(Math.max(this._toInt(req.query.limit, 10), 1), 50);

      const data = await postgres.query(
        `SELECT * FROM (
             SELECT 'receita' AS tipo, r.id, r.descricao, r.categoria, r.valor, r.valor_fundo_reserva,
                    (r.valor + COALESCE(r.valor_fundo_reserva, 0)) AS valor_total, r.situacao,
                    COALESCE(r.data_pagamento, r.data_vencimento) AS data_evento,
                    us.nome AS usuario_nome, COALESCE(us.bloco, tcu.bloco::text) AS bloco, us.apartamento
               FROM "condominio-bh".tb_fin_receitas r
               LEFT JOIN "condominio-bh".tb_condominios_unidades tcu
                 ON tcu.id = r.id_unidade AND tcu.id_condominio = r.id_condominio
               LEFT JOIN "condominio-bh"."tb-usuarios" us
                 ON us.id = r.id_usuario
              WHERE r.id_condominio = :id_condominio AND r.situacao != 'cancelado'
              UNION ALL
             SELECT 'despesa' AS tipo, d.id, d.descricao, d.categoria, d.valor, NULL::numeric AS valor_fundo_reserva,
                    d.valor AS valor_total, d.situacao,
                    COALESCE(d.data_pagamento, d.data_despesa) AS data_evento,
                    d.fornecedor AS usuario_nome, NULL::varchar AS bloco, NULL::varchar AS apartamento
               FROM "condominio-bh".tb_fin_despesas d
              WHERE d.id_condominio = :id_condominio AND d.situacao != 'cancelado'
           ) lancamentos
          ORDER BY data_evento DESC, id DESC
          LIMIT :limit`,
        { replacements: { id_condominio: idCondominio, limit }, type: QueryTypes.SELECT }
      );

      return res.status(200).json({ data });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar lançamentos recentes.', detail: error.message });
    }
  }

  // ─── Inadimplência ──────────────────────────────────────────────────────────

  async listarInadimplencia(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      if (String(req.query.resumo) === '1') {
        const rows = await postgres.query(
          `SELECT
              COALESCE(SUM(r.valor + COALESCE(r.valor_fundo_reserva, 0)), 0)::numeric AS total_valor,
              COUNT(DISTINCT r.id_unidade)::int AS total_unidades,
              COUNT(*)::int AS total_pendencias
             FROM "condominio-bh".tb_fin_receitas r
            WHERE r.id_condominio = :id_condominio
              AND r.situacao = 'em_aberto'
              AND r.data_vencimento < CURRENT_DATE`,
          { replacements: { id_condominio: idCondominio }, type: QueryTypes.SELECT }
        );
        const resumo = rows[0] || {};
        return res.status(200).json({
          total_valor: Number(resumo.total_valor || 0),
          total_unidades: Number(resumo.total_unidades || 0),
          total_pendencias: Number(resumo.total_pendencias || 0),
        });
      }

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 200);
      const offset = (page - 1) * pageSize;
      const replacements = { id_condominio: idCondominio, limit: pageSize, offset };

      const [totalRows, data] = await Promise.all([
        postgres.query(
          `SELECT COUNT(*)::int AS total
             FROM "condominio-bh".tb_fin_receitas r
             LEFT JOIN "condominio-bh".tb_condominios_unidades un ON un.id = r.id_unidade AND un.id_condominio = r.id_condominio
             LEFT JOIN "condominio-bh"."tb-usuarios" us
               ON us.id = r.id_usuario
            WHERE r.id_condominio = :id_condominio
              AND r.situacao = 'em_aberto'
              AND r.data_vencimento < CURRENT_DATE`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT r.id, r.descricao, r.categoria, r.valor, r.valor_fundo_reserva,
                  (r.valor + COALESCE(r.valor_fundo_reserva, 0)) AS valor_total,
                  r.data_vencimento, r.competencia,
                  r.id_unidade, r.id_usuario, r.grupo_receita AS tipo_pendencia,
                  (CURRENT_DATE - r.data_vencimento) AS dias_atraso,
                  i.juros, i.multa, i.valor_atualizado,
                  un.unidades_bloco,
                  us.nome,
                  COALESCE(us.bloco, un.bloco::text) AS bloco,
                  us.email
             FROM "condominio-bh".tb_fin_receitas r
             LEFT JOIN "condominio-bh".tb_fin_inadimplencia i ON i.id_receita = r.id
             LEFT JOIN "condominio-bh".tb_condominios_unidades un ON un.id = r.id_unidade AND un.id_condominio = r.id_condominio
             LEFT JOIN "condominio-bh"."tb-usuarios" us
               ON us.id = r.id_usuario
            WHERE r.id_condominio = :id_condominio
              AND r.situacao = 'em_aberto'
              AND r.data_vencimento < CURRENT_DATE
            ORDER BY (CURRENT_DATE - r.data_vencimento) DESC
            LIMIT :limit OFFSET :offset`,
          { replacements, type: QueryTypes.SELECT }
        ),
      ]);

      const total = totalRows[0]?.total || 0;
      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
        data,
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar inadimplência.', detail: error.message });
    }
  }

  async cobrarInadimplente(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const idReceita = this._toInt(req.params.id, null);
      const idSolicitante = this._toInt(req.idcliente, null);

      const outrasPendenciasIds = Array.isArray(req.body.outras_pendencias_ids)
        ? [...new Set(
            req.body.outras_pendencias_ids
              .map((valor) => this._toInt(valor, null))
              .filter((valor) => valor && valor !== idReceita)
          )]
        : [];
      const anexosUrls = Array.isArray(req.body.anexos_urls)
        ? req.body.anexos_urls.map((valor) => String(valor).trim()).filter(Boolean)
        : [];
      // Só assina boletos do próprio condomínio (o link assinado dispensa
      // login e era aceito para qualquer condomínio).
      const regexBoletoDoCondominio = new RegExp(`^/cobranca/boletos/condominio-${idCondominio}/[^/]+/[^/]+$`);
      const anexoInvalido = anexosUrls.find((url) => {
        const blob = parseUrlBlob(url);
        return !blob || !regexBoletoDoCondominio.test(blob.pathname);
      });
      if (anexoInvalido) {
        return res.status(422).json({ message: 'anexos_urls deve conter apenas boletos deste condomínio.', error_code: 'anexo_invalido' });
      }
      const observacao = this._normalizarTextoOuNull(req.body.observacao);

      const idsConsulta = [idReceita, ...outrasPendenciasIds];

      const receitasEncontradas = await postgres.query(
        `SELECT r.id, r.id_unidade, r.descricao, r.valor, r.valor_fundo_reserva, r.data_vencimento, r.id_usuario,
                u.nome AS usuario_nome, u.email AS usuario_email,
                c.nome AS condominio_nome,
                (CURRENT_DATE - r.data_vencimento) AS dias_atraso
           FROM "condominio-bh".tb_fin_receitas r
           LEFT JOIN "condominio-bh".tb_condominios_unidades tcu
             ON tcu.id = r.id_unidade AND tcu.id_condominio = r.id_condominio
           LEFT JOIN "condominio-bh"."tb-usuarios" u
             ON u.id = r.id_usuario
           LEFT JOIN "condominio-bh"."tb-condominios" c ON c.id::text = r.id_condominio::text
          WHERE r.id IN (:ids) AND r.id_condominio = :id_condominio AND r.situacao = 'em_aberto'`,
        { replacements: { ids: idsConsulta, id_condominio: idCondominio }, type: QueryTypes.SELECT }
      );

      const porId = new Map(receitasEncontradas.map((r) => [this._toInt(r.id, null), r]));
      const receitaPrincipal = porId.get(idReceita);
      if (!receitaPrincipal) return res.status(404).json({ message: 'Receita inadimplente não encontrada.' });

      // Mesmo filtro (situacao IN emitida/paga) já usado em listarReceitas e
      // consultarBoletoBancario — pega a cobrança bancária vigente da
      // receita principal, se houver, para incluir no e-mail de cobrança.
      const [cobrancaBancaria] = await postgres.query(
        `SELECT linha_digitavel, codigo_barras, pix_copia_cola
           FROM "condominio-bh".tb_fin_cobranca_bancaria
          WHERE id_receita = :idReceita AND id_condominio = :idCondominio
            AND situacao IN ('emitida', 'paga')
          ORDER BY id DESC LIMIT 1`,
        { replacements: { idReceita, idCondominio }, type: QueryTypes.SELECT }
      );

      if (outrasPendenciasIds.length > 0) {
        const naoEncontrados = outrasPendenciasIds.filter((id) => !porId.has(id));
        if (naoEncontrados.length > 0) {
          return res.status(422).json({
            message: `Pendência(s) não encontrada(s) ou não está(ão) em aberto: ${naoEncontrados.join(', ')}`,
          });
        }

        const idUnidadePrincipal = this._toInt(receitaPrincipal.id_unidade, null);
        if (!idUnidadePrincipal) {
          return res.status(422).json({ message: 'A pendência principal não tem unidade vinculada — não é possível consolidar.' });
        }

        const divergentes = outrasPendenciasIds.filter(
          (id) => this._toInt(porId.get(id).id_unidade, null) !== idUnidadePrincipal
        );
        if (divergentes.length > 0) {
          return res.status(422).json({
            message: `Pendência(s) de outra unidade, consolidação não permitida: ${divergentes.join(', ')}`,
          });
        }
      }

      const pendencias = idsConsulta.map((id) => porId.get(id));
      const consolidado = outrasPendenciasIds.length > 0;

      const idUnidadeReceita = this._toInt(receitaPrincipal.id_unidade, null);
      const moradoresUnidade = idUnidadeReceita
        ? await postgres.query(
            `SELECT tu.id, tu.nome, tu.email
               FROM "condominio-bh"."tb-usuarios" tu
              WHERE tu.id_unidade_predio = :id_unidade
                AND tu.id_condominio = :id_condominio
                AND tu.status IN ('ativo', 'Ativo')
              ORDER BY tu.created_at ASC`,
            { replacements: { id_unidade: idUnidadeReceita, id_condominio: idCondominio }, type: QueryTypes.SELECT }
          )
        : [];

      const destinatarios = moradoresUnidade.length > 0
        ? moradoresUnidade.map((m) => ({ id_usuario: this._toInt(m.id, null), nome: m.nome, email: m.email }))
        : (receitaPrincipal.id_usuario
            ? [{ id_usuario: this._toInt(receitaPrincipal.id_usuario, null), nome: receitaPrincipal.usuario_nome, email: receitaPrincipal.usuario_email }]
            : []);

      res.status(200).json({
        message: 'Cobrança disparada.',
        ...(consolidado ? { pendencias_incluidas: idsConsulta } : {}),
      });

      const idsUsuariosPush = [...new Set(destinatarios.map((d) => d.id_usuario).filter(Boolean))];

      setImmediate(async () => {
        for (const pendencia of pendencias) {
          if (idsUsuariosPush.length === 0) continue;

          const mensagemIndividual = `Você possui débito pendente: ${pendencia.descricao} — vencido em ${pendencia.data_vencimento}.`;
          try {
            await pushNotificationService.enviarParaUsuarios(idsUsuariosPush, {
              title: 'Aviso de Inadimplência',
              body: mensagemIndividual,
              data: { tipo: 'financeiro', id_receita: pendencia.id },
            });
            for (const idUsuarioDestino of idsUsuariosPush) {
              await postgres.query(
                `INSERT INTO "condominio-bh".tb_fin_cobranca_log
                    (id_condominio, id_receita, id_usuario, id_usuario_solicitante, canal, mensagem, observacao, enviou_anexo)
                   VALUES (:id_condominio, :id_receita, :id_usuario, :id_usuario_solicitante, 'push', :mensagem, :observacao, false)`,
                {
                  replacements: {
                    id_condominio: idCondominio,
                    id_receita: pendencia.id,
                    id_usuario: idUsuarioDestino,
                    id_usuario_solicitante: idSolicitante,
                    mensagem: mensagemIndividual,
                    observacao,
                  },
                }
              );
            }
          } catch (pushErr) {
            console.error(`[cobrarInadimplente] Erro no push (receita ${pendencia.id}):`, pushErr?.message);
          }
        }
      });

      const emails = [...new Set(destinatarios.map((d) => d.email).filter(Boolean))];
      if (emails.length > 0) {
        waitUntil((async () => {
          try {
            const valorTotal = pendencias.reduce((soma, p) => soma + Number(p.valor || 0) + Number(p.valor_fundo_reserva || 0), 0);
            const diasAtrasoMax = Math.max(...pendencias.map((p) => Number(p.dias_atraso || 0)));

            const mensagemCobranca = consolidado
              ? `Você possui ${pendencias.length} débitos pendentes na sua unidade, totalizando R$ ${valorTotal.toFixed(2)}.`
              : `Você possui débito pendente: ${receitaPrincipal.descricao} — vencido em ${receitaPrincipal.data_vencimento}.`;

            const boletosParaEmail = anexosUrls.map(
              (url) => {
                const { exp, sig } = assinarLinkDownload(url);
                return `${this._publicApiBaseUrl()}/api/condominio/financeiro/boletos/download?url=${encodeURIComponent(url)}&exp=${exp}&sig=${sig}`;
              }
            );

            // `details` carrega só os pares chave→valor de exibição já
            // existentes (nunca observação/anexos, que agora são campos
            // dedicados no payload — ver docs/public-email-dispatch.md).
            const details = {
              'Condomínio': receitaPrincipal.condominio_nome || '',
              'Morador': receitaPrincipal.usuario_nome || '',
              'Descrição': consolidado ? `${pendencias.length} pendências consolidadas` : (receitaPrincipal.descricao || ''),
              'Valor': `R$ ${valorTotal.toFixed(2)}`,
              'Dias de atraso': String(diasAtrasoMax),
              'Vencimento': receitaPrincipal.data_vencimento,
            };
            if (consolidado) {
              details['Pendências consolidadas'] = pendencias
                .map((p) => `${p.descricao} — R$ ${(Number(p.valor || 0) + Number(p.valor_fundo_reserva || 0)).toFixed(2)} — venceu ${p.data_vencimento}`)
                .join('\n');
            }

            await despacharEmail({
              _ref: `cobranca_${idCondominio}_${idsConsulta.join('-')}`,
              template: 'cobranca_inadimplente',
              emails,
              cobranca: {
                nome: receitaPrincipal.usuario_nome || '',
                descricao: consolidado ? `${pendencias.length} pendências consolidadas` : (receitaPrincipal.descricao || ''),
                valor: valorTotal,
                data_vencimento: receitaPrincipal.data_vencimento,
                dias_atraso: diasAtrasoMax,
                condominio_nome: receitaPrincipal.condominio_nome || '',
                ...(cobrancaBancaria ? {
                  boleto_bancario: {
                    linha_digitavel: cobrancaBancaria.linha_digitavel || null,
                    codigo_barras: cobrancaBancaria.codigo_barras || null,
                    pix_copia_cola: cobrancaBancaria.pix_copia_cola || null,
                  },
                } : {}),
              },
              ...(observacao ? { observacao } : {}),
              ...(boletosParaEmail.length > 0 ? { anexos_urls: boletosParaEmail } : {}),
              details,
              ...(boletosParaEmail.length > 0 ? { link: boletosParaEmail[0] } : {}),
            });

            const idsUsuariosEmail = [...new Set(destinatarios.map((d) => d.id_usuario).filter(Boolean))];
            for (const pendencia of pendencias) {
              for (const idUsuarioDestino of idsUsuariosEmail) {
                await postgres.query(
                  `INSERT INTO "condominio-bh".tb_fin_cobranca_log
                      (id_condominio, id_receita, id_usuario, id_usuario_solicitante, canal, mensagem, observacao, enviou_anexo, path_anexo)
                     VALUES (:id_condominio, :id_receita, :id_usuario, :id_usuario_solicitante, 'email', :mensagem, :observacao, :enviou_anexo, :path_anexo)`,
                  {
                    replacements: {
                      id_condominio: idCondominio,
                      id_receita: pendencia.id,
                      id_usuario: idUsuarioDestino,
                      id_usuario_solicitante: idSolicitante,
                      mensagem: mensagemCobranca,
                      observacao,
                      enviou_anexo: anexosUrls.length > 0,
                      path_anexo: anexosUrls.length > 0 ? anexosUrls.join('\n') : null,
                    },
                  }
                );
              }
            }
          } catch (emailErr) {
            console.error('[cobrarInadimplente] Erro no e-mail:', emailErr?.message);
          }
        })());
      }
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao processar cobrança.', detail: error.message });
    }
  }

  // ─── Cobrança (log) ──────────────────────────────────────────────────────────

  async listarCobrancaLog(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 200);
      const offset = (page - 1) * pageSize;

      const whereParts = ['cl.id_condominio = :id_condominio'];
      const replacements = { id_condominio: idCondominio, limit: pageSize, offset };

      const idReceitaFiltro = this._toInt(req.query.id_receita, null);
      if (idReceitaFiltro) {
        whereParts.push('cl.id_receita = :id_receita');
        replacements.id_receita = idReceitaFiltro;
      }

      const idUsuarioFiltro = this._toInt(req.query.id_usuario, null);
      if (idUsuarioFiltro) {
        whereParts.push('cl.id_usuario = :id_usuario');
        replacements.id_usuario = idUsuarioFiltro;
      }

      if (req.query.canal) {
        whereParts.push('cl.canal = :canal');
        replacements.canal = req.query.canal;
      }

      if (req.query.data_inicio) {
        whereParts.push('cl.created_at >= :data_inicio');
        replacements.data_inicio = req.query.data_inicio;
      }
      if (req.query.data_fim) {
        whereParts.push('cl.created_at <= :data_fim');
        replacements.data_fim = req.query.data_fim;
      }

      const whereClause = whereParts.join(' AND ');

      const [totalRows, data] = await Promise.all([
        postgres.query(
          `SELECT COUNT(*)::int AS total FROM "condominio-bh".tb_fin_cobranca_log cl WHERE ${whereClause}`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT cl.id, cl.id_receita, cl.canal, cl.mensagem, cl.created_at,
                  cl.observacao, cl.enviou_anexo, cl.path_anexo,
                  cl.id_usuario, u.nome AS usuario_nome,
                  cl.id_usuario_solicitante, us.nome AS solicitante_nome,
                  r.descricao AS receita_descricao, r.valor AS receita_valor, r.valor_fundo_reserva AS receita_valor_fundo_reserva,
                  (r.valor + COALESCE(r.valor_fundo_reserva, 0)) AS receita_valor_total
             FROM "condominio-bh".tb_fin_cobranca_log cl
             LEFT JOIN "condominio-bh"."tb-usuarios" u ON u.id = cl.id_usuario
             LEFT JOIN "condominio-bh"."tb-usuarios" us ON us.id = cl.id_usuario_solicitante
             LEFT JOIN "condominio-bh".tb_fin_receitas r ON r.id = cl.id_receita
            WHERE ${whereClause}
            ORDER BY cl.created_at DESC
            LIMIT :limit OFFSET :offset`,
          { replacements, type: QueryTypes.SELECT }
        ),
      ]);

      const total = totalRows[0]?.total || 0;
      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
        data,
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar cobranças.', detail: error.message });
    }
  }

  // ─── Balancete ───────────────────────────────────────────────────────────────

  async getBalancete(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });

      const periodo = this._periodoDaQuery(req) || this._periodoAtual();
      const somenteResumo = ['1', 'true'].includes(String(req.query.resumo || '').toLowerCase());

      // Não-gestão (Morador, Portaria, Colaborador) só vê o balancete completo
      // de mês publicado. Com resumo=1 (Home "Saúde Financeira"), mês não
      // publicado devolve só saldos + totais do ano — sem listas de
      // receitas/despesas, que continuam restritas à Prestação de Contas.
      if (!this._isGestor(req)) {
        const publicado = await postgres.query(
          `SELECT 1
             FROM "condominio-bh".tb_fin_balancetes
            WHERE id_condominio = :id_condominio
              AND TO_CHAR(competencia, 'YYYY-MM') = :periodo
              AND publicado = true`,
          { replacements: { id_condominio: idCondominio, periodo }, type: QueryTypes.SELECT }
        );
        if (!publicado[0]) {
          if (!somenteResumo) {
            return res.status(404).json({ message: 'Balancete não publicado para este período.', publicado: false });
          }
          const completo = await this._montarBalanceteCompleto(idCondominio, periodo);
          return res.status(200).json({
            periodo: completo.periodo,
            saldo_caixa: completo.saldo_caixa,
            saldo_final: completo.saldo_final,
            saldo_caixa_mes_anterior: completo.saldo_caixa_mes_anterior,
            totais_ano: completo.totais_ano,
            publicado: false,
          });
        }
      }

      const resultado = await this._montarBalanceteCompleto(idCondominio, periodo);
      return res.status(200).json(resultado);
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao carregar balancete.', detail: error.message });
    }
  }

  async _montarBalanceteCompleto(idCondominio, periodo) {
      const ano = periodo.slice(0, 4);
      const replacements = { id_condominio: idCondominio, periodo, ano };

      const [recebidoAcumulado, pagoAcumulado, recebidoAcumuladoAnterior, pagoAcumuladoAnterior, receitasAno, despesasAno, balancete, receitas, despesas, ultimaAlteracaoRows] = await Promise.all([
        postgres.query(
          `SELECT COALESCE(SUM(valor + COALESCE(valor_fundo_reserva, 0)), 0)::numeric AS total
             FROM "condominio-bh".tb_fin_receitas
            WHERE id_condominio = :id_condominio
              AND situacao = 'pago'
              AND COALESCE(data_pagamento, competencia) < (TO_DATE(:periodo, 'YYYY-MM') + INTERVAL '1 month')`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT COALESCE(SUM(valor), 0)::numeric AS total
             FROM "condominio-bh".tb_fin_despesas
            WHERE id_condominio = :id_condominio
              AND situacao = 'pago'
              AND COALESCE(data_pagamento, data_despesa) < (TO_DATE(:periodo, 'YYYY-MM') + INTERVAL '1 month')`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT COALESCE(SUM(valor + COALESCE(valor_fundo_reserva, 0)), 0)::numeric AS total
             FROM "condominio-bh".tb_fin_receitas
            WHERE id_condominio = :id_condominio
              AND situacao = 'pago'
              AND COALESCE(data_pagamento, competencia) < TO_DATE(:periodo, 'YYYY-MM')`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT COALESCE(SUM(valor), 0)::numeric AS total
             FROM "condominio-bh".tb_fin_despesas
            WHERE id_condominio = :id_condominio
              AND situacao = 'pago'
              AND COALESCE(data_pagamento, data_despesa) < TO_DATE(:periodo, 'YYYY-MM')`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT
              COALESCE(SUM(CASE WHEN situacao != 'cancelado' THEN valor ELSE 0 END), 0)::numeric AS total,
              COALESCE(SUM(CASE WHEN situacao = 'pago' THEN valor ELSE 0 END), 0)::numeric AS pago,
              COALESCE(SUM(CASE WHEN situacao = 'em_aberto' THEN valor ELSE 0 END), 0)::numeric AS pendente,
              COALESCE(SUM(CASE WHEN situacao != 'cancelado' THEN valor_fundo_reserva ELSE 0 END), 0)::numeric AS fundo_reserva_total,
              COALESCE(SUM(CASE WHEN situacao = 'pago' THEN valor_fundo_reserva ELSE 0 END), 0)::numeric AS fundo_reserva_pago,
              COALESCE(SUM(CASE WHEN situacao = 'em_aberto' THEN valor_fundo_reserva ELSE 0 END), 0)::numeric AS fundo_reserva_pendente,
              COALESCE(SUM(CASE WHEN situacao = 'em_aberto' AND data_vencimento < CURRENT_DATE THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS inadimplente,
              COALESCE(SUM(CASE WHEN situacao = 'em_aberto' AND data_vencimento >= CURRENT_DATE THEN valor + COALESCE(valor_fundo_reserva, 0) ELSE 0 END), 0)::numeric AS a_receber_no_prazo,
              COUNT(CASE WHEN situacao = 'em_aberto' AND data_vencimento < CURRENT_DATE THEN 1 END)::int AS qtd_inadimplente,
              COUNT(CASE WHEN situacao = 'em_aberto' AND data_vencimento >= CURRENT_DATE THEN 1 END)::int AS qtd_a_receber_no_prazo,
              COUNT(CASE WHEN situacao = 'em_aberto' THEN 1 END)::int AS qtd_em_aberto
             FROM "condominio-bh".tb_fin_receitas
            WHERE id_condominio = :id_condominio
              AND EXTRACT(YEAR FROM competencia) = :ano`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT
              COALESCE(SUM(CASE WHEN situacao != 'cancelado' THEN valor ELSE 0 END), 0)::numeric AS total,
              COALESCE(SUM(CASE WHEN situacao = 'pago' THEN valor ELSE 0 END), 0)::numeric AS pago,
              COALESCE(SUM(CASE WHEN situacao = 'a_pagar' THEN valor ELSE 0 END), 0)::numeric AS pendente
             FROM "condominio-bh".tb_fin_despesas
            WHERE id_condominio = :id_condominio
              AND EXTRACT(YEAR FROM competencia) = :ano`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT b.*, u.nome AS publicado_por_nome
             FROM "condominio-bh".tb_fin_balancetes b
             LEFT JOIN "condominio-bh"."tb-usuarios" u ON u.id = b.publicado_por
            WHERE b.id_condominio = :id_condominio AND TO_CHAR(b.competencia, 'YYYY-MM') = :periodo`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT r.id, r.categoria, r.descricao, r.valor, r.valor_fundo_reserva,
                  (r.valor + COALESCE(r.valor_fundo_reserva, 0)) AS valor_total,
                  r.competencia, r.data_vencimento, r.data_pagamento, r.situacao, r.id_unidade,
                  g.nome AS grupo_receita_nome
             FROM "condominio-bh".tb_fin_receitas r
             LEFT JOIN "condominio-bh".tb_fin_grupo_receita g ON g.id = r.id_grupo_receita
            WHERE r.id_condominio = :id_condominio
              AND r.situacao != 'cancelado'
              AND (
                   (r.situacao = 'pago' AND TO_CHAR(r.data_pagamento, 'YYYY-MM') = :periodo)
                OR (r.situacao = 'em_aberto' AND TO_CHAR(r.competencia, 'YYYY-MM') = :periodo)
              )
            ORDER BY r.data_vencimento`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT d.id, d.categoria, d.descricao, d.valor, d.data_despesa, d.data_pagamento, d.situacao, d.fornecedor,
                  g.nome AS grupo_despesa_nome,
                  g.descricao AS grupo_despesa_descricao
             FROM "condominio-bh".tb_fin_despesas d
            LEFT JOIN "condominio-bh".tb_fin_grupo_despesa g ON g.codigo = d.categoria
            WHERE d.id_condominio = :id_condominio
              AND d.situacao != 'cancelado'
              AND (
                   (d.situacao = 'pago' AND TO_CHAR(d.data_pagamento, 'YYYY-MM') = :periodo)
                OR (d.situacao = 'a_pagar' AND TO_CHAR(d.competencia, 'YYYY-MM') = :periodo)
              )
            ORDER BY d.data_despesa`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT MAX(updated_at) AS ultima_alteracao
             FROM (
               SELECT updated_at FROM "condominio-bh".tb_fin_receitas WHERE id_condominio = :id_condominio AND TO_CHAR(competencia, 'YYYY-MM') = :periodo
               UNION ALL
               SELECT updated_at FROM "condominio-bh".tb_fin_despesas WHERE id_condominio = :id_condominio AND TO_CHAR(competencia, 'YYYY-MM') = :periodo
             ) t`,
          { replacements, type: QueryTypes.SELECT }
        ),
      ]);

      const totalRecebidoAcumulado = Number(recebidoAcumulado[0]?.total || 0);
      const totalPagoAcumulado = Number(pagoAcumulado[0]?.total || 0);
      const totalRecebidoAcumuladoAnterior = Number(recebidoAcumuladoAnterior[0]?.total || 0);
      const totalPagoAcumuladoAnterior = Number(pagoAcumuladoAnterior[0]?.total || 0);
      // Arredonda em centavos: a subtração em float gerava 7515.779999999999.
      const arredondarCentavos = (valor) => Math.round(valor * 100) / 100;
      const saldoCaixaMesAnterior = arredondarCentavos(totalRecebidoAcumuladoAnterior - totalPagoAcumuladoAnterior);

      const balanceteRow = balancete[0] || null;
      const ultimaAlteracao = ultimaAlteracaoRows[0]?.ultima_alteracao || null;
      const balanceteComFlag = balanceteRow
        ? {
            ...balanceteRow,
            ultima_alteracao_em: ultimaAlteracao,
            alterado_apos_publicacao: Boolean(
              balanceteRow.publicado &&
                ultimaAlteracao &&
                balanceteRow.publicado_em &&
                new Date(ultimaAlteracao) > new Date(balanceteRow.publicado_em)
            ),
          }
        : null;

      const saldoCaixa = arredondarCentavos(totalRecebidoAcumulado - totalPagoAcumulado);

      return {
        periodo,
        publicado: balanceteRow?.publicado === true,
        saldo_caixa: saldoCaixa,
        // Caixa acumulado até o fim da competência — mesmo valor de saldo_caixa
        // (nome usado pela Home "Saúde Financeira" do front).
        saldo_final: saldoCaixa,
        saldo_caixa_mes_anterior: saldoCaixaMesAnterior,
        balancete: balanceteComFlag,
        receitas,
        despesas,
        totais_ano: {
          ano,
          receitas: {
            total: Number(receitasAno[0]?.total || 0),
            pago: Number(receitasAno[0]?.pago || 0),
            pendente: Number(receitasAno[0]?.pendente || 0),
            fundo_reserva: {
              total: Number(receitasAno[0]?.fundo_reserva_total || 0),
              pago: Number(receitasAno[0]?.fundo_reserva_pago || 0),
              pendente: Number(receitasAno[0]?.fundo_reserva_pendente || 0),
            },
            total_com_fundo_reserva: Number(receitasAno[0]?.total || 0) + Number(receitasAno[0]?.fundo_reserva_total || 0),
            pago_com_fundo_reserva: Number(receitasAno[0]?.pago || 0) + Number(receitasAno[0]?.fundo_reserva_pago || 0),
            pendente_com_fundo_reserva: Number(receitasAno[0]?.pendente || 0) + Number(receitasAno[0]?.fundo_reserva_pendente || 0),
            em_aberto: {
              total: Number(receitasAno[0]?.pendente || 0) + Number(receitasAno[0]?.fundo_reserva_pendente || 0),
              inadimplente: Number(receitasAno[0]?.inadimplente || 0),
              a_receber_no_prazo: Number(receitasAno[0]?.a_receber_no_prazo || 0),
              qtd_total: Number(receitasAno[0]?.qtd_em_aberto || 0),
              qtd_inadimplente: Number(receitasAno[0]?.qtd_inadimplente || 0),
              qtd_a_receber_no_prazo: Number(receitasAno[0]?.qtd_a_receber_no_prazo || 0),
            },
          },
          despesas: {
            total: Number(despesasAno[0]?.total || 0),
            pago: Number(despesasAno[0]?.pago || 0),
            pendente: Number(despesasAno[0]?.pendente || 0),
          },
        },
      };
  }

  async publicarBalancete(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!permissoes.temPerfil(req, permissoes.PERFIL.ADMIN, permissoes.PERFIL.SINDICO)) return res.status(403).json({ message: 'Apenas Admin ou Síndico podem publicar balancetes.' });

      const periodo = this._normalizarPeriodo(req.body.competencia) || this._normalizarPeriodo(req.body.periodo);
      if (!periodo) return res.status(422).json({ message: 'competencia (ou periodo) é obrigatório.' });

      const enviarEmail = String(req.body.enviar_email) === '1';
      const mensagemPersonalizada = typeof req.body.mensagem === 'string' && req.body.mensagem.trim() !== ''
        ? req.body.mensagem.trim()
        : null;
      const idPublicadoPor = this._toInt(req.idcliente, null);
      const replacements = { id_condominio: idCondominio, periodo };

      const [totaisReceitas, totaisDespesas] = await Promise.all([
        postgres.query(
          `SELECT COALESCE(SUM(valor + COALESCE(valor_fundo_reserva, 0)), 0)::numeric AS total
             FROM "condominio-bh".tb_fin_receitas
            WHERE id_condominio = :id_condominio
              AND TO_CHAR(competencia, 'YYYY-MM') = :periodo
              AND situacao = 'pago'`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT COALESCE(SUM(valor), 0)::numeric AS total
             FROM "condominio-bh".tb_fin_despesas
            WHERE id_condominio = :id_condominio
              AND TO_CHAR(competencia, 'YYYY-MM') = :periodo
              AND situacao = 'pago'`,
          { replacements, type: QueryTypes.SELECT }
        ),
      ]);

      const totalReceitas = Number(totaisReceitas[0]?.total || 0);
      const totalDespesas = Number(totaisDespesas[0]?.total || 0);
      const saldoFinal = totalReceitas - totalDespesas;

      const saldoCaixaReplacements = { ...replacements, total_receitas: totalReceitas, total_despesas: totalDespesas, saldo_final: saldoFinal };
      const [saldoCaixaAtualizado] = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_saldo_caixa
            SET total_receitas = :total_receitas,
                total_despesas = :total_despesas,
                saldo_final    = :saldo_final,
                publicado      = true,
                publicado_em   = now()
          WHERE id_condominio = :id_condominio AND competencia = TO_DATE(:periodo, 'YYYY-MM')
          RETURNING id`,
        { replacements: saldoCaixaReplacements }
      );
      if (!saldoCaixaAtualizado[0]) {
        await postgres.query(
          `INSERT INTO "condominio-bh".tb_fin_saldo_caixa
              (id_condominio, competencia, saldo_inicial, total_receitas, total_despesas, saldo_final, publicado, publicado_em, created_at)
             VALUES (:id_condominio, TO_DATE(:periodo, 'YYYY-MM'), 0, :total_receitas, :total_despesas, :saldo_final, true, now(), now())`,
          { replacements: saldoCaixaReplacements }
        );
      }

      const balanceteReplacements = { ...replacements, publicado_por: idPublicadoPor };
      const [balanceteAtualizado] = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_balancetes
            SET publicado     = true,
                publicado_em  = now(),
                publicado_por = :publicado_por
          WHERE id_condominio = :id_condominio AND competencia = TO_DATE(:periodo, 'YYYY-MM')
          RETURNING *`,
        { replacements: balanceteReplacements }
      );
      let balancete = balanceteAtualizado[0];
      if (!balancete) {
        const [balanceteInserido] = await postgres.query(
          `INSERT INTO "condominio-bh".tb_fin_balancetes
              (id_condominio, competencia, publicado, publicado_em, publicado_por, created_at)
             VALUES (:id_condominio, TO_DATE(:periodo, 'YYYY-MM'), true, now(), :publicado_por, now())
             RETURNING *`,
          { replacements: balanceteReplacements }
        );
        balancete = balanceteInserido[0];
      }

      res.status(200).json({
        message: 'Balancete publicado.',
        balancete,
        total_receitas: totalReceitas,
        total_despesas: totalDespesas,
        saldo_final: saldoFinal,
      });

      // Notifica moradores via push / log / e-mail — cada etapa isolada, uma falha não bloqueia as demais
      const mesesAbrev = ['JAN', 'FEV', 'MAR', 'ABR', 'MAI', 'JUN', 'JUL', 'AGO', 'SET', 'OUT', 'NOV', 'DEZ'];
      const mesesCompletos = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
      const [anoPeriodo, mesPeriodo] = periodo.split('-');
      const mensagemNotificacao = `Houve publicação da Prestação Contas ${mesesAbrev[Number(mesPeriodo) - 1]}/${anoPeriodo}, acompanhe no dashboard`;
      const competenciaFormatada = `${mesesCompletos[Number(mesPeriodo) - 1]}/${anoPeriodo}`;
      const idCodigoBalancete = this._toInt(balancete?.id, null);

      setImmediate(async () => {
        let ids = [];
        try {
          const moradores = await postgres.query(
            `SELECT DISTINCT u.id
               FROM "condominio-bh"."tb-usuarios" u
              WHERE u.id_condominio = :id_condominio AND LOWER(u.status) = 'ativo'`,
            { replacements: { id_condominio: idCondominio }, type: QueryTypes.SELECT }
          );
          ids = moradores.map((m) => m.id);
          if (ids.length > 0) {
            await pushNotificationService.enviarParaUsuarios(ids, {
              title: 'Balancete Disponível',
              body: `O balancete de ${periodo} foi publicado.`,
              data: { tipo: 'financeiro', periodo },
            });
          }
        } catch (pushErr) {
          console.error('[publicarBalancete] Erro no push:', pushErr?.message);
        }

        try {
          for (const idMorador of ids) {
            await postgres.query(
              `INSERT INTO "condominio-bh".tb_notificacao_log (
                  id_notificacao_tipo,
                  id_usuario,
                  mensagem,
                  id_usuario_pedido,
                  id_condominio,
                  id_codigo
                ) VALUES (
                  :id_notificacao_tipo,
                  :id_usuario,
                  :mensagem,
                  :id_usuario_pedido,
                  :id_condominio,
                  :id_codigo
                )`,
              {
                replacements: {
                  id_notificacao_tipo: 9,
                  id_usuario: this._toInt(idMorador, null),
                  mensagem: mensagemNotificacao,
                  id_usuario_pedido: idPublicadoPor,
                  id_condominio: idCondominio,
                  id_codigo: idCodigoBalancete,
                },
              }
            );
          }
        } catch (logErr) {
          console.error('[publicarBalancete] Erro no log de notificação:', logErr?.message);
        }
      });

      if (enviarEmail) {
        waitUntil((async () => {
          try {
            const destinatarios = await postgres.query(
              `SELECT DISTINCT u.id, u.nome, u.email, c.nome AS condominio_nome
                 FROM "condominio-bh"."tb-usuarios" u
                 LEFT JOIN "condominio-bh".tb_sgw_perfil p ON p.id::text = u.tipo_perfil_id::text
                 LEFT JOIN "condominio-bh"."tb-condominios" c ON c.id::text = u.id_condominio::text
                WHERE u.id_condominio = :id_condominio
                  AND LOWER(u.status) = 'ativo'
                  AND COALESCE(p.nome, '') NOT IN ('Portaria', 'Colaborador')
                  AND u.email IS NOT NULL AND u.email <> ''`,
              { replacements: { id_condominio: idCondominio }, type: QueryTypes.SELECT }
            );

            console.log(`[publicarBalancete] Disparando e-mail para ${destinatarios.length} destinatário(s), template=balancete_publicado.`);

            if (destinatarios.length > 0) {
              let balanceteCompleto = null;
              try {
                balanceteCompleto = await this._montarBalanceteCompleto(idCondominio, periodo);
              } catch (balanceteErr) {
                console.error('[publicarBalancete] Erro ao montar dados completos do balancete para e-mail:', balanceteErr?.message);
              }

              try {
                await despacharEmail({
                  _ref: `balancete_${idCondominio}_${periodo}`,
                  template: 'balancete_publicado',
                  emails: destinatarios.map((d) => d.email),
                  ...(mensagemPersonalizada ? { mensagem: mensagemPersonalizada } : {}),
                  balancete: {
                    competencia: competenciaFormatada,
                    condominio_nome: destinatarios[0]?.condominio_nome || '',
                    ...(balanceteCompleto ? {
                      receitas: balanceteCompleto.receitas,
                      despesas: balanceteCompleto.despesas,
                      saldo_caixa: balanceteCompleto.saldo_caixa,
                      saldo_caixa_mes_anterior: balanceteCompleto.saldo_caixa_mes_anterior,
                      totais_ano: balanceteCompleto.totais_ano,
                      publicado: balanceteCompleto.balancete?.publicado ?? true,
                      publicado_em: balanceteCompleto.balancete?.publicado_em ?? null,
                      publicado_por_nome: balanceteCompleto.balancete?.publicado_por_nome ?? null,
                    } : {}),
                  },
                });
              } catch (emailErr) {
                console.error('[publicarBalancete] Erro ao enviar e-mail em lote:', emailErr?.message);
              }
            }
          } catch (destinatariosErr) {
            console.error('[publicarBalancete] Erro no disparo de e-mail:', destinatariosErr?.message);
          }
        })());
      }
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao publicar balancete.', detail: error.message });
    }
  }

  // ─── Documentos da competência ─────────────────────────────────────────────

  async listarDocumentosCompetencia(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });

      const periodo = this._periodoDaQuery(req) || this._periodoAtual();
      const replacements = { id_condominio: idCondominio, periodo };

      // Moradores só veem documentos de competências com balancete publicado
      if (!this._isGestor(req)) {
        const publicado = await postgres.query(
          `SELECT 1
             FROM "condominio-bh".tb_fin_balancetes
            WHERE id_condominio = :id_condominio
              AND TO_CHAR(competencia, 'YYYY-MM') = :periodo
              AND publicado = true`,
          { replacements, type: QueryTypes.SELECT }
        );
        if (!publicado[0]) return res.status(404).json({ message: 'Balancete não publicado para este período.' });
      }

      const data = await postgres.query(
        `SELECT id, tipo, nome_arquivo, caminho_arquivo, data_envio
           FROM "condominio-bh".tb_fin_documentos_competencia
          WHERE id_condominio = :id_condominio
            AND TO_CHAR(competencia, 'YYYY-MM') = :periodo
          ORDER BY data_envio DESC`,
        { replacements, type: QueryTypes.SELECT }
      );

      return res.status(200).json({ periodo, data });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar documentos da competência.', detail: error.message });
    }
  }

  async uploadDocumentoCompetencia(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });
      if (!req.file) return res.status(400).json({ message: 'Arquivo não enviado.' });

      const periodo = this._normalizarPeriodo(req.body.competencia);
      const tipo = req.body.tipo;
      const arquivo = req.file;
      const ext = (arquivo.extensaoSegura || 'bin');
      const ambiente = process.env.NODE_ENV === 'production' ? 'prod' : 'dev';
      const nomeArquivo = `${Date.now()}_${Math.random().toString(36).substr(2, 8)}.${ext}`;
      const blobPath = `${ambiente}/condominios/${idCondominio}/financeiro/competencias/${periodo}/${nomeArquivo}`;

      const uploadResult = await put(blobPath, arquivo.buffer, { access: 'private', contentType: arquivo.mimetype });
      const caminhoArquivo = uploadResult?.url || blobPath;

      const [docRows] = await postgres.query(
        `INSERT INTO "condominio-bh".tb_fin_documentos_competencia
            (id_condominio, competencia, tipo, nome_arquivo, caminho_arquivo, id_usuario_cadastro, data_envio)
           VALUES (:id_condominio, :competencia::date, :tipo, :nome_arquivo, :caminho_arquivo, :id_usuario_cadastro, now())
           RETURNING *`,
        {
          replacements: {
            id_condominio: idCondominio,
            competencia: `${periodo}-01`,
            tipo,
            nome_arquivo: arquivo.originalname,
            caminho_arquivo: caminhoArquivo,
            id_usuario_cadastro: this._toInt(req.idcliente, null),
          },
        }
      );

      return res.status(201).json(docRows[0]);
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao fazer upload do documento.', detail: error.message });
    }
  }

  async excluirDocumentoCompetencia(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const id = this._toInt(req.params.id, null);

      const docs = await postgres.query(
        `SELECT id, caminho_arquivo
           FROM "condominio-bh".tb_fin_documentos_competencia
          WHERE id = :id AND id_condominio = :id_condominio`,
        { replacements: { id, id_condominio: idCondominio }, type: QueryTypes.SELECT }
      );

      if (!docs[0]) return res.status(404).json({ message: 'Documento não encontrado.' });

      try {
        const { del } = require('@vercel/blob');
        await del(docs[0].caminho_arquivo);
      } catch (_) {
        // remoção do blob é melhor esforço
      }

      await postgres.query(
        `DELETE FROM "condominio-bh".tb_fin_documentos_competencia WHERE id = :id`,
        { replacements: { id } }
      );

      return res.status(200).json({ message: 'Documento removido.' });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao remover documento.', detail: error.message });
    }
  }

  // ─── Fornecedores ───────────────────────────────────────────────────────────

  async listarFornecedores(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 200);
      const offset = (page - 1) * pageSize;

      const whereParts = ['f.id_condominio = :id_condominio'];
      const replacements = { id_condominio: idCondominio, limit: pageSize, offset };

      if (req.query.categoria) {
        whereParts.push('f.categoria = :categoria');
        replacements.categoria = req.query.categoria;
      }
      if (req.query.tipo_pessoa) {
        whereParts.push('f.tipo_pessoa = :tipo_pessoa');
        replacements.tipo_pessoa = req.query.tipo_pessoa;
      }
      if (req.query.ativo !== undefined) {
        whereParts.push('f.ativo = :ativo');
        replacements.ativo = String(req.query.ativo) === 'true';
      }
      if (req.query.busca) {
        whereParts.push('(f.nome ILIKE :busca OR f.nome_fantasia ILIKE :busca OR f.cpf_cnpj ILIKE :busca)');
        replacements.busca = `%${req.query.busca}%`;
      }

      const whereClause = whereParts.join(' AND ');

      const [totalRows, data] = await Promise.all([
        postgres.query(
          `SELECT COUNT(*)::int AS total FROM "condominio-bh".tb_fin_fornecedor f WHERE ${whereClause}`,
          { replacements, type: QueryTypes.SELECT }
        ),
        postgres.query(
          `SELECT f.*
             FROM "condominio-bh".tb_fin_fornecedor f
            WHERE ${whereClause}
            ORDER BY f.nome
            LIMIT :limit OFFSET :offset`,
          { replacements, type: QueryTypes.SELECT }
        ),
      ]);

      const total = totalRows[0]?.total || 0;
      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
        data,
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar fornecedores.', detail: error.message });
    }
  }

  async obterFornecedor(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const id = this._toInt(req.params.id, null);

      const rows = await postgres.query(
        `SELECT * FROM "condominio-bh".tb_fin_fornecedor WHERE id = :id AND id_condominio = :id_condominio`,
        { replacements: { id, id_condominio: idCondominio }, type: QueryTypes.SELECT }
      );

      if (!rows[0]) return res.status(404).json({ message: 'Fornecedor não encontrado.' });
      return res.status(200).json(rows[0]);
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao obter fornecedor.', detail: error.message });
    }
  }

  async criarFornecedor(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const {
        nome, nome_fantasia, tipo_pessoa, cpf_cnpj, inscricao_estadual, inscricao_municipal,
        telefone, celular, whatsapp, email, site, cep, endereco, numero, complemento,
        bairro, cidade, estado, banco, agencia, conta, tipo_conta, chave_pix, tipo_pix,
        observacao, categoria,
      } = req.body;

      const [rows] = await postgres.query(
        `INSERT INTO "condominio-bh".tb_fin_fornecedor (
            id_condominio, nome, nome_fantasia, tipo_pessoa, cpf_cnpj, inscricao_estadual,
            inscricao_municipal, telefone, celular, whatsapp, email, site, cep, endereco,
            numero, complemento, bairro, cidade, estado, banco, agencia, conta, tipo_conta,
            chave_pix, tipo_pix, observacao, categoria, ativo, created_at, updated_at
          ) VALUES (
            :id_condominio, :nome, :nome_fantasia, :tipo_pessoa, :cpf_cnpj, :inscricao_estadual,
            :inscricao_municipal, :telefone, :celular, :whatsapp, :email, :site, :cep, :endereco,
            :numero, :complemento, :bairro, :cidade, :estado, :banco, :agencia, :conta, :tipo_conta,
            :chave_pix, :tipo_pix, :observacao, :categoria, true, now(), now()
          ) RETURNING *`,
        {
          replacements: {
            id_condominio: idCondominio,
            nome: this._normalizarTextoOuNull(nome),
            nome_fantasia: this._normalizarTextoOuNull(nome_fantasia),
            tipo_pessoa: tipo_pessoa || 'J',
            cpf_cnpj: this._normalizarTextoOuNull(cpf_cnpj),
            inscricao_estadual: this._normalizarTextoOuNull(inscricao_estadual),
            inscricao_municipal: this._normalizarTextoOuNull(inscricao_municipal),
            telefone: this._normalizarTextoOuNull(telefone),
            celular: this._normalizarTextoOuNull(celular),
            whatsapp: this._normalizarTextoOuNull(whatsapp),
            email: this._normalizarTextoOuNull(email),
            site: this._normalizarTextoOuNull(site),
            cep: this._normalizarTextoOuNull(cep),
            endereco: this._normalizarTextoOuNull(endereco),
            numero: this._normalizarTextoOuNull(numero),
            complemento: this._normalizarTextoOuNull(complemento),
            bairro: this._normalizarTextoOuNull(bairro),
            cidade: this._normalizarTextoOuNull(cidade),
            estado: this._normalizarTextoOuNull(estado),
            banco: this._normalizarTextoOuNull(banco),
            agencia: this._normalizarTextoOuNull(agencia),
            conta: this._normalizarTextoOuNull(conta),
            tipo_conta: this._normalizarTextoOuNull(tipo_conta),
            chave_pix: this._normalizarTextoOuNull(chave_pix),
            tipo_pix: this._normalizarTextoOuNull(tipo_pix),
            observacao: this._normalizarTextoOuNull(observacao),
            categoria: this._normalizarTextoOuNull(categoria),
          },
        }
      );

      return res.status(201).json(rows[0]);
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao criar fornecedor.', detail: error.message });
    }
  }

  async atualizarFornecedor(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const id = this._toInt(req.params.id, null);
      const campos = ['updated_at = now()'];
      const replacements = { id, id_condominio: idCondominio };

      const camposPermitidos = [
        'nome', 'nome_fantasia', 'tipo_pessoa', 'cpf_cnpj', 'inscricao_estadual', 'inscricao_municipal',
        'telefone', 'celular', 'whatsapp', 'email', 'site', 'cep', 'endereco', 'numero', 'complemento',
        'bairro', 'cidade', 'estado', 'banco', 'agencia', 'conta', 'tipo_conta', 'chave_pix', 'tipo_pix',
        'observacao', 'categoria',
      ];

      for (const campo of camposPermitidos) {
        if (req.body[campo] !== undefined) {
          campos.push(`${campo} = :${campo}`);
          replacements[campo] = this._normalizarTextoOuNull(req.body[campo]);
        }
      }

      if (campos.length === 1) return res.status(422).json({ message: 'Nenhum campo para atualizar.' });

      const [rows] = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_fornecedor
            SET ${campos.join(', ')}
          WHERE id = :id AND id_condominio = :id_condominio
          RETURNING *`,
        { replacements }
      );

      if (!rows[0]) return res.status(404).json({ message: 'Fornecedor não encontrado.' });
      return res.status(200).json(rows[0]);
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao atualizar fornecedor.', detail: error.message });
    }
  }

  async atualizarStatusFornecedor(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const id = this._toInt(req.params.id, null);
      const ativo = req.body.ativo === true || String(req.body.ativo) === 'true';

      const [rows] = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_fornecedor
            SET ativo = :ativo, updated_at = now()
          WHERE id = :id AND id_condominio = :id_condominio
          RETURNING *`,
        { replacements: { id, id_condominio: idCondominio, ativo } }
      );

      if (!rows[0]) return res.status(404).json({ message: 'Fornecedor não encontrado.' });
      return res.status(200).json(rows[0]);
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao atualizar status do fornecedor.', detail: error.message });
    }
  }

  async excluirFornecedor(req, res) {
    try {
      const idCondominio = this._toInt(req.id_condominio, null);
      if (!idCondominio) return res.status(403).json({ message: 'Token sem id_condominio.' });
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const id = this._toInt(req.params.id, null);

      const [rows] = await postgres.query(
        `UPDATE "condominio-bh".tb_fin_fornecedor
            SET ativo = false, updated_at = now()
          WHERE id = :id AND id_condominio = :id_condominio
          RETURNING id`,
        { replacements: { id, id_condominio: idCondominio } }
      );

      if (!rows[0]) return res.status(404).json({ message: 'Fornecedor não encontrado.' });
      return res.status(200).json({ message: 'Fornecedor inativado.' });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao inativar fornecedor.', detail: error.message });
    }
  }
}

module.exports = FinanceiroController;
