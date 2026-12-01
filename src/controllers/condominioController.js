const postgres = require('../database/postgres');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');
const { put } = require('@vercel/blob');
const fetch = require('node-fetch');
const { QueryTypes } = require('sequelize');
const pushNotificationService = require('../service/pushNotificationService');
const { despacharEmail, despacharEmailReserva, enviarEmailFila } = require('../service/emailDispatchService');
const { despacharEncomendaEntregaEmail } = require('../service/encomendaEntregaEmailService');
const { whatsappHabilitado, enviarWhatsappFila } = require('../service/whatsappDispatchService');
const { despacharTelegram, enviarTelegramFila } = require('../service/telegramDispatchService');
const { RESULTADO: RESULTADO_ENVIO, sanitizarErro } = require('../service/dispatchResultado');
const { resolverTemplateFila } = require('../helpers/templatesFila');
const { exigeRevalidacao: exigeRevalidacaoDestinatarioCron, revalidar: revalidarDestinatarioCron } = require('../helpers/destinatarioCron');
const { situacaoDe } = require('../integrations/shared/situacaoBancaria');
const { waitUntil } = require('@vercel/functions');
const { buildAvatarProxyUrl, buildConsumoImagemProxyUrl, buildDashboardImagemProxyUrl, getBlobReadToken, isAvatarProxyUrl, resolveBlobUrl, contentTypeImagemSegura, caminhoImagemValidoParaGravar } = require('../helpers/avatarProxy');
const { normalizarCpf, cpfValido } = require('../helpers/cpf');

const { getInviteTokenSecret } = require('../helpers/segredos');
const { incrementarTokenVersion, invalidarCacheSessao } = require('../helpers/sessao');
const { registrarAuditoria, ipDaRequisicao } = require('../helpers/auditoria');
const { resolverIpRecuperacao } = require('../helpers/ipRecuperacao');
const {
  consumir: consumirRateLimit,
  devolver: devolverRateLimit,
  cooldown: cooldownRateLimit,
  limparRateLimit
} = require('../helpers/rateLimit');
const {
  normalizarLogin: normalizarLoginRecuperacao,
  hmacLogin: hmacLoginRecuperacao,
  hashCodigo: hashCodigoRecuperacao,
  conferirCodigo: conferirCodigoRecuperacao,
  emitirIdentificador: emitirIdentificadorRecuperacao,
  abrirIdentificador: abrirIdentificadorRecuperacao,
  ehIdentificador: ehIdentificadorRecuperacao,
  validarNovaSenha: validarNovaSenhaRecuperacao,
  exigirSegredo: exigirSegredoRecuperacao
} = require('../helpers/recuperacaoCripto');
const permissoes = require('../helpers/permissoes');

const INVITE_TOKEN_SECRET = getInviteTokenSecret();
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PUBLIC_REGISTER_RATE_WINDOW_MS = 15 * 60 * 1000;
const PUBLIC_REGISTER_RATE_MAX_ATTEMPTS = 5;
const INVITE_TOKEN_USAGE_TTL_MS = 24 * 60 * 60 * 1000;
const INVITE_TOKEN_MAX_USES = 100;

const publicRegistrationAttempts = new Map();
const usedInviteTokens = new Map();
const recoveryOtpStore = new Map(); // key: email, value: { code, expiresAt }
const RECOVERY_OTP_TTL_MS = 10 * 60 * 1000; // 10 minutos
const RECOVERY_RESET_TOKEN_TTL_MS = 15 * 60 * 1000; // reset token de uso único
const RECOVERY_RESET_TOKEN_TTL_LABEL = '15m';
const RECOVERY_MAX_TENTATIVAS = 5; // tentativas de código por desafio
// Limites de rate limit da recuperação: CondominioController.LIMITES_RECUPERACAO.
// Flows de token assinados com INVITE_TOKEN_SECRET que NUNCA valem como
// convite (recuperação de senha antiga).
const INVITE_FLOWS_PROIBIDOS = ['password_recovery'];

// E-mail de boas-vindas enfileirado em tb_mensagens_fila a cada cadastro novo
// de residente (criarUsuario / cadastrarUsuarioPorConvite) — enviado depois
// pelo cron /mensagens/fila/processar (template mensagem_morador).
const PERFIS_BOAS_VINDAS = [2, 3, 4]; // Morador, Síndico, Sub-Síndico
const ASSUNTO_BOAS_VINDAS_MORADOR = 'Seja bem-vindo ao condomínio!';
const MENSAGEM_BOAS_VINDAS_MORADOR = `🏠 **Seja bem-vindo ao condomínio!**

É um prazer ter você como novo morador. 😊

Seu cadastro já foi realizado no **eMorador**, nosso sistema de gestão e comunicação do condomínio.

Por meio da plataforma, você poderá acompanhar comunicados, acessar informações da sua unidade, consultar boletos e utilizar os demais serviços disponibilizados pelo condomínio.

Esperamos que você tenha uma ótima experiência e se sinta em casa! 🤝

**Seja muito bem-vindo!** 🎉`;

// Colunas de tb_espaco rastreadas no log de salas (tb_espaco_log) — labels
// iguais aos da tela "Editar Sala" para o front exibir o diff direto.
const ESPACO_CAMPOS_LOG = {
  nome: 'Nome Sala',
  descricao: 'Observação Sala',
  localizacao: 'Localização',
  capacidade: 'Capacidade Pessoas',
  taxa_reserva: 'Taxa Reserva',
  custo_limpeza: 'Custo Limpeza',
  antecedencia_min_horas: 'Antecedência Mínima (dias)',
  max_dias_permite_agendar: 'Sala Liberada até (meses)',
  max_res_unid_ano: 'Máx. Reservas por Unidade AP / Ano',
  sala_bloqueia_outras: 'Reservas dessa Sala bloqueiam outras salas',
  periodo_modo: 'Período de Reserva',
  periodo_manha: 'Período Manhã',
  periodo_tarde: 'Período Tarde',
  periodo_noite: 'Período Noite',
  segunda: 'Segunda',
  terca: 'Terça',
  quarta: 'Quarta',
  quinta: 'Quinta',
  sexta: 'Sexta',
  sabado: 'Sábado',
  domingo: 'Domingo',
  ativo: 'Sala Ativa para Reserva',
  exige_aprovacao: 'Exige Aprovação Síndico',
  permite_convidados: 'Permite Convidados'
};

class CondominioController {
  _toInt(value, fallback) {
    const parsed = Number.parseInt(value, 10);
    return Number.isNaN(parsed) ? fallback : parsed;
  }

  _toBoolOrNull(value) {
    if (value === undefined || value === null) return null;
    const raw = String(value).trim().toLowerCase();
    if (raw === '') return null;
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    return null;
  }

  /**
   * CPF obrigatório + dígitos verificadores + unicidade GLOBAL (o login busca
   * por email OU cpf sem filtrar condomínio — ver loginController). Retorna
   * null se válido, ou { status, message, error_code } para responder.
   */
  async _validarCpfCadastro({ cpfBruto, idUsuarioIgnorar = null }) {
    const cpf = normalizarCpf(cpfBruto);
    if (!cpf) {
      return { status: 422, message: 'CPF é obrigatório.', error_code: 'cpf_required' };
    }
    if (!cpfValido(cpf)) {
      return { status: 422, message: 'CPF inválido.', error_code: 'cpf_invalid' };
    }

    const existente = await postgres.query(
      `SELECT id
         FROM "condominio-bh"."tb-usuarios"
        WHERE cpf = :cpf
          AND (:id_ignorar::bigint IS NULL OR id <> :id_ignorar::bigint)
        LIMIT 1`,
      {
        replacements: { cpf, id_ignorar: idUsuarioIgnorar },
        type: QueryTypes.SELECT
      }
    );
    if (existente && existente.length > 0) {
      return { status: 409, message: 'Este CPF já está cadastrado.', error_code: 'cpf_in_use' };
    }

    return null;
  }

  /**
   * Resolve o vínculo do usuário com tb_condominios_unidades (id_unidade_predio).
   * - idUnidade informado: precisa pertencer ao condomínio; apto/bloco passam a
   *   ser os da unidade (fonte da verdade).
   * - senão, apartamento + bloco: busca a unidade correspondente; se não
   *   existir, id fica null (não bloqueia o cadastro).
   * Retorna { id, apartamento, bloco } ou { erro } para responder 422.
   */
  async _resolverUnidadeUsuario({ idCondominio, idUnidade, apartamento, bloco }) {
    const apartamentoTexto = apartamento ? String(apartamento).trim() : null;
    const blocoTexto = bloco ? String(bloco) : null;

    const idUnidadeInformado = this._toInt(idUnidade, null);
    if (idUnidadeInformado) {
      const unidadeRow = await postgres.query(
        `SELECT id, bloco, unidades_bloco FROM "condominio-bh".tb_condominios_unidades
          WHERE id = :id AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: { id: idUnidadeInformado, id_condominio: idCondominio },
          type: QueryTypes.SELECT
        }
      );
      if (!unidadeRow || unidadeRow.length === 0) {
        return { erro: 'id_unidade inválido para este condomínio.' };
      }
      return {
        id: idUnidadeInformado,
        apartamento: unidadeRow[0].unidades_bloco,
        bloco: String(unidadeRow[0].bloco)
      };
    }

    const blocoInt = this._toInt(blocoTexto, null);
    if (apartamentoTexto && blocoInt !== null) {
      const unidadeRow = await postgres.query(
        `SELECT id FROM "condominio-bh".tb_condominios_unidades
          WHERE id_condominio = :id_condominio
            AND unidades_bloco = :apartamento
            AND bloco = :bloco
          LIMIT 1`,
        {
          replacements: { id_condominio: idCondominio, apartamento: apartamentoTexto, bloco: blocoInt },
          type: QueryTypes.SELECT
        }
      );
      if (unidadeRow && unidadeRow.length > 0) {
        return { id: this._toInt(unidadeRow[0].id, null), apartamento: apartamento || null, bloco: bloco || null };
      }
    }

    return { id: null, apartamento: apartamento || null, bloco: bloco || null };
  }

  // Portaria (5) e Colaborador (54) não têm unidade, e usuário não-ativo não
  // pode ser responsável pela unidade — nesses casos nunca é morador principal.
  _resolverMoradorPrincipal({ valor, tipoPerfilId, status }) {
    if ([5, 54].includes(this._toInt(tipoPerfilId, null))) return false;
    if (status !== undefined && String(status || '').trim().toLowerCase() !== 'ativo') return false;
    return valor === true;
  }

  async _desmarcarOutrosPrincipaisDaUnidade({ idCondominio, idUnidade, idUsuarioIgnorar = null, transaction }) {
    await postgres.query(
      `UPDATE "condominio-bh"."tb-usuarios"
          SET morador_principal = false,
              updated_at = now()
        WHERE id_condominio = :id_condominio
          AND id_unidade_predio = :id_unidade
          AND morador_principal = true
          AND (:id_ignorar::bigint IS NULL OR id <> :id_ignorar::bigint)`,
      {
        replacements: {
          id_condominio: idCondominio,
          id_unidade: idUnidade,
          id_ignorar: idUsuarioIgnorar
        },
        transaction
      }
    );
  }

  _parseDataAgendamento(value) {
    if (value === undefined || value === null || String(value).trim() === '') {
      return null;
    }

    const raw = String(value).trim();

    if (/^\d{2}\/\d{2}\/\d{4}$/.test(raw)) {
      const [dia, mes, ano] = raw.split('/').map((item) => Number(item));
      const dataUtc = new Date(Date.UTC(ano, mes - 1, dia, 0, 0, 0));

      if (
        dataUtc.getUTCFullYear() === ano &&
        dataUtc.getUTCMonth() === mes - 1 &&
        dataUtc.getUTCDate() === dia
      ) {
        return dataUtc;
      }

      return null;
    }

    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  // IP do cliente para rate limit/log: o observado pelo servidor (trust proxy
  // da Vercel) ou, só via proxy confiável, o informado por ele. Antes lia o
  // primeiro item do X-Forwarded-For, que o cliente controla.
  _resolveRequestIp(req) {
    return ipDaRequisicao(req);
  }

  _normalizarPerfil(value) {
    return String(value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim()
      .toLowerCase();
  }

  _iconeModuloTelegram(modulo) {
    const MAPA_MODULO = {
      encomenda: { icone: '\ud83d\udce6', rotulo: 'Encomenda' },
      reuniao: { icone: '\ud83d\uddd3\ufe0f', rotulo: 'Reuni\u00e3o' },
      aviso: { icone: '\ud83d\udce2', rotulo: 'Aviso' },
      ocorrencia: { icone: '\u26a0\ufe0f', rotulo: 'Ocorr\u00eancia' },
      financeiro: { icone: '\ud83d\udcb0', rotulo: 'Financeiro' },
      visitante: { icone: '\ud83d\udeaa', rotulo: 'Visitante' }
    };

    const chave = this._normalizarPerfil(modulo);
    return MAPA_MODULO[chave] || { icone: '\ud83d\udd14', rotulo: 'Notifica\u00e7\u00e3o' };
  }

  _escapeHtmlTelegram(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  _statusLabelDashboardRegistro(status) {
    const MAPA_STATUS = {
      ativo: 'Em Andamento',
      inativo: 'Finalizado'
    };

    const chave = this._normalizarPerfil(status);
    return MAPA_STATUS[chave] || status;
  }

  async _uploadImagemBlob(arquivo, idCondominio, subPath, origemImagemAtual = null) {
    const { put } = require('@vercel/blob');
    const path = require('path');

    const extByOriginalName = (arquivo.extensaoSegura || path.extname(String(arquivo.originalname || '')).replace('.', '').toLowerCase());
    const extByMime = String(arquivo.mimetype || '').split('/').pop().split(';')[0].trim().toLowerCase();
    const extensao = extByOriginalName || extByMime || 'jpg';

    const ambiente =
      this._normalizarTextoOuNull(
        process.env.BLOB_UPLOAD_ENV || process.env.BLOB_ENVIRONMENT || process.env.VERCEL_ENV || process.env.NODE_ENV
      ) || 'dev';

    const versaoAtualMatch = origemImagemAtual
      ? String(origemImagemAtual).match(/\/imagem\/v(\d+)\.[^\/?#]+(?:[?#].*)?$/i)
      : null;
    const versaoAtualNumero = versaoAtualMatch ? this._toInt(versaoAtualMatch[1], 0) : 0;
    const versao = `v${(Number.isFinite(versaoAtualNumero) ? versaoAtualNumero : 0) + 1}`;

    const blobPath = `${ambiente}/condominios/${idCondominio}/${subPath}/imagem/${versao}.${extensao}`;

    const tokenSources = [
      { name: 'BLOB_PRIVATE_READ_WRITE_TOKEN', value: this._normalizarTextoOuNull(process.env.BLOB_PRIVATE_READ_WRITE_TOKEN) },
      { name: 'EMORADOR_READ_WRITE_TOKEN', value: this._normalizarTextoOuNull(process.env.EMORADOR_READ_WRITE_TOKEN) },
      { name: 'BLOB_READ_WRITE_TOKEN', value: this._normalizarTextoOuNull(process.env.BLOB_READ_WRITE_TOKEN) },
      { name: 'VERCEL_BLOB_READ_WRITE_TOKEN', value: this._normalizarTextoOuNull(process.env.VERCEL_BLOB_READ_WRITE_TOKEN) }
    ];

    const token = tokenSources.find((t) => t.value)?.value || null;
    if (!token) {
      throw new Error('Token do Vercel Blob não configurado. Defina BLOB_PRIVATE_READ_WRITE_TOKEN.');
    }

    const uploadResult = await put(blobPath, arquivo.buffer, {
      access: 'private',
      addRandomSuffix: false,
      contentType: arquivo.mimetype || undefined,
      token
    });

    return uploadResult?.url || uploadResult?.pathname || blobPath;
  }

  async _enfileirarMensagem({ id_condominio, id_usuario_criacao, id_usuario_destino, tipo, mensagem_bruta, modulo, assunto }) {
    // `assunto` (migration 20260930000002) só entra no SQL quando informado:
    // assim WhatsApp/Telegram continuam funcionando mesmo antes da migration.
    const colunaAssunto = assunto ? ',\n          assunto' : '';
    const valorAssunto = assunto ? ',\n          :assunto' : '';
    const insert = await postgres.query(
      `INSERT INTO "condominio-bh".tb_mensagens_fila (
          id_condominio,
          id_usuario_criacao,
          id_usuario_destino,
          tipo,
          mensagem_bruta,
          modulo${colunaAssunto},
          status,
          created_at,
          updated_at
      ) VALUES (
          :id_condominio,
          :id_usuario_criacao,
          :id_usuario_destino,
          :tipo,
          :mensagem_bruta,
          :modulo${valorAssunto},
          1,
          now(),
          now()
      )
      RETURNING *`,
      {
        replacements: {
          id_condominio,
          id_usuario_criacao: id_usuario_criacao || null,
          id_usuario_destino: id_usuario_destino || null,
          tipo,
          mensagem_bruta,
          modulo: modulo || null,
          assunto: assunto || null
        }
      }
    );

    return insert[0][0];
  }

  /**
   * Enfileira o e-mail de boas-vindas para um usuário recém-criado. Best
   * effort: nunca lança — falha aqui não pode desfazer nem quebrar o cadastro.
   */
  async _enfileirarBoasVindasMorador({ usuario, idUsuarioCriacao }) {
    try {
      if (!usuario) return;
      if (!PERFIS_BOAS_VINDAS.includes(this._toInt(usuario.tipo_perfil_id, null))) return;
      if (!this._normalizarTextoOuNull(usuario.email)) return;

      await this._enfileirarMensagem({
        id_condominio: this._toInt(usuario.id_condominio, null),
        id_usuario_criacao: idUsuarioCriacao || null,
        id_usuario_destino: this._toInt(usuario.id, null),
        tipo: 'email',
        mensagem_bruta: MENSAGEM_BOAS_VINDAS_MORADOR,
        modulo: 'boas_vindas',
        assunto: ASSUNTO_BOAS_VINDAS_MORADOR
      });
    } catch (error) {
      console.error(`[boasVindas] Falha ao enfileirar boas-vindas do usuário id=${usuario?.id}:`, error.message);
    }
  }

  _cleanupPublicRegistrationAttempts(now = Date.now()) {
    for (const [key, bucket] of publicRegistrationAttempts.entries()) {
      if (!bucket || now - bucket.windowStart > PUBLIC_REGISTER_RATE_WINDOW_MS) {
        publicRegistrationAttempts.delete(key);
      }
    }
  }

  _consumePublicRegistrationAttempt(ip, email) {
    const now = Date.now();
    this._cleanupPublicRegistrationAttempts(now);

    const key = `${ip || 'ip-desconhecido'}|${email || 'sem-email'}`;
    const existing = publicRegistrationAttempts.get(key);

    if (!existing) {
      publicRegistrationAttempts.set(key, { count: 1, windowStart: now });
      return { allowed: true };
    }

    if (now - existing.windowStart > PUBLIC_REGISTER_RATE_WINDOW_MS) {
      publicRegistrationAttempts.set(key, { count: 1, windowStart: now });
      return { allowed: true };
    }

    if (existing.count >= PUBLIC_REGISTER_RATE_MAX_ATTEMPTS) {
      const retryAfterMs = PUBLIC_REGISTER_RATE_WINDOW_MS - (now - existing.windowStart);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(Math.ceil(retryAfterMs / 1000), 1)
      };
    }

    existing.count += 1;
    publicRegistrationAttempts.set(key, existing);
    return { allowed: true };
  }

  _cleanupUsedInviteTokens(now = Date.now()) {
    for (const [key, usageInfo] of usedInviteTokens.entries()) {
      const expiresAt =
        usageInfo && typeof usageInfo === 'object'
          ? usageInfo.expiresAt
          : usageInfo;

      if (!expiresAt || now >= expiresAt) {
        usedInviteTokens.delete(key);
      }
    }
  }

  _markInviteTokenAsUsed(key, ttlMs = INVITE_TOKEN_USAGE_TTL_MS) {
    const expiresAt = Date.now() + ttlMs;
    const usageInfo = usedInviteTokens.get(key);
    const countAtual =
      usageInfo && typeof usageInfo === 'object'
        ? this._toInt(usageInfo.count, 0)
        : usageInfo
          ? 1
          : 0;

    usedInviteTokens.set(key, {
      count: Math.max(countAtual, 0) + 1,
      expiresAt
    });
  }

  _isInviteTokenAlreadyUsed(key) {
    this._cleanupUsedInviteTokens();
    const usageInfo = usedInviteTokens.get(key);
    if (!usageInfo) {
      return false;
    }

    const count =
      usageInfo && typeof usageInfo === 'object'
        ? this._toInt(usageInfo.count, 0)
        : 1;

    return count >= INVITE_TOKEN_MAX_USES;
  }

  _getInviteTokenUsageCount(key) {
    this._cleanupUsedInviteTokens();
    const usageInfo = usedInviteTokens.get(key);
    if (!usageInfo) {
      return 0;
    }

    if (usageInfo && typeof usageInfo === 'object') {
      return this._toInt(usageInfo.count, 0);
    }

    return 1;
  }

  _normalizarTextoOuNull(value) {
    if (value === undefined || value === null) {
      return null;
    }

    const text = String(value).trim();
    return text === '' ? null : text;
  }

  _anexarAvatarUrlUsuario(req, usuario) {
    if (!usuario || typeof usuario !== 'object') {
      return usuario;
    }

    if (!Object.prototype.hasOwnProperty.call(usuario, 'path_avatar')) {
      return usuario;
    }

    return {
      ...usuario,
      avatar_url: buildAvatarProxyUrl(req, usuario.id, usuario.path_avatar)
    };
  }

  _anexarAvatarUrlUsuarios(req, usuarios) {
    if (!Array.isArray(usuarios)) {
      return usuarios;
    }

    return usuarios.map((usuario) => this._anexarAvatarUrlUsuario(req, usuario));
  }

  _getIdTipoConsumoQuery(query = {}) {
    return this._toInt(
      query.id_tipo_consumo ?? query.id_tipo ?? query.idTipoConsumo ?? query.idTipo,
      null
    );
  }

  _getStatusConsumoPayload(payload = {}) {
    return this._normalizarTextoOuNull(
      payload.status ??
      payload.status_consumo ??
      payload.statusConsumo ??
      payload.consumo_status ??
      payload.consumoStatus ??
      payload.situacao
    );
  }

  _normalizarEmailOuNull(value) {
    const text = this._normalizarTextoOuNull(value);
    return text ? text.toLowerCase() : null;
  }

  _normalizarNomeCapitalizado(value) {
    const text = this._normalizarTextoOuNull(value);
    if (!text) {
      return null;
    }

    return text
      .split(/\s+/)
      .filter((item) => item)
      .map((parte) => {
        const lower = parte.toLowerCase();
        return lower.charAt(0).toUpperCase() + lower.slice(1);
      })
      .join(' ');
  }

  _decodeBase64UrlJson(value) {
    const normalized = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
    const padding = normalized.length % 4;
    const base64 = padding ? `${normalized}${'='.repeat(4 - padding)}` : normalized;
    const json = Buffer.from(base64, 'base64').toString('utf8');
    return JSON.parse(json);
  }

  _timingSafeHexEqual(a, b) {
    const aBuffer = Buffer.from(String(a || ''), 'hex');
    const bBuffer = Buffer.from(String(b || ''), 'hex');

    if (aBuffer.length !== bBuffer.length) {
      return false;
    }

    return crypto.timingSafeEqual(aBuffer, bBuffer);
  }

  // Recusa tokens que não são convites: recuperação de senha (flow
  // password_recovery), sessão de login (IdPerfil/role) e imagem (aud/tipo).
  _assertPayloadDeConvite(payload) {
    if (!payload || typeof payload !== 'object') {
      throw new Error('invite_token payload inválido.');
    }
    if (payload.flow && INVITE_FLOWS_PROIBIDOS.includes(String(payload.flow))) {
      throw new Error('invite_token com finalidade não permitida.');
    }
    if (payload.IdPerfil !== undefined || payload.id_perfil !== undefined || payload.role !== undefined) {
      throw new Error('invite_token com finalidade não permitida.');
    }
    if (payload.aud !== undefined || payload.tipo !== undefined) {
      throw new Error('invite_token com finalidade não permitida.');
    }
    return payload;
  }

  _verifyInviteToken(token) {
    return this._assertPayloadDeConvite(this._verifyInviteTokenAssinatura(token));
  }

  _verifyInviteTokenAssinatura(token) {
    try {
      return jwt.verify(token, INVITE_TOKEN_SECRET, { maxAge: '24h', algorithms: ['HS256'] });
    } catch (jwtError) {
      const parts = String(token || '').split('.');

      if (parts.length !== 2) {
        throw jwtError;
      }

      const [payloadPart, signaturePart] = parts;
      const payload = this._decodeBase64UrlJson(payloadPart);

      if (!payload || typeof payload !== 'object') {
        throw new Error('invite_token payload inválido.');
      }

      const expectedSignature = crypto
        .createHmac('sha256', INVITE_TOKEN_SECRET)
        .update(payloadPart)
        .digest('base64url');

      if (!this._timingSafeHexEqual(Buffer.from(signaturePart).toString('hex'), Buffer.from(expectedSignature).toString('hex'))) {
        throw new Error('invite_token assinatura inválida.');
      }

      const nowSeconds = Math.floor(Date.now() / 1000);
      const issuedAt = this._toInt(payload.iat, null);
      const expiresAt = this._toInt(payload.exp, null);

      if (expiresAt && nowSeconds > expiresAt) {
        throw new Error('invite_token expirado.');
      }

      if (issuedAt && nowSeconds - issuedAt > 24 * 60 * 60) {
        throw new Error('invite_token expirado.');
      }

      return payload;
    }
  }

  _extractInviteTokenFromRequest(req) {
    return this._normalizarTextoOuNull(
      req.body?.invite_token ??
      req.body?.token ??
      req.query?.invite_token ??
      req.query?.token ??
      req.header?.('x-invite-token') ??
      req.header?.('invite-token')
    );
  }

  _resolveInviteAuthContext(req) {
    const inviteToken = this._extractInviteTokenFromRequest(req);
    if (!inviteToken) {
      return null;
    }

    const invitePayload = this._verifyInviteToken(inviteToken);
    const idCondominioInvite = this._toInt(
      invitePayload.id_condominio ?? invitePayload.condominio_id ?? invitePayload.idCondominio,
      null
    );

    return {
      invitePayload,
      idCondominioInvite
    };
  }

  async _podeVisualizarDadosMorador(req) {
    const idPerfilToken = this._toInt(req.IdPerfil, null);
    if ([1, 3, 5, 54].includes(idPerfilToken)) {
      return true;
    }

    const idUsuarioToken = this._toInt(req.idcliente, null);
    const idCondominioToken = this._toInt(req.id_condominio, null);
    if (!idUsuarioToken || !idCondominioToken) {
      return false;
    }

    const usuario = await postgres.query(
      `SELECT tipo, tipo_perfil_id
         FROM "condominio-bh"."tb-usuarios"
        WHERE id = :id
          AND id_condominio = :id_condominio
        LIMIT 1`,
      {
        replacements: {
          id: idUsuarioToken,
          id_condominio: idCondominioToken
        },
        type: QueryTypes.SELECT
      }
    );

    if (!usuario || usuario.length === 0) {
      return false;
    }

    const idPerfilDb = this._toInt(usuario[0].tipo_perfil_id, null);
    return [1, 3, 5, 54].includes(idPerfilDb);
  }

  // tb_sgw_perfil_menu não tem condomínio: uma alteração vale para todos.
  // Por isso só o super-admin da plataforma altera.
  _podeGerenciarPermissoesMenu(req) {
    return permissoes.ehSuperAdmin(req);
  }

  async _buscarCondominioComUnidades(idCondominio, transaction = null) {
    const rows = await postgres.query(
      `SELECT
          c.id,
          c.nome,
          c.cnpj,
          c.email,
          c.telefone,
          c.ativo,
          c.qtde_ap_andar,
          c.escrita_bloco,
          c.qtde_ap_bloco,
          c.qtde_blocos,
          c.modelo_fatura,
          c.created_at,
          c.updated_at
        FROM "condominio-bh"."tb-condominios" c
       WHERE c.id = :id
       LIMIT 1`,
      {
        replacements: { id: idCondominio },
        type: QueryTypes.SELECT,
        transaction
      }
    );

    if (!rows || rows.length === 0) {
      return null;
    }

    const unidades = await postgres.query(
      `SELECT id, bloco, unidades_bloco AS unidade, baixar_boleto
         FROM "condominio-bh".tb_condominios_unidades
        WHERE id_condominio = :id_condominio
        ORDER BY bloco ASC, unidades_bloco ASC`,
      {
        replacements: { id_condominio: idCondominio },
        type: QueryTypes.SELECT,
        transaction
      }
    );

    return { ...rows[0], unidades_bloco: unidades };
  }

  async _sincronizarUnidadesCondominio(idCondominio, unidadesBloco, qtdeBlocos, transaction) {
    const totalBlocos = Math.max(this._toInt(qtdeBlocos, 1) || 1, 1);
    const unidadesOrdenadas = [...unidadesBloco].sort((a, b) =>
      a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' })
    );

    const existentes = await postgres.query(
      `SELECT id, bloco, unidades_bloco
         FROM "condominio-bh".tb_condominios_unidades
        WHERE id_condominio = :id_condominio`,
      {
        replacements: { id_condominio: idCondominio },
        type: QueryTypes.SELECT,
        transaction
      }
    );

    const chaveExistente = (bloco, unidade) => `${bloco}::${unidade}`;
    const existentesPorChave = new Set(
      existentes.map((row) => chaveExistente(this._toInt(row.bloco, null), row.unidades_bloco))
    );

    for (let bloco = 1; bloco <= totalBlocos; bloco += 1) {
      for (const unidade of unidadesOrdenadas) {
        const chave = chaveExistente(bloco, unidade);
        if (existentesPorChave.has(chave)) continue;

        await postgres.query(
          `INSERT INTO "condominio-bh".tb_condominios_unidades (
              id_condominio,
              unidades_bloco,
              bloco,
              created_at
            ) VALUES (
              :id_condominio,
              :unidades_bloco,
              :bloco,
              now()
            )`,
          {
            replacements: {
              id_condominio: idCondominio,
              unidades_bloco: unidade,
              bloco
            },
            transaction
          }
        );
      }
    }
  }

  async _buscarLogsTratamentoReserva(idAgenda) {
    return postgres.query(
      `SELECT
          ltr.id,
          ltr.id_pedido,
          ltr.id_tratamento_status,
          st.descricao_status,
          ltr.tratamento_motivo_pendente,
          ltr.tratamento_taxa_paga,
          ltr.tratamento_observacao,
          ltr.id_usuario,
          tu.nome AS usuario_nome,
          ltr.created_at
        FROM "condominio-bh".tb_log_tratamento_reserva ltr
        INNER JOIN "condominio-bh".tb_status_tratamento st
           ON st.id = ltr.id_tratamento_status
        LEFT JOIN "condominio-bh"."tb-usuarios" tu
           ON tu.id = ltr.id_usuario
        WHERE ltr.id_pedido = :id_pedido
        ORDER BY ltr.created_at ASC, ltr.id ASC`,
      {
        replacements: {
          id_pedido: idAgenda
        },
        type: QueryTypes.SELECT
      }
    );
  }

  async status(req, res) {
    return res.status(200).json({
      module: 'condominio',
      status: 'ok'
    });
  }

  async listarFaturaPlanos(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para consultar planos de fatura.'
        });
      }

      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);
      if (idCondominioFiltro && !ehAdmin && idCondominioFiltro !== idCondominioToken) {
        return res.status(403).json({
          message: 'Sem permissão para consultar planos de outro condomínio.'
        });
      }

      const idCondominioRef = idCondominioFiltro || (ehAdmin ? null : idCondominioToken);
      const ativoParam = this._normalizarTextoOuNull(req.query.ativo);

      const whereParts = ['fp.ativo = true'];
      const replacements = {
        id_condominio_ref: idCondominioRef
      };

      const data = await postgres.query(
        `SELECT
            fp.id,
            fp.nome,
            fp.valor,
            fp.limite_usuarios,
            fp.limite_unidades,
            fp.possui_relatorios,
            fp.possui_financeiro,
            fp.possui_notificacoes,
            fp.possui_app,
            fp.suporte,
            fp.ativo,
            fp.criado_em,
            fp.descricao,
            fcp.id AS id_vinculo_condominio_plano,
            fcp.id_condominio AS id_condominio_vinculado,
            fcp.data_inicio AS vinculo_data_inicio,
            fcp.data_fim AS vinculo_data_fim,
            fcp.ativo AS vinculo_ativo,
            CASE
              WHEN fcp.id IS NOT NULL THEN true
              ELSE false
            END AS plano_vinculado_condominio
          FROM "condominio-bh".tb_fatura_planos fp
          LEFT JOIN "condominio-bh".tb_fatura_condominio_plano fcp
            ON fcp.id = (
              SELECT cp.id
              FROM "condominio-bh".tb_fatura_condominio_plano cp
              WHERE cp.id_plano = fp.id
                AND (:id_condominio_ref IS NULL OR cp.id_condominio = :id_condominio_ref)
              ORDER BY
                CASE WHEN cp.ativo = true THEN 0 ELSE 1 END,
                cp.data_inicio DESC,
                cp.id DESC
              LIMIT 1
            )
          WHERE ${whereParts.join(' AND ')}
          ORDER BY fp.ativo DESC, fp.valor ASC, fp.id ASC`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const planoAtualCondominio = idCondominioRef
        ? data.find((item) => Boolean(item.vinculo_ativo) === true && item.id_condominio_vinculado === idCondominioRef) || null
        : null;

      return res.status(200).json({
        total: data.length,
        filtros: {
          id_condominio: idCondominioRef,
          ativo: 'true'
        },
        plano_atual_condominio: planoAtualCondominio,
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar planos de fatura.',
        detail: error.message
      });
    }
  }

  async listarFaturasPagamentos(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para consultar faturas.'
        });
      }

      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);
      if (idCondominioFiltro && !ehAdmin && idCondominioFiltro !== idCondominioToken) {
        return res.status(403).json({
          message: 'Sem permissão para consultar faturas de outro condomínio.'
        });
      }

      const idCondominioRef = idCondominioFiltro || (ehAdmin ? null : idCondominioToken);
      const idFaturaFiltro = this._toInt(req.query.id_fatura, null);
      const idPlanoFiltro = this._toInt(req.query.id_plano, null);
      const referenciaFiltro = this._normalizarTextoOuNull(req.query.referencia);
      const statusFiltro = this._normalizarTextoOuNull(req.query.status);
      const vencimentoInicio =
        this._normalizarTextoOuNull(req.query.data_vencimento_inicio) ||
        this._normalizarTextoOuNull(req.query.vencimento_inicio);
      const vencimentoFim =
        this._normalizarTextoOuNull(req.query.data_vencimento_fim) ||
        this._normalizarTextoOuNull(req.query.vencimento_fim);

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 500);
      const offset = (page - 1) * pageSize;

      const whereParts = ['1 = 1'];
      const replacements = {
        limit: pageSize,
        offset,
        id_condominio_ref: idCondominioRef
      };

      if (idCondominioRef) {
        whereParts.push('fm.id_condominio = :id_condominio_ref');
      }

      if (idFaturaFiltro) {
        whereParts.push('fm.id = :id_fatura');
        replacements.id_fatura = idFaturaFiltro;
      }

      if (idPlanoFiltro) {
        whereParts.push('fm.id_plano = :id_plano');
        replacements.id_plano = idPlanoFiltro;
      }

      if (referenciaFiltro) {
        whereParts.push('fm.referencia = :referencia');
        replacements.referencia = referenciaFiltro;
      }

      if (statusFiltro) {
        whereParts.push("upper(COALESCE(fm.status, '')) = :status_fatura");
        replacements.status_fatura = String(statusFiltro).toUpperCase();
      }

      if (vencimentoInicio) {
        whereParts.push('fm.data_vencimento >= :vencimento_inicio::date');
        replacements.vencimento_inicio = vencimentoInicio;
      }

      if (vencimentoFim) {
        whereParts.push('fm.data_vencimento <= :vencimento_fim::date');
        replacements.vencimento_fim = vencimentoFim;
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(1)::int AS total
           FROM "condominio-bh".tb_fatura_mes fm
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const data = await postgres.query(
        `SELECT
            fm.id,
            fm.id_condominio,
            c.nome AS nome_condominio,
            fm.id_plano,
            fp2.nome AS nome_plano,
            fm.id_condominio_plano,
            fm.valor,
            fm.data_vencimento,
            fm.data_emissao,
            fm.status,
            fm.referencia,
            fm.criado_em,
            COALESCE(
              (
                SELECT SUM(pg.valor_pago)::numeric(10,2)
                  FROM "condominio-bh".tb_fatura_pagamento pg
                 WHERE pg.id_fatura = fm.id
              ),
              0
            ) AS valor_pago_total,
            CASE
              WHEN COALESCE(
                (
                  SELECT SUM(pg.valor_pago)
                    FROM "condominio-bh".tb_fatura_pagamento pg
                   WHERE pg.id_fatura = fm.id
                ),
                0
              ) >= fm.valor THEN true
              ELSE false
            END AS quitada
          FROM "condominio-bh".tb_fatura_mes fm
          LEFT JOIN "condominio-bh"."tb-condominios" c
            ON c.id = fm.id_condominio
          LEFT JOIN "condominio-bh".tb_fatura_planos fp2
            ON fp2.id = fm.id_plano
          WHERE ${whereClause}
          ORDER BY fm.data_vencimento DESC, fm.id DESC
          LIMIT :limit OFFSET :offset`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const idsFatura = data
        .map((item) => this._toInt(item.id, null))
        .filter((id) => id !== null);

      let pagamentosRows = [];
      if (idsFatura.length > 0) {
        pagamentosRows = await postgres.query(
          `SELECT
              fp.id,
              fp.id_fatura,
              fp.valor_pago,
              fp.data_pagamento,
              fp.metodo_pagamento,
              fp.status,
              fp.transacao_gateway,
              fp.cod_pix
            FROM "condominio-bh".tb_fatura_pagamento fp
            WHERE fp.id_fatura IN (:ids_fatura)
            ORDER BY fp.data_pagamento DESC, fp.id DESC`,
          {
            replacements: {
              ids_fatura: idsFatura
            },
            type: QueryTypes.SELECT
          }
        );
      }

      const pagamentosPorFatura = new Map();
      for (const pagamento of pagamentosRows) {
        const idFatura = this._toInt(pagamento.id_fatura, null);
        if (!idFatura) {
          continue;
        }

        if (!pagamentosPorFatura.has(idFatura)) {
          pagamentosPorFatura.set(idFatura, []);
        }

        pagamentosPorFatura.get(idFatura).push(pagamento);
      }

      const dataComPagamentos = data.map((fatura) => {
        const idFatura = this._toInt(fatura.id, null);
        return {
          ...fatura,
          pagamentos: idFatura && pagamentosPorFatura.has(idFatura)
            ? pagamentosPorFatura.get(idFatura)
            : []
        };
      });

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        filtros: {
          id_condominio: idCondominioRef,
          id_fatura: idFaturaFiltro,
          id_plano: idPlanoFiltro,
          referencia: referenciaFiltro,
          status: statusFiltro,
          data_vencimento_inicio: vencimentoInicio,
          data_vencimento_fim: vencimentoFim
        },
        data: dataComPagamentos
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar faturas e pagamentos.',
        detail: error.message
      });
    }
  }

  async resumoFaturasPendentes(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para consultar pendências de fatura.'
        });
      }

      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);
      if (idCondominioFiltro && !ehAdmin && idCondominioFiltro !== idCondominioToken) {
        return res.status(403).json({
          message: 'Sem permissão para consultar pendências de outro condomínio.'
        });
      }

      const idCondominioRef = idCondominioFiltro || (ehAdmin ? null : idCondominioToken);
      const limiteItens = Math.min(Math.max(this._toInt(req.query.limit, 5), 1), 20);

      const whereParts = ["upper(COALESCE(fm.status, 'PENDENTE')) = 'PENDENTE'"];
      const replacements = {
        id_condominio_ref: idCondominioRef,
        limit: limiteItens
      };

      if (idCondominioRef) {
        whereParts.push('fm.id_condominio = :id_condominio_ref');
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(1)::int AS total
           FROM "condominio-bh".tb_fatura_mes fm
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const data = await postgres.query(
        `SELECT
            fm.id,
            fm.id_condominio,
            c.nome AS nome_condominio,
            fm.id_plano,
            fp.nome AS nome_plano,
            fm.valor,
            fm.data_vencimento,
            fm.referencia,
            fm.status,
            COALESCE(
              (
                SELECT SUM(pg.valor_pago)::numeric(10,2)
                  FROM "condominio-bh".tb_fatura_pagamento pg
                 WHERE pg.id_fatura = fm.id
              ),
              0
            ) AS valor_pago_total,
            (fm.valor - COALESCE((
              SELECT SUM(pg.valor_pago)
                FROM "condominio-bh".tb_fatura_pagamento pg
               WHERE pg.id_fatura = fm.id
            ), 0))::numeric(10,2) AS valor_em_aberto
          FROM "condominio-bh".tb_fatura_mes fm
          LEFT JOIN "condominio-bh"."tb-condominios" c
            ON c.id = fm.id_condominio
          LEFT JOIN "condominio-bh".tb_fatura_planos fp
            ON fp.id = fm.id_plano
          WHERE ${whereClause}
          ORDER BY fm.data_vencimento ASC, fm.id DESC
          LIMIT :limit`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const totalPendentes = totalRows[0]?.total || 0;

      return res.status(200).json({
        possui_pendencia: totalPendentes > 0,
        quantidade_pendencias: totalPendentes,
        filtros: {
          id_condominio: idCondominioRef,
          status: 'PENDENTE',
          limit: limiteItens
        },
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao carregar resumo de faturas pendentes.',
        detail: error.message
      });
    }
  }

  async atualizarFaturaPlanoCondominio(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idUsuarioToken = this._toInt(req.idcliente, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para atualizar plano de fatura.'
        });
      }

      if (!ehAdmin && !permissoes.temPerfil(req, permissoes.PERFIL.ADMIN, permissoes.PERFIL.SINDICO)) {
        return res.status(403).json({
          message: 'Apenas Admin ou Síndico podem alterar o plano de fatura.'
        });
      }

      const idCondominioPayload = this._toInt(req.body.id_condominio, null);
      const idCondominioRef = idCondominioPayload || idCondominioToken;
      if (!idCondominioRef) {
        return res.status(400).json({
          message: 'Campo id_condominio é obrigatório.'
        });
      }

      if (!ehAdmin && idCondominioRef !== idCondominioToken) {
        return res.status(403).json({
          message: 'Sem permissão para atualizar plano de outro condomínio.'
        });
      }

      const idPlanoNovo = this._toInt(req.body.id_plano, null);
      if (!idPlanoNovo) {
        return res.status(400).json({
          message: 'Campo id_plano é obrigatório e deve ser numérico.'
        });
      }

      const dataInicioInput = this._normalizarTextoOuNull(req.body.data_inicio);
      const dataFimAnteriorInput = this._normalizarTextoOuNull(req.body.data_fim_anterior);
      const observacaoMudanca = this._normalizarTextoOuNull(req.body.observacao);

      const transaction = await postgres.transaction();

      try {
        const planoRows = await postgres.query(
          `SELECT id, nome, ativo
             FROM "condominio-bh".tb_fatura_planos
            WHERE id = :id_plano
            LIMIT 1`,
          {
            replacements: { id_plano: idPlanoNovo },
            type: QueryTypes.SELECT,
            transaction
          }
        );

        if (!planoRows || planoRows.length === 0) {
          await transaction.rollback();
          return res.status(404).json({
            message: 'Plano de fatura não encontrado.'
          });
        }

        const planoNovo = planoRows[0];
        if (planoNovo.ativo === false) {
          await transaction.rollback();
          return res.status(400).json({
            message: 'Não é permitido vincular um plano inativo.'
          });
        }

        const vinculoAtualRows = await postgres.query(
          `SELECT id, id_condominio, id_plano, data_inicio, data_fim, ativo
             FROM "condominio-bh".tb_fatura_condominio_plano
            WHERE id_condominio = :id_condominio
              AND ativo = true
            ORDER BY data_inicio DESC, id DESC
            LIMIT 1`,
          {
            replacements: {
              id_condominio: idCondominioRef
            },
            type: QueryTypes.SELECT,
            transaction
          }
        );

        const vinculoAtual = vinculoAtualRows && vinculoAtualRows.length > 0 ? vinculoAtualRows[0] : null;

        if (vinculoAtual && this._toInt(vinculoAtual.id_plano, null) === idPlanoNovo) {
          await transaction.rollback();
          await registrarAuditoria({ req, acao: 'fatura_plano_alterado', entidade: 'condominio', entidadeId: req.body?.id_condominio || req.id_condominio, detalhes: { id_plano: this._toInt(req.body?.id_plano, null) } });
          return res.status(200).json({
            message: 'Condomínio já está vinculado ao plano informado.',
            data: {
              id_condominio: idCondominioRef,
              id_plano: idPlanoNovo,
              vinculo_atual: vinculoAtual
            }
          });
        }

        if (vinculoAtual) {
          await postgres.query(
            `UPDATE "condominio-bh".tb_fatura_condominio_plano
                SET ativo = false,
                    data_fim = COALESCE(:data_fim_anterior, CURRENT_DATE)
              WHERE id = :id`,
            {
              replacements: {
                id: vinculoAtual.id,
                data_fim_anterior: dataFimAnteriorInput
              },
              type: QueryTypes.UPDATE,
              transaction
            }
          );
        }

        const novoVinculoRows = await postgres.query(
          `INSERT INTO "condominio-bh".tb_fatura_condominio_plano (
              id_condominio,
              id_plano,
              data_inicio,
              data_fim,
              ativo
            ) VALUES (
              :id_condominio,
              :id_plano,
              COALESCE(:data_inicio, CURRENT_DATE),
              NULL,
              true
            )
            RETURNING id, id_condominio, id_plano, data_inicio, data_fim, ativo`,
          {
            replacements: {
              id_condominio: idCondominioRef,
              id_plano: idPlanoNovo,
              data_inicio: dataInicioInput
            },
            transaction
          }
        );

        const novoVinculo = novoVinculoRows[0][0];

        await postgres.query(
          `INSERT INTO "condominio-bh".tb_log_tratamento_reserva (
             id_pedido,
             id_tratamento_status,
             tratamento_motivo_pendente,
             tratamento_taxa_paga,
             tratamento_observacao,
             id_usuario,
             created_at
           ) VALUES (
             :id_pedido,
             :id_tratamento_status,
             :tratamento_motivo_pendente,
             :tratamento_taxa_paga,
             :tratamento_observacao,
             :id_usuario,
             now()
           )`,
          {
            replacements: {
              id_pedido: idCondominioRef,
              id_tratamento_status: idPlanoNovo,
              tratamento_motivo_pendente: 'MUDANCA_PLANO_FATURA',
              tratamento_taxa_paga: 0,
              tratamento_observacao: [
                `Alteracao de plano do condominio ${idCondominioRef}`,
                vinculoAtual ? `de plano ${vinculoAtual.id_plano}` : 'sem plano anterior',
                `para plano ${idPlanoNovo}`,
                observacaoMudanca ? `obs: ${observacaoMudanca}` : null
              ]
                .filter((parte) => parte)
                .join(' | '),
              id_usuario: idUsuarioToken
            },
            transaction
          }
        );

        await postgres.query(
          `INSERT INTO "condominio-bh".tb_faturas_log_plano (
             id_condominio,
             id_plano_anterior,
             id_plano_novo,
             id_condominio_plano,
             tipo_alteracao,
             motivo,
             usuario_responsavel,
             origem,
             criado_em
           ) VALUES (
             :id_condominio,
             :id_plano_anterior,
             :id_plano_novo,
             :id_condominio_plano,
             :tipo_alteracao,
             :motivo,
             :usuario_responsavel,
             :origem,
             now()
           )`,
          {
            replacements: {
              id_condominio: idCondominioRef,
              id_plano_anterior: vinculoAtual ? this._toInt(vinculoAtual.id_plano, null) : null,
              id_plano_novo: idPlanoNovo,
              id_condominio_plano: this._toInt(novoVinculo.id, null),
              tipo_alteracao: 'ATUALIZACAO_PLANO',
              motivo: observacaoMudanca || null,
              usuario_responsavel: idUsuarioToken,
              origem: 'API'
            },
            transaction
          }
        );

        await transaction.commit();

        return res.status(200).json({
          message: 'Plano de fatura atualizado com sucesso.',
          data: {
            id_condominio: idCondominioRef,
            plano_anterior: vinculoAtual,
            plano_atual: novoVinculo
          }
        });
      } catch (transactionError) {
        await transaction.rollback();
        throw transactionError;
      }
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao atualizar plano de fatura do condomínio.',
        detail: error.message
      });
    }
  }

  async listarConsumoTiposAtivos(req, res) {
    try {
      const data = await postgres.query(
        `SELECT
            id,
            nome,
            descricao,
            tipo_cobranca,
            unidade_medida,
            valor_minimo,
            ativo,
            created_at,
            updated_at
          FROM "condominio-bh".tb_consumo_tipo
          WHERE ativo = true
          ORDER BY nome ASC`,
        {
          type: QueryTypes.SELECT
        }
      );

      return res.status(200).json({
        total: data.length,
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar tipos de consumo ativos.',
        detail: error.message
      });
    }
  }

  async listarConsumoRegistros(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar registros de consumo.'
        });
      }

      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);
      if (idCondominioFiltro && !ehAdmin && idCondominioFiltro !== idCondominioToken) {
        return res.status(403).json({
          message: 'Sem permissão para consultar registros de consumo de outro condomínio.'
        });
      }

      const idCondominioRef = idCondominioFiltro || idCondominioToken;
      if (!idCondominioRef) {
        return res.status(400).json({
          message: 'Parâmetro id_condominio é obrigatório para contas Admin.'
        });
      }

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.max(this._toInt(req.query.pageSize, 25), 1);
      const offset = (page - 1) * pageSize;

      const whereParts = [
        'cr.id_condominio = :id_condominio',
        "UPPER(COALESCE(cr.status, '')) = 'ATIVO'"
      ];
      const replacements = {
        id_condominio: idCondominioRef,
        limit: pageSize,
        offset
      };

      const idTipoConsumo = this._getIdTipoConsumoQuery(req.query);
      if (idTipoConsumo) {
        whereParts.push('cr.id_tipo_consumo = :id_tipo_consumo');
        replacements.id_tipo_consumo = idTipoConsumo;
      }

      const idUsuario = this._toInt(req.query.id_usuario, null);
      if (idUsuario) {
        whereParts.push('cr.id_usuario = :id_usuario');
        replacements.id_usuario = idUsuario;
      }

      const morador =
        this._normalizarTextoOuNull(req.query.morador) ||
        this._normalizarTextoOuNull(req.query.unidade);
      if (morador) {
        whereParts.push(`(
          tu.nome ILIKE :morador
          OR tu.sobrenome ILIKE :morador
          OR TRIM(COALESCE(tu.nome, '') || ' ' || COALESCE(tu.sobrenome, '')) ILIKE :morador
        )`);
        replacements.morador = `%${morador}%`;
      }

      const competencia = this._normalizarTextoOuNull(req.query.competencia);
      if (competencia) {
        whereParts.push('cr.competencia = :competencia::date');
        replacements.competencia = competencia;
      }

      const periodoInicio =
        this._normalizarTextoOuNull(req.query.periodo_inicio) ||
        this._normalizarTextoOuNull(req.query.periodoInicio);
      if (periodoInicio) {
        whereParts.push('cr.created_at >= :periodo_inicio::date');
        replacements.periodo_inicio = periodoInicio;
      }

      const periodoFim =
        this._normalizarTextoOuNull(req.query.periodo_fim) ||
        this._normalizarTextoOuNull(req.query.periodoFim);
      if (periodoFim) {
        whereParts.push("cr.created_at < (:periodo_fim::date + INTERVAL '1 day')");
        replacements.periodo_fim = periodoFim;
      }

      const whereClause = whereParts.join(' AND ');

      const totalResult = await postgres.query(
        `SELECT COUNT(1)::int AS total
           FROM "condominio-bh".tb_consumo_registros cr
           LEFT JOIN "condominio-bh"."tb-usuarios" tu
             ON tu.id = cr.id_usuario
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const data = await postgres.query(
        `SELECT
            cr.id,
            cr.id_tipo_consumo,
            ct.nome AS nome_tipo_consumo,
            cr.id_usuario,
            tu.nome AS nome_usuario,
            cr.competencia,
            cr.leitura_anterior,
            cr.leitura_atual,
            cr.consumo,
            cr.valor_unitario,
            cr.valor_total,
            cr.cobr_valor_minimo,
            cr.observacao,
            cr.status,
            cr.id_condominio,
            cr.id_usuario_cadastro,
            cr.origem_imagem,
            cr.created_at,
            cr.updated_at,
            tu.bloco AS torre,
            tu.apartamento,
            c.nome AS nome_condominio,
            c.cnpj AS cnpj_condominio,
            c.email AS email_condominio
          FROM "condominio-bh".tb_consumo_registros cr
          LEFT JOIN "condominio-bh".tb_consumo_tipo ct
            ON ct.id = cr.id_tipo_consumo
          LEFT JOIN "condominio-bh"."tb-usuarios" tu
            ON tu.id = cr.id_usuario
          LEFT JOIN "condominio-bh"."tb-condominios" c
            ON c.id = cr.id_condominio
          WHERE ${whereClause}
          ORDER BY cr.competencia DESC, cr.id DESC
          LIMIT :limit OFFSET :offset`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const dataComImagem = data.map((item) => ({
        ...item,
        imagem_url: buildConsumoImagemProxyUrl(req, item.id, item.origem_imagem)
      }));

      return res.status(200).json({
        page,
        pageSize,
        total: totalResult[0]?.total || 0,
        data: dataComImagem
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar registros de consumo.',
        detail: error.message
      });
    }
  }

  async listarConsumoResumoPorMorador(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar resumo de consumo por morador.'
        });
      }

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.max(this._toInt(req.query.pageSize, 25), 1);
      const offset = (page - 1) * pageSize;

      const moradorFiltro = this._normalizarTextoOuNull(req.query.morador);
      const statusFiltro = 'ATIVO';
      const idTipoConsumoFiltro = this._getIdTipoConsumoQuery(req.query);
      const periodoInicio =
        this._normalizarTextoOuNull(req.query.periodo_inicio) ||
        this._normalizarTextoOuNull(req.query.periodoInicio);
      const periodoFim =
        this._normalizarTextoOuNull(req.query.periodo_fim) ||
        this._normalizarTextoOuNull(req.query.periodoFim);

      const replacements = {
        id_condominio: idCondominioToken,
        morador: moradorFiltro ? `%${moradorFiltro}%` : null,
        status: statusFiltro || null,
        id_tipo_consumo: idTipoConsumoFiltro,
        periodo_inicio: periodoInicio,
        periodo_fim: periodoFim,
        limit: pageSize,
        offset
      };

      const totalRows = await postgres.query(
        `WITH unidades_com_registro AS (
            SELECT DISTINCT
              cu.id AS id_unidade
            FROM "condominio-bh".tb_consumo_registros cr
            INNER JOIN "condominio-bh"."tb-usuarios" tu
              ON tu.id = cr.id_usuario
            INNER JOIN "condominio-bh".tb_condominios_unidades cu
              ON cu.id_condominio = cr.id_condominio
             AND TRIM(LOWER(cu.unidades_bloco)) = TRIM(LOWER(COALESCE(tu.apartamento, '')))
            WHERE cr.id_condominio = :id_condominio
              AND UPPER(COALESCE(cr.status, '')) = 'ATIVO'
              AND (:id_tipo_consumo IS NULL OR cr.id_tipo_consumo = :id_tipo_consumo)
              AND (:periodo_inicio IS NULL OR cr.created_at >= :periodo_inicio::date)
              AND (:periodo_fim IS NULL OR cr.created_at < (:periodo_fim::date + INTERVAL '1 day'))
              AND (
                :morador IS NULL
                OR tu.nome ILIKE :morador
                OR tu.email ILIKE :morador
                OR tu.cpf ILIKE :morador
              )
          )
          SELECT COUNT(1)::int AS total
            FROM unidades_com_registro`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const data = await postgres.query(
        `WITH tipos AS (
            SELECT
              ct.id,
              ct.nome
            FROM "condominio-bh".tb_consumo_tipo ct
            WHERE ct.ativo = true
          ),
          unidades_base AS (
            SELECT DISTINCT
              cu.id AS id_unidade,
              cu.unidades_bloco,
              cu.bloco as bloco_unidade,
              c.id AS id_condominio,
              c.nome AS nome_condominio,
              c.cnpj AS cnpj_condominio,
              c.email AS email_condominio,
              c.telefone AS telefone_condominio,
              c.ativo AS ativo_condominio,
              c.qtde_blocos,
              c.qtde_ap_bloco,
              c.escrita_bloco,
              tu.bloco,
              max(cr.created_at) as dtUltimoCriado,
              ARRAY_AGG(DISTINCT tu.id) AS moradores_ids,
              ARRAY_AGG(DISTINCT tu.nome) AS moradores_nomes
            FROM "condominio-bh".tb_consumo_registros cr
            INNER JOIN "condominio-bh"."tb-usuarios" tu
              ON tu.id = cr.id_usuario
            INNER JOIN "condominio-bh".tb_condominios_unidades cu
              ON cu.id_condominio = cr.id_condominio
             AND TRIM(LOWER(cu.unidades_bloco)) = TRIM(LOWER(COALESCE(tu.apartamento, '')))
            INNER JOIN "condominio-bh"."tb-condominios" c
              ON c.id = cr.id_condominio
            WHERE cr.id_condominio = :id_condominio
              AND UPPER(COALESCE(cr.status, '')) = 'ATIVO'
              AND (:id_tipo_consumo IS NULL OR cr.id_tipo_consumo = :id_tipo_consumo)
              AND (:periodo_inicio IS NULL OR cr.created_at >= :periodo_inicio::date)
              AND (:periodo_fim IS NULL OR cr.created_at < (:periodo_fim::date + INTERVAL '1 day'))
              AND (
                :morador IS NULL
                OR tu.nome ILIKE :morador
                OR tu.email ILIKE :morador
                OR tu.cpf ILIKE :morador
              )
            GROUP BY
              cu.id,
              cu.unidades_bloco,
              cu.bloco,
              c.id,
              c.nome,
              c.cnpj,
              c.email,
              c.telefone,
              c.ativo,
              c.qtde_blocos,
              tu.bloco,
              c.qtde_ap_bloco,
              c.escrita_bloco

          ),
          lancamentos_unidade_tipo AS (
            SELECT
              cu.id AS id_unidade,
              cr.id_tipo_consumo,
              COUNT(1)::int AS qtd_lancamentos
            FROM "condominio-bh".tb_consumo_registros cr
            INNER JOIN "condominio-bh"."tb-usuarios" tu
              ON tu.id = cr.id_usuario
            INNER JOIN "condominio-bh".tb_condominios_unidades cu
              ON cu.id_condominio = cr.id_condominio
             AND TRIM(LOWER(cu.unidades_bloco)) = TRIM(LOWER(COALESCE(tu.apartamento, '')))
            WHERE cr.id_condominio = :id_condominio
              AND UPPER(COALESCE(cr.status, '')) = 'ATIVO'
              AND (:id_tipo_consumo IS NULL OR cr.id_tipo_consumo = :id_tipo_consumo)
              AND (:periodo_inicio IS NULL OR cr.created_at >= :periodo_inicio::date)
              AND (:periodo_fim IS NULL OR cr.created_at < (:periodo_fim::date + INTERVAL '1 day'))
              AND (
                :morador IS NULL
                OR tu.nome ILIKE :morador
                OR tu.email ILIKE :morador
                OR tu.cpf ILIKE :morador
              )
            GROUP BY cu.id, cr.id_tipo_consumo
          )
          SELECT
            ub.id_unidade,
            ub.unidades_bloco,
            ub.bloco_unidade,
            ub.id_condominio,
            ub.nome_condominio,
            ub.cnpj_condominio,
            ub.email_condominio,
            ub.telefone_condominio,
            ub.ativo_condominio,
            ub.qtde_blocos,
            ub.qtde_ap_bloco,
            ub.bloco,  
            ub.escrita_bloco,
            ub.moradores_ids,
            ub.moradores_nomes,
            ub.dtUltimoCriado,
            COALESCE(SUM(lut.qtd_lancamentos), 0)::int AS total_lancamentos,
            ARRAY_AGG(tipos.id ORDER BY tipos.id) AS tipos_ids,
            ARRAY_AGG(tipos.nome ORDER BY tipos.id) AS tipos_nomes,
            ARRAY_AGG((COALESCE(lut.qtd_lancamentos, 0) > 0)::int ORDER BY tipos.id) AS tipos_flags
          FROM unidades_base ub
          CROSS JOIN tipos
          LEFT JOIN lancamentos_unidade_tipo lut
            ON lut.id_unidade = ub.id_unidade
           AND lut.id_tipo_consumo = tipos.id
          GROUP BY
            ub.id_unidade,
            ub.unidades_bloco,
            ub.bloco_unidade,
            ub.id_condominio,
            ub.nome_condominio,
            ub.cnpj_condominio,
            ub.email_condominio,
            ub.dtUltimoCriado,
            ub.telefone_condominio,
            ub.ativo_condominio,
            ub.qtde_blocos,
            ub.qtde_ap_bloco,
            ub.escrita_bloco,
            ub.bloco,
            ub.moradores_ids,
            ub.moradores_nomes
          ORDER BY ub.unidades_bloco ASC, ub.id_unidade ASC
          LIMIT :limit OFFSET :offset`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const dataNormalizada = data.map((item) => {
        const tiposIds = Array.isArray(item.tipos_ids) ? item.tipos_ids : [];
        const tiposNomes = Array.isArray(item.tipos_nomes) ? item.tipos_nomes : [];
        const tiposFlags = Array.isArray(item.tipos_flags) ? item.tipos_flags : [];

        const tiposLancamento = {};
        const tiposLancamentoLista = [];

        for (let index = 0; index < tiposIds.length; index += 1) {
          const idTipo = tiposIds[index];
          const nomeTipo = tiposNomes[index] || null;
          const temLancamento = Number(tiposFlags[index]) === 1;

          tiposLancamento[String(idTipo)] = temLancamento;
          tiposLancamentoLista.push({
            id_tipo_consumo: idTipo,
            nome_tipo_consumo: nomeTipo,
            tem_lancamento: temLancamento
          });
        }

        return {
          id_unidade: item.id_unidade,
          unidade_bloco: item.unidades_bloco,
          id_condominio: item.id_condominio,
          nome_condominio: item.nome_condominio,
          cnpj_condominio: item.cnpj_condominio,
          email_condominio: item.email_condominio,
          telefone_condominio: item.telefone_condominio,
          ativo_condominio: item.ativo_condominio,
          qtde_blocos: item.qtde_blocos,
          qtde_ap_bloco: item.qtde_ap_bloco,
          escrita_bloco: item.escrita_bloco,
          bloco: item.bloco,
          dtUltimoCriado: item.dtultimocriado,
          moradores_ids: Array.isArray(item.moradores_ids) ? item.moradores_ids : [],
          moradores_nomes: Array.isArray(item.moradores_nomes) ? item.moradores_nomes : [],
          total_lancamentos: item.total_lancamentos,
          tipos_lancamento: tiposLancamento,
          tipos_lancamento_lista: tiposLancamentoLista
        };
      });

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        filtros: {
          morador: moradorFiltro,
          status: statusFiltro,
          id_tipo_consumo: idTipoConsumoFiltro,
          periodo_inicio: periodoInicio,
          periodo_fim: periodoFim
        },
        data: dataNormalizada
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar resumo de consumo por morador.',
        detail: error.message
      });
    }
  }

  async buscarConsumoResumoPorIdUnidade(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar resumo de consumo por unidade.'
        });
      }

      const idUnidade = this._toInt(req.params.id_unidade, null);
      if (!idUnidade) {
        return res.status(400).json({
          message: 'Parâmetro id_unidade inválido.'
        });
      }

      const moradorFiltro = this._normalizarTextoOuNull(req.query.morador);
      const statusFiltro = 'ATIVO';
      const idTipoConsumoFiltro = this._getIdTipoConsumoQuery(req.query);

      const replacements = {
        id_condominio: idCondominioToken,
        id_unidade: idUnidade,
        morador: moradorFiltro ? `%${moradorFiltro}%` : null,
        status: statusFiltro || null,
        id_tipo_consumo: idTipoConsumoFiltro
      };

      const data = await postgres.query(
        `WITH tipos AS (
            SELECT
              ct.id,
              ct.nome
            FROM "condominio-bh".tb_consumo_tipo ct
            WHERE ct.ativo = true
          ),
          unidades_base AS (
            SELECT
              cu.id AS id_unidade,
              cu.unidades_bloco,
              c.id AS id_condominio,
              c.nome AS nome_condominio,
              c.cnpj AS cnpj_condominio,
              c.email AS email_condominio,
              c.telefone AS telefone_condominio,
              c.ativo AS ativo_condominio,
              c.qtde_blocos,
              c.qtde_ap_bloco,
              max(cr.created_at) as dtUltimoCriado,
              ARRAY_AGG(DISTINCT tu.id) AS moradores_ids,
              ARRAY_AGG(DISTINCT tu.nome) AS moradores_nomes
            FROM "condominio-bh".tb_consumo_registros cr
            INNER JOIN "condominio-bh"."tb-usuarios" tu
              ON tu.id = cr.id_usuario
            INNER JOIN "condominio-bh".tb_condominios_unidades cu
              ON cu.id_condominio = cr.id_condominio
             AND TRIM(LOWER(cu.unidades_bloco)) = TRIM(LOWER(COALESCE(tu.apartamento, '')))
            INNER JOIN "condominio-bh"."tb-condominios" c
              ON c.id = cr.id_condominio
            WHERE cr.id_condominio = :id_condominio
              AND cu.id = :id_unidade
              AND UPPER(COALESCE(cr.status, '')) = 'ATIVO'
              AND (:id_tipo_consumo IS NULL OR cr.id_tipo_consumo = :id_tipo_consumo)
              AND (
                :morador IS NULL
                OR tu.nome ILIKE :morador
                OR tu.email ILIKE :morador
                OR tu.cpf ILIKE :morador
              )
            GROUP BY
              cu.id,
              cu.unidades_bloco,
              c.id,
              c.nome,
              c.cnpj,
              c.email,
              c.telefone,
              c.ativo,
              c.qtde_blocos,
              c.qtde_ap_bloco
          ),
          lancamentos_unidade_tipo AS (
            SELECT
              cu.id AS id_unidade,
              cr.id_tipo_consumo,
              COUNT(1)::int AS qtd_lancamentos
            FROM "condominio-bh".tb_consumo_registros cr
            INNER JOIN "condominio-bh"."tb-usuarios" tu
              ON tu.id = cr.id_usuario
            INNER JOIN "condominio-bh".tb_condominios_unidades cu
              ON cu.id_condominio = cr.id_condominio
             AND TRIM(LOWER(cu.unidades_bloco)) = TRIM(LOWER(COALESCE(tu.apartamento, '')))
            WHERE cr.id_condominio = :id_condominio
              AND cu.id = :id_unidade
              AND UPPER(COALESCE(cr.status, '')) = 'ATIVO'
              AND (:id_tipo_consumo IS NULL OR cr.id_tipo_consumo = :id_tipo_consumo)
              AND (
                :morador IS NULL
                OR tu.nome ILIKE :morador
                OR tu.email ILIKE :morador
                OR tu.cpf ILIKE :morador
              )
            GROUP BY cu.id, cr.id_tipo_consumo
          )
          SELECT
            ub.id_unidade,
            ub.unidades_bloco,
            ub.id_condominio,
            ub.nome_condominio,
            ub.cnpj_condominio,
            ub.email_condominio,
            ub.telefone_condominio,
            ub.ativo_condominio,
            ub.qtde_blocos,
            ub.qtde_ap_bloco,
            ub.dtUltimoCriado,
            ub.moradores_ids,
            ub.moradores_nomes,
            COALESCE(SUM(lut.qtd_lancamentos), 0)::int AS total_lancamentos,
            ARRAY_AGG(tipos.id ORDER BY tipos.id) AS tipos_ids,
            ARRAY_AGG(tipos.nome ORDER BY tipos.id) AS tipos_nomes,
            ARRAY_AGG((COALESCE(lut.qtd_lancamentos, 0) > 0)::int ORDER BY tipos.id) AS tipos_flags
          FROM unidades_base ub
          CROSS JOIN tipos
          LEFT JOIN lancamentos_unidade_tipo lut
            ON lut.id_unidade = ub.id_unidade
           AND lut.id_tipo_consumo = tipos.id
          GROUP BY
            ub.id_unidade,
            ub.unidades_bloco,
            ub.id_condominio,
            ub.nome_condominio,
            ub.cnpj_condominio,
            ub.email_condominio,
            ub.telefone_condominio,
            ub.ativo_condominio,
            ub.qtde_blocos,
            ub.qtde_ap_bloco,
            ub.dtUltimoCriado,
            ub.moradores_ids,
            ub.moradores_nomes
          LIMIT 1`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      if (!data || data.length === 0) {
        return res.status(404).json({
          message: 'Resumo de consumo da unidade não encontrado.'
        });
      }

      const item = data[0];
      const tiposIds = Array.isArray(item.tipos_ids) ? item.tipos_ids : [];
      const tiposNomes = Array.isArray(item.tipos_nomes) ? item.tipos_nomes : [];
      const tiposFlags = Array.isArray(item.tipos_flags) ? item.tipos_flags : [];

      const tiposLancamento = {};
      const tiposLancamentoLista = [];

      for (let index = 0; index < tiposIds.length; index += 1) {
        const idTipo = tiposIds[index];
        const nomeTipo = tiposNomes[index] || null;
        const temLancamento = Number(tiposFlags[index]) === 1;

        tiposLancamento[String(idTipo)] = temLancamento;
        tiposLancamentoLista.push({
          id_tipo_consumo: idTipo,
          nome_tipo_consumo: nomeTipo,
          tem_lancamento: temLancamento
        });
      }

      return res.status(200).json({
        filtros: {
          id_unidade: idUnidade,
          morador: moradorFiltro,
          status: statusFiltro,
          id_tipo_consumo: idTipoConsumoFiltro
        },
        data: {
          id_unidade: item.id_unidade,
          unidade_bloco: item.unidades_bloco,
          id_condominio: item.id_condominio,
          nome_condominio: item.nome_condominio,
          cnpj_condominio: item.cnpj_condominio,
          email_condominio: item.email_condominio,
          telefone_condominio: item.telefone_condominio,
          ativo_condominio: item.ativo_condominio,
          qtde_blocos: item.qtde_blocos,
          qtde_ap_bloco: item.qtde_ap_bloco,
          dtUltimoCriado: item.dtultimocriado,
          moradores_ids: Array.isArray(item.moradores_ids) ? item.moradores_ids : [],
          moradores_nomes: Array.isArray(item.moradores_nomes) ? item.moradores_nomes : [],
          total_lancamentos: item.total_lancamentos,
          tipos_lancamento: tiposLancamento,
          tipos_lancamento_lista: tiposLancamentoLista
        }
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar resumo de consumo por unidade.',
        detail: error.message
      });
    }
  }

  async listarLancamentosConsumoPorUnidade(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar lançamentos de consumo por unidade.'
        });
      }

      const idUnidade = this._toInt(req.params.id_unidade, null);
      if (!idUnidade) {
        return res.status(400).json({
          message: 'Parâmetro id_unidade inválido.'
        });
      }

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.max(this._toInt(req.query.pageSize, 25), 1);
      const offset = (page - 1) * pageSize;

      const statusFiltro = 'ATIVO';
      const competenciaFiltro = this._normalizarTextoOuNull(req.query.competencia);
      const idTipoConsumoFiltro = this._getIdTipoConsumoQuery(req.query);

      const whereParts = [
        'cr.id_condominio = :id_condominio',
        'cu.id = :id_unidade'
      ];

      const replacements = {
        id_condominio: idCondominioToken,
        id_unidade: idUnidade,
        limit: pageSize,
        offset
      };

      whereParts.push("UPPER(COALESCE(cr.status, '')) = 'ATIVO'");

      if (competenciaFiltro) {
        whereParts.push('cr.competencia = :competencia::date');
        replacements.competencia = competenciaFiltro;
      }

      if (idTipoConsumoFiltro) {
        whereParts.push('cr.id_tipo_consumo = :id_tipo_consumo');
        replacements.id_tipo_consumo = idTipoConsumoFiltro;
      }

      const whereClause = whereParts.join(' AND ');

      const unidadeInfo = await postgres.query(
        `SELECT
            cu.id,
            cu.unidades_bloco,
            cu.id_condominio,
            cu.bloco
          FROM "condominio-bh".tb_condominios_unidades cu
          WHERE cu.id = :id_unidade
            AND cu.id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id_unidade: idUnidade,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!unidadeInfo || unidadeInfo.length === 0) {
        return res.status(404).json({
          message: 'Unidade não encontrada para este condomínio.'
        });
      }

      const totalRows = await postgres.query(
        `SELECT COUNT(1)::int AS total
           FROM "condominio-bh".tb_consumo_registros cr
           INNER JOIN "condominio-bh"."tb-usuarios" tu
             ON tu.id = cr.id_usuario
           INNER JOIN "condominio-bh".tb_condominios_unidades cu
             ON cu.id_condominio = cr.id_condominio
            AND TRIM(LOWER(cu.unidades_bloco)) = TRIM(LOWER(COALESCE(tu.apartamento, '')))
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const data = await postgres.query(
        `SELECT
            cr.id,
            cr.id_tipo_consumo,
            ct.nome AS nome_tipo_consumo,
            cr.id_usuario,
            tu.nome AS nome_usuario,
            tu.sobrenome AS sobrenome_usuario,
            tu.apartamento,
            cr.competencia,
            cr.leitura_anterior,
            cr.leitura_atual,
            cr.consumo,
            cr.valor_unitario,
            cr.valor_total,
            cr.cobr_valor_minimo,
            cr.observacao,
            cr.status,
            cr.id_condominio,
            cr.id_usuario_cadastro,
            tu_cadastro.nome AS nome_usuario_cadastro,
            tu_cadastro.sobrenome AS sobrenome_usuario_cadastro,
            perfil_cadastro.nome AS descricao_perfil_usuario_cadastro,
            cr.origem_imagem,
            cr.created_at,
            cr.updated_at,
            cu.id AS id_unidade,
            cu.unidades_bloco AS unidade_bloco,
            cu.bloco AS unidade_bloco_torre
          FROM "condominio-bh".tb_consumo_registros cr
          INNER JOIN "condominio-bh"."tb-usuarios" tu
            ON tu.id = cr.id_usuario
          INNER JOIN "condominio-bh".tb_condominios_unidades cu
            ON cu.id_condominio = cr.id_condominio
           AND TRIM(LOWER(cu.unidades_bloco)) = TRIM(LOWER(COALESCE(tu.apartamento, '')))
          LEFT JOIN "condominio-bh".tb_consumo_tipo ct
            ON ct.id = cr.id_tipo_consumo
          LEFT JOIN "condominio-bh"."tb-usuarios" tu_cadastro
            ON tu_cadastro.id::text = cr.id_usuario_cadastro::text
          LEFT JOIN "condominio-bh".tb_sgw_perfil perfil_cadastro
            ON perfil_cadastro.id::text = tu_cadastro.tipo_perfil_id::text
          WHERE ${whereClause}
          ORDER BY cr.competencia DESC, cr.id DESC
          LIMIT :limit OFFSET :offset`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      const dataComImagem = data.map((item) => ({
        ...item,
        imagem_url: buildConsumoImagemProxyUrl(req, item.id, item.origem_imagem)
      }));

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        filtros: {
          id_unidade: idUnidade,
          status: statusFiltro,
          competencia: competenciaFiltro,
          id_tipo_consumo: idTipoConsumoFiltro
        },
        unidade: unidadeInfo[0],
        data: dataComImagem
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar lançamentos de consumo por unidade.',
        detail: error.message
      });
    }
  }

  async buscarConsumoRegistroPorId(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para consultar registro de consumo.'
        });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({
          message: 'Id do registro inválido.'
        });
      }

      const data = await postgres.query(
        `SELECT
            cr.id,
            cr.id_tipo_consumo,
            ct.nome AS nome_tipo_consumo,
            cr.id_usuario,
            tu.nome AS nome_usuario,
            cr.competencia,
            cr.leitura_anterior,
            cr.leitura_atual,
            cr.consumo,
            cr.valor_unitario,
            cr.valor_total,
            cr.cobr_valor_minimo,
            cr.observacao,
            cr.status,
            cr.id_condominio,
            cr.id_usuario_cadastro,
            cr.origem_imagem,
            cr.created_at,
            cr.updated_at
          FROM "condominio-bh".tb_consumo_registros cr
          LEFT JOIN "condominio-bh".tb_consumo_tipo ct
            ON ct.id = cr.id_tipo_consumo
          LEFT JOIN "condominio-bh"."tb-usuarios" tu
            ON tu.id = cr.id_usuario
          WHERE cr.id = :id
            AND cr.id_condominio = :id_condominio
            AND UPPER(COALESCE(cr.status, '')) = 'ATIVO'
          LIMIT 1`,
        {
          replacements: {
            id,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!data || data.length === 0) {
        return res.status(404).json({
          message: 'Registro de consumo não encontrado.'
        });
      }

      const registro = {
        ...data[0],
        imagem_url: buildConsumoImagemProxyUrl(req, data[0].id, data[0].origem_imagem)
      };

      return res.status(200).json({
        data: registro
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar registro de consumo.',
        detail: error.message
      });
    }
  }

  // Incidente 22/11/2026: path_avatar / origem_imagem / origem vindos do body
  // eram gravados livremente e depois servidos pelos proxies de imagem com o
  // token do Blob. Só vale vazio, a URL do próprio proxy ou um caminho do Blob
  // na área e no condomínio corretos (o mesmo que o proxy serviria).
  // Valor inválido é IGNORADO (removido do body: o handler mantém o atual ou
  // grava null), não recusado — o app reenvia o valor atual em todo save
  // (MeusDadosModal / ocorrências), e um 422 quebraria telas legítimas.
  // Retorna sempre null (mantido o nome por compatibilidade dos call sites).
  _erroCaminhoImagemBody(req, campo, area) {
    const body = req.body || {};
    if (!Object.prototype.hasOwnProperty.call(body, campo)) return null;
    const { idCondominio } = permissoes.escopoCondominio(req, body.id_condominio);
    const idRef = idCondominio || this._toInt(req.id_condominio, null);
    if (caminhoImagemValidoParaGravar(body[campo], { idCondominio: idRef, area })) return null;
    delete body[campo];
    console.warn(`[seguranca] Campo ${campo} ignorado: caminho de imagem fora do padrão do upload.`);
    waitUntil(registrarAuditoria({ req, acao: 'caminho_imagem_ignorado', entidade: area, detalhes: { campo } }));
    return null;
  }

  async criarConsumoRegistro(req, res) {
    try {
      const erroCaminhoImagem = this._erroCaminhoImagemBody(req, 'origem_imagem', 'consumo');
      if (erroCaminhoImagem) return res.status(422).json(erroCaminhoImagem);

      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para criar registro de consumo.'
        });
      }

      const idUsuarioCadastro = this._toInt(req.idcliente, null);
      if (!idUsuarioCadastro) {
        return res.status(403).json({
          message: 'Token sem id de usuário para registrar consumo.'
        });
      }

      const parseNumero = (value) => {
        if (value === undefined || value === null || String(value).trim() === '') {
          return null;
        }
        const parsed = Number(String(value).replace(',', '.'));
        return Number.isNaN(parsed) ? null : parsed;
      };

      const parseBoolean = (value, defaultValue = false) => {
        if (value === undefined || value === null || value === '') {
          return defaultValue;
        }

        if (typeof value === 'boolean') {
          return value;
        }

        const normalized = String(value).trim().toLowerCase();
        if (['true', '1', 'sim', 'yes'].includes(normalized)) {
          return true;
        }
        if (['false', '0', 'nao', 'não', 'no'].includes(normalized)) {
          return false;
        }
        return defaultValue;
      };

      const idTipoConsumo = this._toInt(req.body.id_tipo_consumo, null);
      const idUsuario = this._toInt(req.body.id_usuario, null);
      const idCondominioBody = this._toInt(req.body.id_condominio, null);
      const leituraAtual = parseNumero(req.body.leitura_atual);

      if (!idTipoConsumo || !idUsuario || !idCondominioBody || leituraAtual === null) {
        return res.status(400).json({
          message: 'Campos obrigatórios: id_tipo_consumo, id_condominio, id_usuario e leitura_atual.'
        });
      }

      if (idCondominioBody !== idCondominioToken) {
        return res.status(403).json({
          message: 'id_condominio do payload diferente do condomínio do token.'
        });
      }

      const competencia = this._normalizarTextoOuNull(req.body.competencia) || new Date().toISOString().slice(0, 10);
      const leituraAnterior = parseNumero(req.body.leitura_anterior);
      let consumo = parseNumero(req.body.consumo);
      const valorUnitario = parseNumero(req.body.valor_unitario);
      let valorTotal = parseNumero(req.body.valor_total);

      if (consumo === null && leituraAnterior !== null) {
        consumo = leituraAtual - leituraAnterior;
      }

      if (valorTotal === null && consumo !== null && valorUnitario !== null) {
        valorTotal = consumo * valorUnitario;
      }

      const created = await postgres.query(
        `INSERT INTO "condominio-bh".tb_consumo_registros (
            id_tipo_consumo,
            id_usuario,
            competencia,
            leitura_anterior,
            leitura_atual,
            consumo,
            valor_unitario,
            valor_total,
            cobr_valor_minimo,
            observacao,
            status,
            id_condominio,
            id_usuario_cadastro,
            origem_imagem,
            created_at,
            updated_at
          ) VALUES (
            :id_tipo_consumo,
            :id_usuario,
            :competencia::date,
            :leitura_anterior,
            :leitura_atual,
            :consumo,
            :valor_unitario,
            :valor_total,
            :cobr_valor_minimo,
            :observacao,
            :status,
            :id_condominio,
            :id_usuario_cadastro,
            :origem_imagem,
            now(),
            now()
          )
        RETURNING *`,
        {
          replacements: {
            id_tipo_consumo: idTipoConsumo,
            id_usuario: idUsuario,
            competencia,
            leitura_anterior: leituraAnterior,
            leitura_atual: leituraAtual,
            consumo,
            valor_unitario: valorUnitario,
            valor_total: valorTotal,
            cobr_valor_minimo: parseBoolean(req.body.cobr_valor_minimo, false),
            observacao: this._normalizarTextoOuNull(req.body.observacao),
            status: this._normalizarTextoOuNull(req.body.status) || 'ativo',
            id_condominio: idCondominioToken,
            id_usuario_cadastro: String(idUsuarioCadastro),
            origem_imagem: this._normalizarTextoOuNull(req.body.origem_imagem)
          }
        }
      );

      const registro = created[0][0];

      const arquivoImagem =
        req.files?.imagem?.[0] ||
        req.files?.foto?.[0] ||
        req.files?.arquivo?.[0] ||
        req.file ||
        null;

      if (arquivoImagem?.buffer) {
        try {
          const urlImagem = await this._uploadImagemBlob(arquivoImagem, idCondominioToken, `consumo/registros/${registro.id}`, null);

          await postgres.query(
            `UPDATE "condominio-bh".tb_consumo_registros
                SET origem_imagem = :origem_imagem,
                    updated_at = now()
              WHERE id = :id
                AND id_condominio = :id_condominio`,
            {
              replacements: {
                id: registro.id,
                id_condominio: idCondominioToken,
                origem_imagem: urlImagem
              },
              type: QueryTypes.UPDATE
            }
          );

          registro.origem_imagem = urlImagem;
        } catch (uploadError) {
          return res.status(500).json({
            message: 'Registro criado, mas falha ao salvar imagem.',
            detail: uploadError.message,
            data: registro
          });
        }
      }

      return res.status(201).json({
        message: 'Registro de consumo criado com sucesso.',
        data: registro
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao criar registro de consumo.',
        detail: error.message
      });
    }
  }

  async editarConsumoRegistro(req, res) {
    try {
      const erroCaminhoImagem = this._erroCaminhoImagemBody(req, 'origem_imagem', 'consumo');
      if (erroCaminhoImagem) return res.status(422).json(erroCaminhoImagem);

      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para editar registro de consumo.'
        });
      }

      const idUsuarioCadastro = this._toInt(req.idcliente, null);
      if (!idUsuarioCadastro) {
        return res.status(403).json({
          message: 'Token sem id de usuário para registrar edição de consumo.'
        });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({
          message: 'Id do registro inválido.'
        });
      }

      const parseNumero = (value) => {
        if (value === undefined || value === null || String(value).trim() === '') {
          return null;
        }
        const parsed = Number(String(value).replace(',', '.'));
        return Number.isNaN(parsed) ? null : parsed;
      };

      const parseBoolean = (value, defaultValue = false) => {
        if (value === undefined || value === null || value === '') {
          return defaultValue;
        }

        if (typeof value === 'boolean') {
          return value;
        }

        const normalized = String(value).trim().toLowerCase();
        if (['true', '1', 'sim', 'yes'].includes(normalized)) {
          return true;
        }
        if (['false', '0', 'nao', 'não', 'no'].includes(normalized)) {
          return false;
        }
        return defaultValue;
      };

      const idTipoConsumo = this._toInt(req.body.id_tipo_consumo, null);
      const idUsuario = this._toInt(req.body.id_usuario, null);
      const idCondominioBody = this._toInt(req.body.id_condominio, null);
      const leituraAtual = parseNumero(req.body.leitura_atual);

      if (!idTipoConsumo || !idUsuario || !idCondominioBody || leituraAtual === null) {
        return res.status(400).json({
          message: 'Campos obrigatórios: id_tipo_consumo, id_condominio, id_usuario e leitura_atual.'
        });
      }

      if (idCondominioBody !== idCondominioToken) {
        return res.status(403).json({
          message: 'id_condominio do payload diferente do condomínio do token.'
        });
      }

      const atual = await postgres.query(
        `SELECT id, status
           FROM "condominio-bh".tb_consumo_registros
          WHERE id = :id
            AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!atual || atual.length === 0) {
        return res.status(404).json({
          message: 'Registro de consumo não encontrado.'
        });
      }

      const statusPayload = this._getStatusConsumoPayload(req.body);
      const statusAtual = this._normalizarTextoOuNull(atual[0]?.status);
      const statusFinal = statusPayload || statusAtual || 'ativo';

      const competencia = this._normalizarTextoOuNull(req.body.competencia) || new Date().toISOString().slice(0, 10);
      const leituraAnterior = parseNumero(req.body.leitura_anterior);
      let consumo = parseNumero(req.body.consumo);
      const valorUnitario = parseNumero(req.body.valor_unitario);
      let valorTotal = parseNumero(req.body.valor_total);

      if (consumo === null && leituraAnterior !== null) {
        consumo = leituraAtual - leituraAnterior;
      }

      if (valorTotal === null && consumo !== null && valorUnitario !== null) {
        valorTotal = consumo * valorUnitario;
      }

      const updated = await postgres.query(
        `UPDATE "condominio-bh".tb_consumo_registros
            SET id_tipo_consumo = :id_tipo_consumo,
                id_usuario = :id_usuario,
                competencia = :competencia::date,
                leitura_anterior = :leitura_anterior,
                leitura_atual = :leitura_atual,
                consumo = :consumo,
                valor_unitario = :valor_unitario,
                valor_total = :valor_total,
                cobr_valor_minimo = :cobr_valor_minimo,
                observacao = :observacao,
                status = :status,
                id_usuario_cadastro = :id_usuario_cadastro,
                id_usuario_update = :id_usuario_update,
                origem_imagem = :origem_imagem,
                updated_at = now()
          WHERE id = :id
            AND id_condominio = :id_condominio
        RETURNING *`,
        {
          replacements: {
            id,
            id_tipo_consumo: idTipoConsumo,
            id_usuario: idUsuario,
            competencia,
            leitura_anterior: leituraAnterior,
            leitura_atual: leituraAtual,
            consumo,
            valor_unitario: valorUnitario,
            valor_total: valorTotal,
            cobr_valor_minimo: parseBoolean(req.body.cobr_valor_minimo, false),
            observacao: this._normalizarTextoOuNull(req.body.observacao),
            status: statusFinal,
            id_usuario_cadastro: String(idUsuarioCadastro),
            id_usuario_update: String(idUsuarioCadastro),
            origem_imagem: this._normalizarTextoOuNull(req.body.origem_imagem),
            id_condominio: idCondominioToken
          }
        }
      );

      if (!updated[0] || updated[0].length === 0) {
        return res.status(404).json({
          message: 'Registro de consumo não encontrado.'
        });
      }

      const registroAtualizado = updated[0][0];

      const arquivoImagem =
        req.files?.imagem?.[0] ||
        req.files?.foto?.[0] ||
        req.files?.arquivo?.[0] ||
        req.file ||
        null;

      if (arquivoImagem?.buffer) {
        try {
          const urlImagem = await this._uploadImagemBlob(
            arquivoImagem,
            idCondominioToken,
            `consumo/registros/${id}`,
            registroAtualizado.origem_imagem
          );

          await postgres.query(
            `UPDATE "condominio-bh".tb_consumo_registros
                SET origem_imagem = :origem_imagem,
                    updated_at = now()
              WHERE id = :id
                AND id_condominio = :id_condominio`,
            {
              replacements: {
                id,
                id_condominio: idCondominioToken,
                origem_imagem: urlImagem
              },
              type: QueryTypes.UPDATE
            }
          );

          registroAtualizado.origem_imagem = urlImagem;
        } catch (uploadError) {
          return res.status(500).json({
            message: 'Registro atualizado, mas falha ao salvar imagem.',
            detail: uploadError.message,
            data: registroAtualizado
          });
        }
      }

      return res.status(200).json({
        message: 'Registro de consumo atualizado com sucesso.',
        data: registroAtualizado
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao atualizar registro de consumo.',
        detail: error.message
      });
    }
  }

  async buscarImagemConsumoRegistro(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({ message: 'Token sem id_condominio.' });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Parâmetro id inválido.' });
      }

      const rows = await postgres.query(
        `SELECT origem_imagem
           FROM "condominio-bh".tb_consumo_registros
          WHERE id = :id
            AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: { id, id_condominio: idCondominioToken },
          type: QueryTypes.SELECT
        }
      );

      if (!rows || rows.length === 0) {
        return res.status(404).json({ message: 'Registro de consumo não encontrado.' });
      }

      const origemImagem = this._normalizarTextoOuNull(rows[0].origem_imagem);
      if (!origemImagem) {
        return res.status(404).json({ message: 'Registro não possui imagem anexada.' });
      }

      const blobUrl = resolveBlobUrl(origemImagem, { idCondominio: idCondominioToken, area: 'consumo' });
      if (!blobUrl) {
        return res.status(500).json({ message: 'Falha ao resolver URL da imagem no blob.' });
      }

      const blobToken = getBlobReadToken();
      if (!blobToken) {
        return res.status(500).json({ message: 'Token do Vercel Blob não configurado para leitura.' });
      }

      const blobResponse = await fetch(blobUrl, {
        headers: { Authorization: `Bearer ${blobToken}` },
        redirect: 'error'
      });

      if (!blobResponse.ok) {
        if (blobResponse.status === 404) {
          return res.status(404).json({ message: 'Imagem não encontrada no blob.' });
        }
        return res.status(502).json({
          message: 'Falha ao ler imagem no blob.',
          detail: `Blob retornou status ${blobResponse.status}.`
        });
      }

      const payload = await blobResponse.buffer();
      // Content-Type pela extensão (allowlist de imagens), nunca o do Blob.
      const contentType = contentTypeImagemSegura(blobUrl);
      const cacheControl = blobResponse.headers.get('cache-control') || 'private, max-age=300';
      const etag = blobResponse.headers.get('etag');

      res.set('Content-Type', contentType);
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Content-Disposition', 'inline');
      res.set('Cache-Control', cacheControl);
      if (etag) {
        res.set('ETag', etag);
      }

      return res.status(200).send(payload);
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar imagem do registro de consumo.',
        detail: error.message
      });
    }
  }

  async atualizarParcialConsumoRegistro(req, res) {
    try {
      const erroCaminhoImagem = this._erroCaminhoImagemBody(req, 'origem_imagem', 'consumo');
      if (erroCaminhoImagem) return res.status(422).json(erroCaminhoImagem);

      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para editar registro de consumo.'
        });
      }

      const idUsuarioCadastro = this._toInt(req.idcliente, null);
      if (!idUsuarioCadastro) {
        return res.status(403).json({
          message: 'Token sem id de usuário para registrar edição de consumo.'
        });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({
          message: 'Id do registro inválido.'
        });
      }

      const atual = await postgres.query(
        `SELECT *
           FROM "condominio-bh".tb_consumo_registros
          WHERE id = :id
            AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!atual || atual.length === 0) {
        return res.status(404).json({
          message: 'Registro de consumo não encontrado.'
        });
      }

      const parseNumero = (value) => {
        if (value === undefined || value === null || String(value).trim() === '') {
          return null;
        }
        const parsed = Number(String(value).replace(',', '.'));
        return Number.isNaN(parsed) ? null : parsed;
      };

      const parseBoolean = (value, defaultValue = null) => {
        if (value === undefined || value === null || value === '') {
          return defaultValue;
        }

        if (typeof value === 'boolean') {
          return value;
        }

        const normalized = String(value).trim().toLowerCase();
        if (['true', '1', 'sim', 'yes'].includes(normalized)) {
          return true;
        }
        if (['false', '0', 'nao', 'não', 'no'].includes(normalized)) {
          return false;
        }
        return defaultValue;
      };

      const registroAtual = atual[0];
      const idCondominioBody = this._toInt(req.body.id_condominio, null);
      if (idCondominioBody && idCondominioBody !== idCondominioToken) {
        return res.status(403).json({
          message: 'id_condominio do payload diferente do condomínio do token.'
        });
      }

      const idTipoConsumo = req.body.id_tipo_consumo !== undefined
        ? this._toInt(req.body.id_tipo_consumo, null)
        : this._toInt(registroAtual.id_tipo_consumo, null);
      const idUsuario = req.body.id_usuario !== undefined
        ? this._toInt(req.body.id_usuario, null)
        : this._toInt(registroAtual.id_usuario, null);

      let leituraAnterior = req.body.leitura_anterior !== undefined
        ? parseNumero(req.body.leitura_anterior)
        : parseNumero(registroAtual.leitura_anterior);
      let leituraAtual = req.body.leitura_atual !== undefined
        ? parseNumero(req.body.leitura_atual)
        : parseNumero(registroAtual.leitura_atual);
      let consumo = req.body.consumo !== undefined
        ? parseNumero(req.body.consumo)
        : parseNumero(registroAtual.consumo);
      let valorUnitario = req.body.valor_unitario !== undefined
        ? parseNumero(req.body.valor_unitario)
        : parseNumero(registroAtual.valor_unitario);
      let valorTotal = req.body.valor_total !== undefined
        ? parseNumero(req.body.valor_total)
        : parseNumero(registroAtual.valor_total);

      if (req.body.consumo === undefined && leituraAnterior !== null && leituraAtual !== null) {
        consumo = leituraAtual - leituraAnterior;
      }

      if (req.body.valor_total === undefined && consumo !== null && valorUnitario !== null) {
        valorTotal = consumo * valorUnitario;
      }

      const competencia = req.body.competencia !== undefined
        ? this._normalizarTextoOuNull(req.body.competencia)
        : registroAtual.competencia;

      const cobrValorMinimo = parseBoolean(req.body.cobr_valor_minimo, registroAtual.cobr_valor_minimo);
      const observacao = req.body.observacao !== undefined
        ? this._normalizarTextoOuNull(req.body.observacao)
        : registroAtual.observacao;
      const statusPayload = this._getStatusConsumoPayload(req.body);
      const status = statusPayload || registroAtual.status;
      const origemImagem = req.body.origem_imagem !== undefined
        ? this._normalizarTextoOuNull(req.body.origem_imagem)
        : registroAtual.origem_imagem;

      const updated = await postgres.query(
        `UPDATE "condominio-bh".tb_consumo_registros
            SET id_tipo_consumo = :id_tipo_consumo,
                id_usuario = :id_usuario,
                competencia = :competencia::date,
                leitura_anterior = :leitura_anterior,
                leitura_atual = :leitura_atual,
                consumo = :consumo,
                valor_unitario = :valor_unitario,
                valor_total = :valor_total,
                cobr_valor_minimo = :cobr_valor_minimo,
                observacao = :observacao,
                status = :status,
                id_usuario_cadastro = :id_usuario_cadastro,
                id_usuario_update = :id_usuario_update,
                origem_imagem = :origem_imagem,
                updated_at = now()
          WHERE id = :id
            AND id_condominio = :id_condominio
        RETURNING *`,
        {
          replacements: {
            id,
            id_tipo_consumo: idTipoConsumo,
            id_usuario: idUsuario,
            competencia,
            leitura_anterior: leituraAnterior,
            leitura_atual: leituraAtual,
            consumo,
            valor_unitario: valorUnitario,
            valor_total: valorTotal,
            cobr_valor_minimo: cobrValorMinimo,
            observacao,
            status,
            id_usuario_cadastro: String(idUsuarioCadastro),
            id_usuario_update: String(idUsuarioCadastro),
            origem_imagem: origemImagem,
            id_condominio: idCondominioToken
          }
        }
      );

      return res.status(200).json({
        message: 'Registro de consumo atualizado com sucesso.',
        data: updated[0][0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao atualizar parcialmente registro de consumo.',
        detail: error.message
      });
    }
  }

  async listarPerfis(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);

      if (!idPerfilToken) {
        return res.status(403).json({
          message: 'Token sem perfil para listar perfis.'
        });
      }

      let whereClause = 'p.status = true';
      const replacements = {};

      if (permissoes.ehSuperAdmin(req)) {
        // Super-admin pode ver (e atribuir) todos os perfis ativos.
      } else if (idPerfilToken === 1 || idPerfilToken === 3) {
        // Admin local e Síndico: não atribuem Admin.
        // Sindico: não pode ver Admin.
        whereClause += ' AND p.id NOT IN (:ids_bloqueados)';
        replacements.ids_bloqueados = [1];
      } else if (idPerfilToken === 4) {
        // Sub-Sindico: não pode ver Admin e Sindico.
        whereClause += ' AND p.id NOT IN (:ids_bloqueados)';
        replacements.ids_bloqueados = [1, 3];
      } else {
        // Demais perfis: não retorna nada.
        return res.status(200).json({
          total: 0,
          data: []
        });
      }

      const data = await postgres.query(
        `SELECT p.id, p.nome, p.status
           FROM "condominio-bh".tb_sgw_perfil p
          WHERE ${whereClause}
          ORDER BY p.id ASC`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      return res.status(200).json({
        total: data.length,
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar perfis.',
        detail: error.message
      });
    }
  }

  async listarPermissoesMenuPorPerfil(req, res) {
    try {
      if (!this._podeGerenciarPermissoesMenu(req)) {
        return res.status(403).json({
          message: 'Usuário sem permissão para gerenciar permissões de menu.'
        });
      }

      const idPerfil = this._toInt(req.params.id_perfil, null);
      if (!idPerfil) {
        return res.status(400).json({
          message: 'Parâmetro id_perfil inválido.'
        });
      }

      const perfil = await postgres.query(
        `SELECT id, nome, status
           FROM "condominio-bh".tb_sgw_perfil
          WHERE id = :id_perfil
          LIMIT 1`,
        {
          replacements: {
            id_perfil: idPerfil
          },
          type: QueryTypes.SELECT
        }
      );

      if (!perfil || perfil.length === 0) {
        return res.status(404).json({
          message: 'Perfil não encontrado.'
        });
      }

      const data = await postgres.query(
        `SELECT
            m.id,
            m.nome,
            m.rota,
            m.icone,
            m.nivel,
            m.id_menu_pai,
            m.ordem,
            m.status,
            COALESCE(pm.pode_ver, false) AS pode_ver,
            COALESCE(pm.pode_criar, false) AS pode_criar,
            COALESCE(pm.pode_editar, false) AS pode_editar,
            COALESCE(pm.pode_excluir, false) AS pode_excluir
          FROM "condominio-bh".tb_sgw_menu m
          LEFT JOIN (
            SELECT
              id_menu,
              BOOL_OR(COALESCE(pode_ver, false)) AS pode_ver,
              BOOL_OR(COALESCE(pode_criar, false)) AS pode_criar,
              BOOL_OR(COALESCE(pode_editar, false)) AS pode_editar,
              BOOL_OR(COALESCE(pode_excluir, false)) AS pode_excluir
            FROM "condominio-bh".tb_sgw_perfil_menu
            WHERE id_perfil = :id_perfil
            GROUP BY id_menu
          ) pm
            ON pm.id_menu = m.id
          WHERE m.status = true
          ORDER BY m.nivel ASC, m.ordem ASC, m.id ASC`,
        {
          replacements: {
            id_perfil: idPerfil
          },
          type: QueryTypes.SELECT
        }
      );

      return res.status(200).json({
        perfil: perfil[0],
        total: data.length,
        data: data.map((item) => ({
          id: this._toInt(item.id, null),
          nome: item.nome,
          rota: item.rota || null,
          icone: item.icone || null,
          nivel: this._toInt(item.nivel, 0),
          id_menu_pai: this._toInt(item.id_menu_pai, 0),
          ordem: this._toInt(item.ordem, 0),
          status: Boolean(item.status),
          pode_ver: Boolean(item.pode_ver),
          pode_criar: Boolean(item.pode_criar),
          pode_editar: Boolean(item.pode_editar),
          pode_excluir: Boolean(item.pode_excluir)
        }))
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar permissões de menu do perfil.',
        detail: error.message
      });
    }
  }

  async listarConfiguracaoPermissoesMenu(req, res) {
    try {
      if (!this._podeGerenciarPermissoesMenu(req)) {
        return res.status(403).json({
          message: 'Usuário sem permissão para gerenciar permissões de menu.'
        });
      }

      const idPerfilQuery = this._toInt(req.query.id_perfil, null);

      const perfis = await postgres.query(
        `SELECT id, nome, status
           FROM "condominio-bh".tb_sgw_perfil
          ORDER BY id ASC`,
        {
          type: QueryTypes.SELECT
        }
      );

      if (!perfis || perfis.length === 0) {
        return res.status(200).json({
          total_perfis: 0,
          total_menus: 0,
          perfil_selecionado: null,
          perfis: [],
          menus: []
        });
      }

      const perfilSelecionado =
        perfis.find((perfil) => this._toInt(perfil.id, null) === idPerfilQuery) || perfis[0];
      const idPerfilSelecionado = this._toInt(perfilSelecionado.id, null);

      const menus = await postgres.query(
        `SELECT
            m.id,
            m.nome,
            m.rota,
            m.icone,
            m.nivel,
            m.id_menu_pai,
            m.ordem,
            m.status,
            COALESCE(pm.pode_ver, false) AS pode_ver,
            COALESCE(pm.pode_criar, false) AS pode_criar,
            COALESCE(pm.pode_editar, false) AS pode_editar,
            COALESCE(pm.pode_excluir, false) AS pode_excluir
          FROM "condominio-bh".tb_sgw_menu m
          LEFT JOIN (
            SELECT
              id_menu,
              BOOL_OR(COALESCE(pode_ver, false)) AS pode_ver,
              BOOL_OR(COALESCE(pode_criar, false)) AS pode_criar,
              BOOL_OR(COALESCE(pode_editar, false)) AS pode_editar,
              BOOL_OR(COALESCE(pode_excluir, false)) AS pode_excluir
            FROM "condominio-bh".tb_sgw_perfil_menu
            WHERE id_perfil = :id_perfil
            GROUP BY id_menu
          ) pm
            ON pm.id_menu = m.id
          ORDER BY m.nivel ASC, m.ordem ASC, m.id ASC`,
        {
          replacements: {
            id_perfil: idPerfilSelecionado
          },
          type: QueryTypes.SELECT
        }
      );

      const mapMenus = new Map();

      for (const item of menus) {
        const idMenu = this._toInt(item.id, null);
        const idMenuPai = this._toInt(item.id_menu_pai, null);

        if (!idMenu) {
          continue;
        }

        mapMenus.set(idMenu, {
          id: idMenu,
          nome: item.nome,
          rota: item.rota || null,
          icone: item.icone || null,
          nivel: this._toInt(item.nivel, 0),
          id_menu_pai: idMenuPai,
          ordem: this._toInt(item.ordem, 0),
          status: Boolean(item.status),
          pode_ver: Boolean(item.pode_ver),
          pode_criar: Boolean(item.pode_criar),
          pode_editar: Boolean(item.pode_editar),
          pode_excluir: Boolean(item.pode_excluir),
          itens: []
        });
      }

      const raiz = [];

      for (const item of mapMenus.values()) {
        const idPai = this._toInt(item.id_menu_pai, null);
        const ehRaiz = !idPai || !mapMenus.has(idPai);

        if (ehRaiz) {
          raiz.push(item);
          continue;
        }

        mapMenus.get(idPai).itens.push(item);
      }

      const ordenarArvore = (lista) => {
        lista.sort((a, b) => {
          if (a.ordem !== b.ordem) {
            return a.ordem - b.ordem;
          }

          return a.id - b.id;
        });

        for (const item of lista) {
          if (item.itens.length > 0) {
            ordenarArvore(item.itens);
          }
        }
      };

      ordenarArvore(raiz);

      const perfisResponse = perfis.map((perfil) => ({
        id: this._toInt(perfil.id, null),
        nome: perfil.nome,
        status: Boolean(perfil.status)
      }));

      return res.status(200).json({
        total_perfis: perfisResponse.length,
        total_menus: mapMenus.size,
        perfil_selecionado: {
          id: idPerfilSelecionado,
          nome: perfilSelecionado.nome,
          status: Boolean(perfilSelecionado.status)
        },
        perfis: perfisResponse,
        menus: raiz
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao carregar configuração de permissões de menu.',
        detail: error.message
      });
    }
  }

  async substituirPermissoesMenuPorPerfil(req, res) {
    const transaction = await postgres.transaction();

    try {
      if (!this._podeGerenciarPermissoesMenu(req)) {
        await transaction.rollback();
        return res.status(403).json({
          message: 'Usuário sem permissão para gerenciar permissões de menu.'
        });
      }

      const idPerfil = this._toInt(req.params.id_perfil, null);
      if (!idPerfil) {
        await transaction.rollback();
        return res.status(400).json({
          message: 'Parâmetro id_perfil inválido.'
        });
      }

      const permissoesInput = Array.isArray(req.body.permissoes) ? req.body.permissoes : [];

      const menusAtivos = await postgres.query(
        `SELECT id
           FROM "condominio-bh".tb_sgw_menu
          WHERE status = true`,
        {
          type: QueryTypes.SELECT,
          transaction
        }
      );

      const idsMenuAtivos = new Set(menusAtivos.map((item) => this._toInt(item.id, null)));
      const upserts = [];

      for (const permissao of permissoesInput) {
        const idMenu = this._toInt(permissao?.id_menu, null);
        if (!idMenu || !idsMenuAtivos.has(idMenu)) {
          continue;
        }

        upserts.push({
          id_menu: idMenu,
          pode_ver: Boolean(permissao?.pode_ver),
          pode_criar: Boolean(permissao?.pode_criar),
          pode_editar: Boolean(permissao?.pode_editar),
          pode_excluir: Boolean(permissao?.pode_excluir)
        });
      }

      await postgres.query(
        `DELETE FROM "condominio-bh".tb_sgw_perfil_menu
          WHERE id_perfil = :id_perfil`,
        {
          replacements: {
            id_perfil: idPerfil
          },
          type: QueryTypes.DELETE,
          transaction
        }
      );

      for (const item of upserts) {
        await postgres.query(
          `INSERT INTO "condominio-bh".tb_sgw_perfil_menu (
              id_perfil,
              id_menu,
              pode_ver,
              pode_criar,
              pode_editar,
              pode_excluir
            ) VALUES (
              :id_perfil,
              :id_menu,
              :pode_ver,
              :pode_criar,
              :pode_editar,
              :pode_excluir
            )`,
          {
            replacements: {
              id_perfil: idPerfil,
              id_menu: item.id_menu,
              pode_ver: item.pode_ver,
              pode_criar: item.pode_criar,
              pode_editar: item.pode_editar,
              pode_excluir: item.pode_excluir
            },
            type: QueryTypes.INSERT,
            transaction
          }
        );
      }

      await transaction.commit();

      await registrarAuditoria({ req, acao: 'menu_permissoes_alteradas', entidade: 'perfil', entidadeId: req.params.id_perfil, detalhes: { total: Array.isArray(req.body?.permissoes) ? req.body.permissoes.length : null } });

      return res.status(200).json({
        message: 'Permissões de menu atualizadas com sucesso.',
        total: upserts.length
      });
    } catch (error) {
      await transaction.rollback();
      return res.status(500).json({
        message: 'Falha ao atualizar permissões de menu do perfil.',
        detail: error.message
      });
    }
  }

  async listarCondominios(req, res) {
    try {
      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 100);
      const offset = (page - 1) * pageSize;

      const whereParts = ['1 = 1'];
      const replacements = { limit: pageSize, offset };

      // Só o Admin lista todos os condomínios; os demais perfis veem apenas o
      // condomínio do próprio token.
      if (!permissoes.ehSuperAdmin(req)) {
        const idCondominioToken = this._toInt(req.id_condominio, null);
        if (!idCondominioToken) {
          return res.status(403).json({ message: 'Token sem id_condominio.' });
        }
        whereParts.push('c.id = :id_condominio_token');
        replacements.id_condominio_token = idCondominioToken;
      }

      if (req.query.q) {
        const q = String(req.query.q).trim();
        whereParts.push('(c.nome ILIKE :q OR c.email ILIKE :q OR c.telefone ILIKE :q)');
        replacements.q = `%${q}%`;
      }

      if (req.query.ativo !== undefined && req.query.ativo !== null && req.query.ativo !== '') {
        const ativoRaw = String(req.query.ativo).toLowerCase();
        const ativo = ativoRaw === 'true' || ativoRaw === '1';
        whereParts.push('c.ativo = :ativo');
        replacements.ativo = ativo;
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh"."tb-condominios" c
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const data = await postgres.query(
        `SELECT
            c.id,
            c.nome,
            c.cnpj,
            c.email,
            c.telefone,
            c.ativo,
            c.qtde_ap_andar,
            c.escrita_bloco,
            c.qtde_ap_bloco,
            c.qtde_blocos,
            c.modelo_fatura,
            c.created_at,
            c.updated_at,
            COALESCE(
              (
                SELECT array_to_json(
                         array_agg(
                           row_to_json(unidade_row)
                           ORDER BY unidade_row.bloco, unidade_row.unidade
                         )
                       )
                  FROM (
                    SELECT cu.id, cu.bloco, cu.unidades_bloco AS unidade, cu.baixar_boleto
                      FROM "condominio-bh".tb_condominios_unidades cu
                     WHERE cu.id_condominio = c.id
                  ) unidade_row
              ),
              '[]'::json
            ) AS unidades_bloco
          FROM "condominio-bh"."tb-condominios" c
          WHERE ${whereClause}
          ORDER BY c.id DESC
          LIMIT :limit OFFSET :offset`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar condomínios.',
        detail: error.message
      });
    }
  }

  async buscarCondominioPorId(req, res) {
    try {
      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id inválido.' });
      }

      if (!permissoes.ehSuperAdmin(req) && id !== this._toInt(req.id_condominio, null)) {
        return res.status(404).json({ message: 'Condomínio não encontrado.' });
      }

      const data = await postgres.query(
        `SELECT
            c.id,
            c.nome,
            c.cnpj,
            c.email,
            c.telefone,
            c.ativo,
            c.qtde_ap_andar,
            c.escrita_bloco,
            c.qtde_ap_bloco,
            c.qtde_blocos,
            c.modelo_fatura,
            c.created_at,
            c.updated_at,
            COALESCE(
              (
                SELECT array_to_json(
                         array_agg(
                           row_to_json(unidade_row)
                           ORDER BY unidade_row.bloco, unidade_row.unidade
                         )
                       )
                  FROM (
                    SELECT cu.id, cu.bloco, cu.unidades_bloco AS unidade, cu.baixar_boleto
                      FROM "condominio-bh".tb_condominios_unidades cu
                     WHERE cu.id_condominio = c.id
                  ) unidade_row
              ),
              '[]'::json
            ) AS unidades_bloco
          FROM "condominio-bh"."tb-condominios" c
          WHERE c.id = :id
          LIMIT 1`,
        {
          replacements: { id },
          type: QueryTypes.SELECT
        }
      );

      if (!data || data.length === 0) {
        return res.status(404).json({ message: 'Condomínio não encontrado.' });
      }

      return res.status(200).json({ data: data[0] });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar condomínio.',
        detail: error.message
      });
    }
  }

  async criarCondominio(req, res) {
    const transaction = await postgres.transaction();
    try {
      const cnpjNormalizado = req.body.cnpj ? String(req.body.cnpj).replace(/\D/g, '') : null;
      const emailNormalizado = String(req.body.email).trim().toLowerCase();
      const qtdeBlocosBody = req.body.qtde_blocos !== undefined ? req.body.qtde_blocos : req.body.qtde_bloco;
      const unidadesBloco = Array.isArray(req.body.unidades_bloco)
        ? req.body.unidades_bloco.map((item) => String(item).trim())
        : [];

      const insert = await postgres.query(
        `INSERT INTO "condominio-bh"."tb-condominios" (
            nome,
            cnpj,
            email,
            telefone,
            ativo,
            qtde_ap_andar,
            escrita_bloco,
            qtde_ap_bloco,
            qtde_blocos,
            modelo_fatura,
            created_at,
            updated_at
          ) VALUES (
            :nome,
            :cnpj,
            :email,
            :telefone,
            :ativo,
            :qtde_ap_andar,
            :escrita_bloco,
            :qtde_ap_bloco,
            :qtde_blocos,
            :modelo_fatura,
            now(),
            now()
          )
          RETURNING
            id,
            nome,
            cnpj,
            email,
            telefone,
            ativo,
            qtde_ap_andar,
            escrita_bloco,
            qtde_ap_bloco,
            qtde_blocos,
            modelo_fatura,
            created_at,
            updated_at`,
        {
          replacements: {
            nome: String(req.body.nome).trim(),
            cnpj: cnpjNormalizado,
            email: emailNormalizado,
            telefone: String(req.body.telefone).trim(),
            ativo: req.body.ativo !== undefined ? Boolean(req.body.ativo) : true,
            qtde_ap_andar: this._toInt(req.body.qtde_ap_andar, null),
            escrita_bloco: String(req.body.escrita_bloco).trim(),
            qtde_ap_bloco: this._toInt(req.body.qtde_ap_bloco, null),
            qtde_blocos: this._toInt(qtdeBlocosBody, null),
            modelo_fatura: String(req.body.modelo_fatura).trim()
          },
          transaction
        }
      );

      const idCondominio = insert[0][0].id;
      await this._sincronizarUnidadesCondominio(
        idCondominio,
        unidadesBloco,
        this._toInt(qtdeBlocosBody, null),
        transaction
      );

      const data = await this._buscarCondominioComUnidades(idCondominio, transaction);
      await transaction.commit();

      await registrarAuditoria({ req, acao: 'condominio_criado', entidade: 'condominio', entidadeId: null, detalhes: { nome: req.body?.nome || null } });

      return res.status(201).json({
        message: 'Condomínio criado com sucesso.',
        data
      });
    } catch (error) {
      await transaction.rollback();
      return res.status(500).json({
        message: 'Falha ao criar condomínio.',
        detail: error.message
      });
    }
  }

  async editarCondominio(req, res) {
    const transaction = await postgres.transaction();
    try {
      const id = this._toInt(req.params.id, null);
      if (!id) {
        await transaction.rollback();
        return res.status(400).json({ message: 'Id inválido.' });
      }

      // Gestores (rota exige 1/3/4) só editam o próprio condomínio.
      if (!permissoes.ehSuperAdmin(req) && id !== this._toInt(req.id_condominio, null)) {
        await transaction.rollback();
        return res.status(403).json({ message: 'Sem permissão para editar outro condomínio.' });
      }

      const qtdeBlocosBody = req.body.qtde_blocos !== undefined ? req.body.qtde_blocos : req.body.qtde_bloco;
      const unidadesBlocoInformadas = Array.isArray(req.body.unidades_bloco)
        ? req.body.unidades_bloco.map((item) => String(item).trim())
        : null;

      const atual = await postgres.query(
        `SELECT *
           FROM "condominio-bh"."tb-condominios"
          WHERE id = :id
          LIMIT 1`,
        {
          replacements: { id },
          type: QueryTypes.SELECT,
          transaction
        }
      );

      if (!atual || atual.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ message: 'Condomínio não encontrado.' });
      }

      const registroAtual = atual[0];

      const update = await postgres.query(
        `UPDATE "condominio-bh"."tb-condominios"
            SET nome = :nome,
                cnpj = :cnpj,
                email = :email,
                telefone = :telefone,
                ativo = :ativo,
                qtde_ap_andar = :qtde_ap_andar,
                escrita_bloco = :escrita_bloco,
                qtde_ap_bloco = :qtde_ap_bloco,
                qtde_blocos = :qtde_blocos,
                modelo_fatura = :modelo_fatura,
                updated_at = now()
          WHERE id = :id
          RETURNING
            id,
            nome,
            cnpj,
            email,
            telefone,
            ativo,
            qtde_ap_andar,
            escrita_bloco,
            qtde_ap_bloco,
            qtde_blocos,
            modelo_fatura,
            created_at,
            updated_at`,
        {
          replacements: {
            id,
            nome:
              req.body.nome !== undefined ? String(req.body.nome).trim() : String(registroAtual.nome || ''),
            cnpj:
              req.body.cnpj !== undefined
                ? String(req.body.cnpj || '').replace(/\D/g, '') || null
                : registroAtual.cnpj,
            email:
              req.body.email !== undefined
                ? String(req.body.email || '').trim().toLowerCase() || null
                : registroAtual.email,
            telefone:
              req.body.telefone !== undefined
                ? String(req.body.telefone || '').trim() || null
                : registroAtual.telefone,
            ativo: req.body.ativo !== undefined ? Boolean(req.body.ativo) : Boolean(registroAtual.ativo),
            qtde_ap_andar:
              req.body.qtde_ap_andar !== undefined
                ? this._toInt(req.body.qtde_ap_andar, null)
                : this._toInt(registroAtual.qtde_ap_andar, null),
            escrita_bloco:
              req.body.escrita_bloco !== undefined
                ? String(req.body.escrita_bloco || '').trim() || null
                : registroAtual.escrita_bloco,
            qtde_ap_bloco:
              req.body.qtde_ap_bloco !== undefined
                ? this._toInt(req.body.qtde_ap_bloco, null)
                : this._toInt(registroAtual.qtde_ap_bloco, null),
            qtde_blocos:
              qtdeBlocosBody !== undefined
                ? this._toInt(qtdeBlocosBody, null)
                : this._toInt(registroAtual.qtde_blocos, null),
            modelo_fatura:
              req.body.modelo_fatura !== undefined
                ? String(req.body.modelo_fatura || '').trim() || null
                : registroAtual.modelo_fatura
          },
          transaction
        }
      );

      if (unidadesBlocoInformadas) {
        const qtdeBlocosResolvida =
          qtdeBlocosBody !== undefined
            ? this._toInt(qtdeBlocosBody, null)
            : this._toInt(registroAtual.qtde_blocos, null);
        await this._sincronizarUnidadesCondominio(
          id,
          unidadesBlocoInformadas,
          qtdeBlocosResolvida,
          transaction
        );
      }

      const data = await this._buscarCondominioComUnidades(id, transaction);
      await transaction.commit();

      await registrarAuditoria({ req, acao: 'condominio_editado', entidade: 'condominio', entidadeId: req.params.id, detalhes: { campos: Object.keys(req.body || {}).slice(0, 30) } });

      return res.status(200).json({
        message: 'Condomínio atualizado com sucesso.',
        data
      });
    } catch (error) {
      await transaction.rollback();
      return res.status(500).json({
        message: 'Falha ao atualizar condomínio.',
        detail: error.message
      });
    }
  }

  async listarMenuDinamico(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);

      if (!idPerfilToken) {
        return res.status(403).json({
          message: 'Token sem perfil para listar menu.'
        });
      }

      const menus = await postgres.query(
        `SELECT
            m.id,
            m.nome,
            m.rota,
            m.icone,
            m.nivel,
            m.id_menu_pai,
            m.ordem,
            m.status,
            COALESCE(pm.pode_ver, false) AS pode_ver,
            COALESCE(pm.pode_criar, false) AS pode_criar,
            COALESCE(pm.pode_editar, false) AS pode_editar,
            COALESCE(pm.pode_excluir, false) AS pode_excluir
          FROM "condominio-bh".tb_sgw_menu m
          LEFT JOIN (
            SELECT
              id_menu,
              BOOL_OR(COALESCE(pode_ver, false)) AS pode_ver,
              BOOL_OR(COALESCE(pode_criar, false)) AS pode_criar,
              BOOL_OR(COALESCE(pode_editar, false)) AS pode_editar,
              BOOL_OR(COALESCE(pode_excluir, false)) AS pode_excluir
            FROM "condominio-bh".tb_sgw_perfil_menu
            WHERE id_perfil = :id_perfil
            GROUP BY id_menu
          ) pm
            ON pm.id_menu = m.id
          WHERE m.status = true
            AND EXISTS (
              SELECT 1
                FROM "condominio-bh".tb_sgw_perfil p
               WHERE p.id = :id_perfil
                 AND p.status = true
            )
          ORDER BY m.nivel ASC, m.ordem ASC, m.id ASC`,
        {
          replacements: {
            id_perfil: idPerfilToken
          },
          type: QueryTypes.SELECT
        }
      );

      const mapItens = new Map();

      for (const item of menus) {
        const idMenu = this._toInt(item.id, null);
        const idMenuPai = this._toInt(item.id_menu_pai, null);

        if (!idMenu) {
          continue;
        }

        mapItens.set(idMenu, {
          id: idMenu,
          nome: item.nome,
          rota: item.rota || null,
          icone: item.icone || null,
          nivel: this._toInt(item.nivel, 0),
          id_menu_pai: idMenuPai,
          ordem: this._toInt(item.ordem, 0),
          status: Boolean(item.status),
          pode_ver: Boolean(item.pode_ver),
          pode_criar: Boolean(item.pode_criar),
          pode_editar: Boolean(item.pode_editar),
          pode_excluir: Boolean(item.pode_excluir),
          itens: []
        });
      }

      const idsVisiveis = new Set();
      const idsVisiveisExplicitos = new Set();

      for (const item of mapItens.values()) {
        if (item.pode_ver) {
          idsVisiveis.add(item.id);
          idsVisiveisExplicitos.add(item.id);

          let idPai = this._toInt(item.id_menu_pai, null);
          while (idPai && mapItens.has(idPai) && !idsVisiveis.has(idPai)) {
            idsVisiveis.add(idPai);
            idPai = this._toInt(mapItens.get(idPai).id_menu_pai, null);
          }
        }
      }

      if (idsVisiveis.size === 0) {
        return res.status(200).json({
          total: 0,
          data: []
        });
      }

      const mapFiltrado = new Map();
      for (const idMenu of idsVisiveis.values()) {
        const item = mapItens.get(idMenu);
        if (!item) {
          continue;
        }

        mapFiltrado.set(idMenu, {
          ...item,
          // Todo item presente no payload final deve ser visível para o front.
          // Para nós herdados (pais), forçamos pode_ver=true para manter a árvore renderizável.
          pode_ver: true,
          pode_criar: idsVisiveisExplicitos.has(idMenu) ? item.pode_criar : false,
          pode_editar: idsVisiveisExplicitos.has(idMenu) ? item.pode_editar : false,
          pode_excluir: idsVisiveisExplicitos.has(idMenu) ? item.pode_excluir : false,
          permissao_herdada: !idsVisiveisExplicitos.has(idMenu),
          itens: []
        });
      }

      const raiz = [];

      for (const item of mapFiltrado.values()) {
        const idPai = this._toInt(item.id_menu_pai, null);
        const ehRaiz = !idPai || !mapFiltrado.has(idPai);

        if (ehRaiz) {
          raiz.push(item);
          continue;
        }

        mapFiltrado.get(idPai).itens.push(item);
      }

      const ordenarArvore = (lista) => {
        lista.sort((a, b) => {
          if (a.ordem !== b.ordem) {
            return a.ordem - b.ordem;
          }
          return a.id - b.id;
        });

        for (const item of lista) {
          if (item.itens.length > 0) {
            ordenarArvore(item.itens);
          }
        }
      };

      ordenarArvore(raiz);

      const contarItens = (lista) =>
        lista.reduce((acc, item) => acc + 1 + contarItens(item.itens || []), 0);

      const totalRetornado = contarItens(raiz);

      return res.status(200).json({
        total: totalRetornado,
        data: raiz
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar menu dinâmico.',
        detail: error.message
      });
    }
  }

  async listarDashboardTipos(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const ehMorador = idPerfilToken === 2;

      const status = true;
      const somenteAtivos = ['true', '1'].includes(String(status).trim().toLowerCase());

      const whereParts = ['1 = 1'];
      const replacements = {};

      if (somenteAtivos !== null) {
        whereParts.push('status = :status');
        replacements.status = somenteAtivos;
      }

      if (ehMorador) {
        whereParts.push('id = :id_tipo_ocorrencia');
        replacements.id_tipo_ocorrencia = 2;
      }

      const data = await postgres.query(
        `SELECT
            id,
            codigo,
            descricao,
            status,
            created_at
          FROM "condominio-bh".tb_dashboard_tipo
          WHERE ${whereParts.join(' AND ')}
          ORDER BY id ASC`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      return res.status(200).json({
        total: data.length,
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar tipos do dashboard.',
        detail: error.message
      });
    }
  }

  async listarDashboardEmpresas(req, res) {
    try {
      const tabelaExiste = await postgres.query(
        `SELECT EXISTS (
            SELECT 1
              FROM information_schema.tables
             WHERE table_schema = 'condominio-bh'
               AND table_name = 'tb_dashboard_empresas'
          ) AS existe`,
        {
          type: QueryTypes.SELECT
        }
      );

      if (!tabelaExiste[0]?.existe) {
        return res.status(200).json({
          total: 0,
          data: [],
          warning: 'Tabela tb_dashboard_empresas não encontrada no schema condominio-bh.'
        });
      }

      const data = await postgres.query(
        `SELECT
            id,
            empresa,
            status
          FROM "condominio-bh".tb_dashboard_empresas
          ORDER BY id ASC`,
        {
          type: QueryTypes.SELECT
        }
      );

      return res.status(200).json({
        total: data.length,
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar empresas do dashboard.',
        detail: error.message
      });
    }
  }

  async listarDashboardTitulos(req, res) {
    try {
      const data = await postgres.query(
        `SELECT
            id,
            titulo_descricao,
            status,
            id_tipo
          FROM "condominio-bh".tb_dashboard_titulo
          ORDER BY id ASC`,
        {
          type: QueryTypes.SELECT
        }
      );

      return res.status(200).json({
        total: data.length,
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar títulos do dashboard.',
        detail: error.message
      });
    }
  }

  async listarDashboardTitulosPorTipo(req, res) {
    try {
      const idTipo = this._toInt(req.params.id_tipo, null);
      if (!idTipo) {
        return res.status(400).json({
          message: 'Parâmetro id_tipo inválido.'
        });
      }

      const data = await postgres.query(
        `SELECT
            id,
            titulo_descricao,
            status,
            id_tipo
          FROM "condominio-bh".tb_dashboard_titulo
          WHERE id_tipo = :id_tipo
          ORDER BY id ASC`,
        {
          replacements: {
            id_tipo: idTipo
          },
          type: QueryTypes.SELECT
        }
      );

      return res.status(200).json({
        total: data.length,
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar títulos do dashboard por tipo.',
        detail: error.message
      });
    }
  }

  async buscarDashboardTipoPorId(req, res) {
    try {
      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id do tipo inválido.' });
      }

      const tipo = await postgres.query(
        `SELECT id, codigo, descricao, status, created_at
           FROM "condominio-bh".tb_dashboard_tipo
          WHERE id = :id
          LIMIT 1`,
        {
          replacements: { id },
          type: QueryTypes.SELECT
        }
      );

      if (!tipo || tipo.length === 0) {
        return res.status(404).json({ message: 'Tipo de dashboard não encontrado.' });
      }

      return res.status(200).json({ data: tipo[0] });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar tipo do dashboard.',
        detail: error.message
      });
    }
  }

  async criarDashboardTipo(req, res) {
    try {
      const codigo = String(req.body.codigo || '').trim().toUpperCase();
      const descricao = String(req.body.descricao || '').trim();
      const status = req.body.status === undefined ? true : Boolean(req.body.status);

      const existente = await postgres.query(
        `SELECT id
           FROM "condominio-bh".tb_dashboard_tipo
          WHERE upper(codigo) = :codigo
          LIMIT 1`,
        {
          replacements: { codigo },
          type: QueryTypes.SELECT
        }
      );

      if (existente && existente.length > 0) {
        return res.status(409).json({ message: 'Já existe tipo de dashboard com esse código.' });
      }

      const insert = await postgres.query(
        `INSERT INTO "condominio-bh".tb_dashboard_tipo (
            codigo,
            descricao,
            status,
            created_at
        ) VALUES (
            :codigo,
            :descricao,
            :status,
            now()
        )
        RETURNING id, codigo, descricao, status, created_at`,
        {
          replacements: {
            codigo,
            descricao,
            status
          }
        }
      );

      return res.status(201).json({
        message: 'Tipo de dashboard criado com sucesso.',
        data: insert[0][0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao criar tipo do dashboard.',
        detail: error.message
      });
    }
  }

  async editarDashboardTipo(req, res) {
    try {
      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id do tipo inválido.' });
      }

      const tipoAtual = await postgres.query(
        `SELECT id, codigo, descricao, status
           FROM "condominio-bh".tb_dashboard_tipo
          WHERE id = :id
          LIMIT 1`,
        {
          replacements: { id },
          type: QueryTypes.SELECT
        }
      );

      if (!tipoAtual || tipoAtual.length === 0) {
        return res.status(404).json({ message: 'Tipo de dashboard não encontrado.' });
      }

      const atual = tipoAtual[0];
      const codigo =
        req.body.codigo !== undefined ? String(req.body.codigo || '').trim().toUpperCase() : atual.codigo;
      const descricao =
        req.body.descricao !== undefined ? String(req.body.descricao || '').trim() : atual.descricao;
      const status = req.body.status !== undefined ? Boolean(req.body.status) : Boolean(atual.status);

      const existente = await postgres.query(
        `SELECT id
           FROM "condominio-bh".tb_dashboard_tipo
          WHERE upper(codigo) = :codigo
            AND id <> :id
          LIMIT 1`,
        {
          replacements: { codigo, id },
          type: QueryTypes.SELECT
        }
      );

      if (existente && existente.length > 0) {
        return res.status(409).json({ message: 'Já existe tipo de dashboard com esse código.' });
      }

      const update = await postgres.query(
        `UPDATE "condominio-bh".tb_dashboard_tipo
            SET codigo = :codigo,
                descricao = :descricao,
                status = :status
          WHERE id = :id
        RETURNING id, codigo, descricao, status, created_at`,
        {
          replacements: {
            id,
            codigo,
            descricao,
            status
          }
        }
      );

      return res.status(200).json({
        message: 'Tipo de dashboard atualizado com sucesso.',
        data: update[0][0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao editar tipo do dashboard.',
        detail: error.message
      });
    }
  }

  async excluirDashboardTipo(req, res) {
    try {
      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id do tipo inválido.' });
      }

      const update = await postgres.query(
        `UPDATE "condominio-bh".tb_dashboard_tipo
            SET status = false
          WHERE id = :id
        RETURNING id, codigo, descricao, status, created_at`,
        {
          replacements: { id }
        }
      );

      if (!update[0] || update[0].length === 0) {
        return res.status(404).json({ message: 'Tipo de dashboard não encontrado.' });
      }

      return res.status(200).json({
        message: 'Tipo de dashboard desativado com sucesso.',
        data: update[0][0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao desativar tipo do dashboard.',
        detail: error.message
      });
    }
  }

  async listarDashboardRegistros(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idUsuarioToken = this._toInt(req.idcliente, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);
      const ehMorador = idPerfilToken === 2;

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 100);
      const offset = (page - 1) * pageSize;
      const exibicaoDashboard = this._toInt(req.query.exibicao_dashboard, null);
      const podeVerDashboardCondominial = ehMorador && exibicaoDashboard === 1;

      const whereParts = ['1 = 1'];
      const replacements = {};

      if (!ehAdmin) {
        if (!idCondominioToken) {
          return res.status(403).json({
            message: 'Token sem id_condominio para listar registros do dashboard.'
          });
        }

        whereParts.push('dr.id_condominio = :id_condominio_token');
        replacements.id_condominio_token = idCondominioToken;

        if (ehMorador && !podeVerDashboardCondominial) {
          if (!idUsuarioToken) {
            return res.status(403).json({
              message: 'Token sem id de usuário para listar registros do dashboard do morador.'
            });
          }

          whereParts.push('dr.id_usuario = :id_usuario_token');
          replacements.id_usuario_token = idUsuarioToken;
        }
      }

      const tipo = this._toInt(req.query.tipo, null);
      if (tipo !== null) {
        whereParts.push('dr.tipo = :tipo');
        replacements.tipo = tipo;
      }

      const statusFiltro = req.query.status !== undefined ? String(req.query.status).trim() : '';

      if (statusFiltro !== '') {
        const statusTokens = [...new Set(
          statusFiltro
            .split(',')
            .map((item) => item.trim().toLowerCase())
            .filter((item) => item !== '')
        )];

        if (statusTokens.length > 0) {
          whereParts.push('lower(dr.status) IN (:status_list)');
          replacements.status_list = statusTokens;
        }
      } else if (exibicaoDashboard === 1) {
        whereParts.push("lower(dr.status) = 'ativo'");
      }

      if (exibicaoDashboard !== null) {
        whereParts.push('dr.exibicao_dashboard = :exibicao_dashboard');
        replacements.exibicao_dashboard = exibicaoDashboard;
      }

      if (req.query.origem !== undefined && String(req.query.origem).trim() !== '') {
        whereParts.push('dr.origem = :origem');
        replacements.origem = String(req.query.origem).trim();
      }

      const termoBuscaDashboard =
        req.query.q !== undefined && String(req.query.q).trim() !== ''
          ? String(req.query.q).trim()
          : req.query.titulo !== undefined && String(req.query.titulo).trim() !== ''
            ? String(req.query.titulo).trim()
            : null;

      if (termoBuscaDashboard) {
        whereParts.push('(dr.titulo ILIKE :q OR dr.descricao ILIKE :q)');
        replacements.q = `%${termoBuscaDashboard}%`;
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh".tb_dashboard_registro dr
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const data = await postgres.query(
        `SELECT
            dr.id,
            dr.tipo,
            dt.codigo AS tipo_codigo,
            dt.descricao AS tipo_descricao,
            dr.titulo,
            dr.descricao,
            dr.status,
            dr.data_inicio,
            dr.data_fim,
            dr.data_referencia,
            dr.id_referencia,
            dr.origem,
            dr.prioridade,
            dr.exibicao_dashboard,
            dr.id_usuario,
            tu.nome AS usuario_nome,
            tu.sobrenome AS usuario_sobrenome,
            TRIM(COALESCE(tu.nome, '') || ' ' || COALESCE(tu.sobrenome, '')) AS usuario_nome_completo,
            COALESCE(dr.apartamento, tu.apartamento) AS apartamento,
            COALESCE(dr.bloco, tu.bloco) AS bloco,
            dr.empresa_entrega,
            de.empresa AS empresa_entrega_nome,
            dr.id_condominio,
            c.nome AS nome_condominio,
            c.escrita_bloco,
            c.qtde_ap_bloco,
            c.modelo_fatura,
            c.qtde_blocos,
            dr.origem,
            dr.created_at,
            dr.updated_at
          FROM "condominio-bh".tb_dashboard_registro dr
          LEFT JOIN "condominio-bh".tb_dashboard_tipo dt
             ON dt.id = dr.tipo
          LEFT JOIN "condominio-bh".tb_dashboard_empresas de
             ON de.id = CASE
               WHEN dr.empresa_entrega::text ~ '^[0-9]+$' THEN dr.empresa_entrega::int
               ELSE NULL
             END
           LEFT JOIN "condominio-bh"."tb-usuarios" tu
             ON tu.id = dr.id_usuario
          LEFT JOIN "condominio-bh"."tb-condominios" c
             ON c.id = dr.id_condominio
          WHERE ${whereClause}
          ORDER BY dr.prioridade DESC, dr.data_referencia DESC, dr.id DESC
          LIMIT :limit OFFSET :offset`,
        {
          replacements: {
            ...replacements,
            limit: pageSize,
            offset
          },
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      const dataComImagem = data.map((item) => ({
        ...item,
        imagem_url: buildDashboardImagemProxyUrl(req, item.id, item.origem),
        status_label: this._statusLabelDashboardRegistro(item.status)
      }));

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        data: dataComImagem
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar registros do dashboard.',
        detail: error.message
      });
    }
  }

  async buscarDashboardRegistroPorId(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idUsuarioToken = this._toInt(req.idcliente, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);
      const ehMorador = idPerfilToken === 2;

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id do registro inválido.' });
      }

      const whereParts = ['dr.id = :id'];
      const replacements = { id };

      if (!ehAdmin) {
        if (!idCondominioToken) {
          return res.status(403).json({
            message: 'Token sem id_condominio para buscar registro do dashboard.'
          });
        }

        whereParts.push('dr.id_condominio = :id_condominio_token');
        replacements.id_condominio_token = idCondominioToken;

        if (ehMorador) {
          if (!idUsuarioToken) {
            return res.status(403).json({
              message: 'Token sem id de usuário para buscar registro do dashboard do morador.'
            });
          }

          whereParts.push('dr.id_usuario = :id_usuario_token');
          replacements.id_usuario_token = idUsuarioToken;
        }
      }

      const registro = await postgres.query(
        `SELECT
            dr.id,
            dr.tipo,
            dt.codigo AS tipo_codigo,
            dt.descricao AS tipo_descricao,
            dr.titulo,
            dr.descricao,
            dr.status,
            dr.data_inicio,
            dr.data_fim,
            dr.data_referencia,
            dr.id_referencia,
            dr.origem,
            dr.prioridade,
            dr.exibicao_dashboard,
            dr.id_usuario,
            tu.nome AS usuario_nome,
            tu.sobrenome AS usuario_sobrenome,
            TRIM(COALESCE(tu.nome, '') || ' ' || COALESCE(tu.sobrenome, '')) AS usuario_nome_completo,
            COALESCE(dr.apartamento, tu.apartamento) AS apartamento,
            COALESCE(dr.bloco, tu.bloco) AS bloco,
            dr.empresa_entrega,
            de.empresa AS empresa_entrega_nome,
            dr.id_condominio,
            c.nome AS nome_condominio,
            c.escrita_bloco,
            c.qtde_ap_bloco,
            c.modelo_fatura,
            c.qtde_blocos,
            dr.origem,
            dr.created_at,
            dr.updated_at
          FROM "condominio-bh".tb_dashboard_registro dr
          LEFT JOIN "condominio-bh".tb_dashboard_tipo dt
             ON dt.id = dr.tipo
          LEFT JOIN "condominio-bh".tb_dashboard_empresas de
             ON de.id = CASE
               WHEN dr.empresa_entrega::text ~ '^[0-9]+$' THEN dr.empresa_entrega::int
               ELSE NULL
             END
           LEFT JOIN "condominio-bh"."tb-usuarios" tu
             ON tu.id = dr.id_usuario
          LEFT JOIN "condominio-bh"."tb-condominios" c
             ON c.id = dr.id_condominio
          WHERE ${whereParts.join(' AND ')}
          LIMIT 1`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      if (!registro || registro.length === 0) {
        return res.status(404).json({ message: 'Registro de dashboard não encontrado.' });
      }

      return res.status(200).json({
        data: {
          ...registro[0],
          imagem_url: buildDashboardImagemProxyUrl(req, registro[0].id, registro[0].origem),
          status_label: this._statusLabelDashboardRegistro(registro[0].status)
        }
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar registro do dashboard.',
        detail: error.message
      });
    }
  }

  async criarDashboardRegistro(req, res) {
    let transaction;
    try {
      const erroCaminhoImagem = this._erroCaminhoImagemBody(req, 'origem', 'dashboard');
      if (erroCaminhoImagem) return res.status(422).json(erroCaminhoImagem);

      transaction = await postgres.transaction();

      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const idUsuarioToken = this._toInt(req.idcliente, null);
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);
      const ehMorador = idPerfilToken === 2;

      const idCondominioRequest = this._toInt(
        req.body.id_condominio !== undefined
          ? req.body.id_condominio
          : req.body.condominio_id !== undefined
            ? req.body.condominio_id
            : req.body.encomenda_condominio_id,
        null
      );

      // Só o super-admin escolhe o condomínio pelo body; os demais ficam no do token
      // (antes, token sem id_condominio caía no id do body).
      const idCondominioFinal = ehAdmin ? idCondominioRequest : idCondominioToken;

      if (!ehAdmin && !idCondominioToken) {
        await transaction.rollback();
        return res.status(403).json({ message: 'Token sem id_condominio para criar registro do dashboard.' });
      }

      // Datas chegam cruas ao INSERT: objeto/array viraria erro SQL (500).
      const camposDataInvalidos = ['data_inicio', 'data_fim', 'data_referencia'].filter((campo) => {
        const valor = req.body[campo];
        return valor !== undefined && valor !== null && typeof valor !== 'string' && typeof valor !== 'number';
      });
      if (camposDataInvalidos.length > 0) {
        await transaction.rollback();
        return res.status(400).json({ message: `Parâmetro inválido: ${camposDataInvalidos.join(', ')}.` });
      }

      if (!idCondominioFinal) {
        return res.status(400).json({
          message: 'id_condominio não informado no token/body para criar registro do dashboard.'
        });
      }

      const idUsuarioFinal = ehMorador
        ? idUsuarioToken
        : this._toInt(req.body.id_usuario, idUsuarioToken);

      if (ehMorador && !idUsuarioFinal) {
        await transaction.rollback();
        return res.status(403).json({
          message: 'Token sem id de usuário para criar registro do dashboard do morador.'
        });
      }

      const apartamentoFinal =
        req.body.apartamento !== undefined
          ? String(req.body.apartamento || '').trim() || null
          : req.body.encomenda_apartamento !== undefined
            ? String(req.body.encomenda_apartamento || '').trim() || null
            : null;

      const blocoFinal =
        req.body.bloco !== undefined
          ? String(req.body.bloco || '').trim() || null
          : req.body.encomenda_bloco !== undefined
            ? String(req.body.encomenda_bloco || '').trim() || null
            : null;

      const empresaEntregaFinal =
        req.body.empresa_entrega !== undefined
          ? String(req.body.empresa_entrega || '').trim() || null
          : null;

      const tipoRegistro = this._toInt(req.body.tipo, 0);
      const enviarEmailNotificacao = ['1', 1, true, 'true'].includes(req.body.enviar_email);

      const insert = await postgres.query(
        `INSERT INTO "condominio-bh".tb_dashboard_registro (
            tipo,
            titulo,
            descricao,
            status,
            data_inicio,
            data_fim,
            data_referencia,
            id_referencia,
            origem,
            prioridade,
            exibicao_dashboard,
            id_usuario,
            apartamento,
            bloco,
            empresa_entrega,
            id_condominio,
            created_at,
            updated_at
        ) VALUES (
            :tipo,
            :titulo,
            :descricao,
            :status,
            :data_inicio,
            :data_fim,
            :data_referencia,
            :id_referencia,
            :origem,
            :prioridade,
            :exibicao_dashboard,
            :id_usuario,
            :apartamento,
            :bloco,
            :empresa_entrega,
            :id_condominio,
            now(),
            now()
        )
        RETURNING *`,
        {
          replacements: {
            tipo: tipoRegistro,
            titulo: String(req.body.titulo || '').trim(),
            descricao: req.body.descricao ? String(req.body.descricao).trim() : null,
            status: req.body.status ? String(req.body.status).trim() : 'ativo',
            data_inicio: req.body.data_inicio || null,
            data_fim: req.body.data_fim || null,
            data_referencia: req.body.data_referencia || new Date(),
            id_referencia: this._toInt(req.body.id_referencia, null),
            origem: req.body.origem ? String(req.body.origem).trim() : null,
            prioridade: this._toInt(req.body.prioridade, 0),
            exibicao_dashboard: this._toInt(req.body.exibicao_dashboard, 1),
            id_usuario: idUsuarioFinal,
            apartamento: apartamentoFinal,
            bloco: blocoFinal,
            empresa_entrega: empresaEntregaFinal,
            id_condominio: idCondominioFinal
          },
          transaction
        }
      );

      const registroCriado = insert?.[0]?.[0];
      const idCodigoRegistro = this._toInt(registroCriado?.id, null);

      if (tipoRegistro === 3) {
        const tipoNotificacaoRows = await postgres.query(
          `SELECT id
           FROM "condominio-bh".tb_notificacao_tipo
          WHERE codigo::text = '8' OR id = 8
          ORDER BY CASE WHEN codigo::text = '8' THEN 0 ELSE 1 END
          LIMIT 1`,
          {
            type: QueryTypes.SELECT,
            transaction
          }
        );

        const idNotificacaoTipo = this._toInt(tipoNotificacaoRows?.[0]?.id, null);
        if (!idNotificacaoTipo) {
          throw new Error('Tipo de notificação 8 não encontrado na tb_notificacao_tipo.');
        }

        const idUsuarioPedidoInicial = this._toInt(
          registroCriado?.id_usuario ??
          req.body.id_usuario_pedido ??
          req.body.id_usuario_encomenda ??
          req.body.id_usuario_destino,
          null
        );

        const idsUsuariosDestino = new Set();
        if (idUsuarioPedidoInicial) {
          idsUsuariosDestino.add(idUsuarioPedidoInicial);
        }

        if (apartamentoFinal) {
          const usuarioPedidoRows = await postgres.query(
            `SELECT id
             FROM "condominio-bh"."tb-usuarios"
            WHERE id_condominio = :id_condominio
              AND COALESCE(apartamento, '') = :apartamento
              AND (:bloco IS NULL OR COALESCE(bloco, '') = :bloco)
            ORDER BY id DESC`,
            {
              replacements: {
                id_condominio: idCondominioFinal,
                apartamento: apartamentoFinal,
                bloco: blocoFinal
              },
              type: QueryTypes.SELECT,
              transaction
            }
          );

          for (const row of usuarioPedidoRows || []) {
            const idUsuarioMorador = this._toInt(row?.id, null);
            if (idUsuarioMorador) {
              idsUsuariosDestino.add(idUsuarioMorador);
            }
          }
        }

        const idUsuarioRegistrando = this._toInt(idUsuarioToken, null);
        if (!idUsuarioRegistrando) {
          throw new Error('Usuário do token não identificado para salvar notificação.');
        }

        let empresaEntregaMensagem = empresaEntregaFinal;
        if (empresaEntregaFinal && /^\d+$/.test(String(empresaEntregaFinal))) {
          const empresaRows = await postgres.query(
            `SELECT empresa
               FROM "condominio-bh".tb_dashboard_empresas
              WHERE id = :id
              LIMIT 1`,
            {
              replacements: {
                id: this._toInt(empresaEntregaFinal, null)
              },
              type: QueryTypes.SELECT,
              transaction
            }
          );

          const nomeEmpresa = this._normalizarTextoOuNull(empresaRows?.[0]?.empresa);
          if (nomeEmpresa) {
            empresaEntregaMensagem = nomeEmpresa;
          }
        }

        const mensagemNotificacao = [
          'Nova ocorrência registrada',
          apartamentoFinal ? `apto ${apartamentoFinal}` : null,
          blocoFinal ? `bloco ${blocoFinal}` : null,
          empresaEntregaMensagem ? `empresa ${empresaEntregaMensagem}` : null
        ]
          .filter((item) => item)
          .join(' - ');

        if (idsUsuariosDestino.size === 0) {
          throw new Error('Nenhum morador destinatário encontrado para salvar notificação.');
        }

        for (const idUsuarioDestino of idsUsuariosDestino) {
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
                id_notificacao_tipo: idNotificacaoTipo,
                id_usuario: idUsuarioDestino,
                mensagem: mensagemNotificacao,
                id_usuario_pedido: idUsuarioRegistrando,
                id_condominio: idCondominioFinal,
                id_codigo: idCodigoRegistro
              },
              transaction
            }
          );
        }

        const resultadoPush = await pushNotificationService.enviarParaUsuarios(
          Array.from(idsUsuariosDestino),
          {
            title: '📦 Nova encomenda!',
            body: 'Seu pacote chegou na portaria.',
            sound: 'default',
            data: {
              tipo: 'encomenda',
              id: idCodigoRegistro,
              rota: '/encomendas'
            }
          }
        );

        if (resultadoPush?.invalid?.length > 0) {
          // Não interrompe o fluxo principal quando há token inválido.
          console.warn('[push][encomenda] tokens inválidos:', resultadoPush.invalid);
        }
      }

      await transaction.commit();

      // Email aos moradores do apartamento quando encomenda é registrada
      if (tipoRegistro === 3 && apartamentoFinal) {
        waitUntil((async () => {
          try {
            const moradores = await postgres.query(
              `SELECT tu.email
                 FROM "condominio-bh"."tb-usuarios" tu
                WHERE tu.id_condominio = :id_condominio
                  AND COALESCE(tu.apartamento, '') = :apartamento
                  AND (:bloco IS NULL OR COALESCE(tu.bloco, '') = :bloco)
                  AND tu.email IS NOT NULL AND tu.email <> ''
                  AND COALESCE(tu.status, '') IN ('ativo', 'Ativo')`,
              {
                replacements: { id_condominio: idCondominioFinal, apartamento: apartamentoFinal, bloco: blocoFinal },
                type: QueryTypes.SELECT
              }
            );

            const emailsMoradores = [...new Set(moradores.map((r) => r.email).filter(Boolean))];
            if (emailsMoradores.length === 0) return;

            const [condominioRow] = await postgres.query(
              `SELECT nome FROM "condominio-bh"."tb-condominios" WHERE id = :id LIMIT 1`,
              { replacements: { id: idCondominioFinal }, type: QueryTypes.SELECT }
            );

            await despacharEmailReserva({
              _id_agenda: registroCriado?.id,
              template: 'encomenda_notificacao',
              emails: emailsMoradores,
              encomenda: {
                apartamento: apartamentoFinal || '',
                bloco: blocoFinal || '',
                empresa_entrega: empresaEntregaFinal || '',
                titulo: String(registroCriado?.titulo || ''),
                condominio_nome: condominioRow?.nome || ''
              }
            });
          } catch (emailErr) {
            console.error('[emailDispatch] Erro encomenda:', emailErr?.message);
          }
        })());
      }

      // Notificação por e-mail acionada pelo switch "Notificar ... por E-mail" da tela
      // Encomenda (tipo 3) já tem o e-mail dedicado acima, filtrado por unidade — não duplicar com o genérico
      if (enviarEmailNotificacao && tipoRegistro !== 3) {
        console.log(
          `[emailDispatch][dashboard-registro] Disparo solicitado — registro=${idCodigoRegistro} id_usuario_autor=${idUsuarioFinal} id_condominio=${idCondominioFinal}`
        );

        waitUntil((async () => {
          try {
            const autorRows = await postgres.query(
              `SELECT tipo_perfil_id
                 FROM "condominio-bh"."tb-usuarios"
                WHERE id = :id AND id_condominio = :id_condominio
                LIMIT 1`,
              {
                replacements: { id: idUsuarioFinal, id_condominio: idCondominioFinal },
                type: QueryTypes.SELECT
              }
            );
            const idPerfilAutor = this._toInt(autorRows?.[0]?.tipo_perfil_id, null);

            // Morador cria → avisa Síndico/Sub-Síndico; demais perfis criam → avisa Moradores
            const perfisDestino = idPerfilAutor === 2 ? ['3', '4'] : ['2'];

            const destinatarios = await postgres.query(
              `SELECT DISTINCT email
                 FROM "condominio-bh"."tb-usuarios"
                WHERE id_condominio = :id_condominio
                  AND COALESCE(tipo_perfil_id::text, '0') IN (:perfis)
                  AND email IS NOT NULL AND email <> ''
                  AND COALESCE(status, '') IN ('ativo', 'Ativo')`,
              {
                replacements: { id_condominio: idCondominioFinal, perfis: perfisDestino },
                type: QueryTypes.SELECT
              }
            );

            console.log(
              `[emailDispatch][dashboard-registro] id_perfil_autor=${idPerfilAutor ?? 'null'} perfis_destino=[${perfisDestino.join(',')}] destinatarios_encontrados=${destinatarios.length}`
            );

            const emailsDestino = [...new Set(destinatarios.map((d) => d.email).filter(Boolean))];
            if (emailsDestino.length === 0) {
              console.warn(
                `[emailDispatch][dashboard-registro] Nenhum destinatário ativo com e-mail para perfis [${perfisDestino.join(',')}] no condomínio ${idCondominioFinal} — e-mail não disparado.`
              );
              return;
            }

            const [tipoRow] = await postgres.query(
              `SELECT descricao FROM "condominio-bh".tb_dashboard_tipo WHERE id = :id LIMIT 1`,
              { replacements: { id: tipoRegistro }, type: QueryTypes.SELECT }
            );
            const [condominioRow] = await postgres.query(
              `SELECT nome FROM "condominio-bh"."tb-condominios" WHERE id = :id LIMIT 1`,
              { replacements: { id: idCondominioFinal }, type: QueryTypes.SELECT }
            );

            // Unidade de origem só faz sentido quando quem criou o registro é Morador
            const dadosUnidade = idPerfilAutor === 2
              ? {
                  unidade_bloco: this._normalizarTextoOuNull(req.body.unidade_bloco),
                  unidade_apartamento: this._normalizarTextoOuNull(req.body.unidade_apartamento),
                  unidade_label_bloco: this._normalizarTextoOuNull(req.body.unidade_label_bloco)
                }
              : {};

            await despacharEmail({
              _ref: `dashboard_registro_${registroCriado?.id}`,
              template: 'dashboard_registro_notificacao',
              emails: emailsDestino,
              registro: {
                titulo: String(registroCriado?.titulo || ''),
                tipo: tipoRow?.descricao || '',
                descricao: String(registroCriado?.descricao || ''),
                condominio_nome: condominioRow?.nome || '',
                ...dadosUnidade
              }
            });
          } catch (emailErr) {
            console.error('[emailDispatch] Erro registro dashboard:', emailErr?.message);
          }
        })());
      }

      const arquivoImagem =
        req.files?.imagem?.[0] ||
        req.files?.foto?.[0] ||
        req.files?.arquivo?.[0] ||
        req.file ||
        null;

      if (arquivoImagem?.buffer && idCodigoRegistro) {
        try {
          const urlImagem = await this._uploadImagemBlob(
            arquivoImagem,
            idCondominioFinal,
            `dashboard/registros/tipo${tipoRegistro}/${idCodigoRegistro}`,
            null
          );

          await postgres.query(
            `UPDATE "condominio-bh".tb_dashboard_registro
                SET origem = :origem,
                    updated_at = now()
              WHERE id = :id`,
            {
              replacements: { id: idCodigoRegistro, origem: urlImagem },
              type: QueryTypes.UPDATE
            }
          );

          registroCriado.origem = urlImagem;
        } catch (uploadError) {
          return res.status(500).json({
            message: 'Registro criado, mas falha ao salvar imagem.',
            detail: uploadError.message,
            data: registroCriado
          });
        }
      }

      return res.status(201).json({
        message: 'Registro de dashboard criado com sucesso.',
        data: registroCriado
      });
    } catch (error) {
      if (transaction) {
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          // noop
        }
      }

      return res.status(500).json({
        message: 'Falha ao criar registro do dashboard.',
        detail: error.message
      });
    }
  }

  // Filtro de condomínio para registros do dashboard: Admin vê todos; os
  // demais, só o condomínio do token. filtroSql é constante (sem input).
  _escopoDashboardRegistro(req) {
    if (permissoes.ehSuperAdmin(req)) {
      return { ok: true, filtroSql: '', replacements: {} };
    }
    const idCondominioToken = this._toInt(req.id_condominio, null);
    if (!idCondominioToken) {
      return { ok: false, message: 'Token sem id_condominio.' };
    }
    return {
      ok: true,
      filtroSql: 'AND id_condominio = :id_condominio_escopo',
      replacements: { id_condominio_escopo: idCondominioToken }
    };
  }

  // Equipe (Admin, Síndico, Sub-Síndico, Portaria, Colaborador) altera
  // qualquer registro do condomínio; Morador só os que ele mesmo criou.
  _podeAlterarDashboardRegistro(req, registro) {
    const equipe = permissoes.temPerfil(
      req,
      permissoes.PERFIL.ADMIN,
      permissoes.PERFIL.SINDICO,
      permissoes.PERFIL.SUB_SINDICO,
      permissoes.PERFIL.PORTARIA,
      permissoes.PERFIL.COLABORADOR
    );
    if (equipe) {
      return { ok: true, equipe: true };
    }
    const idUsuarioToken = this._toInt(req.idcliente, null);
    if (idUsuarioToken && this._toInt(registro.id_usuario, null) === idUsuarioToken) {
      return { ok: true, equipe: false };
    }
    return { ok: false, message: 'Você só pode alterar registros criados por você.' };
  }

  async editarDashboardRegistro(req, res) {
    try {
      const erroCaminhoImagem = this._erroCaminhoImagemBody(req, 'origem', 'dashboard');
      if (erroCaminhoImagem) return res.status(422).json(erroCaminhoImagem);

      console.log(
        '[diag-encomenda-entregue] editarDashboardRegistro chamado. params.id=%s body.tipo=%s body.status=%s',
        req.params.id, req.body?.tipo, req.body?.status
      );

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id do registro inválido.' });
      }

      const escopo = this._escopoDashboardRegistro(req);
      if (!escopo.ok) {
        return res.status(403).json({ message: escopo.message });
      }

      const atualRows = await postgres.query(
        `SELECT *
           FROM "condominio-bh".tb_dashboard_registro
          WHERE id = :id
            ${escopo.filtroSql}
          LIMIT 1`,
        {
          replacements: { id, ...escopo.replacements },
          type: QueryTypes.SELECT
        }
      );

      if (!atualRows || atualRows.length === 0) {
        return res.status(404).json({ message: 'Registro de dashboard não encontrado.' });
      }

      const atual = atualRows[0];

      const permissaoRegistro = this._podeAlterarDashboardRegistro(req, atual);
      if (!permissaoRegistro.ok) {
        return res.status(403).json({ message: permissaoRegistro.message });
      }

      // Só o Admin pode mover o registro de condomínio; fora isso o body é
      // ignorado. Morador não reatribui o registro a outro usuário.
      if (!permissoes.ehSuperAdmin(req)) {
        delete req.body.id_condominio;
        delete req.body.condominio_id;
        delete req.body.encomenda_condominio_id;
      }
      if (!permissaoRegistro.equipe) {
        delete req.body.id_usuario;
      }

      console.log(
        '[diag-encomenda-entregue] Registro atual ANTES do update: id=%s tipo=%s status=%s apartamento=%s bloco=%s',
        atual.id, atual.tipo, atual.status, atual.apartamento, atual.bloco
      );

      const update = await postgres.query(
        `UPDATE "condominio-bh".tb_dashboard_registro
            SET tipo = :tipo,
                titulo = :titulo,
                descricao = :descricao,
                status = :status,
                data_inicio = :data_inicio,
                data_fim = :data_fim,
                data_referencia = :data_referencia,
                id_referencia = :id_referencia,
                origem = :origem,
                prioridade = :prioridade,
                exibicao_dashboard = :exibicao_dashboard,
                id_usuario = :id_usuario,
                apartamento = :apartamento,
                bloco = :bloco,
                empresa_entrega = :empresa_entrega,
                id_condominio = :id_condominio,
                updated_at = now()
          WHERE id = :id
        RETURNING *`,
        {
          replacements: {
            id,
            tipo: req.body.tipo !== undefined ? this._toInt(req.body.tipo, 0) : this._toInt(atual.tipo, 0),
            titulo: req.body.titulo !== undefined ? String(req.body.titulo || '').trim() : atual.titulo,
            descricao:
              req.body.descricao !== undefined ? (req.body.descricao ? String(req.body.descricao).trim() : null) : atual.descricao,
            status: req.body.status !== undefined ? String(req.body.status || 'ativo').trim() : atual.status,
            data_inicio: req.body.data_inicio !== undefined ? req.body.data_inicio || null : atual.data_inicio,
            data_fim: req.body.data_fim !== undefined ? req.body.data_fim || null : atual.data_fim,
            data_referencia:
              req.body.data_referencia !== undefined ? req.body.data_referencia || null : atual.data_referencia,
            id_referencia:
              req.body.id_referencia !== undefined
                ? this._toInt(req.body.id_referencia, null)
                : this._toInt(atual.id_referencia, null),
            origem: req.body.origem !== undefined ? (req.body.origem ? String(req.body.origem).trim() : null) : atual.origem,
            prioridade:
              req.body.prioridade !== undefined
                ? this._toInt(req.body.prioridade, 0)
                : this._toInt(atual.prioridade, 0),
            exibicao_dashboard:
              req.body.exibicao_dashboard !== undefined
                ? this._toInt(req.body.exibicao_dashboard, 1)
                : this._toInt(atual.exibicao_dashboard, 1),
            id_usuario: (() => {
              if (req.body.id_usuario === undefined || req.body.id_usuario === null || String(req.body.id_usuario).trim() === '') {
                return this._toInt(atual.id_usuario, null);
              }

              const idUsuarioBody = this._toInt(req.body.id_usuario, null);
              return idUsuarioBody || this._toInt(atual.id_usuario, null);
            })(),
            apartamento:
              req.body.apartamento !== undefined
                ? String(req.body.apartamento || '').trim() || null
                : req.body.encomenda_apartamento !== undefined
                  ? String(req.body.encomenda_apartamento || '').trim() || null
                  : atual.apartamento,
            bloco:
              req.body.bloco !== undefined
                ? String(req.body.bloco || '').trim() || null
                : req.body.encomenda_bloco !== undefined
                  ? String(req.body.encomenda_bloco || '').trim() || null
                  : atual.bloco,
            empresa_entrega:
              req.body.empresa_entrega !== undefined
                ? String(req.body.empresa_entrega || '').trim() || null
                : atual.empresa_entrega,
            id_condominio:
              req.body.id_condominio !== undefined ||
              req.body.condominio_id !== undefined ||
              req.body.encomenda_condominio_id !== undefined
                ? this._toInt(
                    req.body.id_condominio !== undefined
                      ? req.body.id_condominio
                      : req.body.condominio_id !== undefined
                        ? req.body.condominio_id
                        : req.body.encomenda_condominio_id,
                    null
                  )
                : this._toInt(atual.id_condominio, null)
          }
        }
      );

      const registroAtualizado = update[0][0];

      console.log(
        '[diag-encomenda-entregue] Registro APÓS update: tipo=%s status=%s apartamento=%s bloco=%s',
        registroAtualizado?.tipo, registroAtualizado?.status, registroAtualizado?.apartamento, registroAtualizado?.bloco
      );

      const idCondominioFinal = this._toInt(registroAtualizado?.id_condominio, null);
      const tipoFinal = this._toInt(registroAtualizado?.tipo ?? atual.tipo, 0);

      const statusAnterior = String(atual.status || '').trim().toLowerCase();
      const statusFinal = String(registroAtualizado?.status || '').trim().toLowerCase();

      console.log(
        '[diag-encomenda-entregue] id=%s tipoFinal=%s statusAnterior=%s statusFinal=%s condicaoDisparo=%s',
        id, tipoFinal, statusAnterior, statusFinal,
        tipoFinal === 3 && statusFinal === 'entregue' && statusAnterior !== 'entregue'
      );

      if (tipoFinal === 3 && statusFinal === 'entregue' && statusAnterior !== 'entregue') {
        const apartamentoFinal = this._normalizarTextoOuNull(registroAtualizado?.apartamento);
        const blocoFinal = this._normalizarTextoOuNull(registroAtualizado?.bloco);
        const idUsuarioRegistrando = this._toInt(req.idcliente, null);

        console.log(
          '[diag-encomenda-entregue] Entrou no bloco de notificação. apartamentoFinal=%s blocoFinal=%s idCondominioFinal=%s',
          apartamentoFinal, blocoFinal, idCondominioFinal
        );

        try {
          const tipoNotificacaoRows = await postgres.query(
            `SELECT id
               FROM "condominio-bh".tb_notificacao_tipo
              WHERE codigo::text = '8' OR id = 8
              ORDER BY CASE WHEN codigo::text = '8' THEN 0 ELSE 1 END
              LIMIT 1`,
            { type: QueryTypes.SELECT }
          );

          const idNotificacaoTipo = this._toInt(tipoNotificacaoRows?.[0]?.id, null);

          let empresaEntregaMensagem = this._normalizarTextoOuNull(registroAtualizado?.empresa_entrega);
          if (empresaEntregaMensagem && /^\d+$/.test(empresaEntregaMensagem)) {
            const empresaRows = await postgres.query(
              `SELECT empresa
                 FROM "condominio-bh".tb_dashboard_empresas
                WHERE id = :id
                LIMIT 1`,
              {
                replacements: { id: this._toInt(empresaEntregaMensagem, null) },
                type: QueryTypes.SELECT
              }
            );

            const nomeEmpresa = this._normalizarTextoOuNull(empresaRows?.[0]?.empresa);
            if (nomeEmpresa) {
              empresaEntregaMensagem = nomeEmpresa;
            }
          }

          const moradoresDestino = apartamentoFinal
            ? await postgres.query(
                `SELECT tu.id, tu.email
                   FROM "condominio-bh"."tb-usuarios" tu
                  WHERE tu.id_condominio = :id_condominio
                    AND COALESCE(tu.apartamento, '') = :apartamento
                    AND (:bloco IS NULL OR COALESCE(tu.bloco, '') = :bloco)
                    AND COALESCE(tu.status, '') IN ('ativo', 'Ativo')`,
                {
                  replacements: { id_condominio: idCondominioFinal, apartamento: apartamentoFinal, bloco: blocoFinal },
                  type: QueryTypes.SELECT
                }
              )
            : [];

          console.log('[diag-encomenda-entregue] moradoresDestino.length=%s', moradoresDestino?.length ?? 0);

          const idsUsuariosDestino = [...new Set((moradoresDestino || []).map((r) => this._toInt(r.id, null)).filter(Boolean))];

          if (idNotificacaoTipo && idUsuarioRegistrando && idsUsuariosDestino.length > 0) {
            const mensagemNotificacao = [
              'Encomenda retirada',
              apartamentoFinal ? `apto ${apartamentoFinal}` : null,
              blocoFinal ? `bloco ${blocoFinal}` : null,
              empresaEntregaMensagem ? `empresa ${empresaEntregaMensagem}` : null
            ]
              .filter((item) => item)
              .join(' - ');

            for (const idUsuarioDestino of idsUsuariosDestino) {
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
                    id_notificacao_tipo: idNotificacaoTipo,
                    id_usuario: idUsuarioDestino,
                    mensagem: mensagemNotificacao,
                    id_usuario_pedido: idUsuarioRegistrando,
                    id_condominio: idCondominioFinal,
                    id_codigo: id
                  }
                }
              );
            }

            const resultadoPush = await pushNotificationService.enviarParaUsuarios(idsUsuariosDestino, {
              title: '📦 Encomenda retirada',
              body: 'Sua encomenda foi retirada da portaria.',
              sound: 'default',
              data: {
                tipo: 'encomenda',
                id,
                rota: '/encomendas'
              }
            });

            if (resultadoPush?.invalid?.length > 0) {
              console.warn('[push][encomenda-entregue] tokens inválidos:', resultadoPush.invalid);
            }
          } else if (!idNotificacaoTipo) {
            console.warn('[notificacao][encomenda-entregue] Tipo de notificação 8 não encontrado na tb_notificacao_tipo.');
          }

          const emailsMoradores = [...new Set((moradoresDestino || []).map((r) => r.email).filter(Boolean))];
          if (emailsMoradores.length > 0) {
            console.log('[diag-encomenda-entregue] Disparando waitUntil para %s e-mail(s): %o', emailsMoradores.length, emailsMoradores);
            waitUntil((async () => {
              try {
                const [condominioRow] = await postgres.query(
                  `SELECT nome FROM "condominio-bh"."tb-condominios" WHERE id = :id LIMIT 1`,
                  { replacements: { id: idCondominioFinal }, type: QueryTypes.SELECT }
                );

                await despacharEncomendaEntregaEmail({
                  emails: emailsMoradores,
                  encomenda: {
                    apartamento: apartamentoFinal || '',
                    bloco: blocoFinal || '',
                    condominio_nome: condominioRow?.nome || '',
                    empresa_entrega: empresaEntregaMensagem || '',
                    id_registro: String(id)
                  }
                });
              } catch (emailErr) {
                console.error('[emailDispatch] Erro encomenda entregue:', emailErr?.stack || emailErr?.message);
              }
            })());
          } else {
            console.warn('[diag-encomenda-entregue] emailsMoradores vazio — e-mail NÃO será disparado.');
          }
        } catch (notificacaoError) {
          console.error('[notificacao][encomenda-entregue] Falha ao processar notificação:', notificacaoError?.stack || notificacaoError?.message);
        }
      }

      const arquivoImagem =
        req.files?.imagem?.[0] ||
        req.files?.foto?.[0] ||
        req.files?.arquivo?.[0] ||
        req.file ||
        null;

      if (arquivoImagem?.buffer && idCondominioFinal) {
        try {
          const urlImagem = await this._uploadImagemBlob(
            arquivoImagem,
            idCondominioFinal,
            `dashboard/registros/tipo${tipoFinal}/${id}`,
            atual.origem
          );

          await postgres.query(
            `UPDATE "condominio-bh".tb_dashboard_registro
                SET origem = :origem,
                    updated_at = now()
              WHERE id = :id`,
            {
              replacements: { id, origem: urlImagem },
              type: QueryTypes.UPDATE
            }
          );

          registroAtualizado.origem = urlImagem;
        } catch (uploadError) {
          return res.status(500).json({
            message: 'Registro atualizado, mas falha ao salvar imagem.',
            detail: uploadError.message,
            data: registroAtualizado
          });
        }
      }

      return res.status(200).json({
        message: 'Registro de dashboard atualizado com sucesso.',
        data: registroAtualizado
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao editar registro do dashboard.',
        detail: error.message
      });
    }
  }

  async buscarImagemDashboardRegistro(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Parâmetro id inválido.' });
      }

      const whereParts = ['id = :id'];
      const replacements = { id };

      if (!ehAdmin) {
        if (!idCondominioToken) {
          return res.status(403).json({ message: 'Token sem id_condominio.' });
        }
        whereParts.push('id_condominio = :id_condominio');
        replacements.id_condominio = idCondominioToken;
      }

      const rows = await postgres.query(
        `SELECT origem, id_condominio
           FROM "condominio-bh".tb_dashboard_registro
          WHERE ${whereParts.join(' AND ')}
          LIMIT 1`,
        { replacements, type: QueryTypes.SELECT }
      );

      if (!rows || rows.length === 0) {
        return res.status(404).json({ message: 'Registro de dashboard não encontrado.' });
      }

      const origemImagem = this._normalizarTextoOuNull(rows[0].origem);
      const idCondominioRegistro = this._toInt(rows[0].id_condominio, null);
      if (!origemImagem) {
        return res.status(404).json({ message: 'Registro não possui imagem anexada.' });
      }

      const blobUrl = resolveBlobUrl(origemImagem, { idCondominio: idCondominioRegistro, area: 'dashboard' });
      if (!blobUrl) {
        return res.status(500).json({ message: 'Falha ao resolver URL da imagem no blob.' });
      }

      const blobToken = getBlobReadToken();
      if (!blobToken) {
        return res.status(500).json({ message: 'Token do Vercel Blob não configurado para leitura.' });
      }

      const blobResponse = await fetch(blobUrl, {
        headers: { Authorization: `Bearer ${blobToken}` },
        redirect: 'error'
      });

      if (!blobResponse.ok) {
        if (blobResponse.status === 404) {
          return res.status(404).json({ message: 'Imagem não encontrada no blob.' });
        }
        return res.status(502).json({
          message: 'Falha ao ler imagem no blob.',
          detail: `Blob retornou status ${blobResponse.status}.`
        });
      }

      const payload = await blobResponse.buffer();
      // Content-Type pela extensão (allowlist de imagens), nunca o do Blob.
      const contentType = contentTypeImagemSegura(blobUrl);
      const cacheControl = blobResponse.headers.get('cache-control') || 'private, max-age=300';
      const etag = blobResponse.headers.get('etag');

      res.set('Content-Type', contentType);
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Content-Disposition', 'inline');
      res.set('Cache-Control', cacheControl);
      if (etag) res.set('ETag', etag);

      return res.status(200).send(payload);
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar imagem do registro de dashboard.',
        detail: error.message
      });
    }
  }

  async excluirDashboardRegistro(req, res) {
    try {
      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id do registro inválido.' });
      }

      const escopo = this._escopoDashboardRegistro(req);
      if (!escopo.ok) {
        return res.status(403).json({ message: escopo.message });
      }

      const atualRows = await postgres.query(
        `SELECT id, id_usuario, id_condominio
           FROM "condominio-bh".tb_dashboard_registro
          WHERE id = :id
            ${escopo.filtroSql}
          LIMIT 1`,
        { replacements: { id, ...escopo.replacements }, type: QueryTypes.SELECT }
      );
      if (!atualRows || atualRows.length === 0) {
        return res.status(404).json({ message: 'Registro de dashboard não encontrado.' });
      }
      const permissaoRegistro = this._podeAlterarDashboardRegistro(req, atualRows[0]);
      if (!permissaoRegistro.ok) {
        return res.status(403).json({ message: permissaoRegistro.message });
      }

      const update = await postgres.query(
        `UPDATE "condominio-bh".tb_dashboard_registro
            SET status = 'inativo',
                exibicao_dashboard = 0,
                updated_at = now()
          WHERE id = :id
        RETURNING *`,
        {
          replacements: { id }
        }
      );

      if (!update[0] || update[0].length === 0) {
        return res.status(404).json({ message: 'Registro de dashboard não encontrado.' });
      }

      return res.status(200).json({
        message: 'Registro de dashboard removido com sucesso.',
        data: update[0][0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao remover registro do dashboard.',
        detail: error.message
      });
    }
  }

  async listarRelEnvioConfig(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      let idCondominioToken = this._toInt(req.id_condominio, null);
      let inviteContext = null;

      if (!idCondominioToken) {
        try {
          inviteContext = this._resolveInviteAuthContext(req);
        } catch (tokenError) {
          return res.status(401).json({
            message: 'invite_token inválido ou expirado.'
          });
        }

        if (inviteContext?.idCondominioInvite) {
          idCondominioToken = inviteContext.idCondominioInvite;
        }
      }

      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar configurações de envio.'
        });
      }

      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);
      if (!ehAdmin && idCondominioFiltro && idCondominioFiltro !== idCondominioToken) {
        return res.status(403).json({
          message: 'Sem permissão para consultar configurações de outro condomínio.'
        });
      }

      if (
        inviteContext?.idCondominioInvite &&
        idCondominioFiltro &&
        idCondominioFiltro !== inviteContext.idCondominioInvite
      ) {
        return res.status(403).json({
          message: 'invite_token sem permissão para consultar outro condomínio.'
        });
      }

      const whereParts = ['1 = 1'];
      const replacements = {};

      const idCondominioFinal = idCondominioFiltro || (ehAdmin ? null : idCondominioToken);
      if (idCondominioFinal) {
        whereParts.push('rc.id_condominio = :id_condominio');
        replacements.id_condominio = idCondominioFinal;
      }

      if (req.query.ativo !== undefined && req.query.ativo !== null && String(req.query.ativo).trim() !== '') {
        const ativoRaw = String(req.query.ativo).trim().toLowerCase();
        const ativo = ['true', '1'].includes(ativoRaw);
        whereParts.push('COALESCE(rc.ativo, true) = :ativo');
        replacements.ativo = ativo;
      }

      const data = await postgres.query(
        `SELECT
            rc.id,
            rc.id_condominio,
            c.nome AS nome_condominio,
            rc.dia_envio,
            rc.horario_envio,
            rc.relatorio,
            COALESCE(rc.ativo, true) AS ativo,
            rc.criado_em
          FROM "condominio-bh".tb_sgw_rel_envio_config rc
          LEFT JOIN "condominio-bh"."tb-condominios" c
            ON c.id = rc.id_condominio
          WHERE ${whereParts.join(' AND ')}
          ORDER BY rc.id DESC`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const idsConfiguracao = data
        .map((item) => this._toInt(item?.id, null))
        .filter((item) => item !== null);

      const emailsPorConfig = new Map();
      const ultimosLogsPorConfig = new Map();

      if (idsConfiguracao.length > 0) {
        const logsRows = await postgres.query(
          `SELECT
              logs.id,
              logs.id_relatorio,
              logs.id_condominio,
              logs.data_envio,
              logs.status,
              logs.mensagem,
              rc.relatorio
            FROM (
              SELECT
                rl.id,
                rl.id_relatorio,
                rl.id_condominio,
                rl.data_envio,
                rl.status,
                rl.mensagem,
                ROW_NUMBER() OVER (
                  PARTITION BY rl.id_relatorio
                  ORDER BY rl.data_envio DESC, rl.id DESC
                ) AS row_num
              FROM "condominio-bh".tb_sgw_rel_envio_log rl
              WHERE rl.id_relatorio IN (:ids_rel_config)
            ) logs
            LEFT JOIN "condominio-bh".tb_sgw_rel_envio_config rc
              ON rc.id = logs.id_relatorio
            WHERE logs.row_num <= 3
            ORDER BY logs.id_relatorio ASC, logs.data_envio DESC, logs.id DESC`,
          {
            replacements: {
              ids_rel_config: idsConfiguracao
            },
            type: QueryTypes.SELECT
          }
        );

        for (const row of logsRows || []) {
          const idRelConfig = this._toInt(row?.id_relatorio, null);
          if (!idRelConfig) {
            continue;
          }

          const listaAtual = ultimosLogsPorConfig.get(idRelConfig) || [];
          listaAtual.push({
            id: this._toInt(row?.id, null),
            id_relatorio: idRelConfig,
            relatorio: this._normalizarTextoOuNull(row?.relatorio),
            id_condominio: this._toInt(row?.id_condominio, null),
            data_envio: row?.data_envio || null,
            status: this._normalizarTextoOuNull(row?.status),
            mensagem: this._normalizarTextoOuNull(row?.mensagem)
          });
          ultimosLogsPorConfig.set(idRelConfig, listaAtual);
        }

        const colunasRows = await postgres.query(
          `SELECT column_name
             FROM information_schema.columns
            WHERE table_schema = 'condominio-bh'
              AND table_name = 'tb_sgw_rel_destinatario'`,
          {
            type: QueryTypes.SELECT
          }
        );

        const colunasTabela = new Set((colunasRows || []).map((item) => String(item.column_name || '').toLowerCase()));
        const colunaIdRelConfig = ['id_rel_config', 'id_relatorio_config', 'id_config_envio', 'id_envio_config']
          .find((item) => colunasTabela.has(item));
        const colunaEmail = ['email_destinatario', 'email', 'destinatario', 'email_to']
          .find((item) => colunasTabela.has(item));

        if (colunaIdRelConfig && colunaEmail) {
          const destinatariosRows = await postgres.query(
            `SELECT
                ${colunaIdRelConfig} AS id_rel_config,
                ${colunaEmail} AS email_destinatario
              FROM "condominio-bh".tb_sgw_rel_destinatario
              WHERE ${colunaIdRelConfig} IN (:ids_rel_config)`,
            {
              replacements: {
                ids_rel_config: idsConfiguracao
              },
              type: QueryTypes.SELECT
            }
          );

          for (const row of destinatariosRows || []) {
            const idRelConfig = this._toInt(row?.id_rel_config, null);
            const email = this._normalizarEmailOuNull(row?.email_destinatario);

            if (!idRelConfig || !email) {
              continue;
            }

            const listaAtual = emailsPorConfig.get(idRelConfig) || [];
            if (!listaAtual.includes(email)) {
              listaAtual.push(email);
            }
            emailsPorConfig.set(idRelConfig, listaAtual);
          }
        }
      }

      const dataComEmails = data.map((item) => {
        const idRelConfig = this._toInt(item?.id, null);
        return {
          ...item,
          emails_destinatarios: idRelConfig ? (emailsPorConfig.get(idRelConfig) || []) : [],
          ultimos_logs: idRelConfig ? (ultimosLogsPorConfig.get(idRelConfig) || []) : []
        };
      });

      return res.status(200).json({
        total: dataComEmails.length,
        data: dataComEmails
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar configurações de envio de relatório.',
        detail: error.message
      });
    }
  }

  async criarRelEnvioConfig(req, res) {
    const transaction = await postgres.transaction();
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      let idCondominioToken = this._toInt(req.id_condominio, null);
      let inviteContext = null;

      if (!idCondominioToken) {
        try {
          inviteContext = this._resolveInviteAuthContext(req);
        } catch (tokenError) {
          await transaction.rollback();
          return res.status(401).json({
            message: 'invite_token inválido ou expirado.'
          });
        }

        if (inviteContext?.idCondominioInvite) {
          idCondominioToken = inviteContext.idCondominioInvite;
        }
      }

      const ehAdmin = permissoes.ehSuperAdmin(req);

      const idCondominioPayload = this._toInt(req.body.id_condominio, null);

      if (
        inviteContext?.idCondominioInvite &&
        idCondominioPayload &&
        idCondominioPayload !== inviteContext.idCondominioInvite
      ) {
        await transaction.rollback();
        return res.status(403).json({
          message: 'invite_token sem permissão para criar configuração em outro condomínio.'
        });
      }

      const idCondominioFinal = ehAdmin ? idCondominioPayload : (idCondominioToken || idCondominioPayload);

      if (!idCondominioFinal) {
        await transaction.rollback();
        return res.status(400).json({
          message: 'id_condominio é obrigatório para criar configuração de envio.'
        });
      }

      if (!ehAdmin && idCondominioFinal !== idCondominioToken) {
        await transaction.rollback();
        return res.status(403).json({
          message: 'Sem permissão para criar configuração em outro condomínio.'
        });
      }

      const diaEnvio = this._toInt(req.body.dia_envio, null);
      const horarioEnvio = this._normalizarTextoOuNull(req.body.horario_envio);

      if (diaEnvio === null || diaEnvio < 1 || diaEnvio > 31) {
        await transaction.rollback();
        return res.status(400).json({
          message: 'Campo dia_envio deve ser numérico entre 1 e 31.'
        });
      }

      if (!horarioEnvio) {
        await transaction.rollback();
        return res.status(400).json({
          message: 'Campo horario_envio é obrigatório.'
        });
      }

      const emailsPayload = Array.isArray(req.body.emails_destinatarios)
        ? req.body.emails_destinatarios
        : [];

      const emailsDestinatarios = [...new Set(
        emailsPayload
          .map((email) => this._normalizarEmailOuNull(email))
          .filter((email) => Boolean(email))
      )];

      const emailsInvalidos = emailsDestinatarios.filter((email) => !EMAIL_REGEX.test(email));
      if (emailsInvalidos.length > 0) {
        await transaction.rollback();
        return res.status(422).json({ message: `E-mails inválidos: ${emailsInvalidos.join(', ')}.` });
      }

      const created = await postgres.query(
        `INSERT INTO "condominio-bh".tb_sgw_rel_envio_config (
            id_condominio,
            dia_envio,
            horario_envio,
            ativo,
            relatorio,
            criado_em
          ) VALUES (
            :id_condominio,
            :dia_envio,
            :horario_envio::time,
            :ativo,
            :relatorio,
            now()
          )
          RETURNING *`,
        {
          replacements: {
            id_condominio: idCondominioFinal,
            dia_envio: diaEnvio,
            horario_envio: horarioEnvio,
            ativo: req.body.ativo !== undefined ? Boolean(req.body.ativo) : true,
            relatorio: this._normalizarTextoOuNull(req.body.relatorio)
          },
          transaction
        }
      );

      const registroCriado = created?.[0]?.[0] || null;
      const idRelConfigCriado = this._toInt(registroCriado?.id, null);

      if (emailsDestinatarios.length > 0 && idRelConfigCriado) {
        const colunasRows = await postgres.query(
          `SELECT column_name
             FROM information_schema.columns
            WHERE table_schema = 'condominio-bh'
              AND table_name = 'tb_sgw_rel_destinatario'`,
          {
            type: QueryTypes.SELECT,
            transaction
          }
        );

        const colunasTabela = new Set((colunasRows || []).map((item) => String(item.column_name || '').toLowerCase()));

        const colunaIdRelConfig = ['id_rel_config', 'id_relatorio_config', 'id_config_envio', 'id_envio_config']
          .find((item) => colunasTabela.has(item));
        const colunaEmail = ['email_destinatario', 'email', 'destinatario', 'email_to']
          .find((item) => colunasTabela.has(item));
        const colunaAtivo = colunasTabela.has('ativo') ? 'ativo' : null;
        const colunaCriadoEm = colunasTabela.has('criado_em') ? 'criado_em' : (colunasTabela.has('created_at') ? 'created_at' : null);
        const colunaIdCondominio = colunasTabela.has('id_condominio') ? 'id_condominio' : null;

        if (!colunaIdRelConfig || !colunaEmail) {
          throw new Error('Tabela tb_sgw_rel_destinatario sem colunas esperadas para vínculo e e-mail.');
        }

        for (const emailDestinatario of emailsDestinatarios) {
          const colunasInsert = [colunaIdRelConfig, colunaEmail];
          const valoresInsert = [':id_rel_config', ':email_destinatario'];
          const replacementsInsert = {
            id_rel_config: idRelConfigCriado,
            email_destinatario: emailDestinatario
          };

          if (colunaAtivo) {
            colunasInsert.push(colunaAtivo);
            valoresInsert.push(':ativo');
            replacementsInsert.ativo = true;
          }

          if (colunaIdCondominio) {
            colunasInsert.push(colunaIdCondominio);
            valoresInsert.push(':id_condominio');
            replacementsInsert.id_condominio = idCondominioFinal;
          }

          if (colunaCriadoEm) {
            colunasInsert.push(colunaCriadoEm);
            valoresInsert.push('now()');
          }

          await postgres.query(
            `INSERT INTO "condominio-bh".tb_sgw_rel_destinatario (
              ${colunasInsert.join(', ')}
            ) VALUES (
              ${valoresInsert.join(', ')}
            )`,
            {
              replacements: replacementsInsert,
              transaction
            }
          );
        }
      }

      await transaction.commit();

      return res.status(201).json({
        message: 'Configuração de envio criada com sucesso.',
        data: registroCriado,
        emails_destinatarios: emailsDestinatarios
      });
    } catch (error) {
      await transaction.rollback();
      return res.status(500).json({
        message: 'Falha ao criar configuração de envio de relatório.',
        detail: error.message
      });
    }
  }

  async atualizarRelEnvioConfig(req, res) {
    const transaction = await postgres.transaction();
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      let idCondominioToken = this._toInt(req.id_condominio, null);
      let inviteContext = null;

      if (!idCondominioToken) {
        try {
          inviteContext = this._resolveInviteAuthContext(req);
        } catch (tokenError) {
          await transaction.rollback();
          return res.status(401).json({
            message: 'invite_token inválido ou expirado.'
          });
        }

        if (inviteContext?.idCondominioInvite) {
          idCondominioToken = inviteContext.idCondominioInvite;
        }
      }

      const ehAdmin = permissoes.ehSuperAdmin(req);

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Parâmetro id inválido.' });
      }

      const atualRows = await postgres.query(
        `SELECT *
           FROM "condominio-bh".tb_sgw_rel_envio_config
          WHERE id = :id
          LIMIT 1`,
        {
          replacements: { id },
          type: QueryTypes.SELECT,
          transaction
        }
      );

      if (!atualRows || atualRows.length === 0) {
        return res.status(404).json({ message: 'Configuração de envio não encontrada.' });
      }

      const atual = atualRows[0];
      const idCondominioAtual = this._toInt(atual.id_condominio, null);

      if (!ehAdmin && (!idCondominioToken || idCondominioAtual !== idCondominioToken)) {
        return res.status(403).json({
          message: 'Sem permissão para atualizar configuração de outro condomínio.'
        });
      }

      if (
        inviteContext?.idCondominioInvite &&
        idCondominioAtual !== inviteContext.idCondominioInvite
      ) {
        return res.status(403).json({
          message: 'invite_token sem permissão para atualizar configuração de outro condomínio.'
        });
      }

      const diaEnvio =
        req.body.dia_envio !== undefined ? this._toInt(req.body.dia_envio, null) : this._toInt(atual.dia_envio, null);
      if (diaEnvio === null || diaEnvio < 1 || diaEnvio > 31) {
        return res.status(400).json({
          message: 'Campo dia_envio deve ser numérico entre 1 e 31.'
        });
      }

      const horarioEnvio =
        req.body.horario_envio !== undefined
          ? this._normalizarTextoOuNull(req.body.horario_envio)
          : this._normalizarTextoOuNull(atual.horario_envio);

      if (!horarioEnvio) {
        return res.status(400).json({
          message: 'Campo horario_envio é obrigatório.'
        });
      }

      const updated = await postgres.query(
        `UPDATE "condominio-bh".tb_sgw_rel_envio_config
            SET dia_envio = :dia_envio,
                horario_envio = :horario_envio::time,
                relatorio = :relatorio,
                ativo = :ativo
          WHERE id = :id
          RETURNING *`,
        {
          replacements: {
            id,
            dia_envio: diaEnvio,
            horario_envio: horarioEnvio,
            relatorio:
              req.body.relatorio !== undefined
                ? this._normalizarTextoOuNull(req.body.relatorio)
                : this._normalizarTextoOuNull(atual.relatorio),
            ativo: req.body.ativo !== undefined ? Boolean(req.body.ativo) : Boolean(atual.ativo)
          },
          transaction
        }
      );

      const emailsForamInformados = req.body.emails_destinatarios !== undefined;
      let emailsDestinatarios = null;

      if (emailsForamInformados) {
        const emailsPayload = Array.isArray(req.body.emails_destinatarios)
          ? req.body.emails_destinatarios
          : [];

        emailsDestinatarios = [...new Set(
          emailsPayload
            .map((email) => this._normalizarEmailOuNull(email))
            .filter((email) => Boolean(email))
        )];

        const emailsInvalidos = emailsDestinatarios.filter((email) => !EMAIL_REGEX.test(email));
        if (emailsInvalidos.length > 0) {
          await transaction.rollback();
          return res.status(422).json({ message: `E-mails inválidos: ${emailsInvalidos.join(', ')}.` });
        }

        const colunasRows = await postgres.query(
          `SELECT column_name
             FROM information_schema.columns
            WHERE table_schema = 'condominio-bh'
              AND table_name = 'tb_sgw_rel_destinatario'`,
          {
            type: QueryTypes.SELECT,
            transaction
          }
        );

        const colunasTabela = new Set((colunasRows || []).map((item) => String(item.column_name || '').toLowerCase()));

        const colunaIdRelConfig = ['id_rel_config', 'id_relatorio_config', 'id_config_envio', 'id_envio_config']
          .find((item) => colunasTabela.has(item));
        const colunaEmail = ['email_destinatario', 'email', 'destinatario', 'email_to']
          .find((item) => colunasTabela.has(item));
        const colunaAtivo = colunasTabela.has('ativo') ? 'ativo' : null;
        const colunaCriadoEm = colunasTabela.has('criado_em') ? 'criado_em' : (colunasTabela.has('created_at') ? 'created_at' : null);
        const colunaIdCondominio = colunasTabela.has('id_condominio') ? 'id_condominio' : null;

        if (!colunaIdRelConfig || !colunaEmail) {
          throw new Error('Tabela tb_sgw_rel_destinatario sem colunas esperadas para vínculo e e-mail.');
        }

        await postgres.query(
          `DELETE FROM "condominio-bh".tb_sgw_rel_destinatario
            WHERE ${colunaIdRelConfig} = :id_rel_config`,
          {
            replacements: {
              id_rel_config: id
            },
            type: QueryTypes.DELETE,
            transaction
          }
        );

        for (const emailDestinatario of emailsDestinatarios) {
          const colunasInsert = [colunaIdRelConfig, colunaEmail];
          const valoresInsert = [':id_rel_config', ':email_destinatario'];
          const replacementsInsert = {
            id_rel_config: id,
            email_destinatario: emailDestinatario
          };

          if (colunaAtivo) {
            colunasInsert.push(colunaAtivo);
            valoresInsert.push(':ativo');
            replacementsInsert.ativo = true;
          }

          if (colunaIdCondominio) {
            colunasInsert.push(colunaIdCondominio);
            valoresInsert.push(':id_condominio');
            replacementsInsert.id_condominio = idCondominioAtual;
          }

          if (colunaCriadoEm) {
            colunasInsert.push(colunaCriadoEm);
            valoresInsert.push('now()');
          }

          await postgres.query(
            `INSERT INTO "condominio-bh".tb_sgw_rel_destinatario (
              ${colunasInsert.join(', ')}
            ) VALUES (
              ${valoresInsert.join(', ')}
            )`,
            {
              replacements: replacementsInsert,
              transaction
            }
          );
        }
      }

      await transaction.commit();

      return res.status(200).json({
        message: 'Configuração de envio atualizada com sucesso.',
        data: updated[0][0],
        emails_destinatarios: emailsDestinatarios
      });
    } catch (error) {
      await transaction.rollback();
      return res.status(500).json({
        message: 'Falha ao atualizar configuração de envio de relatório.',
        detail: error.message
      });
    }
  }

  async excluirRelEnvioConfig(req, res) {
    const transaction = await postgres.transaction();
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      let idCondominioToken = this._toInt(req.id_condominio, null);
      let inviteContext = null;

      if (!idCondominioToken) {
        try {
          inviteContext = this._resolveInviteAuthContext(req);
        } catch (tokenError) {
          await transaction.rollback();
          return res.status(401).json({
            message: 'invite_token inválido ou expirado.'
          });
        }

        if (inviteContext?.idCondominioInvite) {
          idCondominioToken = inviteContext.idCondominioInvite;
        }
      }

      const ehAdmin = permissoes.ehSuperAdmin(req);

      const id = this._toInt(req.params.id, null);
      if (!id) {
        await transaction.rollback();
        return res.status(400).json({ message: 'Parâmetro id inválido.' });
      }

      const atualRows = await postgres.query(
        `SELECT id, id_condominio
           FROM "condominio-bh".tb_sgw_rel_envio_config
          WHERE id = :id
          LIMIT 1`,
        {
          replacements: { id },
          type: QueryTypes.SELECT,
          transaction
        }
      );

      if (!atualRows || atualRows.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ message: 'Configuração de envio não encontrada.' });
      }

      const idCondominioAtual = this._toInt(atualRows[0].id_condominio, null);
      if (!ehAdmin && (!idCondominioToken || idCondominioAtual !== idCondominioToken)) {
        await transaction.rollback();
        return res.status(403).json({
          message: 'Sem permissão para excluir configuração de outro condomínio.'
        });
      }

      if (
        inviteContext?.idCondominioInvite &&
        idCondominioAtual !== inviteContext.idCondominioInvite
      ) {
        await transaction.rollback();
        return res.status(403).json({
          message: 'invite_token sem permissão para excluir configuração de outro condomínio.'
        });
      }

      const colunasRows = await postgres.query(
        `SELECT column_name
           FROM information_schema.columns
          WHERE table_schema = 'condominio-bh'
            AND table_name = 'tb_sgw_rel_destinatario'`,
        {
          type: QueryTypes.SELECT,
          transaction
        }
      );

      const colunasTabela = new Set((colunasRows || []).map((item) => String(item.column_name || '').toLowerCase()));
      const colunaIdRelConfig = ['id_rel_config', 'id_relatorio_config', 'id_config_envio', 'id_envio_config']
        .find((item) => colunasTabela.has(item));

      if (colunaIdRelConfig) {
        await postgres.query(
          `DELETE FROM "condominio-bh".tb_sgw_rel_destinatario
            WHERE ${colunaIdRelConfig} = :id_rel_config`,
          {
            replacements: {
              id_rel_config: id
            },
            type: QueryTypes.DELETE,
            transaction
          }
        );
      }

      await postgres.query(
        `DELETE FROM "condominio-bh".tb_sgw_rel_envio_config
          WHERE id = :id`,
        {
          replacements: { id },
          type: QueryTypes.DELETE,
          transaction
        }
      );

      await transaction.commit();

      return res.status(200).json({
        message: 'Configuração de envio excluída com sucesso.'
      });
    } catch (error) {
      await transaction.rollback();
      return res.status(500).json({
        message: 'Falha ao excluir configuração de envio de relatório.',
        detail: error.message
      });
    }
  }

  async listarRelEnvioLog(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      let idCondominioToken = this._toInt(req.id_condominio, null);
      let inviteContext = null;

      if (!idCondominioToken) {
        try {
          inviteContext = this._resolveInviteAuthContext(req);
        } catch (tokenError) {
          return res.status(401).json({
            message: 'invite_token inválido ou expirado.'
          });
        }

        if (inviteContext?.idCondominioInvite) {
          idCondominioToken = inviteContext.idCondominioInvite;
        }
      }

      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar logs de envio.'
        });
      }

      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);
      if (!ehAdmin && idCondominioFiltro && idCondominioFiltro !== idCondominioToken) {
        return res.status(403).json({
          message: 'Sem permissão para consultar logs de outro condomínio.'
        });
      }

      if (
        inviteContext?.idCondominioInvite &&
        idCondominioFiltro &&
        idCondominioFiltro !== inviteContext.idCondominioInvite
      ) {
        return res.status(403).json({
          message: 'invite_token sem permissão para consultar logs de outro condomínio.'
        });
      }

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 200);
      const offset = (page - 1) * pageSize;

      const whereParts = ['1 = 1'];
      const replacements = {
        limit: pageSize,
        offset
      };

      const idCondominioFinal = idCondominioFiltro || (ehAdmin ? null : idCondominioToken);
      if (idCondominioFinal) {
        whereParts.push('rl.id_condominio = :id_condominio');
        replacements.id_condominio = idCondominioFinal;
      }

      const idRelatorioFiltro = this._toInt(req.query.id_relatorio, null);
      if (idRelatorioFiltro) {
        whereParts.push('rl.id_relatorio = :id_relatorio');
        replacements.id_relatorio = idRelatorioFiltro;
      }

      const statusFiltro = this._normalizarTextoOuNull(req.query.status);
      if (statusFiltro) {
        whereParts.push("lower(COALESCE(rl.status, '')) = :status");
        replacements.status = String(statusFiltro).toLowerCase();
      }

      const dataInicio =
        this._normalizarTextoOuNull(req.query.data_inicio) ||
        this._normalizarTextoOuNull(req.query.periodo_inicio);
      if (dataInicio) {
        whereParts.push('rl.data_envio >= :data_inicio::timestamp');
        replacements.data_inicio = dataInicio;
      }

      const dataFim =
        this._normalizarTextoOuNull(req.query.data_fim) ||
        this._normalizarTextoOuNull(req.query.periodo_fim);
      if (dataFim) {
        whereParts.push('rl.data_envio < (:data_fim::date + interval \'1 day\')');
        replacements.data_fim = dataFim;
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(1)::int AS total
           FROM "condominio-bh".tb_sgw_rel_envio_log rl
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const data = await postgres.query(
        `SELECT
            rl.id,
            rl.id_condominio,
            c.nome AS nome_condominio,
            rl.id_relatorio,
            rc.relatorio AS nome_relatorio,
            rl.data_envio,
            rl.status,
            rl.mensagem
          FROM "condominio-bh".tb_sgw_rel_envio_log rl
          LEFT JOIN "condominio-bh"."tb-condominios" c
            ON c.id = rl.id_condominio
          LEFT JOIN "condominio-bh".tb_sgw_rel_envio_config rc
            ON rc.id = rl.id_relatorio
          WHERE ${whereClause}
          ORDER BY rl.data_envio DESC, rl.id DESC
          LIMIT :limit OFFSET :offset`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        filtros: {
          id_condominio: idCondominioFinal,
          id_relatorio: idRelatorioFiltro,
          status: statusFiltro,
          data_inicio: dataInicio,
          data_fim: dataFim
        },
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar logs de envio de relatório.',
        detail: error.message
      });
    }
  }

  async criarRelEnvioLog(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      let idCondominioToken = this._toInt(req.id_condominio, null);
      let inviteContext = null;

      if (!idCondominioToken) {
        try {
          inviteContext = this._resolveInviteAuthContext(req);
        } catch (tokenError) {
          return res.status(401).json({
            message: 'invite_token inválido ou expirado.'
          });
        }

        if (inviteContext?.idCondominioInvite) {
          idCondominioToken = inviteContext.idCondominioInvite;
        }
      }

      const ehAdmin = permissoes.ehSuperAdmin(req);

      const idCondominioPayload = this._toInt(req.body.id_condominio, null);

      if (
        inviteContext?.idCondominioInvite &&
        idCondominioPayload &&
        idCondominioPayload !== inviteContext.idCondominioInvite
      ) {
        return res.status(403).json({
          message: 'invite_token sem permissão para registrar log em outro condomínio.'
        });
      }

      const idCondominioFinal = ehAdmin ? idCondominioPayload : (idCondominioToken || idCondominioPayload);

      if (!idCondominioFinal) {
        return res.status(400).json({
          message: 'id_condominio é obrigatório para registrar log de envio.'
        });
      }

      if (!ehAdmin && idCondominioFinal !== idCondominioToken) {
        return res.status(403).json({
          message: 'Sem permissão para registrar log em outro condomínio.'
        });
      }

      const idRelatorio = this._toInt(req.body.id_relatorio, null);
      const status = this._normalizarTextoOuNull(req.body.status);
      const mensagem = this._normalizarTextoOuNull(req.body.mensagem);
      const dataEnvio = this._normalizarTextoOuNull(req.body.data_envio);

      const created = await postgres.query(
        `INSERT INTO "condominio-bh".tb_sgw_rel_envio_log (
            id_condominio,
            id_relatorio,
            data_envio,
            status,
            mensagem
          ) VALUES (
            :id_condominio,
            :id_relatorio,
            COALESCE(:data_envio::timestamp, now()),
            :status,
            :mensagem
          )
          RETURNING *`,
        {
          replacements: {
            id_condominio: idCondominioFinal,
            id_relatorio: idRelatorio,
            data_envio: dataEnvio,
            status,
            mensagem
          }
        }
      );

      return res.status(201).json({
        message: 'Log de envio registrado com sucesso.',
        data: created[0][0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao registrar log de envio de relatório.',
        detail: error.message
      });
    }
  }

  // PG 9.2 sem extensão unaccent: remove acento via translate. Maiúsculas acentuadas
  // ficam no mapa para não depender de lower() respeitar o locale do banco.
  _sqlSemAcento(expr) {
    return `translate(lower(COALESCE(${expr}, '')), 'áàâãäéèêëíìîïóòôõöúùûüçñÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ', 'aaaaaeeeeiiiiooooouuuucnaaaaaeeeeiiiiooooouuuucn')`;
  }

  // Busca livre da listagem de moradores (query `busca`). Grava os parâmetros em `bind`
  // e devolve a condição OR para juntar com AND aos demais filtros.
  _montarFiltroBuscaMoradores(busca, bind) {
    const termoSemAcento = busca.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    bind.busca = `%${termoSemAcento.replace(/[\\%_]/g, '\\$&')}%`;

    const camposTexto = [
      'tu.nome',
      'tu.sobrenome',
      "COALESCE(tu.nome, '') || ' ' || COALESCE(tu.sobrenome, '')",
      'tu.email',
      'tu.apartamento',
      'tu.bloco'
    ];
    const condicoes = camposTexto.map(
      (campo) => `${this._sqlSemAcento(campo)} LIKE $busca::text ESCAPE '\\'`
    );

    const digitos = busca.replace(/\D/g, '');
    if (digitos) {
      bind.busca_digitos = `%${digitos}%`;
      condicoes.push("regexp_replace(COALESCE(tu.telefone, ''), '\\D', '', 'g') LIKE $busca_digitos::text");
      condicoes.push("regexp_replace(COALESCE(tu.cpf, ''), '\\D', '', 'g') LIKE $busca_digitos::text");
    }

    // Protocolo "USR-000021" (ou só dígitos) também casa pelo id.
    const protocolo = /^(?:usr-?)?(\d+)$/i.exec(busca.replace(/\s+/g, ''));
    const idProtocolo = protocolo ? Number(protocolo[1]) : 0;
    if (idProtocolo > 0 && idProtocolo <= 2147483647) {
      bind.busca_id = idProtocolo;
      condicoes.push('tu.id = $busca_id::int');
    }

    return `(${condicoes.join(' OR ')})`;
  }

  async listarMoradores(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar moradores.'
        });
      }

      // bind (prepared statement) em vez de replacements: os valores não são inlinados no SQL.
      const bindBase = {
        eh_admin: ehAdmin,
        id_condominio: idCondominioToken
      };

      const nomeFiltro = this._normalizarTextoOuNull(req.query.nome);
      const buscaFiltro = this._normalizarTextoOuNull(req.query.busca);
      const cpfFiltro = this._normalizarTextoOuNull(req.query.cpf);
      const statusFiltro = this._normalizarTextoOuNull(req.query.status);
      const tipoMoradorFiltro = this._normalizarTextoOuNull(req.query.tipo_morador);
      const idUnidadeFiltro = this._toInt(req.query.id_unidade, null);
      const ativoQuery = req.query.ativo;
      let ativoFiltro = null;
      if (ativoQuery !== undefined && ativoQuery !== null && String(ativoQuery).trim() !== '') {
        const ativoNormalizado = String(ativoQuery).trim().toLowerCase();
        if (['true', '1'].includes(ativoNormalizado)) {
          ativoFiltro = true;
        } else if (['false', '0'].includes(ativoNormalizado)) {
          ativoFiltro = false;
        }
      }

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 100);
      const offset = (page - 1) * pageSize;

      const whereParts = [
        `(
          $eh_admin::boolean = true
          OR (
            tu.id_condominio = $id_condominio::int
            AND COALESCE(tu.tipo_perfil_id::text, '0') <> '1'
          )
        )`
      ];

      if (nomeFiltro) {
        whereParts.push(`(
          tu.nome ILIKE $nome::text
          OR tu.sobrenome ILIKE $nome::text
          OR TRIM(COALESCE(tu.nome, '') || ' ' || COALESCE(tu.sobrenome, '')) ILIKE $nome::text
        )`);
        bindBase.nome = `%${nomeFiltro}%`;
      }

      if (cpfFiltro) {
        whereParts.push("regexp_replace(COALESCE(tu.cpf, ''), '\\D', '', 'g') = regexp_replace($cpf::text, '\\D', '', 'g')");
        bindBase.cpf = cpfFiltro;
      }

      if (statusFiltro) {
        whereParts.push("lower(COALESCE(tu.status, '')) = $status::text");
        bindBase.status = String(statusFiltro).toLowerCase();
      }

      if (tipoMoradorFiltro) {
        whereParts.push("lower(COALESCE(tu.tipo_morador, '')) = $tipo_morador::text");
        bindBase.tipo_morador = String(tipoMoradorFiltro).toLowerCase();
      }

      if (idUnidadeFiltro) {
        whereParts.push('tu.id_unidade_predio = $id_unidade::int');
        bindBase.id_unidade = idUnidadeFiltro;
      }

      if (ativoFiltro === true) {
        whereParts.push("lower(COALESCE(tu.status, '')) = $status_ativo::text");
        bindBase.status_ativo = 'ativo';
      } else if (ativoFiltro === false) {
        whereParts.push("lower(COALESCE(tu.status, '')) <> $status_ativo::text");
        bindBase.status_ativo = 'ativo';
      }

      if (buscaFiltro) {
        whereParts.push(this._montarFiltroBuscaMoradores(buscaFiltro, bindBase));
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh"."tb-usuarios" tu
          WHERE ${whereClause}`,
        {
          bind: bindBase,
          type: QueryTypes.SELECT
        }
      );

      const rows = await postgres.query(
        `SELECT
            tu.id,
            tu.id_condominio,
            tc.nome AS nome_condominio,
            tc.escrita_bloco,
            tc.qtde_ap_bloco,
            tc.modelo_fatura,
            tc.qtde_blocos,
            tu.nome,
            tu.sobrenome,
            tu.cpf,
            tu.email,
            tu.telefone,
          tu.path_avatar,
            tu.tipo_morador,
            tu.tipo_perfil_id,
            tu.tipo,
            tu.status,
            tu.apartamento,
            tu.bloco,
            tu.id_unidade_predio AS id_unidade,
            tu.mensagem_whatsapp,
            tu.mensagem_telegram,
            COALESCE(tu.morador_principal, false) AS morador_principal,
            (SELECT cu_bb.baixar_boleto FROM "condominio-bh".tb_condominios_unidades cu_bb WHERE cu_bb.id = tu.id_unidade_predio) AS unidade_baixar_boleto,
            tu.created_at,
            tu.updated_at,
            (
              SELECT r.id
                FROM "condominio-bh".tb_regulamento r
               WHERE r.id_condominio = tu.id_condominio
                 AND r.ativo = true
               ORDER BY r.publicado_em DESC, r.id DESC
               LIMIT 1
            ) AS id_regulamento_ativo,
            CASE
              WHEN (
                SELECT MAX(a.aceito_em)
                  FROM "condominio-bh".tb_regulamento_aceite a
                 WHERE a.id_usuario = tu.id
                   AND a.id_regulamento = (
                     SELECT r2.id
                       FROM "condominio-bh".tb_regulamento r2
                      WHERE r2.id_condominio = tu.id_condominio
                        AND r2.ativo = true
                      ORDER BY r2.publicado_em DESC, r2.id DESC
                      LIMIT 1
                   )
              ) IS NOT NULL THEN true ELSE false END AS aceitou_regulamento_ativo,
            (
              SELECT MAX(a.aceito_em)
                FROM "condominio-bh".tb_regulamento_aceite a
               WHERE a.id_usuario = tu.id
                 AND a.id_regulamento = (
                   SELECT r3.id
                     FROM "condominio-bh".tb_regulamento r3
                    WHERE r3.id_condominio = tu.id_condominio
                      AND r3.ativo = true
                    ORDER BY r3.publicado_em DESC, r3.id DESC
                    LIMIT 1
                 )
            ) AS aceite_regulamento_ativo_em,
            (
              SELECT row_to_json(resumo)
                FROM (
                  SELECT
                    CASE WHEN COUNT(*) > 0 THEN 'atrasado' ELSE 'em_dia' END AS status,
                    COUNT(*)::int AS qtde_boletos_em_aberto,
                    COALESCE(SUM(r.valor + COALESCE(r.valor_fundo_reserva, 0)), 0)::numeric AS saldo_total_devedor,
                    COALESCE(MAX(CURRENT_DATE - r.data_vencimento), 0)::int AS dias_atraso
                  FROM "condominio-bh".tb_fin_receitas r
                 WHERE r.id_unidade = tu.id_unidade_predio
                   AND r.id_condominio = tu.id_condominio
                   AND r.situacao = 'em_aberto'
                   AND r.data_vencimento < CURRENT_DATE
                ) resumo
            ) AS situacao_financeira,
            (
              SELECT row_to_json(mp)
                FROM (
                  SELECT u.id, u.nome, u.sobrenome, u.cpf, u.email
                    FROM "condominio-bh"."tb-usuarios" u
                   WHERE u.id_condominio = tu.id_condominio
                     AND u.id_unidade_predio = tu.id_unidade_predio
                     AND u.morador_principal = true
                   ORDER BY u.id
                   LIMIT 1
                ) mp
            ) AS morador_principal_unidade
          FROM "condominio-bh"."tb-usuarios" tu
          LEFT JOIN "condominio-bh"."tb-condominios" tc
            ON tc.id = tu.id_condominio
          WHERE ${whereClause}
          ORDER BY NULLIF(tu.apartamento, '')::int ASC NULLS LAST, tu.nome ASC, tu.id DESC
          LIMIT $limit::int OFFSET $offset::int`,
        {
          bind: {
            ...bindBase,
            limit: pageSize,
            offset
          },
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        data: this._projetarUsuariosPorPerfil(req, this._anexarAvatarUrlUsuarios(req, rows))
      });
    } catch (error) {
      return res.status(500).json({
        error: 'Falha ao listar moradores no PostgreSQL',
        detail: error.message
      });
    }
  }

  // Dados pessoais por perfil (incidente 22/11/2026, LGPD). Gestão (1/3/4)
  // vê o cadastro completo dos usuários do próprio condomínio; o próprio
  // usuário vê o seu. Demais perfis veem de terceiros só a identificação
  // mínima; Portaria e Colaborador também o telefone (contato operacional).
  static get CAMPOS_USUARIO_PUBLICOS() {
    return ['id', 'nome', 'sobrenome', 'apartamento', 'bloco', 'id_unidade', 'id_unidade_predio', 'avatar_url',
      'tipo_perfil_id', 'nome_perfil', 'tipo', 'status', 'tipo_morador', 'morador_principal', 'id_condominio'];
  }

  _projetarUsuarioPorPerfil(req, usuario) {
    if (!usuario || typeof usuario !== 'object' || permissoes.ehGestor(req)) {
      return usuario;
    }
    const idUsuario = this._toInt(usuario.id ?? usuario.id_usuario, null);
    if (idUsuario !== null && idUsuario === this._toInt(req.idcliente, null)) {
      return usuario;
    }
    const campos = new Set(CondominioController.CAMPOS_USUARIO_PUBLICOS);
    if (permissoes.temPerfil(req, permissoes.PERFIL.PORTARIA, permissoes.PERFIL.COLABORADOR)) {
      campos.add('telefone');
    }
    const projetado = {};
    for (const campo of campos) {
      if (Object.prototype.hasOwnProperty.call(usuario, campo)) {
        projetado[campo] = usuario[campo];
      }
    }
    return projetado;
  }

  _projetarUsuariosPorPerfil(req, lista) {
    return Array.isArray(lista) ? lista.map((usuario) => this._projetarUsuarioPorPerfil(req, usuario)) : lista;
  }

  async consultarUsuariosBase(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          success: false,
          message: 'Token sem id_condominio para consultar usuários.'
        });
      }

      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);
      const blocoFiltro = this._normalizarTextoOuNull(req.query.bloco);
      const apartamentoFiltro = this._normalizarTextoOuNull(req.query.apartamento);

      if (!ehAdmin && idCondominioFiltro && idCondominioFiltro !== idCondominioToken) {
        return res.status(403).json({
          success: false,
          message: 'Sem permissão para consultar usuários de outro condomínio.'
        });
      }

      const replacements = {
        eh_admin: ehAdmin,
        id_condominio_token: idCondominioToken
      };

      const whereParts = [
        '(:eh_admin = true OR tu.id_condominio = :id_condominio_token)'
      ];

      if (idCondominioFiltro) {
        whereParts.push('tu.id_condominio = :id_condominio_filtro');
        replacements.id_condominio_filtro = idCondominioFiltro;
      }

      if (blocoFiltro) {
        whereParts.push("lower(COALESCE(tu.bloco, '')) = :bloco");
        replacements.bloco = String(blocoFiltro).toLowerCase();
      }

      if (apartamentoFiltro) {
        whereParts.push("lower(COALESCE(tu.apartamento, '')) = :apartamento");
        replacements.apartamento = String(apartamentoFiltro).toLowerCase();
      }

      const whereClause = whereParts.join(' AND ');

      const usuarios = await postgres.query(
        `SELECT
            tu.id,
            tu.id_condominio,
            tc.nome AS nome_condominio,
            tu.nome,
            tu.sobrenome,
            tu.cpf,
            tu.email,
            tu.telefone,
            tu.path_avatar,
            tu.tipo_morador,
            tu.tipo_perfil_id,
            tu.tipo,
            tu.status,
            tu.data_nascimento,
            tu.genero,
            tu.endereco_logradouro,
            tu.endereco_numero,
            tu.endereco_complemento,
            tu.endereco_bairro,
            tu.endereco_cidade,
            tu.endereco_uf,
            tu.endereco_cep,
            tu.apartamento,
            tu.bloco,
            tu.observacoes,
            tu.last_login_at,
            tu.mensagem_whatsapp,
            tu.mensagem_telegram,
            COALESCE(tu.morador_principal, false) AS morador_principal,
            (SELECT cu_bb.baixar_boleto FROM "condominio-bh".tb_condominios_unidades cu_bb WHERE cu_bb.id = tu.id_unidade_predio) AS unidade_baixar_boleto,
            tu.created_at,
            tu.updated_at
          FROM "condominio-bh"."tb-usuarios" tu
          LEFT JOIN "condominio-bh"."tb-condominios" tc
            ON tc.id = tu.id_condominio
          WHERE ${whereClause}
          ORDER BY tu.id DESC`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      if (ehAdmin) {

        await registrarAuditoria({ req, acao: "leitura_cross_tenant", entidade: "usuarios_base", detalhes: { id_condominio_filtro: idCondominioFiltro || null, total: usuarios.length } });

      }

      return res.status(200).json({
        success: true,
        total: usuarios.length,
        filtros: {
          id_condominio: idCondominioFiltro || (ehAdmin ? null : idCondominioToken),
          bloco: blocoFiltro,
          apartamento: apartamentoFiltro
        },
        data: this._projetarUsuariosPorPerfil(req, this._anexarAvatarUrlUsuarios(req, usuarios))
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: 'Falha ao consultar usuários da base.',
        detail: error.message
      });
    }
  }

  async relatorioUsuarios(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para consultar relatório de usuários.'
        });
      }

      const statusFiltro = this._normalizarTextoOuNull(req.query.status);
      const tipoMoradorFiltro = this._normalizarTextoOuNull(req.query.tipo_morador);
      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 100);
      const offset = (page - 1) * pageSize;

      const replacements = {
        eh_admin: ehAdmin,
        id_condominio_token: idCondominioToken,
        limit: pageSize,
        offset
      };

      const whereParts = [
        `(
          :eh_admin = true
          OR (
            tu.id_condominio = :id_condominio_token
            AND COALESCE(tu.tipo_perfil_id::text, '0') <> '1'
          )
        )`
      ];

      if (statusFiltro) {
        if (/^\d+$/.test(String(statusFiltro))) {
          const statusCode = this._toInt(statusFiltro, null);
          if (statusCode === 1) {
            whereParts.push("lower(COALESCE(tu.status, '')) = :status_ativo");
            replacements.status_ativo = 'ativo';
          } else if (statusCode === 0) {
            whereParts.push("lower(COALESCE(tu.status, '')) = :status_inativo");
            replacements.status_inativo = 'inativo';
          }
          // statusCode 2 (todos) não aplica filtro adicional.
        } else {
          whereParts.push("lower(COALESCE(tu.status, '')) = :status");
          replacements.status = String(statusFiltro).toLowerCase();
        }
      }

      if (tipoMoradorFiltro) {
        whereParts.push("lower(COALESCE(tu.tipo_morador, '')) = :tipo_morador");
        replacements.tipo_morador = String(tipoMoradorFiltro).toLowerCase();
      }

      if (idCondominioFiltro) {
        if (!ehAdmin && idCondominioFiltro !== idCondominioToken) {
          return res.status(403).json({
            message: 'Sem permissão para consultar relatório de outro condomínio.'
          });
        }

        whereParts.push('tu.id_condominio = :id_condominio_filtro');
        replacements.id_condominio_filtro = idCondominioFiltro;
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh"."tb-usuarios" tu
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const rows = await postgres.query(
        `SELECT
            tc.nome AS nome_condominio,
            tu.bloco,
            tu.apartamento,
            tu.nome,
            tu.sobrenome,
            tu.cpf,
            tu.email,
            tu.telefone,
            tu.tipo_morador,
            tu.tipo,
            tu.status
          FROM "condominio-bh"."tb-usuarios" tu
          LEFT JOIN "condominio-bh"."tb-condominios" tc
            ON tc.id = tu.id_condominio
          WHERE ${whereClause}
          ORDER BY tc.nome ASC, tu.nome ASC, tu.id DESC
          LIMIT :limit OFFSET :offset`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        data: this._projetarUsuariosPorPerfil(req, rows)
      });
    } catch (error) {
      return res.status(500).json({
        error: 'Falha ao gerar relatório de usuários no PostgreSQL',
        detail: error.message
      });
    }
  }

  async relatorioConsumo(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para consultar relatório de consumo.'
        });
      }

      const statusFiltro = this._normalizarTextoOuNull(req.query.status);
      const periodoInicio = this._normalizarTextoOuNull(req.query.periodo_inicio) || this._normalizarTextoOuNull(req.query.periodoInicio);
      const periodoFim = this._normalizarTextoOuNull(req.query.periodo_fim) || this._normalizarTextoOuNull(req.query.periodoFim);
      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);
      const idTipoConsumoFiltro = this._toInt(req.query.id_tipo_consumo, null);

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 500);
      const offset = (page - 1) * pageSize;

      const replacements = {
        eh_admin: ehAdmin,
        id_condominio_token: idCondominioToken,
        limit: pageSize,
        offset
      };

      const whereParts = [
        `(
          :eh_admin = true
          OR cr.id_condominio = :id_condominio_token
        )`
      ];

      if (idCondominioFiltro) {
        if (!ehAdmin && idCondominioFiltro !== idCondominioToken) {
          return res.status(403).json({
            message: 'Sem permissão para consultar relatório de consumo de outro condomínio.'
          });
        }

        whereParts.push('cr.id_condominio = :id_condominio_filtro');
        replacements.id_condominio_filtro = idCondominioFiltro;
      }

      if (periodoInicio) {
        whereParts.push('cr.competencia >= :periodo_inicio::date');
        replacements.periodo_inicio = periodoInicio;
      }

      if (periodoFim) {
        whereParts.push("cr.competencia < (:periodo_fim::date + INTERVAL '1 day')");
        replacements.periodo_fim = periodoFim;
      }

      if (idTipoConsumoFiltro) {
        whereParts.push('cr.id_tipo_consumo = :id_tipo_consumo');
        replacements.id_tipo_consumo = idTipoConsumoFiltro;
      }

      if (statusFiltro) {
        if (/^\d+$/.test(String(statusFiltro))) {
          const statusCode = this._toInt(statusFiltro, null);
          if (statusCode === 1) {
            whereParts.push("lower(COALESCE(cr.status, '')) = :status_ativo");
            replacements.status_ativo = 'ativo';
          } else if (statusCode === 0) {
            whereParts.push("lower(COALESCE(cr.status, '')) = :status_inativo");
            replacements.status_inativo = 'inativo';
          }
          // statusCode 2 (todos) não aplica filtro adicional.
        } else {
          whereParts.push("lower(COALESCE(cr.status, '')) = :status");
          replacements.status = String(statusFiltro).toLowerCase();
        }
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh".tb_consumo_registros cr
          LEFT JOIN "condominio-bh".tb_consumo_tipo ct
            ON ct.id = cr.id_tipo_consumo
          LEFT JOIN "condominio-bh"."tb-usuarios" tu
            ON tu.id = cr.id_usuario
          LEFT JOIN "condominio-bh"."tb-condominios" tc
            ON tc.id = cr.id_condominio
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const rows = await postgres.query(
        `SELECT
            cr.id,
            cr.id_tipo_consumo,
            ct.nome AS tipo_consumo,
            cr.created_at AS data_cadastro,
            cr.leitura_anterior AS leitura_inicial,
            cr.leitura_atual AS leitura_final,
            cr.competencia AS mes_consumo,
            cr.valor_unitario AS tarifa_cobranca,
            cr.valor_total AS valor_total_calculado,
            cr.observacao,
            cr.status,
            tc.nome AS nome_condominio,
            tc.cnpj AS cnpj_condominio,
            tc.email AS email_condominio,
            tu.nome || ' ' || tu.sobrenome AS nome_morador,
            tu.sobrenome AS sobrenome_morador,
            tu.bloco as torre,
            tu.apartamento
          FROM "condominio-bh".tb_consumo_registros cr
          LEFT JOIN "condominio-bh".tb_consumo_tipo ct
            ON ct.id = cr.id_tipo_consumo
          LEFT JOIN "condominio-bh"."tb-usuarios" tu
            ON tu.id = cr.id_usuario
          LEFT JOIN "condominio-bh"."tb-condominios" tc
            ON tc.id = cr.id_condominio
          WHERE ${whereClause}
          ORDER BY cr.created_at DESC, cr.id DESC
          LIMIT :limit OFFSET :offset`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        data: rows
      });
    } catch (error) {
      return res.status(500).json({
        error: 'Falha ao gerar relatório de consumo no PostgreSQL',
        detail: error.message
      });
    }
  }

  async relatorioReservas(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para consultar relatório de reservas.'
        });
      }

      const statusFiltro = this._normalizarTextoOuNull(req.query.status);
      const periodoInicio =
        this._normalizarTextoOuNull(req.query.periodo_inicio) ||
        this._normalizarTextoOuNull(req.query.periodoInicio);
      const periodoFim =
        this._normalizarTextoOuNull(req.query.periodo_fim) ||
        this._normalizarTextoOuNull(req.query.periodoFim);
      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);
      const idEspacoFiltro = this._toInt(req.query.id_espaco, null);
      const idUsuarioFiltro = this._toInt(req.query.id_usuario, null);

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 500);
      const offset = (page - 1) * pageSize;

      const replacements = {
        eh_admin: ehAdmin,
        id_condominio_token: idCondominioToken,
        limit: pageSize,
        offset
      };

      const whereParts = [
        `(
          :eh_admin = true
          OR ea.id_condominio = :id_condominio_token
        )`
      ];

      if (idCondominioFiltro) {
        if (!ehAdmin && idCondominioFiltro !== idCondominioToken) {
          return res.status(403).json({
            message: 'Sem permissão para consultar relatório de reservas de outro condomínio.'
          });
        }

        whereParts.push('ea.id_condominio = :id_condominio_filtro');
        replacements.id_condominio_filtro = idCondominioFiltro;
      }

      if (idEspacoFiltro) {
        whereParts.push('ea.id_espaco = :id_espaco');
        replacements.id_espaco = idEspacoFiltro;
      }

      if (idUsuarioFiltro) {
        whereParts.push('ea.id_usuario = :id_usuario');
        replacements.id_usuario = idUsuarioFiltro;
      }

      if (periodoInicio) {
        whereParts.push('ea.data_agendamento >= :periodo_inicio::date');
        replacements.periodo_inicio = periodoInicio;
      }

      if (periodoFim) {
        whereParts.push("ea.data_agendamento < (:periodo_fim::date + INTERVAL '1 day')");
        replacements.periodo_fim = periodoFim;
      }

      if (statusFiltro) {
        const statusTokens = String(statusFiltro)
          .split(',')
          .map((item) => String(item).trim().toLowerCase())
          .filter((item) => item !== '');

        const hasTodos = statusTokens.some((item) => ['todos', 'all'].includes(item));
        if (!hasTodos) {
          const statusIds = [
            ...new Set(
              statusTokens
                .map((item) => this._toInt(item, null))
                .filter((item) => item !== null && item > 0)
            )
          ];

          if (statusIds.length === 1) {
            whereParts.push('ea.status = :status_id');
            replacements.status_id = statusIds[0];
          } else if (statusIds.length > 1) {
            whereParts.push('ea.status IN (:status_ids)');
            replacements.status_ids = statusIds;
          }
        }
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh".tb_espaco_agenda ea
          LEFT JOIN "condominio-bh"."tb-usuarios" tu
            ON tu.id = ea.id_usuario
          LEFT JOIN "condominio-bh"."tb-condominios" tc
            ON tc.id = ea.id_condominio
          LEFT JOIN "condominio-bh".tb_espaco e
            ON e.id = ea.id_espaco
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const rows = await postgres.query(
        `SELECT
            ea.id,
            ea.id_condominio,
            ea.id_espaco,
            ea.id_usuario,
            ea.id_usuario_cadastro,
            ea.observacoes,
            ea.created_at AS data_cadastro,
            ea.data_agendamento,
            ea.periodo_manha,
            ea.periodo_tarde,
            ea.periodo_noite,
            ea.status,
            tu.nome || ' ' || tu.sobrenome AS nome_morador,
            tu.apartamento,
            tu.bloco as torre,
            tc.nome AS nome_condominio,
            tc.cnpj AS cnpj_condominio,
            tc.email AS email_condominio,
            e.nome AS nome_espaco,
            ea.taxa_reserva,
            ea.custo_limpeza,
            est.descricao_status AS descricao_status,
            tu_cadastro.nome || ' ' || tu_cadastro.sobrenome AS nome_usuario_cadastro
          FROM "condominio-bh".tb_espaco_agenda ea
          LEFT JOIN "condominio-bh"."tb-usuarios" tu
            ON tu.id = ea.id_usuario
          LEFT JOIN "condominio-bh"."tb-condominios" tc
            ON tc.id = ea.id_condominio
          LEFT JOIN "condominio-bh".tb_espaco e
            ON e.id = ea.id_espaco
          LEFT JOIN "condominio-bh".tb_status_tratamento est
            ON est.id = ea.status
          LEFT JOIN "condominio-bh"."tb-usuarios" tu_cadastro
            ON tu_cadastro.id = ea.id_usuario_cadastro
          WHERE ${whereClause}
          ORDER BY ea.data_agendamento asc, ea.id DESC
          LIMIT :limit OFFSET :offset`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        data: rows
      });
    } catch (error) {
      return res.status(500).json({
        error: 'Falha ao gerar relatório de reservas no PostgreSQL',
        detail: error.message
      });
    }
  }

  async relatorioComunicacoes(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para consultar relatório de comunicações.'
        });
      }

      const statusFiltro = this._normalizarTextoOuNull(req.query.status);
      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);
      const idTipoDashboardFiltro = this._toInt(req.query.tipo ?? req.query.id_tipo_dashboard, null);
      const idUsuarioLancamentoFiltro = this._toInt(
        req.query.id_usuario_lancamento ?? req.query.id_usuario,
        null
      );
      const periodoInicio =
        this._normalizarTextoOuNull(req.query.periodo_inicio) ||
        this._normalizarTextoOuNull(req.query.periodoInicio);
      const periodoFim =
        this._normalizarTextoOuNull(req.query.periodo_fim) ||
        this._normalizarTextoOuNull(req.query.periodoFim);

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 500);
      const offset = (page - 1) * pageSize;

      const replacements = {
        eh_admin: ehAdmin,
        id_condominio_token: idCondominioToken,
        limit: pageSize,
        offset
      };

      const whereParts = [
        `(
          :eh_admin = true
          OR dr.id_condominio = :id_condominio_token
        )`
      ];

      if (idCondominioFiltro) {
        if (!ehAdmin && idCondominioFiltro !== idCondominioToken) {
          return res.status(403).json({
            message: 'Sem permissão para consultar comunicações de outro condomínio.'
          });
        }

        whereParts.push('dr.id_condominio = :id_condominio_filtro');
        replacements.id_condominio_filtro = idCondominioFiltro;
      }

      if (idTipoDashboardFiltro) {
        whereParts.push('dr.tipo = :tipo');
        replacements.tipo = idTipoDashboardFiltro;
      }

      if (idUsuarioLancamentoFiltro) {
        whereParts.push('dr.id_usuario = :id_usuario_lancamento');
        replacements.id_usuario_lancamento = idUsuarioLancamentoFiltro;
      }

      if (periodoInicio) {
        whereParts.push('dr.created_at >= :periodo_inicio::date');
        replacements.periodo_inicio = periodoInicio;
      }

      if (periodoFim) {
        whereParts.push("dr.created_at < (:periodo_fim::date + INTERVAL '1 day')");
        replacements.periodo_fim = periodoFim;
      }

      if (statusFiltro) {
        const statusTokens = String(statusFiltro)
          .split(',')
          .map((item) => String(item).trim().toLowerCase())
          .filter((item) => item !== '');

        const hasTodos = statusTokens.some((item) => ['todos', 'all'].includes(item));
        if (!hasTodos && statusTokens.length > 0) {
          whereParts.push("LOWER(COALESCE(dr.status, '')) IN (:status_list)");
          replacements.status_list = [...new Set(statusTokens)];
        }
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh".tb_dashboard_registro dr
          LEFT JOIN "condominio-bh".tb_dashboard_tipo dt
            ON dt.id = dr.tipo
          LEFT JOIN "condominio-bh"."tb-usuarios" tu
            ON tu.id = dr.id_usuario
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const rows = await postgres.query(
        `SELECT
            dr.id,
            dr.tipo,
            dt.codigo AS tipo_codigo,
            dt.descricao AS tipo_descricao,
            dr.titulo,
            dr.descricao,
            dr.status,
            dr.data_inicio,
            dr.data_fim,
            dr.data_referencia,
            dr.origem,
            dr.prioridade,
            dr.exibicao_dashboard,
            dr.id_usuario AS id_usuario_lancamento,
            tu.nome || ' ' || tu.sobrenome AS nome_usuario_lancamento,
            tu.sobrenome AS sobrenome_usuario_lancamento,
            TRIM(COALESCE(tu.nome, '') || ' ' || COALESCE(tu.sobrenome, '')) AS usuario_lancamento_nome_completo,
            tu.email AS usuario_lancamento_email,
            dr.id_condominio,
            c.nome AS nome_condominio,
            c.cnpj AS cnpj_condominio,
            c.email AS email_condominio,
            dr.created_at,
            dr.updated_at
          FROM "condominio-bh".tb_dashboard_registro dr
          LEFT JOIN "condominio-bh".tb_dashboard_tipo dt
            ON dt.id = dr.tipo
          LEFT JOIN "condominio-bh"."tb-usuarios" tu
            ON tu.id = dr.id_usuario
          LEFT JOIN "condominio-bh"."tb-condominios" c
            ON c.id = dr.id_condominio
          WHERE ${whereClause}
          ORDER BY dr.id DESC, dr.created_at DESC 
          LIMIT :limit OFFSET :offset`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        data: rows
      });
    } catch (error) {
      return res.status(500).json({
        error: 'Falha ao gerar relatório de comunicações no PostgreSQL',
        detail: error.message
      });
    }
  }

  async relatorioExportPdf(req, res) {
    try {
      const modulo = this._normalizarTextoOuNull(req.query.modulo);
      const moduloNormalizado = String(modulo || '').trim().toLowerCase();

      if (moduloNormalizado === 'usuarios') {
        return this.relatorioUsuarios(req, res);
      }

      if (moduloNormalizado === 'consumo') {
        return this.relatorioConsumo(req, res);
      }

      if (moduloNormalizado === 'reserva' || moduloNormalizado === 'reservas') {
        return this.relatorioReservas(req, res);
      }

      if (moduloNormalizado === 'comunicacao' || moduloNormalizado === 'comunicacoes') {
        return this.relatorioComunicacoes(req, res);
      }

      return res.status(400).json({
        message: 'Módulo de relatório inválido.',
        modulos_suportados: ['usuarios', 'consumo', 'reserva', 'comunicacoes']
      });
    } catch (error) {
      return res.status(500).json({
        error: 'Falha ao processar relatorio-export-pdf.php',
        detail: error.message
      });
    }
  }

  async listarUsuariosPorPerfis(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idUsuarioToken = this._toInt(req.idcliente, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar usuários por perfil.'
        });
      }

      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);
      if (idCondominioFiltro && !ehAdmin && idCondominioFiltro !== idCondominioToken) {
        return res.status(403).json({
          message: 'Sem permissão para listar usuários de outro condomínio.'
        });
      }

      const idCondominioRef = idCondominioFiltro || idCondominioToken;
      if (!idCondominioRef) {
        return res.status(400).json({
          message: 'Informe id_condominio na query string (obrigatório para Admin).'
        });
      }

      const perfilIdsRaw =
        req.query.perfil_ids ?? req.query.tipo_perfil_ids ?? req.query.id_perfil ?? req.query.id_perfis;

      const perfilIds = String(perfilIdsRaw || '')
        .split(',')
        .map((item) => this._toInt(item.trim(), null))
        .filter((item) => item !== null && item > 0);

      const perfilIdsUnicos = [...new Set(perfilIds)];
      const perfilIdsTexto = perfilIdsUnicos.map((item) => String(item));

      if (perfilIdsUnicos.length === 0) {
        return res.status(400).json({
          message: 'Informe ao menos um perfil válido em perfil_ids (ex.: 1,2,3).'
        });
      }

      const data = await postgres.query(
        `SELECT
            tu.id,
            tu.id_condominio,
            tc.nome AS nome_condominio,
            tc.escrita_bloco,
            tc.qtde_ap_bloco,
            tc.modelo_fatura,
            tc.qtde_blocos,
            tu.nome,
            tu.sobrenome,
            tu.cpf,
            tu.email,
            tu.telefone,
            tu.path_avatar,
            tu.tipo_morador,
            tu.tipo_perfil_id,
            tu.tipo,
            tu.status,
            tu.apartamento,
            tu.bloco,
            tu.mensagem_whatsapp,
            tu.mensagem_telegram,
            COALESCE(tu.morador_principal, false) AS morador_principal,
            (SELECT cu_bb.baixar_boleto FROM "condominio-bh".tb_condominios_unidades cu_bb WHERE cu_bb.id = tu.id_unidade_predio) AS unidade_baixar_boleto,
            tu.created_at,
            tu.updated_at
          FROM "condominio-bh"."tb-usuarios" tu
          LEFT JOIN "condominio-bh"."tb-condominios" tc
            ON tc.id = tu.id_condominio
          WHERE tu.id_condominio = :id_condominio
            AND tu.tipo_perfil_id::text IN (:perfil_ids)
          ORDER BY tu.nome ASC, tu.id ASC`,
        {
          replacements: {
            id_condominio: idCondominioRef,
            perfil_ids: perfilIdsTexto
          },
          type: QueryTypes.SELECT
        }
      );

      const usuarioLogadoRows = idUsuarioToken
        ? await postgres.query(
            `SELECT
                tu.id,
                tu.id_condominio,
                tc.nome AS nome_condominio,
                tc.escrita_bloco,
                tc.qtde_ap_bloco,
                tc.modelo_fatura,
                tc.qtde_blocos,
                tu.nome,
                tu.sobrenome,
                tu.apartamento,
                tu.bloco,
                tu.email,
                tu.tipo_perfil_id,
                tu.tipo,
                tu.mensagem_whatsapp,
                tu.mensagem_telegram,
                COALESCE(tu.morador_principal, false) AS morador_principal,
                (SELECT cu_bb.baixar_boleto FROM "condominio-bh".tb_condominios_unidades cu_bb WHERE cu_bb.id = tu.id_unidade_predio) AS unidade_baixar_boleto
              FROM "condominio-bh"."tb-usuarios" tu
              LEFT JOIN "condominio-bh"."tb-condominios" tc
                ON tc.id = tu.id_condominio
              WHERE tu.id = :id_usuario
                AND tu.id_condominio = :id_condominio
              ORDER BY tu.nome ASC, tu.id ASC  
              LIMIT 1`,
            {
              replacements: {
                id_usuario: idUsuarioToken,
                id_condominio: idCondominioToken
              },
              type: QueryTypes.SELECT
            }
          )
        : [];

      const usuarioLogado = usuarioLogadoRows && usuarioLogadoRows.length > 0 ? usuarioLogadoRows[0] : null;

      return res.status(200).json({
        total: data.length,
        filtros: {
          id_condominio: idCondominioRef,
          perfil_ids: perfilIdsUnicos
        },
        usuario_logado: usuarioLogado,
        data: this._projetarUsuariosPorPerfil(req, this._anexarAvatarUrlUsuarios(req, data))
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar usuários por perfis.',
        detail: error.message
      });
    }
  }

  async listarUsuariosPorCondominio(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      const idCondominioParam = this._toInt(req.params.id_condominio, null);
      if (!idCondominioParam) {
        return res.status(400).json({
          message: 'Parâmetro id_condominio inválido.'
        });
      }

      if (!ehAdmin && (!idCondominioToken || idCondominioToken !== idCondominioParam)) {
        return res.status(403).json({
          message: 'Usuário sem permissão para listar usuários deste condomínio.'
        });
      }

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 500), 1), 500);
      const offset = (page - 1) * pageSize;

      const replacements = {
        id_condominio: idCondominioParam,
        limit: pageSize,
        offset
      };

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh"."tb-usuarios" tu
          WHERE tu.id_condominio = :id_condominio
          `,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const rows = await postgres.query(
        `SELECT DISTINCT
    tcu.id AS id_unidade,
    tcu.unidades_bloco ,
    tcu.bloco AS bloco_unidade,
    tu.id,
    tu.id_condominio,
    tc.nome AS nome_condominio,
    tc.escrita_bloco,
    tc.qtde_ap_bloco,
    tc.modelo_fatura,
    tc.qtde_blocos,
    tu.nome,
    tu.sobrenome,
    tu.cpf,
    tu.email,
    tu.telefone,
    tu.path_avatar,
    tu.tipo_morador,
    tu.tipo_perfil_id,
    tu.tipo,
    tu.status,
    tu.apartamento,
    tu.bloco,
    tu.mensagem_whatsapp,
    tu.mensagem_telegram,
    COALESCE(tu.morador_principal, false) AS morador_principal,
    (SELECT cu_bb.baixar_boleto FROM "condominio-bh".tb_condominios_unidades cu_bb WHERE cu_bb.id = tu.id_unidade_predio) AS unidade_baixar_boleto,
    tu.created_at,
    tu.updated_at,
    tu.apartamento::int AS apartamento_ordem
    FROM "condominio-bh"."tb-condominios" tc
    INNER JOIN "condominio-bh".tb_condominios_unidades tcu
        ON tc.id = tcu.id_condominio
    LEFT JOIN "condominio-bh"."tb-usuarios" tu
        ON tu.id_condominio = tc.id
        AND tu.id_unidade_predio = tcu.id
    WHERE tc.id = :id_condominio
    ORDER BY
    apartamento_ordem ASC,
    tu.nome ASC,
    tu.id ASC
    LIMIT :limit OFFSET :offset  `,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        id_condominio: idCondominioParam,
        data: this._projetarUsuariosPorPerfil(req, this._anexarAvatarUrlUsuarios(req, rows))
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar usuários por condomínio.',
        detail: error.message
      });
    }
  }

  async criarUsuario(req, res) {
    let transaction = null;
    try {
      const erroCaminhoImagem = this._erroCaminhoImagemBody(req, 'path_avatar', 'avatar');
      if (erroCaminhoImagem) return res.status(422).json(erroCaminhoImagem);

      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para criar usuário.'
        });
      }

      if (!permissoes.ehGestor(req)) {
        return res.status(403).json({ message: 'Apenas administradores e síndicos podem cadastrar usuários.' });
      }

      const perfilSolicitado = req.body.tipo_perfil_id !== undefined && req.body.tipo_perfil_id !== null && req.body.tipo_perfil_id !== ''
        ? req.body.tipo_perfil_id
        : permissoes.PERFIL.MORADOR;
      if (!permissoes.podeAtribuirPerfil(req, perfilSolicitado)) {
        return res.status(403).json({ message: 'Seu perfil não pode atribuir este perfil de acesso.' });
      }

      // `tipo` sempre derivado de tipo_perfil_id (exceto Admin).
      if (!permissoes.ehSuperAdmin(req)) {
        delete req.body.tipo;
      }

      const {
        nome,
        sobrenome,
        cpf,
        email,
        telefone,
        data_nascimento,
        genero,
        tipo_morador,
        tipo_perfil_id,
        tipo,
        status,
        endereco_logradouro,
        endereco_numero,
        endereco_complemento,
        endereco_bairro,
        endereco_cidade,
        endereco_uf,
        endereco_cep,
        apartamento,
        bloco,
        id_unidade,
        observacoes,
        path_avatar,
        password,
        mensagem_whatsapp,
        mensagem_telegram,
        morador_principal
      } = req.body;

      // CPF obrigatório (sem mais "CPF técnico" gerado).
      const erroCpf = await this._validarCpfCadastro({ cpfBruto: cpf });
      if (erroCpf) {
        return res.status(erroCpf.status).json({ message: erroCpf.message, error_code: erroCpf.error_code });
      }
      const cpfLimpo = normalizarCpf(cpf);

      const emailNormalizado = email ? String(email).trim().toLowerCase() : null;

      let duplicado = [];
      if (emailNormalizado) {
        duplicado = await postgres.query(
          `SELECT id, email
             FROM "condominio-bh"."tb-usuarios"
            WHERE lower(email) = :email
            LIMIT 1`,
          {
            replacements: {
              email: emailNormalizado
            }
          }
        );
      }

      if (duplicado[0] && duplicado[0].length > 0) {
        return res.status(409).json({
          message: 'Já existe usuário cadastrado com esse e-mail.',
          error_code: 'email_in_use'
        });
      }

      const senha_hash = await bcrypt.hash(String(password), 10);

      let tipoResolvido = tipo || null;
      if (!tipoResolvido && tipo_perfil_id) {
        const perfilRow = await postgres.query(
          `SELECT nome FROM "condominio-bh".tb_sgw_perfil WHERE id = :id LIMIT 1`,
          { replacements: { id: this._toInt(tipo_perfil_id, null) }, type: QueryTypes.SELECT }
        );
        tipoResolvido = perfilRow?.[0]?.nome ? this._normalizarPerfil(perfilRow[0].nome) : null;
      }
      tipoResolvido = tipoResolvido || 'morador';

      const unidade = await this._resolverUnidadeUsuario({
        idCondominio: idCondominioToken,
        idUnidade: id_unidade,
        apartamento,
        bloco
      });
      if (unidade.erro) {
        return res.status(422).json({ message: unidade.erro });
      }
      const idUnidadePredioResolvido = unidade.id;
      const apartamentoResolvido = unidade.apartamento;
      const blocoResolvido = unidade.bloco;

      const moradorPrincipalFinal = this._resolverMoradorPrincipal({
        valor: this._toBoolOrNull(morador_principal),
        tipoPerfilId: tipo_perfil_id,
        status: status || 'ativo'
      });

      transaction = await postgres.transaction();
      if (moradorPrincipalFinal && idUnidadePredioResolvido) {
        await this._desmarcarOutrosPrincipaisDaUnidade({
          idCondominio: idCondominioToken,
          idUnidade: idUnidadePredioResolvido,
          transaction
        });
      }

      const insert = await postgres.query(
        `INSERT INTO "condominio-bh"."tb-usuarios" (
            id_condominio,
            nome,
            sobrenome,
            cpf,
            email,
            telefone,
            data_nascimento,
            genero,
            tipo_morador,
            tipo_perfil_id,
            tipo,
            status,
            senha_hash,
            endereco_logradouro,
            endereco_numero,
            endereco_complemento,
            endereco_bairro,
            endereco_cidade,
            endereco_uf,
            endereco_cep,
            apartamento,
            bloco,
            id_unidade_predio,
            observacoes,
            path_avatar,
            mensagem_whatsapp,
            mensagem_telegram,
            morador_principal,
            created_at,
            updated_at
        ) VALUES (
            :id_condominio,
            :nome,
            :sobrenome,
            :cpf,
            :email,
            :telefone,
            :data_nascimento,
            :genero,
            :tipo_morador,
            :tipo_perfil_id,
            :tipo,
            :status,
            :senha_hash,
            :endereco_logradouro,
            :endereco_numero,
            :endereco_complemento,
            :endereco_bairro,
            :endereco_cidade,
            :endereco_uf,
            :endereco_cep,
            :apartamento,
            :bloco,
            :id_unidade_predio,
            :observacoes,
            :path_avatar,
            :mensagem_whatsapp,
            :mensagem_telegram,
            :morador_principal,
            now(),
            now()
        )
        RETURNING id, id_condominio, nome, sobrenome, cpf, email, telefone, path_avatar, tipo_morador, tipo_perfil_id, tipo, status, apartamento, bloco, id_unidade_predio, mensagem_whatsapp, mensagem_telegram, morador_principal, created_at`,
        {
          replacements: {
            id_condominio: idCondominioToken,
            nome,
            sobrenome: sobrenome || null,
            cpf: cpfLimpo,
            email: emailNormalizado,
            telefone: telefone || null,
            data_nascimento: data_nascimento || null,
            genero: genero || null,
            tipo_morador: tipo_morador || null,
            tipo_perfil_id: this._toInt(tipo_perfil_id, null),
            tipo: tipoResolvido,
            status: status || 'ativo',
            senha_hash,
            endereco_logradouro: endereco_logradouro || null,
            endereco_numero: endereco_numero || null,
            endereco_complemento: endereco_complemento || null,
            endereco_bairro: endereco_bairro || null,
            endereco_cidade: endereco_cidade || null,
            endereco_uf: endereco_uf || null,
            endereco_cep: endereco_cep || null,
            apartamento: apartamentoResolvido,
            bloco: blocoResolvido,
            id_unidade_predio: idUnidadePredioResolvido,
            observacoes: observacoes || null,
            path_avatar: !isAvatarProxyUrl(path_avatar) ? path_avatar || null : null,
            mensagem_whatsapp: mensagem_whatsapp !== undefined ? Boolean(mensagem_whatsapp) : true,
            mensagem_telegram: mensagem_telegram !== undefined ? Boolean(mensagem_telegram) : true,
            morador_principal: moradorPrincipalFinal
          },
          transaction
        }
      );
      await transaction.commit();

      await this._enfileirarBoasVindasMorador({
        usuario: insert[0][0],
        idUsuarioCriacao: this._toInt(req.idcliente, null)
      });

      await registrarAuditoria({ req, acao: 'usuario_criado', entidade: 'usuario', entidadeId: null, detalhes: { tipo_perfil_id: this._toInt(req.body?.tipo_perfil_id, null), via: "gestao" } });

      return res.status(201).json({
        message: 'Usuário criado com sucesso.',
        data: this._anexarAvatarUrlUsuario(req, insert[0][0])
      });
    } catch (error) {
      if (transaction && !transaction.finished) {
        await transaction.rollback().catch(() => {});
      }
      return res.status(500).json({
        message: 'Falha ao criar usuário.',
        detail: error.message
      });
    }
  }

  _baseUrlConvitePermitida(valor) {
    const texto = this._normalizarTextoOuNull(valor);
    if (!texto) {
      return null;
    }
    let origem;
    try {
      const url = new URL(texto);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return null;
      }
      origem = url.origin.toLowerCase();
    } catch (_) {
      return null;
    }
    const permitidas = [process.env.APP_URL, process.env.BASE_URL, ...String(process.env.ALLOWED_INVITE_BASE_URLS || '').split(',')]
      .map((item) => {
        try {
          return item && item.trim() ? new URL(item.trim()).origin.toLowerCase() : null;
        } catch (_) {
          return null;
        }
      })
      .filter(Boolean);
    return permitidas.includes(origem) ? texto : null;
  }

  async gerarConviteMorador(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({ message: 'Token sem id_condominio para gerar convite.' });
      }

      const idPerfilToken = this._toInt(req.IdPerfil, null);
      if (![1, 3, 4].includes(idPerfilToken)) {
        return res.status(403).json({ message: 'Apenas administradores e síndicos podem gerar convites.' });
      }

      const emailConvidado = this._normalizarEmailOuNull(req.body.email);
      if (!emailConvidado) {
        return res.status(400).json({ message: 'Campo email é obrigatório para gerar convite.' });
      }

      const apartamento = req.body.apartamento ? String(req.body.apartamento).trim() : null;
      const bloco = req.body.bloco ? String(req.body.bloco).trim() : null;
      const mensagem = req.body.mensagem ? String(req.body.mensagem).trim() : null;
      // base_url do body só é aceita se a origem estiver na allowlist
      // ALLOWED_INVITE_BASE_URLS (separada por vírgula) — evita que o link do
      // convite (com o token) aponte para um site de terceiros.
      const baseUrlPadrao = process.env.APP_URL || process.env.BASE_URL || '';
      const baseUrl = this._baseUrlConvitePermitida(req.body.base_url) || baseUrlPadrao;

      const condominioRows = await postgres.query(
        `SELECT id, nome FROM "condominio-bh"."tb-condominios" WHERE id = :id LIMIT 1`,
        { replacements: { id: idCondominioToken }, type: QueryTypes.SELECT }
      );

      if (!condominioRows || condominioRows.length === 0) {
        return res.status(404).json({ message: 'Condomínio não encontrado.' });
      }

      const condominio = condominioRows[0];

      const inviteToken = jwt.sign(
        {
          id_condominio: idCondominioToken,
          email: emailConvidado,
          apartamento: apartamento || null,
          bloco: bloco || null,
          // Quem gerou o convite — remetente do e-mail de boas-vindas.
          id_usuario_criacao: this._toInt(req.idcliente, null),
          flow: 'morador_invite'
        },
        INVITE_TOKEN_SECRET,
        { expiresIn: '7d' }
      );

      waitUntil((async () => {
        try {
          await despacharEmailReserva({
            _ref: `convite_${idCondominioToken}_${Date.now()}`,
            template: 'morador_convite',
            emails: [emailConvidado],
            condominio_id: idCondominioToken,
            condominio_nome: condominio.nome || '',
            base_url: baseUrl,
            token: inviteToken,
            ...(mensagem ? { mensagem } : {})
          });
        } catch (emailErr) {
          console.error('[emailDispatch] Erro convite morador:', emailErr?.message);
        }
      })());

      return res.status(201).json({
        message: 'Convite gerado e e-mail de convite enviado.',
        data: {
          email: emailConvidado,
          apartamento,
          bloco,
          invite_token: inviteToken,
          expires_in: '7d'
        }
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao gerar convite de morador.',
        detail: error.message
      });
    }
  }

  async cadastrarUsuarioPorConvite(req, res) {
    try {
      const erroCaminhoImagem = this._erroCaminhoImagemBody(req, 'path_avatar', 'avatar');
      if (erroCaminhoImagem) return res.status(422).json(erroCaminhoImagem);

      const inviteToken = this._normalizarTextoOuNull(req.body.invite_token ?? req.body.token);
      if (!inviteToken) {
        return res.status(422).json({
          message: 'Campo invite_token (ou token) é obrigatório.'
        });
      }

      const requestIp = this._resolveRequestIp(req) || 'ip-desconhecido';
      const emailRate = this._normalizarEmailOuNull(req.body.email) || 'sem-email';
      const rateLimit = this._consumePublicRegistrationAttempt(requestIp, emailRate);

      if (!rateLimit.allowed) {
        return res.status(422).json({
          message: 'Muitas tentativas de cadastro por convite. Tente novamente em instantes.',
          retry_after_seconds: rateLimit.retryAfterSeconds
        });
      }

      let invitePayload;
      try {
        invitePayload = this._verifyInviteToken(inviteToken);
      } catch (tokenError) {
        return res.status(422).json({
          message: 'invite_token inválido ou expirado.'
        });
      }

      const inviteTokenHash = crypto.createHash('sha256').update(inviteToken).digest('hex');
      const inviteJti = this._normalizarTextoOuNull(invitePayload.jti);
      const inviteJtiKey = inviteJti ? `jti:${inviteJti}` : null;

      const inviteTokenNoLimite = this._isInviteTokenAlreadyUsed(inviteTokenHash);
      const inviteJtiNoLimite = inviteJtiKey ? this._isInviteTokenAlreadyUsed(inviteJtiKey) : false;
      if (inviteTokenNoLimite || inviteJtiNoLimite) {
        const usosAtuais = Math.max(
          this._getInviteTokenUsageCount(inviteTokenHash),
          inviteJtiKey ? this._getInviteTokenUsageCount(inviteJtiKey) : 0
        );

        return res.status(422).json({
          message: `invite_token atingiu o limite de ${INVITE_TOKEN_MAX_USES} usos.`,
          invite_token_max_uses: INVITE_TOKEN_MAX_USES,
          invite_token_used_count: usosAtuais
        });
      }

      const idCondominioToken = this._toInt(
        invitePayload.id_condominio ?? invitePayload.condominio_id ?? invitePayload.idCondominio,
        null
      );
      const apartamentoToken = this._normalizarTextoOuNull(
        invitePayload.apartamento ?? invitePayload.encomenda_apartamento
      );
      const blocoToken = this._normalizarTextoOuNull(invitePayload.bloco ?? invitePayload.encomenda_bloco);
      const unidadesBlocoToken = Array.isArray(invitePayload.unidades_bloco)
        ? invitePayload.unidades_bloco
            .map((item) => this._normalizarTextoOuNull(item))
            .filter((item) => item !== null)
        : [];
      const qtdeBlocosToken = this._toInt(invitePayload.qtde_blocos, null);
      const emailToken = this._normalizarEmailOuNull(invitePayload.email ?? invitePayload.email_usuario);

      if (!idCondominioToken) {
        return res.status(422).json({
          message: 'invite_token inválido para cadastro: dados de condomínio ausentes.'
        });
      }

      const idCondominioBody = this._toInt(req.body.id_condominio ?? req.body.condominio_id, null);
      const apartamentoBody = this._normalizarTextoOuNull(req.body.apartamento);
      const blocoBody = this._normalizarTextoOuNull(req.body.bloco);
      const emailBody = this._normalizarEmailOuNull(req.body.email);

      if (idCondominioBody && idCondominioBody !== idCondominioToken) {
        return res.status(422).json({
          message: 'Dados inválidos para cadastro por convite.'
        });
      }

      if (apartamentoToken && apartamentoBody && apartamentoBody !== apartamentoToken) {
        return res.status(422).json({ message: 'Dados inválidos para cadastro por convite.' });
      }

      if (!apartamentoToken && apartamentoBody && unidadesBlocoToken.length > 0) {
        if (!unidadesBlocoToken.includes(apartamentoBody)) {
          return res.status(422).json({ message: 'Dados inválidos para cadastro por convite.' });
        }
      }

      if (blocoToken && blocoBody && blocoBody !== blocoToken) {
        return res.status(422).json({ message: 'Dados inválidos para cadastro por convite.' });
      }

      if (!blocoToken && blocoBody && qtdeBlocosToken && qtdeBlocosToken > 1) {
        // Quando há mais de 1 bloco, valida que o valor enviado é um número inteiro no intervalo válido.
        // Quando qtde_blocos === 1, qualquer valor de bloco é aceito (label como "Torre 1" é válido).
        const blocoBodyInt = this._toInt(blocoBody, null);
        if (!blocoBodyInt || blocoBodyInt < 1 || blocoBodyInt > qtdeBlocosToken) {
          return res.status(422).json({ message: 'Dados inválidos para cadastro por convite.' });
        }
      }

      if (emailToken && emailBody && emailBody !== emailToken) {
        return res.status(422).json({
          message: 'Dados inválidos para cadastro por convite.'
        });
      }

      const apartamentoCadastro = apartamentoBody || apartamentoToken || null;
      // Quando qtde_blocos === 1 normaliza sempre para '1', independente do label enviado ("Torre 1", "Torre", etc.)
      const blocoCadastro =
        blocoToken ||
        (qtdeBlocosToken === 1 ? '1' : null) ||
        (this._toInt(blocoBody, null) !== null ? String(this._toInt(blocoBody, null)) : null);

      if (!apartamentoCadastro || !blocoCadastro) {
        return res.status(422).json({
          message: 'Dados inválidos para cadastro por convite.'
        });
      }

      // Vínculo com tb_condominios_unidades — mesma regra do cadastro interno
      // (criarUsuario). Sem isso o morador ficava sem id_unidade_predio e fora
      // de morador principal, pagador do boleto e situação financeira.
      const unidadeConvite = await this._resolverUnidadeUsuario({
        idCondominio: idCondominioToken,
        idUnidade: req.body.id_unidade,
        apartamento: apartamentoCadastro,
        bloco: blocoCadastro
      });
      if (unidadeConvite.erro) {
        return res.status(422).json({ message: unidadeConvite.erro });
      }
      if (!unidadeConvite.id) {
        console.warn('[cadastro-por-convite] unidade não encontrada em tb_condominios_unidades', JSON.stringify({
          id_condominio: idCondominioToken,
          apartamento: apartamentoCadastro,
          bloco: blocoCadastro
        }));
      }

      const emailCadastro = emailBody || emailToken;

      // CPF obrigatório (sem mais "CPF técnico" gerado). Validado só depois
      // do rate limit + token válido, para a rota pública não virar consulta
      // de CPF cadastrado.
      const erroCpf = await this._validarCpfCadastro({ cpfBruto: req.body.cpf });
      if (erroCpf) {
        return res.status(erroCpf.status).json({ message: erroCpf.message, error_code: erroCpf.error_code });
      }
      const cpfLimpo = normalizarCpf(req.body.cpf);

      let duplicado = [];
      if (emailCadastro) {
        duplicado = await postgres.query(
          `SELECT id, email
             FROM "condominio-bh"."tb-usuarios"
            WHERE lower(email) = :email
            LIMIT 1`,
          {
            replacements: {
              email: emailCadastro
            },
            type: QueryTypes.SELECT
          }
        );
      }

      if (duplicado && duplicado.length > 0) {
        return res.status(422).json({
          message: 'Cadastro não concluído: um dos dados informados já está associado a uma conta existente.'
        });
      }

      const senha_hash = await bcrypt.hash(String(req.body.password), 10);

      const insert = await postgres.query(
        `INSERT INTO "condominio-bh"."tb-usuarios" (
            id_condominio,
            nome,
            sobrenome,
            cpf,
            email,
            telefone,
            data_nascimento,
            genero,
            tipo_morador,
            tipo_perfil_id,
            tipo,
            status,
            senha_hash,
            endereco_logradouro,
            endereco_numero,
            endereco_complemento,
            endereco_bairro,
            endereco_cidade,
            endereco_uf,
            endereco_cep,
            apartamento,
            bloco,
            id_unidade_predio,
            observacoes,
            path_avatar,
            morador_principal,
            created_at,
            updated_at
        ) VALUES (
            :id_condominio,
            :nome,
            :sobrenome,
            :cpf,
            :email,
            :telefone,
            :data_nascimento,
            :genero,
            :tipo_morador,
            :tipo_perfil_id,
            :tipo,
            :status,
            :senha_hash,
            :endereco_logradouro,
            :endereco_numero,
            :endereco_complemento,
            :endereco_bairro,
            :endereco_cidade,
            :endereco_uf,
            :endereco_cep,
            :apartamento,
            :bloco,
            :id_unidade_predio,
            :observacoes,
            :path_avatar,
            :morador_principal,
            now(),
            now()
        )
        RETURNING id, id_condominio, nome, sobrenome, cpf, email, telefone, path_avatar, tipo_morador, tipo_perfil_id, tipo, status, apartamento, bloco, id_unidade_predio, morador_principal, created_at`,
        {
          replacements: {
            id_condominio: idCondominioToken,
            nome: this._normalizarNomeCapitalizado(req.body.nome),
            sobrenome: this._normalizarNomeCapitalizado(req.body.sobrenome),
            cpf: cpfLimpo,
            email: emailCadastro,
            telefone: this._normalizarTextoOuNull(req.body.telefone),
            data_nascimento: req.body.data_nascimento || null,
            genero: this._normalizarTextoOuNull(req.body.genero),
            tipo_morador: this._normalizarTextoOuNull(req.body.tipo_morador),
            tipo_perfil_id: 2,
            tipo: 'morador',
            status: this._normalizarTextoOuNull(req.body.status) || 'ativo',
            senha_hash,
            endereco_logradouro: this._normalizarTextoOuNull(req.body.endereco_logradouro),
            endereco_numero: this._normalizarTextoOuNull(req.body.endereco_numero),
            endereco_complemento: this._normalizarTextoOuNull(req.body.endereco_complemento),
            endereco_bairro: this._normalizarTextoOuNull(req.body.endereco_bairro),
            endereco_cidade: this._normalizarTextoOuNull(req.body.endereco_cidade),
            endereco_uf: this._normalizarTextoOuNull(req.body.endereco_uf),
            endereco_cep: this._normalizarTextoOuNull(req.body.endereco_cep),
            // Com id_unidade informado, apto/bloco canônicos vêm da unidade.
            apartamento: unidadeConvite.apartamento || apartamentoCadastro,
            bloco: unidadeConvite.bloco || blocoCadastro,
            id_unidade_predio: unidadeConvite.id,
            observacoes: this._normalizarTextoOuNull(req.body.observacoes),
            path_avatar: this._normalizarTextoOuNull(req.body.path_avatar),
            // Cadastro por convite não resolve id_unidade_predio, então não há como
            // garantir 1 principal por unidade aqui — o síndico define via PUT/PATCH.
            morador_principal: false
          }
        }
      );

      this._markInviteTokenAsUsed(inviteTokenHash);

      // Remetente = quem gerou o convite (convites anteriores a este campo
      // vêm sem ele → e-mail sai em nome de "e-Morador").
      await this._enfileirarBoasVindasMorador({
        usuario: insert[0][0],
        idUsuarioCriacao: this._toInt(invitePayload.id_usuario_criacao, null)
      });
      if (inviteJtiKey) {
        this._markInviteTokenAsUsed(inviteJtiKey);
      }

      await registrarAuditoria({ req, acao: 'usuario_criado', entidade: 'usuario', entidadeId: null, detalhes: { tipo_perfil_id: 2, via: "convite" } });

      return res.status(201).json({
        message: 'Usuário criado com sucesso por convite.',
        data: this._anexarAvatarUrlUsuario(req, insert[0][0])
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao criar usuário por convite.',
        detail: error.message
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Recuperação de senha — fluxo único (app React e frontend PHP)
  //
  // O backend + PostgreSQL são a ÚNICA autoridade de segurança deste fluxo
  // (o rate limit local do PHP deixa de ser necessário). Hardening 25/11/2026:
  //  - rate limit persistente e atômico (helpers/rateLimit.js), fail closed (503);
  //  - limites por IP, login normalizado (HMAC), conta (id_usuario), desafio e
  //    global; cooldown de 60 s entre envios para a mesma conta;
  //  - IP real: proxy PHP autenticado por X-Proxy-Key (helpers/ipRecuperacao.js);
  //  - resposta idêntica exista ou não a conta (identificador opaco rh1);
  //  - código guardado como HMAC vinculado ao desafio (helpers/recuperacaoCripto.js);
  //  - reset: consumo do token + troca de senha + token_version na mesma transação.
  // ---------------------------------------------------------------------------

  static get LIMITES_RECUPERACAO() {
    return {
      HORA: 3600,
      SOLICITACAO_POR_IP: 10,
      SOLICITACAO_POR_LOGIN: 3,
      SOLICITACAO_POR_CONTA: 3,
      SOLICITACAO_GLOBAL: 500,
      COOLDOWN_ENVIO_SEG: 60,
      FALHAS_VERIFY_POR_IP: 30,
      FALHAS_VERIFY_POR_LOGIN: 10,
      FALHAS_VERIFY_POR_CONTA: 10,
      VERIFY_GLOBAL: 1000,
      RESET_POR_IP: 20,
      RESET_GLOBAL: 500
    };
  }

  async _buscarUsuarioParaRecuperacao(loginNormalizado) {
    const login = String(loginNormalizado || '').trim();
    if (!login) {
      return null;
    }
    const loginEmail = login.includes('@') ? login.toLowerCase() : '';
    const loginCpf = /^\d{11}$/.test(login) ? login : '';
    if (!loginEmail && !loginCpf) {
      return null;
    }

    const [usuario] = await postgres.query(
      `SELECT tu.id, tu.id_condominio, tu.nome, tu.sobrenome, tu.email, tu.status,
              tc.ativo AS condominio_ativo
         FROM "condominio-bh"."tb-usuarios" tu
         LEFT JOIN "condominio-bh"."tb-condominios" tc ON tc.id::text = tu.id_condominio::text
        WHERE ((:email <> '' AND lower(tu.email) = :email) OR (:cpf <> '' AND tu.cpf = :cpf))
        ORDER BY tu.id DESC LIMIT 1`,
      { replacements: { email: loginEmail, cpf: loginCpf }, type: QueryTypes.SELECT }
    );

    return usuario || null;
  }

  _usuarioAptoParaRecuperacao(usuario) {
    return Boolean(
      usuario &&
      String(usuario.status || '').trim().toLowerCase() === 'ativo' &&
      usuario.condominio_ativo &&
      this._normalizarEmailOuNull(usuario.email)
    );
  }

  // Tempo mínimo de resposta (com variação) para reduzir a diferença de tempo
  // entre conta existente e inexistente. 0 desliga (testes).
  async _aguardarTempoMinimoRecuperacao(inicio) {
    const minimo = Number.parseInt(process.env.RECOVERY_TEMPO_MINIMO_MS ?? '400', 10);
    if (!Number.isFinite(minimo) || minimo <= 0) return;
    const alvo = minimo + crypto.randomInt(0, 100);
    const restante = alvo - (Date.now() - inicio);
    if (restante > 0) {
      await new Promise((resolve) => setTimeout(resolve, restante));
    }
  }

  // Limpeza oportunista da tb_rate_limit (retenção de 48 h, lotes pequenos).
  _limparRateLimitOportunista() {
    if (crypto.randomInt(0, 100) >= 2) return;
    waitUntil(limparRateLimit().catch((error) => {
      console.error('[recovery] Falha na limpeza do rate limit:', error?.message);
    }));
  }

  // Responde erro de infraestrutura do fluxo (rate limit ou segredo ausente):
  // 503, sem prosseguir. Retorna true se tratou o erro.
  _respostaRecuperacaoIndisponivel(req, res, error, etapa) {
    if (!error || error.status !== 503) return false;
    console.error(`[recovery/${etapa}] Indisponível (fail closed):`, error.causa || error.message);
    waitUntil(registrarAuditoria({
      req,
      acao: 'recuperacao_rate_limit_indisponivel',
      entidade: 'recuperacao',
      detalhes: { etapa }
    }));
    res.status(503).json({
      success: false,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Recuperação de senha temporariamente indisponível. Tente novamente em instantes.'
    });
    return true;
  }

  _respostaRateLimitRecuperacao(req, res, etapa, limite) {
    waitUntil(registrarAuditoria({
      req,
      acao: 'recuperacao_bloqueada_rate_limit',
      entidade: 'recuperacao',
      detalhes: { etapa, limite }
    }));
    return res.status(429).json({
      success: false,
      code: 'MAX_ATTEMPTS',
      message: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.'
    });
  }

  // Consome várias reservas; devolve a primeira que estourou (ou null).
  async _consumirLimites(lista) {
    const reservas = [];
    for (const { chave, limite, janela, nome } of lista) {
      const reserva = await consumirRateLimit(chave, limite, janela);
      reservas.push(reserva);
      if (!reserva.permitido) {
        return { estourou: nome, reservas };
      }
    }
    return { estourou: null, reservas };
  }

  // Cria um novo desafio (código por e-mail). Emissão atômica por usuário:
  // advisory lock + encerramento dos pendentes + INSERT na mesma transação.
  async _criarDesafioRecuperacao({ usuario, ip }) {
    const idUsuario = this._toInt(usuario.id, null);
    const idCondominio = this._toInt(usuario.id_condominio, null);

    const otpCode = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashCodigoRecuperacao(idUsuario, otpCode);
    const expiresAt = new Date(Date.now() + RECOVERY_OTP_TTL_MS);

    const transaction = await postgres.transaction();
    try {
      await postgres.query(
        `SELECT pg_advisory_xact_lock(hashtext(:chave_lock))`,
        { replacements: { chave_lock: `recovery:${idUsuario}` }, type: QueryTypes.SELECT, transaction }
      );
      await postgres.query(
        `UPDATE "condominio-bh".tb_recovery_tokens
            SET consumed_at = NOW(), updated_at = NOW()
          WHERE id_usuario = :id_usuario AND consumed_at IS NULL`,
        { replacements: { id_usuario: idUsuario }, type: QueryTypes.UPDATE, transaction }
      );
      await postgres.query(
        `INSERT INTO "condominio-bh".tb_recovery_tokens
           (id_usuario, id_condominio, code_hash, invite_token, expires_at, attempts, request_ip, created_at, updated_at)
         VALUES (:id_usuario, :id_condominio, :code_hash, NULL, :expires_at, 0, :request_ip, NOW(), NOW())`,
        {
          replacements: {
            id_usuario: idUsuario,
            id_condominio: idCondominio,
            code_hash: codeHash,
            expires_at: expiresAt,
            request_ip: ip || null
          },
          type: QueryTypes.INSERT,
          transaction
        }
      );
      await transaction.commit();
    } catch (error) {
      try { await transaction.rollback(); } catch (_) { /* noop */ }
      throw error;
    }

    const emailUsuario = this._normalizarEmailOuNull(usuario.email);
    const nomeCompleto = this._normalizarNomeCapitalizado(`${usuario.nome || ''} ${usuario.sobrenome || ''}`.trim()) || null;

    // Destinatário: SEMPRE o e-mail gravado no banco.
    waitUntil((async () => {
      try {
        await despacharEmail({
          _ref: `recovery_${idUsuario}`,
          template: 'auth_recovery_token',
          email: emailUsuario || '',
          nome: nomeCompleto || '',
          token: otpCode
        });
      } catch (emailErr) {
        console.error('[recovery] Erro ao enviar e-mail:', emailErr?.message);
      }
    })());

    waitUntil(registrarAuditoria({
      acao: 'recuperacao_solicitada',
      entidade: 'usuario',
      entidadeId: idUsuario,
      idUsuarioAtor: idUsuario,
      idCondominio,
      detalhes: { ip: ip || null }
    }));

    return { criado: true, idUsuario, expiresAt };
  }

  // Etapa 1 (lookup PHP e request do app). Mesmo trabalho e mesma resposta
  // para conta existente ou não. Retorna { status, corpo } ou lança 503.
  async _processarSolicitacaoRecuperacao(req, loginBruto) {
    const L = CondominioController.LIMITES_RECUPERACAO;
    const ipInfo = resolverIpRecuperacao(req);
    if (!ipInfo.ok) {
      return { status: ipInfo.status, corpo: { success: false, code: ipInfo.code, message: ipInfo.message } };
    }
    exigirSegredoRecuperacao();
    this._limparRateLimitOportunista();

    const login = normalizarLoginRecuperacao(loginBruto);
    const chaveLogin = hmacLoginRecuperacao(login);

    const geral = await this._consumirLimites([
      { nome: 'ip', chave: `rec:req:ip:${ipInfo.ip}`, limite: L.SOLICITACAO_POR_IP, janela: L.HORA },
      { nome: 'global', chave: 'rec:req:global', limite: L.SOLICITACAO_GLOBAL, janela: L.HORA }
    ]);
    if (geral.estourou) {
      return { status: 429, rateLimit: geral.estourou };
    }

    // Limites por login: estourados, a resposta continua genérica (não revela nada).
    const porLogin = await this._consumirLimites([
      { nome: 'login', chave: `rec:req:login:${chaveLogin}`, limite: L.SOLICITACAO_POR_LOGIN, janela: L.HORA }
    ]);
    let enviar = !porLogin.estourou && (await cooldownRateLimit(`rec:cd:login:${chaveLogin}`, L.COOLDOWN_ENVIO_SEG)).permitido;

    const usuario = await this._buscarUsuarioParaRecuperacao(login);
    if (enviar && this._usuarioAptoParaRecuperacao(usuario)) {
      const idUsuario = this._toInt(usuario.id, null);
      // Limite por conta: e-mail e CPF da mesma conta somam aqui.
      const porConta = await this._consumirLimites([
        { nome: 'conta', chave: `rec:req:user:${idUsuario}`, limite: L.SOLICITACAO_POR_CONTA, janela: L.HORA }
      ]);
      enviar = !porConta.estourou && (await cooldownRateLimit(`rec:cd:user:${idUsuario}`, L.COOLDOWN_ENVIO_SEG)).permitido;
      if (enviar) {
        await this._criarDesafioRecuperacao({ usuario, ip: ipInfo.ip });
      }
    }

    return {
      status: 200,
      corpo: {
        success: true,
        message: 'Se houver uma conta elegível, você receberá um código por e-mail.',
        user_id: emitirIdentificadorRecuperacao(login),
        expires_at: new Date(Date.now() + RECOVERY_OTP_TTL_MS).toISOString()
      }
    };
  }

  // Resolve a conta a partir de user_id (rh1 opaco ou id numérico legado),
  // login ou email. Retorna { idUsuario|null, loginNormalizado|null }.
  async _resolverContaRecuperacao(req) {
    const userId = req.body?.user_id;
    if (ehIdentificadorRecuperacao(userId)) {
      const login = abrirIdentificadorRecuperacao(userId);
      if (!login) return { idUsuario: null, loginNormalizado: null };
      const usuario = await this._buscarUsuarioParaRecuperacao(login);
      return { idUsuario: usuario ? this._toInt(usuario.id, null) : null, loginNormalizado: login };
    }
    const idNumerico = this._toInt(userId, null);
    if (idNumerico && idNumerico > 0) {
      // Compatibilidade: PHP após verify-code e versões antigas do app.
      return { idUsuario: idNumerico, loginNormalizado: null };
    }
    const bruto = req.body?.login ?? req.body?.email;
    if (!bruto) return { idUsuario: null, loginNormalizado: null };
    const login = normalizarLoginRecuperacao(bruto);
    const usuario = await this._buscarUsuarioParaRecuperacao(login);
    return { idUsuario: usuario ? this._toInt(usuario.id, null) : null, loginNormalizado: login };
  }

  // Etapa 2: confere o código. Toda tentativa reserva 1 "falha" em cada limite
  // (IP, login, conta e global); no acerto as reservas são devolvidas na
  // mesma janela. Falhas de qualquer natureza respondem igual (INVALID_CODE).
  async _processarVerificacaoRecuperacao(req, conta, code) {
    const L = CondominioController.LIMITES_RECUPERACAO;
    const ipInfo = resolverIpRecuperacao(req);
    if (!ipInfo.ok) {
      return { ok: false, status: ipInfo.status, code: ipInfo.code, message: ipInfo.message };
    }
    exigirSegredoRecuperacao();
    this._limparRateLimitOportunista();

    const limites = [
      { nome: 'ip', chave: `rec:vf:ip:${ipInfo.ip}`, limite: L.FALHAS_VERIFY_POR_IP, janela: L.HORA },
      { nome: 'global', chave: 'rec:vf:global', limite: L.VERIFY_GLOBAL, janela: L.HORA }
    ];
    if (conta.loginNormalizado) {
      limites.push({ nome: 'login', chave: `rec:vf:login:${hmacLoginRecuperacao(conta.loginNormalizado)}`, limite: L.FALHAS_VERIFY_POR_LOGIN, janela: L.HORA });
    }
    if (conta.idUsuario) {
      limites.push({ nome: 'conta', chave: `rec:vf:user:${conta.idUsuario}`, limite: L.FALHAS_VERIFY_POR_CONTA, janela: L.HORA });
    }

    const consumo = await this._consumirLimites(limites);
    if (consumo.estourou) {
      return { ok: false, rateLimit: consumo.estourou };
    }

    const invalido = { ok: false, status: 401, code: 'INVALID_CODE', message: 'Código inválido ou expirado. Solicite um novo código.' };
    if (!conta.idUsuario) {
      return invalido;
    }

    const resultado = await this._validarCodigoEEmitirResetTokenInterno({ idUsuario: conta.idUsuario, code });
    waitUntil(registrarAuditoria({
      req,
      acao: resultado.ok ? 'recuperacao_codigo_validado' : 'recuperacao_codigo_falho',
      entidade: 'usuario',
      entidadeId: conta.idUsuario,
      idUsuarioAtor: conta.idUsuario,
      detalhes: resultado.ok ? { ip: ipInfo.ip } : { motivo: resultado.code, ip: ipInfo.ip }
    }));

    if (!resultado.ok) {
      return invalido;
    }

    // Acerto: as reservas de "falha" desta tentativa são devolvidas.
    for (const reserva of consumo.reservas) {
      await devolverRateLimit(reserva);
    }
    return resultado;
  }

  async _validarCodigoEEmitirResetTokenInterno({ idUsuario, code }) {
    const [record] = await postgres.query(
      `SELECT id, code_hash, expires_at, attempts
         FROM "condominio-bh".tb_recovery_tokens
        WHERE id_usuario = :id_usuario
          AND consumed_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
      { replacements: { id_usuario: idUsuario }, type: QueryTypes.SELECT }
    );

    if (!record) {
      return { ok: false, code: 'NO_CHALLENGE' };
    }
    if (new Date(record.expires_at) < new Date()) {
      return { ok: false, code: 'CODE_EXPIRED' };
    }

    // Incremento atômico: requisições paralelas não ganham tentativas extras.
    const [incrementado] = await postgres.query(
      `UPDATE "condominio-bh".tb_recovery_tokens
          SET attempts = attempts + 1, updated_at = NOW()
        WHERE id = :id AND consumed_at IS NULL AND attempts < :max
        RETURNING id`,
      { replacements: { id: record.id, max: RECOVERY_MAX_TENTATIVAS }, type: QueryTypes.SELECT }
    );
    if (!incrementado) {
      return { ok: false, code: 'MAX_ATTEMPTS' };
    }

    const codeValido = await conferirCodigoRecuperacao(record.code_hash, idUsuario, String(code || ''));
    if (!codeValido) {
      return { ok: false, code: 'WRONG_CODE' };
    }

    const resetToken = crypto.randomBytes(32).toString('base64url');
    const resetTokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');

    // Consumo do desafio + emissão do reset token numa única instrução: com
    // verifies paralelos do código certo, só um emite o token.
    const [emitido] = await postgres.query(
      `UPDATE "condominio-bh".tb_recovery_tokens
          SET consumed_at = NOW(),
              reset_token_hash = :reset_token_hash,
              reset_expires_at = :reset_expires_at,
              updated_at = NOW()
        WHERE id = :id AND consumed_at IS NULL
        RETURNING id`,
      {
        replacements: {
          id: record.id,
          reset_token_hash: resetTokenHash,
          reset_expires_at: new Date(Date.now() + RECOVERY_RESET_TOKEN_TTL_MS)
        },
        type: QueryTypes.SELECT
      }
    );
    if (!emitido) {
      return { ok: false, code: 'ALREADY_USED' };
    }

    return { ok: true, resetToken };
  }

  _respostaResetToken(resetToken) {
    // Campos invite_token/token mantidos por compatibilidade com o app; o valor
    // é um reset token opaco de uso único (não é JWT).
    return {
      success: true,
      message: 'Código validado.',
      reset_token: resetToken,
      invite_token: resetToken,
      token: resetToken,
      token_type: 'reset_token',
      expires_in: RECOVERY_RESET_TOKEN_TTL_LABEL
    };
  }

  // POST /api/condominio/auth-recovery-lookup(.php) — frontend PHP.
  async authRecoveryLookup(req, res) {
    const inicio = Date.now();
    try {
      const loginRaw = this._normalizarTextoOuNull(req.body?.login);
      if (!loginRaw) {
        return res.status(400).json({ success: false, message: 'Campo login é obrigatório.' });
      }
      const resultado = await this._processarSolicitacaoRecuperacao(req, loginRaw);
      await this._aguardarTempoMinimoRecuperacao(inicio);
      if (resultado.rateLimit) {
        return this._respostaRateLimitRecuperacao(req, res, 'solicitacao', resultado.rateLimit);
      }
      if (resultado.status !== 200) {
        return res.status(resultado.status).json(resultado.corpo);
      }
      return res.status(200).json({
        success: true,
        message: 'Se os dados estiverem cadastrados, você receberá um código por e-mail.'
      });
    } catch (error) {
      await this._aguardarTempoMinimoRecuperacao(inicio);
      if (this._respostaRecuperacaoIndisponivel(req, res, error, 'lookup')) return undefined;
      console.error('[recovery/lookup] Erro:', error?.message);
      return res.status(500).json({ success: false, message: 'Falha ao processar recuperação de senha.' });
    }
  }

  // POST /api/auth/recovery/request — app React.
  async recoveryRequest(req, res) {
    const inicio = Date.now();
    try {
      const resultado = await this._processarSolicitacaoRecuperacao(req, req.body.login);
      await this._aguardarTempoMinimoRecuperacao(inicio);
      if (resultado.rateLimit) {
        return this._respostaRateLimitRecuperacao(req, res, 'solicitacao', resultado.rateLimit);
      }
      return res.status(resultado.status).json(resultado.corpo);
    } catch (error) {
      await this._aguardarTempoMinimoRecuperacao(inicio);
      if (this._respostaRecuperacaoIndisponivel(req, res, error, 'request')) return undefined;
      console.error('[recovery/request] Erro:', error?.message);
      return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Erro interno ao processar recuperação.' });
    }
  }

  // POST /api/condominio/auth-recovery-verify-code — frontend PHP (email + code).
  async authRecoveryVerifyOtp(req, res) {
    try {
      const email = this._normalizarEmailOuNull(req.body?.email);
      const code = req.body?.code !== undefined ? String(req.body.code).trim() : null;
      if (!email || !code) {
        return res.status(400).json({ success: false, message: 'Campos email e code são obrigatórios.' });
      }

      const login = normalizarLoginRecuperacao(email);
      const usuario = await this._buscarUsuarioParaRecuperacao(login);
      const conta = { idUsuario: usuario ? this._toInt(usuario.id, null) : null, loginNormalizado: login };
      const resultado = await this._processarVerificacaoRecuperacao(req, conta, code);
      if (resultado.rateLimit) {
        return this._respostaRateLimitRecuperacao(req, res, 'verificacao', resultado.rateLimit);
      }
      if (!resultado.ok) {
        // Status histórico deste endpoint para código inválido: 422.
        const status = resultado.status === 401 ? 422 : resultado.status;
        return res.status(status).json({ success: false, code: resultado.code, message: resultado.message });
      }
      return res.status(200).json({ ...this._respostaResetToken(resultado.resetToken), user_id: conta.idUsuario });
    } catch (error) {
      if (this._respostaRecuperacaoIndisponivel(req, res, error, 'verify-code')) return undefined;
      console.error('[recovery/verify-code] Erro:', error?.message);
      return res.status(500).json({ success: false, message: 'Falha ao verificar código.' });
    }
  }

  // POST /api/auth/recovery/verify — app React (user_id rh1/numérico ou login).
  async recoveryVerify(req, res) {
    try {
      const conta = await this._resolverContaRecuperacao(req);
      const code = String(req.body.code || '').trim();
      const resultado = await this._processarVerificacaoRecuperacao(req, conta, code);
      if (resultado.rateLimit) {
        return this._respostaRateLimitRecuperacao(req, res, 'verificacao', resultado.rateLimit);
      }
      if (!resultado.ok) {
        return res.status(resultado.status).json({ success: false, code: resultado.code, message: resultado.message });
      }
      // user_id devolvido é o mesmo identificador recebido (opaco ou numérico).
      return res.status(200).json({ ...this._respostaResetToken(resultado.resetToken), user_id: req.body.user_id ?? conta.idUsuario });
    } catch (error) {
      if (this._respostaRecuperacaoIndisponivel(req, res, error, 'verify')) return undefined;
      console.error('[recovery/verify] Erro:', error?.message);
      return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Erro interno ao verificar código.' });
    }
  }

  // POST /api/auth/recovery/reset — app React e frontend PHP.
  // Exige o reset token emitido pelo verify. Consumo do token, troca da senha
  // e token_version + 1 acontecem na mesma transação.
  async recoveryReset(req, res) {
    let transaction = null;
    try {
      const L = CondominioController.LIMITES_RECUPERACAO;
      const ipInfo = resolverIpRecuperacao(req);
      if (!ipInfo.ok) {
        return res.status(ipInfo.status).json({ success: false, code: ipInfo.code, message: ipInfo.message });
      }
      exigirSegredoRecuperacao();

      const consumo = await this._consumirLimites([
        { nome: 'ip', chave: `rec:rs:ip:${ipInfo.ip}`, limite: L.RESET_POR_IP, janela: L.HORA },
        { nome: 'global', chave: 'rec:rs:global', limite: L.RESET_GLOBAL, janela: L.HORA }
      ]);
      if (consumo.estourou) {
        return this._respostaRateLimitRecuperacao(req, res, 'reset', consumo.estourou);
      }

      const conta = await this._resolverContaRecuperacao(req);
      const idUsuario = conta.idUsuario;
      const resetToken = String(req.body.reset_token || req.body.invite_token || req.body.token || '').trim();
      const novaSenha = String(req.body.password || '');

      const politica = validarNovaSenhaRecuperacao(novaSenha);
      if (!politica.ok) {
        const { ok, ...corpo } = politica;
        return res.status(422).json({ success: false, ...corpo });
      }

      if (!idUsuario || !resetToken) {
        return res.status(401).json({ success: false, code: 'INVALID_TOKEN', message: 'Token inválido ou expirado.' });
      }

      const resetTokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');
      const senhaHash = await bcrypt.hash(novaSenha, 10);

      transaction = await postgres.transaction();

      // Consumo atômico: só uma requisição consegue usar o token.
      const [consumido] = await postgres.query(
        `UPDATE "condominio-bh".tb_recovery_tokens
            SET reset_used_at = NOW(), updated_at = NOW()
          WHERE reset_token_hash = :hash
            AND id_usuario = :id_usuario
            AND reset_used_at IS NULL
            AND reset_expires_at > NOW()
          RETURNING id, id_condominio`,
        { replacements: { hash: resetTokenHash, id_usuario: idUsuario }, type: QueryTypes.SELECT, transaction }
      );

      if (!consumido) {
        await transaction.rollback();
        transaction = null;
        return res.status(401).json({ success: false, code: 'INVALID_TOKEN', message: 'Token inválido ou expirado.' });
      }

      const atualizado = await postgres.query(
        `UPDATE "condominio-bh"."tb-usuarios"
            SET senha_hash = :senha_hash,
                token_version = COALESCE(token_version, 0) + 1,
                updated_at = NOW()
          WHERE id = :id
          RETURNING id, id_condominio`,
        { replacements: { id: idUsuario, senha_hash: senhaHash }, type: QueryTypes.SELECT, transaction }
      );

      if (!atualizado || atualizado.length === 0) {
        await transaction.rollback();
        transaction = null;
        return res.status(401).json({ success: false, code: 'INVALID_TOKEN', message: 'Token inválido ou expirado.' });
      }

      // Encerra qualquer outro desafio/token pendente do usuário.
      await postgres.query(
        `UPDATE "condominio-bh".tb_recovery_tokens
            SET consumed_at = COALESCE(consumed_at, NOW()),
                reset_used_at = COALESCE(reset_used_at, NOW()),
                updated_at = NOW()
          WHERE id_usuario = :id_usuario`,
        { replacements: { id_usuario: idUsuario }, type: QueryTypes.UPDATE, transaction }
      );

      await transaction.commit();
      transaction = null;

      // Sessões anteriores já revogadas no mesmo UPDATE da senha.
      invalidarCacheSessao(idUsuario);

      await registrarAuditoria({
        req,
        acao: 'senha_redefinida_recuperacao',
        entidade: 'usuario',
        entidadeId: idUsuario,
        idUsuarioAtor: idUsuario,
        idCondominio: this._toInt(atualizado[0].id_condominio, null),
        detalhes: { ip: ipInfo.ip }
      });

      return res.status(200).json({ success: true, message: 'Senha redefinida com sucesso.' });
    } catch (error) {
      if (transaction) {
        try { await transaction.rollback(); } catch (_) { /* noop */ }
      }
      if (this._respostaRecuperacaoIndisponivel(req, res, error, 'reset')) return undefined;
      console.error('[recovery/reset] Erro:', error?.message);
      return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Erro interno ao redefinir senha.' });
    }
  }

  // Campos que só gestores (Admin/Síndico/Sub-Síndico) podem alterar.
  static get CAMPOS_USUARIO_ADMINISTRATIVOS() {
    return ['tipo_perfil_id', 'tipo', 'status', 'morador_principal', 'id_unidade', 'apartamento', 'bloco', 'observacoes'];
  }

  // Campos proibidos quando a edição vem por invite_token (sem sessão).
  static get CAMPOS_USUARIO_SENSIVEIS() {
    return ['password', 'nova_senha', 'senha', 'email', 'cpf', 'tipo_perfil_id', 'tipo', 'status', 'morador_principal', 'id_unidade', 'apartamento', 'bloco'];
  }

  // Um campo enviado com o MESMO valor atual não conta como alteração — os
  // formulários costumam reenviar o registro inteiro.
  _campoUsuarioMudou(body, campo, atual) {
    if (!body || body[campo] === undefined) {
      return false;
    }
    const enviado = body[campo];
    if (campo === 'id_unidade') {
      return this._toInt(enviado, null) !== this._toInt(atual.id_unidade_predio, null);
    }
    if (campo === 'tipo_perfil_id') {
      return this._toInt(enviado, null) !== this._toInt(atual.tipo_perfil_id, null);
    }
    if (campo === 'morador_principal') {
      return this._toBoolOrNull(enviado) !== (atual.morador_principal === true);
    }
    if (campo === 'password' || campo === 'nova_senha' || campo === 'senha') {
      return enviado !== null && String(enviado).trim() !== '';
    }
    const normalizar = (v) => (v === null || v === undefined ? '' : String(v).trim().toLowerCase());
    const valorAtual = campo === 'cpf' ? normalizarCpf(atual.cpf) : atual[campo];
    const valorEnviado = campo === 'cpf' ? normalizarCpf(enviado) : enviado;
    return normalizar(valorEnviado) !== normalizar(valorAtual);
  }

  _camposUsuarioAlterados(anterior, novo, senhaAlterada) {
    const campos = ['nome', 'sobrenome', 'cpf', 'email', 'telefone', 'tipo_perfil_id', 'tipo', 'status', 'id_condominio', 'apartamento', 'bloco', 'id_unidade_predio', 'morador_principal', 'path_avatar'];
    const alterados = campos.filter((campo) => String(anterior?.[campo] ?? '') !== String(novo?.[campo] ?? ''));
    if (senhaAlterada) {
      alterados.push('senha');
    }
    return alterados;
  }

  // Regras de quem pode editar o quê em PUT/PATCH /usuarios/:id.
  //  - invite_token: nenhum campo sensível (senha, e-mail, CPF, perfil, status,
  //    unidade) e somente o próprio usuário do token.
  //  - Próprio usuário sem perfil de gestão: só dados pessoais; troca de senha
  //    exige senha_atual.
  //  - Gestor: usuários do próprio condomínio, sem mexer em Admin (e
  //    Sub-Síndico sem mexer em Síndico) e sem atribuir perfil acima do seu.
  // Retorna { ok, status, message, error_code, novaSenha }.
  async _autorizarEdicaoUsuario({ req, atual, idUsuario, invitePayload }) {
    const body = req.body || {};
    const negar = (status, message, error_code = 'forbidden') => ({ ok: false, status, message, error_code });

    if (invitePayload) {
      const idUsuarioInvite = this._toInt(
        invitePayload.id_usuario ?? invitePayload.usuario_id ?? invitePayload.idUsuario ?? invitePayload.id,
        null
      );
      if (!idUsuarioInvite || idUsuarioInvite !== idUsuario) {
        return negar(403, 'invite_token não autorizado para este usuário.');
      }
      const proibidos = CondominioController.CAMPOS_USUARIO_SENSIVEIS.filter((campo) => this._campoUsuarioMudou(body, campo, atual));
      if (proibidos.length > 0) {
        return negar(403, `Campos não permitidos via invite_token: ${proibidos.join(', ')}.`);
      }
      return { ok: true, novaSenha: null };
    }

    const idAtor = this._toInt(req.idcliente, null);
    const ehProprio = idAtor !== null && idAtor === idUsuario;
    const gestor = permissoes.ehGestor(req);

    if (!ehProprio && !gestor) {
      return negar(403, 'Você só pode editar o seu próprio cadastro.');
    }

    if (!ehProprio && !permissoes.podeGerenciarUsuarioComPerfil(req, atual.tipo_perfil_id)) {
      return negar(403, 'Seu perfil não pode editar este usuário.');
    }

    const administrativosAlterados = CondominioController.CAMPOS_USUARIO_ADMINISTRATIVOS.filter((campo) =>
      this._campoUsuarioMudou(body, campo, atual)
    );
    if (administrativosAlterados.length > 0 && !gestor) {
      return negar(403, `Seu perfil não pode alterar: ${administrativosAlterados.join(', ')}.`);
    }

    if (this._campoUsuarioMudou(body, 'tipo_perfil_id', atual) && !permissoes.podeAtribuirPerfil(req, body.tipo_perfil_id)) {
      return negar(403, 'Seu perfil não pode atribuir este perfil de acesso.');
    }

    // `tipo` é sempre derivado de tipo_perfil_id (exceto para Admin), para que
    // ninguém ganhe permissões baseadas no nome do perfil.
    if (!permissoes.ehSuperAdmin(req) && body.tipo !== undefined) {
      delete body.tipo;
    }

    // Senha. Próprio usuário: exige senha_atual (contrato do app: senha_atual,
    // nova_senha, confirmar_senha). Gestor editando outro: pode redefinir.
    const novaSenhaInformada = [body.nova_senha, body.password, body.senha].find(
      (valor) => valor !== undefined && valor !== null && String(valor).trim() !== ''
    );
    let novaSenha = null;
    if (novaSenhaInformada !== undefined) {
      if (body.confirmar_senha !== undefined && String(body.confirmar_senha) !== String(novaSenhaInformada)) {
        return negar(422, 'A confirmação não confere com a nova senha.', 'password_mismatch');
      }
      if (String(novaSenhaInformada).trim().length < 6) {
        return negar(422, 'A nova senha deve ter no mínimo 6 caracteres.', 'weak_password');
      }
      novaSenha = String(novaSenhaInformada);
    }

    // Próprio usuário: trocar senha, e-mail ou CPF (o e-mail recebe o código
    // de recuperação; e-mail e CPF são identificadores de login) exige
    // senha_atual. Sem isso, uma sessão roubada vira tomada de conta
    // permanente via "esqueci minha senha".
    const trocaCredencial =
      novaSenha !== null ||
      this._campoUsuarioMudou(body, 'email', atual) ||
      this._campoUsuarioMudou(body, 'cpf', atual);
    if (ehProprio && trocaCredencial) {
      const senhaAtual = body.senha_atual;
      if (senhaAtual === undefined || senhaAtual === null || String(senhaAtual) === '') {
        return negar(422, 'Informe a senha atual para alterar senha, e-mail ou CPF.', 'current_password_required');
      }
      if (!(await this._senhaConfere(String(senhaAtual), atual.senha_hash))) {
        return negar(422, 'Senha atual incorreta.', 'current_password_invalid');
      }
    }

    return { ok: true, novaSenha };
  }

  // Só bcrypt: senha legada em texto puro deixou de ser aceita (um valor
  // qualquer em senha_hash, como 'RESET', viraria senha válida).
  async _senhaConfere(senha, hash) {
    const valor = String(hash || '');
    if (!/^\$2[aby]\$/.test(valor)) {
      return false;
    }
    return bcrypt.compare(String(senha), valor);
  }

  _timingSafeTextEqual(a, b) {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
  }

  async editarUsuario(req, res) {
    let transaction = null;
    try {
      const erroCaminhoImagem = this._erroCaminhoImagemBody(req, 'path_avatar', 'avatar');
      if (erroCaminhoImagem) return res.status(422).json(erroCaminhoImagem);

      let idCondominioToken = this._toInt(req.id_condominio, null);
      // Convite já verificado pelo middleware authOrInviteToken (assinatura,
      // validade e finalidade). Sem sessão e sem convite válido → 401 lá.
      const invitePayload = !idCondominioToken && req.inviteAuth ? req.inviteAuth.payload : null;

      if (!idCondominioToken && invitePayload) {
        idCondominioToken = this._toInt(
          invitePayload.id_condominio ?? invitePayload.condominio_id ?? invitePayload.idCondominio,
          null
        );
      }

      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para editar usuário.'
        });
      }

      const idUsuario = this._toInt(req.params.id, null);
      if (!idUsuario) {
        return res.status(400).json({ message: 'Id do usuário inválido.' });
      }

      const usuarioAtual = await postgres.query(
        `SELECT *
           FROM "condominio-bh"."tb-usuarios"
          WHERE id = :id
            AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id: idUsuario,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!usuarioAtual || usuarioAtual.length === 0) {
        return res.status(404).json({
          message: 'Usuário não encontrado para este condomínio.'
        });
      }

      const atual = usuarioAtual[0];

      const autorizacao = await this._autorizarEdicaoUsuario({ req, atual, idUsuario, invitePayload });
      if (!autorizacao.ok) {
        return res.status(autorizacao.status).json({ message: autorizacao.message, error_code: autorizacao.error_code });
      }

      const nome = req.body.nome !== undefined ? req.body.nome : atual.nome;
      const sobrenome = req.body.sobrenome !== undefined ? req.body.sobrenome : atual.sobrenome;
      // CPF ausente/null/"" mantém o atual. Só valida (dígitos + unicidade)
      // quando MUDA: usuários antigos têm "CPF técnico" gerado que não passa
      // nos dígitos verificadores, e o formulário costuma reenviá-lo inalterado.
      const cpfAtual = normalizarCpf(atual.cpf) ?? '';
      const cpfInformado = req.body.cpf !== undefined ? normalizarCpf(req.body.cpf) : null;
      const cpfNormalizado = cpfInformado || cpfAtual;
      if (cpfInformado && cpfInformado !== cpfAtual) {
        const erroCpf = await this._validarCpfCadastro({ cpfBruto: cpfInformado, idUsuarioIgnorar: idUsuario });
        if (erroCpf) {
          return res.status(erroCpf.status).json({ message: erroCpf.message, error_code: erroCpf.error_code });
        }
      }
      const emailNormalizado =
        req.body.email !== undefined
          ? req.body.email
            ? String(req.body.email).trim().toLowerCase()
            : null
          : atual.email;

      let duplicado = [];
      if (emailNormalizado) {
        duplicado = await postgres.query(
          `SELECT id, email
             FROM "condominio-bh"."tb-usuarios"
            WHERE id <> :id_usuario
              AND lower(email) = :email
            LIMIT 1`,
          {
            replacements: {
              id_usuario: idUsuario,
              email: emailNormalizado
            },
            type: QueryTypes.SELECT
          }
        );
      }

      if (duplicado && duplicado.length > 0) {
        return res.status(409).json({
          message: 'Já existe usuário cadastrado com esse e-mail.',
          error_code: 'email_in_use'
        });
      }

      let senha_hash = atual.senha_hash;
      if (autorizacao.novaSenha) {
        senha_hash = await bcrypt.hash(String(autorizacao.novaSenha), 10);
      }

      const tipoPerfilIdNovo =
        req.body.tipo_perfil_id !== undefined
          ? this._toInt(req.body.tipo_perfil_id, null)
          : this._toInt(atual.tipo_perfil_id, null);

      let tipoResolvido = req.body.tipo !== undefined ? req.body.tipo || 'morador' : atual.tipo;

      if (
        req.body.tipo === undefined &&
        tipoPerfilIdNovo &&
        tipoPerfilIdNovo !== this._toInt(atual.tipo_perfil_id, null)
      ) {
        const perfilRow = await postgres.query(
          `SELECT nome FROM "condominio-bh".tb_sgw_perfil WHERE id = :id LIMIT 1`,
          { replacements: { id: tipoPerfilIdNovo }, type: QueryTypes.SELECT }
        );
        if (perfilRow && perfilRow.length > 0) {
          tipoResolvido = this._normalizarPerfil(perfilRow[0].nome);
        }
      }

      let apartamentoFinal =
        req.body.apartamento !== undefined ? req.body.apartamento || null : atual.apartamento;
      let blocoFinal = req.body.bloco !== undefined ? req.body.bloco || null : atual.bloco;
      let idUnidadePredioNovo = this._toInt(atual.id_unidade_predio, null);

      if (req.body.id_unidade !== undefined) {
        const idUnidadeInformado = this._toInt(req.body.id_unidade, null);
        if (idUnidadeInformado) {
          const unidadeRow = await postgres.query(
            `SELECT id, bloco, unidades_bloco FROM "condominio-bh".tb_condominios_unidades
              WHERE id = :id AND id_condominio = :id_condominio
              LIMIT 1`,
            {
              replacements: { id: idUnidadeInformado, id_condominio: idCondominioToken },
              type: QueryTypes.SELECT
            }
          );
          if (!unidadeRow || unidadeRow.length === 0) {
            return res.status(422).json({
              message: 'id_unidade inválido para este condomínio.'
            });
          }
          idUnidadePredioNovo = idUnidadeInformado;
          apartamentoFinal = unidadeRow[0].unidades_bloco;
          blocoFinal = String(unidadeRow[0].bloco);
        } else {
          idUnidadePredioNovo = null;
        }
      } else if (
        (req.body.apartamento !== undefined || req.body.bloco !== undefined) &&
        apartamentoFinal &&
        blocoFinal
      ) {
        const unidadeRow = await postgres.query(
          `SELECT id FROM "condominio-bh".tb_condominios_unidades
            WHERE id_condominio = :id_condominio
              AND unidades_bloco = :apartamento
              AND bloco = :bloco
            LIMIT 1`,
          {
            replacements: {
              id_condominio: idCondominioToken,
              apartamento: String(apartamentoFinal).trim(),
              bloco: this._toInt(blocoFinal, null)
            },
            type: QueryTypes.SELECT
          }
        );
        idUnidadePredioNovo = unidadeRow && unidadeRow.length > 0 ? this._toInt(unidadeRow[0].id, null) : null;
      }

      const statusFinal = req.body.status !== undefined ? req.body.status || 'ativo' : atual.status;

      const moradorPrincipalFinal = this._resolverMoradorPrincipal({
        valor:
          req.body.morador_principal !== undefined
            ? this._toBoolOrNull(req.body.morador_principal)
            : atual.morador_principal === true,
        tipoPerfilId:
          req.body.tipo_perfil_id !== undefined ? req.body.tipo_perfil_id : atual.tipo_perfil_id,
        status: statusFinal
      });

      transaction = await postgres.transaction();
      if (moradorPrincipalFinal && idUnidadePredioNovo) {
        await this._desmarcarOutrosPrincipaisDaUnidade({
          idCondominio: idCondominioToken,
          idUnidade: idUnidadePredioNovo,
          idUsuarioIgnorar: idUsuario,
          transaction
        });
      }

      const update = await postgres.query(
        `UPDATE "condominio-bh"."tb-usuarios"
            SET nome = :nome,
                sobrenome = :sobrenome,
                cpf = :cpf,
                email = :email,
                telefone = :telefone,
                data_nascimento = :data_nascimento,
                genero = :genero,
                tipo_morador = :tipo_morador,
                tipo_perfil_id = :tipo_perfil_id,
                tipo = :tipo,
                status = :status,
                senha_hash = :senha_hash,
                endereco_logradouro = :endereco_logradouro,
                endereco_numero = :endereco_numero,
                endereco_complemento = :endereco_complemento,
                endereco_bairro = :endereco_bairro,
                endereco_cidade = :endereco_cidade,
                endereco_uf = :endereco_uf,
                endereco_cep = :endereco_cep,
                apartamento = :apartamento,
                bloco = :bloco,
                id_unidade_predio = :id_unidade_predio,
                observacoes = :observacoes,
                path_avatar = :path_avatar,
                mensagem_whatsapp = :mensagem_whatsapp,
                mensagem_telegram = :mensagem_telegram,
                morador_principal = :morador_principal,
                updated_at = now()
          WHERE id = :id
            AND id_condominio = :id_condominio
        RETURNING id, id_condominio, nome, sobrenome, cpf, email, telefone, path_avatar, tipo_morador, tipo_perfil_id, tipo, status, apartamento, bloco, id_unidade_predio, mensagem_whatsapp, mensagem_telegram, morador_principal, created_at, updated_at`,
        {
          replacements: {
            id: idUsuario,
            id_condominio: idCondominioToken,
            nome,
            sobrenome: req.body.sobrenome !== undefined ? sobrenome || null : atual.sobrenome,
            cpf: cpfNormalizado,
            email: emailNormalizado,
            telefone: req.body.telefone !== undefined ? req.body.telefone || null : atual.telefone,
            data_nascimento:
              req.body.data_nascimento !== undefined
                ? req.body.data_nascimento || null
                : atual.data_nascimento,
            genero: req.body.genero !== undefined ? req.body.genero || null : atual.genero,
            tipo_morador:
              req.body.tipo_morador !== undefined
                ? req.body.tipo_morador || null
                : atual.tipo_morador,
            tipo_perfil_id:
              req.body.tipo_perfil_id !== undefined
                ? this._toInt(req.body.tipo_perfil_id, null)
                : this._toInt(atual.tipo_perfil_id, null),
            tipo: tipoResolvido,
            status: statusFinal,
            senha_hash,
            endereco_logradouro:
              req.body.endereco_logradouro !== undefined
                ? req.body.endereco_logradouro || null
                : atual.endereco_logradouro,
            endereco_numero:
              req.body.endereco_numero !== undefined
                ? req.body.endereco_numero || null
                : atual.endereco_numero,
            endereco_complemento:
              req.body.endereco_complemento !== undefined
                ? req.body.endereco_complemento || null
                : atual.endereco_complemento,
            endereco_bairro:
              req.body.endereco_bairro !== undefined
                ? req.body.endereco_bairro || null
                : atual.endereco_bairro,
            endereco_cidade:
              req.body.endereco_cidade !== undefined
                ? req.body.endereco_cidade || null
                : atual.endereco_cidade,
            endereco_uf:
              req.body.endereco_uf !== undefined ? req.body.endereco_uf || null : atual.endereco_uf,
            endereco_cep:
              req.body.endereco_cep !== undefined ? req.body.endereco_cep || null : atual.endereco_cep,
            apartamento: apartamentoFinal,
            bloco: blocoFinal,
            id_unidade_predio: idUnidadePredioNovo,
            observacoes:
              req.body.observacoes !== undefined ? req.body.observacoes || null : atual.observacoes,
            path_avatar:
              req.body.path_avatar !== undefined && !isAvatarProxyUrl(req.body.path_avatar)
                ? req.body.path_avatar || null
                : atual.path_avatar,
            mensagem_whatsapp:
              req.body.mensagem_whatsapp !== undefined
                ? Boolean(req.body.mensagem_whatsapp)
                : atual.mensagem_whatsapp,
            mensagem_telegram:
              req.body.mensagem_telegram !== undefined
                ? Boolean(req.body.mensagem_telegram)
                : atual.mensagem_telegram,
            morador_principal: moradorPrincipalFinal
          },
          transaction
        }
      );
      // Revogação na MESMA transação da alteração: ou a senha/perfil/status/
      // e-mail/CPF muda e as sessões antigas caem, ou nada muda.
      const camposAlterados = this._camposUsuarioAlterados(atual, update[0][0], Boolean(autorizacao.novaSenha));
      const revogarSessoes = ['senha', 'tipo_perfil_id', 'status', 'email', 'cpf', 'id_condominio'].some((campo) =>
        camposAlterados.includes(campo)
      );
      if (revogarSessoes) {
        await incrementarTokenVersion(idUsuario, { transaction });
      }
      await transaction.commit();
      transaction = null;
      if (revogarSessoes) {
        invalidarCacheSessao(idUsuario);
      }
      if (camposAlterados.length > 0) {
        await registrarAuditoria({
          req,
          acao: 'usuario_editado',
          entidade: 'usuario',
          entidadeId: idUsuario,
          idCondominio: idCondominioToken,
          idUsuarioAtor: this._toInt(req.idcliente, null),
          detalhes: {
            campos: camposAlterados,
            via: invitePayload ? 'invite_token' : 'sessao',
            perfil_ator: permissoes.idPerfil(req),
            tipo_perfil_id_anterior: this._toInt(atual.tipo_perfil_id, null),
            tipo_perfil_id_novo: this._toInt(update[0][0].tipo_perfil_id, null),
            status_anterior: atual.status,
            status_novo: update[0][0].status
          }
        });
      }

      return res.status(200).json({
        success: true,
        message: autorizacao.novaSenha ? 'Senha alterada com sucesso.' : 'Usuário atualizado com sucesso.',
        data: this._anexarAvatarUrlUsuario(req, update[0][0]),
        sessoes_revogadas: revogarSessoes
      });
    } catch (error) {
      if (transaction && !transaction.finished) {
        await transaction.rollback().catch(() => {});
      }
      return res.status(500).json({
        message: 'Falha ao editar usuário.',
        detail: error.message
      });
    }
  }

  /**
   * Boleto digital (tb_condominios_unidades.baixar_boleto — preferência da
   * UNIDADE, não do usuário): NULL = unidade ainda não respondeu, true = aceita
   * só o digital, false = quer o boleto físico impresso. Qualquer morador
   * vinculado à unidade (id_unidade_predio) pode responder; vale para todos.
   * No mesmo serviço o usuário confirma o PRÓPRIO CPF (tb-usuarios.cpf), já
   * que o boleto é registrado no CPF. A pergunta só faz sentido com integração
   * bancária ativa — mesma condição usada na emissão em financeiroController.
   */
  async buscarPreferenciaBaixarBoleto(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idUsuarioToken = this._toInt(req.idcliente, null);
      if (!idCondominioToken || !idUsuarioToken) {
        return res.status(403).json({ message: 'Token sem id_condominio ou usuário.' });
      }

      const [usuarioRows, integracaoRows] = await Promise.all([
        postgres.query(
          `SELECT tu.cpf, cu.id AS id_unidade, cu.baixar_boleto
             FROM "condominio-bh"."tb-usuarios" tu
             LEFT JOIN "condominio-bh".tb_condominios_unidades cu
               ON cu.id = tu.id_unidade_predio
              AND cu.id_condominio = tu.id_condominio
            WHERE tu.id = :id AND tu.id_condominio = :id_condominio
            LIMIT 1`,
          { replacements: { id: idUsuarioToken, id_condominio: idCondominioToken }, type: QueryTypes.SELECT }
        ),
        // B2.1.1: só estado (ativo/status), nunca credenciais.
        postgres.query(
          `SELECT ativo, status_conexao
             FROM "condominio-bh".tb_fin_integracao_bancaria
            WHERE id_condominio = :id_condominio`,
          { replacements: { id_condominio: idCondominioToken }, type: QueryTypes.SELECT }
        )
      ]);

      if (!usuarioRows || usuarioRows.length === 0) {
        return res.status(404).json({ message: 'Usuário não encontrado para este condomínio.' });
      }

      const idUnidade = this._toInt(usuarioRows[0].id_unidade, null);
      const baixarBoleto = usuarioRows[0].baixar_boleto;
      const unidadeNaoRespondeu = Boolean(idUnidade) && (baixarBoleto === null || baixarBoleto === undefined);
      const cpf = normalizarCpf(usuarioRows[0].cpf);
      // O boleto é registrado no CPF — usuários antigos podem ter "CPF técnico"
      // gerado (não passa nos dígitos), então a tela também pede correção.
      const cpfOk = cpfValido(cpf);
      // B2.1.1: "ativa" significa OPERACIONAL — com o interruptor bancário
      // desligado, o boleto bancário não está disponível ao morador.
      const linhasIntegracao = integracaoRows || [];
      const situacaoBanco = situacaoDe(linhasIntegracao);
      const integracaoAtiva = situacaoBanco === 'operacional'
        && linhasIntegracao.some((l) => l.ativo === true && l.status_conexao === 'ativo');

      return res.status(200).json({
        id_unidade: idUnidade,
        baixar_boleto: baixarBoleto === null || baixarBoleto === undefined ? null : Boolean(baixarBoleto),
        cpf,
        cpf_valido: cpfOk,
        integracao_bancaria_ativa: integracaoAtiva,
        integracao_bancaria_situacao: situacaoBanco,
        exibir_pergunta: integracaoAtiva && (unidadeNaoRespondeu || !cpfOk)
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao consultar preferência de boleto digital.',
        detail: error.message
      });
    }
  }

  async atualizarPreferenciaBaixarBoleto(req, res) {
    let transaction = null;
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idUsuarioToken = this._toInt(req.idcliente, null);
      if (!idCondominioToken || !idUsuarioToken) {
        return res.status(403).json({ message: 'Token sem id_condominio ou usuário.' });
      }

      const informouBaixarBoleto = req.body.baixar_boleto !== undefined && req.body.baixar_boleto !== null;
      const informouCpf = normalizarCpf(req.body.cpf) !== null;
      if (!informouBaixarBoleto && !informouCpf) {
        return res.status(422).json({ message: 'Informe baixar_boleto e/ou cpf.' });
      }

      const valorBaixarBoleto = informouBaixarBoleto ? this._toBoolOrNull(req.body.baixar_boleto) : null;
      if (informouBaixarBoleto && valorBaixarBoleto === null) {
        return res.status(422).json({ message: 'Campo baixar_boleto deve ser booleano.' });
      }

      const atualRows = await postgres.query(
        `SELECT tu.cpf, cu.id AS id_unidade, cu.baixar_boleto
           FROM "condominio-bh"."tb-usuarios" tu
           LEFT JOIN "condominio-bh".tb_condominios_unidades cu
             ON cu.id = tu.id_unidade_predio
            AND cu.id_condominio = tu.id_condominio
          WHERE tu.id = :id AND tu.id_condominio = :id_condominio
          LIMIT 1`,
        { replacements: { id: idUsuarioToken, id_condominio: idCondominioToken }, type: QueryTypes.SELECT }
      );
      if (!atualRows || atualRows.length === 0) {
        return res.status(404).json({ message: 'Usuário não encontrado para este condomínio.' });
      }

      const idUnidade = this._toInt(atualRows[0].id_unidade, null);
      if (informouBaixarBoleto && !idUnidade) {
        return res.status(422).json({
          message: 'Usuário sem unidade vinculada para definir o boleto digital.',
          error_code: 'sem_unidade'
        });
      }

      // Mesma regra do PUT de usuário: CPF igual ao atual não é revalidado
      // (preserva CPF técnico legado); diferente valida dígitos + unicidade.
      const cpfNovo = informouCpf ? normalizarCpf(req.body.cpf) : null;
      const cpfMudou = informouCpf && cpfNovo !== normalizarCpf(atualRows[0].cpf);
      if (cpfMudou) {
        const erroCpf = await this._validarCpfCadastro({ cpfBruto: cpfNovo, idUsuarioIgnorar: idUsuarioToken });
        if (erroCpf) {
          return res.status(erroCpf.status).json({ message: erroCpf.message, error_code: erroCpf.error_code });
        }
      }

      // CPF vai no usuário; baixar_boleto vai na unidade — mesma transação.
      transaction = await postgres.transaction();

      let cpfFinal = normalizarCpf(atualRows[0].cpf);
      if (cpfMudou) {
        await postgres.query(
          `UPDATE "condominio-bh"."tb-usuarios"
              SET cpf = :cpf, updated_at = now()
            WHERE id = :id AND id_condominio = :id_condominio`,
          { replacements: { id: idUsuarioToken, id_condominio: idCondominioToken, cpf: cpfNovo }, transaction }
        );
        cpfFinal = cpfNovo;
      }

      let baixarBoletoFinal = atualRows[0].baixar_boleto;
      if (informouBaixarBoleto) {
        await postgres.query(
          `UPDATE "condominio-bh".tb_condominios_unidades
              SET baixar_boleto = :baixar_boleto
            WHERE id = :id_unidade AND id_condominio = :id_condominio`,
          {
            replacements: { id_unidade: idUnidade, id_condominio: idCondominioToken, baixar_boleto: valorBaixarBoleto },
            transaction
          }
        );
        baixarBoletoFinal = valorBaixarBoleto;
      }

      await transaction.commit();

      if (cpfMudou) {
        await registrarAuditoria({
          req,
          acao: 'usuario_cpf_alterado',
          entidade: 'usuario',
          entidadeId: idUsuarioToken,
          detalhes: { via: 'baixar_boleto' }
        });
      }

      return res.status(200).json({
        message: 'Preferência de boleto digital atualizada com sucesso.',
        data: {
          id_usuario: idUsuarioToken,
          cpf: cpfFinal,
          id_unidade: idUnidade,
          baixar_boleto: baixarBoletoFinal === null || baixarBoletoFinal === undefined ? null : Boolean(baixarBoletoFinal),
          updated_at: new Date().toISOString()
        }
      });
    } catch (error) {
      if (transaction && !transaction.finished) {
        await transaction.rollback().catch(() => {});
      }
      return res.status(500).json({
        message: 'Falha ao atualizar preferência de boleto digital.',
        detail: error.message
      });
    }
  }

  /**
   * PATCH /unidades/:id/baixar-boleto — síndico/admin define o boleto digital
   * de uma unidade. null limpa a resposta (moradores voltam a ver a pergunta).
   */
  async atualizarBaixarBoletoUnidade(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({ message: 'Token sem id_condominio.' });
      }
      if (![1, 3, 4].includes(this._toInt(req.IdPerfil, null))) {
        return res.status(403).json({ message: 'Apenas Admin, Síndico ou Sub-Síndico podem alterar o boleto digital da unidade.' });
      }

      const idUnidade = this._toInt(req.params.id, null);
      if (!idUnidade) {
        return res.status(400).json({ message: 'Id da unidade inválido.' });
      }

      const valor = req.body.baixar_boleto === null ? null : this._toBoolOrNull(req.body.baixar_boleto);

      const update = await postgres.query(
        `UPDATE "condominio-bh".tb_condominios_unidades
            SET baixar_boleto = :baixar_boleto
          WHERE id = :id AND id_condominio = :id_condominio
        RETURNING id, bloco, unidades_bloco AS unidade, baixar_boleto`,
        { replacements: { id: idUnidade, id_condominio: idCondominioToken, baixar_boleto: valor } }
      );

      if (!update[0] || update[0].length === 0) {
        return res.status(404).json({ message: 'Unidade não encontrada para este condomínio.' });
      }

      return res.status(200).json({
        message: 'Boleto digital da unidade atualizado com sucesso.',
        data: update[0][0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao atualizar boleto digital da unidade.',
        detail: error.message
      });
    }
  }

  async buscarUsuarioPorId(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para buscar usuário.'
        });
      }

      const idUsuario = this._toInt(req.params.id, null);
      if (!idUsuario) {
        return res.status(400).json({ message: 'Id do usuário inválido.' });
      }

      const usuario = await postgres.query(
        `SELECT
            tu.id,
            tu.id_condominio,
            tc.nome AS nome_condominio,
            tc.escrita_bloco,
            tc.qtde_ap_bloco,
            tc.modelo_fatura,
            tc.qtde_blocos,
            tu.nome,
            tu.sobrenome,
            tu.cpf,
            tu.email,
            tu.path_avatar,
            tu.telefone,
            tu.tipo_morador,
            tu.data_nascimento,
            tu.genero,
            tu.tipo_perfil_id,
            tu.tipo,
            tu.status,
            tu.endereco_logradouro,
            tu.endereco_numero,
            tu.endereco_complemento,
            tu.endereco_bairro,
            tu.endereco_cidade,
            tu.endereco_uf,
            tu.endereco_cep,
            tu.apartamento,
            tu.bloco,
            tu.id_unidade_predio,
            tu.observacoes,
            tu.mensagem_whatsapp,
            tu.mensagem_telegram,
            COALESCE(tu.morador_principal, false) AS morador_principal,
            (SELECT cu_bb.baixar_boleto FROM "condominio-bh".tb_condominios_unidades cu_bb WHERE cu_bb.id = tu.id_unidade_predio) AS unidade_baixar_boleto,
            tu.chat_id_telegram,
            tu.created_at,
            tu.updated_at
          FROM "condominio-bh"."tb-usuarios" tu
          LEFT JOIN "condominio-bh"."tb-condominios" tc
            ON tc.id = tu.id_condominio
          WHERE tu.id = :id
            AND tu.id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id: idUsuario,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!usuario || usuario.length === 0) {
        return res.status(404).json({
          message: 'Usuário não encontrado para este condomínio.'
        });
      }

      const usuarioData = usuario[0];
      const avatarUrl = buildAvatarProxyUrl(req, usuarioData.id, usuarioData.path_avatar);
      const telegramVinculado = Boolean(usuarioData.chat_id_telegram);
      delete usuarioData.chat_id_telegram;

      return res.status(200).json({
        data: this._projetarUsuarioPorPerfil(req, {
          ...usuarioData,
          avatar_url: avatarUrl,
          telegram_vinculado: telegramVinculado
        })
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar usuário.',
        detail: error.message
      });
    }
  }

  async baixarAvatarUsuario(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para buscar avatar.'
        });
      }

      const idUsuario = this._toInt(req.params.id, null);
      if (!idUsuario) {
        return res.status(400).json({ message: 'Id do usuário inválido.' });
      }

      const usuarioRows = await postgres.query(
        `SELECT id, path_avatar
           FROM "condominio-bh"."tb-usuarios"
          WHERE id = :id
            AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id: idUsuario,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!usuarioRows || usuarioRows.length === 0) {
        return res.status(404).json({
          message: 'Usuário não encontrado para este condomínio.'
        });
      }

      const pathAvatar = this._normalizarTextoOuNull(usuarioRows[0].path_avatar);
      if (!pathAvatar) {
        return res.status(404).json({
          message: 'Usuário não possui avatar cadastrado.'
        });
      }

      const blobUrl = resolveBlobUrl(pathAvatar, { idCondominio: idCondominioToken, area: 'avatar' });
      if (!blobUrl) {
        return res.status(500).json({
          message: 'Falha ao resolver URL do avatar no blob privado.'
        });
      }

      const blobToken = getBlobReadToken();
      if (!blobToken) {
        return res.status(500).json({
          message: 'Token do Vercel Blob não configurado no backend para leitura de avatar.'
        });
      }

      const blobResponse = await fetch(blobUrl, {
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${blobToken}`
        }
      });

      if (!blobResponse.ok) {
        if (blobResponse.status === 404) {
          return res.status(404).json({ message: 'Avatar não encontrado no blob.' });
        }

        return res.status(502).json({
          message: 'Falha ao ler avatar no blob privado.',
          detail: `Blob retornou status ${blobResponse.status}.`
        });
      }

      const payload = await blobResponse.buffer();
      // Content-Type pela extensão (allowlist de imagens), nunca o do Blob.
      const contentType = contentTypeImagemSegura(blobUrl);
      const cacheControl = blobResponse.headers.get('cache-control') || 'private, max-age=300';
      const etag = blobResponse.headers.get('etag');

      res.set('Content-Type', contentType);
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Content-Disposition', 'inline');
      res.set('Cache-Control', cacheControl);
      if (etag) {
        res.set('ETag', etag);
      }

      return res.status(200).send(payload);
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar avatar do usuário.',
        detail: error.message
      });
    }
  }

  async uploadAvatarUsuario(req, res) {
    try {
      const arquivoRecebido =
        req.files?.path_avatar?.[0] ||
        req.files?.foto?.[0] ||
        req.files?.arquivo?.[0] ||
        req.file ||
        null;

      if (!arquivoRecebido || !arquivoRecebido.buffer) {
        return res.status(400).json({
          success: false,
          message: 'Arquivo de avatar não enviado. Use path_avatar, foto ou arquivo.'
        });
      }

      const idUsuario = this._toInt(
        req.body.id_usuario ?? req.body.usuario_id ?? req.query.id_usuario ?? req.query.usuario_id,
        null
      );
      if (!idUsuario) {
        return res.status(400).json({
          success: false,
          message: 'Campo id_usuario (ou usuario_id) é obrigatório.'
        });
      }

      // Só o próprio usuário ou um gestor troca o avatar.
      const idUsuarioToken = this._toInt(req.idcliente, null);
      if (idUsuarioToken !== idUsuario && !permissoes.ehGestor(req)) {
        return res.status(403).json({
          success: false,
          message: 'Você só pode alterar o seu próprio avatar.'
        });
      }

      // Condomínio vem do token. Só o Admin pode informar outro (override).
      const idCondominio = permissoes.ehSuperAdmin(req)
        ? this._toInt(
            req.body.id_condominio ?? req.body.condominio_id ?? req.query.id_condominio ?? req.query.condominio_id ?? req.id_condominio,
            null
          )
        : this._toInt(req.id_condominio, null);

      if (!idCondominio) {
        return res.status(400).json({
          success: false,
          message: 'Campo id_condominio (ou condominio_id) é obrigatório.'
        });
      }

      const usuarioRows = await postgres.query(
        `SELECT id, path_avatar
           FROM "condominio-bh"."tb-usuarios"
          WHERE id = :id
            AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id: idUsuario,
            id_condominio: idCondominio
          },
          type: QueryTypes.SELECT
        }
      );

      if (!usuarioRows || usuarioRows.length === 0) {
        return res.status(404).json({
          success: false,
          message: 'Usuário não encontrado para este condomínio.'
        });
      }

      const usuarioAtual = usuarioRows[0];

      const extByOriginalName = (arquivoRecebido.extensaoSegura || path.extname(String(arquivoRecebido.originalname || '')).replace('.', '').toLowerCase());
      const extByMime = String(arquivoRecebido.mimetype || '')
        .split('/')
        .pop()
        .split(';')[0]
        .trim()
        .toLowerCase();
      const extensao = extByOriginalName || extByMime || 'jpg';

      const ambiente =
        this._normalizarTextoOuNull(
          process.env.BLOB_UPLOAD_ENV || process.env.BLOB_ENVIRONMENT || process.env.VERCEL_ENV || process.env.NODE_ENV
        ) || 'dev';

      const avatarPathAtual = String(usuarioAtual.path_avatar || '');
      const versaoAtualMatch = avatarPathAtual.match(/\/avatar\/v(\d+)\.[^\/?#]+(?:[?#].*)?$/i);
      const versao = versaoAtualMatch
        ? `v${this._toInt(versaoAtualMatch[1], 0) + 1}`
        : `v${Date.now()}`;
      const blobPath = `${ambiente}/condominios/${idCondominio}/usuarios/${idUsuario}/avatar/${versao}.${extensao}`;

      const blobAccess = 'private';

      const tokenSources = [
        {
          name: 'BLOB_PRIVATE_READ_WRITE_TOKEN',
          value: this._normalizarTextoOuNull(process.env.BLOB_PRIVATE_READ_WRITE_TOKEN)
        },
        {
          name: 'EMORADOR_READ_WRITE_TOKEN',
          value: this._normalizarTextoOuNull(process.env.EMORADOR_READ_WRITE_TOKEN)
        },
        {
          name: 'BLOB_READ_WRITE_TOKEN',
          value: this._normalizarTextoOuNull(process.env.BLOB_READ_WRITE_TOKEN)
        },
        {
          name: 'VERCEL_BLOB_READ_WRITE_TOKEN',
          value: this._normalizarTextoOuNull(process.env.VERCEL_BLOB_READ_WRITE_TOKEN)
        }
      ];

      const selectedTokenEntry = tokenSources.find((item) => item.value);
      const token = selectedTokenEntry?.value || null;
      const tokenSourceName = selectedTokenEntry?.name || 'nenhuma';

      if (!token) {
        return res.status(500).json({
          success: false,
          message: 'Falha ao fazer upload do avatar.',
          detail:
            'Token do Vercel Blob não configurado. Defina BLOB_PRIVATE_READ_WRITE_TOKEN (preferencial) ou EMORADOR_READ_WRITE_TOKEN.'
        });
      }

      const uploadOptionsBase = {
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: arquivoRecebido.mimetype || undefined,
        token: token || undefined
      };

      let uploadResult;
      try {
        uploadResult = await put(blobPath, arquivoRecebido.buffer, {
          ...uploadOptionsBase,
          access: blobAccess
        });
      } catch (blobError) {
        const mensagemBlob = String(blobError?.message || '');
        const exigePublico = /access must be "public"/i.test(mensagemBlob);

        if (exigePublico) {
          throw new Error(
            `Store do token exige acesso public, mas o endpoint de avatar está configurado para private. Token selecionado via ${tokenSourceName}. Confira se esse token pertence ao mesmo store private.`
          );
        }

        throw blobError;
      }

      const pathAvatarFinal = uploadResult?.url || uploadResult?.pathname || blobPath;

      await postgres.query(
        `UPDATE "condominio-bh"."tb-usuarios"
            SET path_avatar = :path_avatar,
                updated_at = now()
          WHERE id = :id
            AND id_condominio = :id_condominio`,
        {
          replacements: {
            id: idUsuario,
            id_condominio: idCondominio,
            path_avatar: pathAvatarFinal
          },
          type: QueryTypes.UPDATE
        }
      );

      await registrarAuditoria({ req, acao: 'avatar_enviado', entidade: 'usuario', entidadeId: req.body?.id_usuario || req.params?.id || req.idcliente, detalhes: { id_condominio_informado: req.body?.id_condominio || null } });

      return res.status(200).json({
        success: true,
        path_avatar: pathAvatarFinal,
        avatar_url: buildAvatarProxyUrl(req, idUsuario, pathAvatarFinal),
        message: 'Foto atualizada com sucesso'
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: 'Falha ao fazer upload do avatar.',
        detail: error.message
      });
    }
  }

  _normalizarValorLogEspaco(value) {
    if (value === undefined || value === null) return null;
    if (typeof value === 'boolean' || typeof value === 'number') return value;
    const text = String(value).trim();
    if (text === '') return null;
    // numeric/int8 do Postgres chegam como string ("300.00") — compara como número.
    if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
    return text;
  }

  _diffEspaco(anterior, novo) {
    const antes = anterior || {};
    const depois = novo || {};
    return Object.keys(ESPACO_CAMPOS_LOG)
      .map((campo) => ({
        campo,
        label: ESPACO_CAMPOS_LOG[campo],
        anterior: this._normalizarValorLogEspaco(antes[campo]),
        novo: this._normalizarValorLogEspaco(depois[campo])
      }))
      .filter((item) => item.anterior !== item.novo);
  }

  /**
   * Grava em tb_espaco_log quem criou/editou/excluiu a sala e o diff dos
   * campos. Roda na mesma transação da alteração: se o log falhar, a
   * alteração também é desfeita (auditoria nunca fica incompleta).
   */
  async _registrarLogEspaco({ req, idCondominio, idEspaco, acao, anterior, novo, camposAlterados, transaction }) {
    const idUsuario = this._toInt(req.idcliente, null);
    let nomeUsuario = null;
    if (idUsuario) {
      const usuarioRows = await postgres.query(
        `SELECT nome, sobrenome FROM "condominio-bh"."tb-usuarios" WHERE id = :id LIMIT 1`,
        { replacements: { id: idUsuario }, type: QueryTypes.SELECT, transaction }
      );
      if (usuarioRows[0]) {
        nomeUsuario = [usuarioRows[0].nome, usuarioRows[0].sobrenome].filter(Boolean).join(' ').trim() || null;
      }
    }

    await postgres.query(
      `INSERT INTO "condominio-bh".tb_espaco_log (
          id_espaco, id_condominio, acao, id_usuario, nome_usuario, email_usuario, perfil_usuario,
          campos_alterados, dados_anteriores, dados_novos, created_at
        ) VALUES (
          :id_espaco, :id_condominio, :acao, :id_usuario, :nome_usuario, :email_usuario, :perfil_usuario,
          :campos_alterados, :dados_anteriores, :dados_novos, now()
        )`,
      {
        replacements: {
          id_espaco: idEspaco,
          id_condominio: idCondominio,
          acao,
          id_usuario: idUsuario,
          nome_usuario: nomeUsuario,
          email_usuario: req.emailUsuario || null,
          perfil_usuario: req.nomePerfil || null,
          campos_alterados: JSON.stringify(camposAlterados || this._diffEspaco(anterior, novo)),
          dados_anteriores: anterior ? JSON.stringify(anterior) : null,
          dados_novos: novo ? JSON.stringify(novo) : null
        },
        transaction
      }
    );
  }

  async criarEspaco(req, res) {
    let transaction = null;
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para criar espaço.'
        });
      }

      const {
        nome,
        descricao,
        localizacao,
        capacidade,
        ativo,
        exige_aprovacao,
        permite_convidados,
        antecedencia_min_horas,
        periodo_manha,
        periodo_tarde,
        periodo_noite,
        segunda,
        terca,
        quarta,
        quinta,
        sexta,
        sabado,
        domingo,
        periodo_modo,
        taxa_reserva,
        custo_limpeza,
        max_res_unid_ano,
        max_dias_permite_agendar,
        bloqueia_outras_salas
      } = req.body;

      transaction = await postgres.transaction();
      const insert = await postgres.query(
        `INSERT INTO "condominio-bh".tb_espaco (
          id_condominio,
          nome,
          descricao,
          localizacao,
          capacidade,
          ativo,
          exige_aprovacao,
          permite_convidados,
          antecedencia_min_horas,
          periodo_manha,
          periodo_tarde,
          periodo_noite,
          segunda,
          terca,
          quarta,
          quinta,
          sexta,
          sabado,
          domingo,
          periodo_modo,
          taxa_reserva,
          custo_limpeza,
          max_res_unid_ano,
          max_dias_permite_agendar,
          sala_bloqueia_outras,
          created_at,
          updated_at
        ) VALUES (
          :id_condominio,
          :nome,
          :descricao,
          :localizacao,
          :capacidade,
          :ativo,
          :exige_aprovacao,
          :permite_convidados,
          :antecedencia_min_horas,
          :periodo_manha,
          :periodo_tarde,
          :periodo_noite,
          :segunda,
          :terca,
          :quarta,
          :quinta,
          :sexta,
          :sabado,
          :domingo,
          :periodo_modo,
          :taxa_reserva,
          :custo_limpeza,
          :max_res_unid_ano,
          :max_dias_permite_agendar,
          :sala_bloqueia_outras,
          now(),
          now()
        )
        RETURNING *`,
        {
          replacements: {
            id_condominio: idCondominioToken,
            nome,
            descricao: descricao || null,
            localizacao: localizacao || null,
            capacidade: capacidade || null,
            ativo: typeof ativo === 'boolean' ? ativo : true,
            exige_aprovacao: typeof exige_aprovacao === 'boolean' ? exige_aprovacao : false,
            permite_convidados: typeof permite_convidados === 'boolean' ? permite_convidados : true,
            antecedencia_min_horas: antecedencia_min_horas || null,
            periodo_manha: periodo_manha ?? 0,
            periodo_tarde: periodo_tarde ?? 0,
            periodo_noite: periodo_noite ?? 0,
            segunda: segunda ?? 0,
            terca: terca ?? 0,
            quarta: quarta ?? 0,
            quinta: quinta ?? 0,
            sexta: sexta ?? 0,
            sabado: sabado ?? 0,
            domingo: domingo ?? 0,
            periodo_modo: periodo_modo || null,
            taxa_reserva: taxa_reserva || null,
            custo_limpeza: custo_limpeza || null,
            max_res_unid_ano: max_res_unid_ano ?? null,
            max_dias_permite_agendar: max_dias_permite_agendar ?? null,
            sala_bloqueia_outras: bloqueia_outras_salas ?? 0
          },
          transaction
        }
      );

      const espacoCriado = insert[0][0];
      await this._registrarLogEspaco({
        req,
        idCondominio: idCondominioToken,
        idEspaco: espacoCriado.id,
        acao: 'criacao',
        anterior: null,
        novo: espacoCriado,
        transaction
      });
      await transaction.commit();

      return res.status(201).json({
        message: 'Espaço cadastrado com sucesso.',
        data: espacoCriado
      });
    } catch (error) {
      if (transaction && !transaction.finished) {
        await transaction.rollback().catch(() => {});
      }
      return res.status(500).json({
        message: 'Falha ao cadastrar espaço.',
        detail: error.message
      });
    }
  }

  async editarEspaco(req, res) {
    let transaction = null;
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para editar espaço.'
        });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id inválido.' });
      }

      const {
        nome,
        descricao,
        localizacao,
        capacidade,
        ativo,
        exige_aprovacao,
        permite_convidados,
        antecedencia_min_horas,
        periodo_manha,
        periodo_tarde,
        periodo_noite,
        segunda,
        terca,
        quarta,
        quinta,
        sexta,
        sabado,
        domingo,
        periodo_modo,
        taxa_reserva,
        custo_limpeza,
        max_res_unid_ano,
        max_dias_permite_agendar,
        bloqueia_outras_salas
      } = req.body;

      transaction = await postgres.transaction();

      // Estado anterior para o diff do log (FOR UPDATE evita duas edições
      // simultâneas gerarem diffs contra o mesmo "antes").
      const anteriorRows = await postgres.query(
        `SELECT *
           FROM "condominio-bh".tb_espaco
          WHERE id = :id
            AND id_condominio = :id_condominio
          FOR UPDATE`,
        {
          replacements: { id, id_condominio: idCondominioToken },
          type: QueryTypes.SELECT,
          transaction
        }
      );

      if (!anteriorRows || anteriorRows.length === 0) {
        await transaction.rollback();
        return res.status(404).json({ message: 'Espaço não encontrado.' });
      }

      const update = await postgres.query(
        `UPDATE "condominio-bh".tb_espaco
            SET nome = :nome,
                descricao = :descricao,
                localizacao = :localizacao,
                capacidade = :capacidade,
                ativo = :ativo,
                exige_aprovacao = :exige_aprovacao,
                permite_convidados = :permite_convidados,
                antecedencia_min_horas = :antecedencia_min_horas,
                    periodo_manha = :periodo_manha,
                    periodo_tarde = :periodo_tarde,
                    periodo_noite = :periodo_noite,
                segunda = :segunda,
                terca = :terca,
                quarta = :quarta,
                quinta = :quinta,
                sexta = :sexta,
                sabado = :sabado,
                domingo = :domingo,
                periodo_modo = :periodo_modo,
                taxa_reserva = :taxa_reserva,
                custo_limpeza = :custo_limpeza,
                max_res_unid_ano = :max_res_unid_ano,
                max_dias_permite_agendar = :max_dias_permite_agendar,
                sala_bloqueia_outras = :sala_bloqueia_outras,
                updated_at = now()
          WHERE id = :id
            AND id_condominio = :id_condominio
        RETURNING *`,
        {
          replacements: {
            id,
            id_condominio: idCondominioToken,
            nome,
            descricao: descricao || null,
            localizacao: localizacao || null,
            capacidade: capacidade || null,
            ativo: typeof ativo === 'boolean' ? ativo : true,
            exige_aprovacao: typeof exige_aprovacao === 'boolean' ? exige_aprovacao : false,
            permite_convidados: typeof permite_convidados === 'boolean' ? permite_convidados : true,
            antecedencia_min_horas: antecedencia_min_horas || null,
            periodo_manha: periodo_manha ?? 0,
            periodo_tarde: periodo_tarde ?? 0,
            periodo_noite: periodo_noite ?? 0,
            segunda: segunda ?? 0,
            terca: terca ?? 0,
            quarta: quarta ?? 0,
            quinta: quinta ?? 0,
            sexta: sexta ?? 0,
            sabado: sabado ?? 0,
            domingo: domingo ?? 0,
            periodo_modo: periodo_modo || null,
            taxa_reserva: taxa_reserva || null,
            custo_limpeza: custo_limpeza || null,
            max_res_unid_ano: max_res_unid_ano ?? null,
            max_dias_permite_agendar: max_dias_permite_agendar ?? null,
            sala_bloqueia_outras: bloqueia_outras_salas ?? 0
          },
          transaction
        }
      );

      const espacoAtualizado = update[0][0];
      const camposAlterados = this._diffEspaco(anteriorRows[0], espacoAtualizado);
      // Salvar sem alterar nada não gera log.
      if (camposAlterados.length > 0) {
        await this._registrarLogEspaco({
          req,
          idCondominio: idCondominioToken,
          idEspaco: id,
          acao: 'edicao',
          anterior: anteriorRows[0],
          novo: espacoAtualizado,
          camposAlterados,
          transaction
        });
      }
      await transaction.commit();

      return res.status(200).json({
        message: 'Espaço atualizado com sucesso.',
        data: espacoAtualizado
      });
    } catch (error) {
      if (transaction && !transaction.finished) {
        await transaction.rollback().catch(() => {});
      }
      return res.status(500).json({
        message: 'Falha ao editar espaço.',
        detail: error.message
      });
    }
  }

  async buscarEspacoPorId(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para buscar espaço.'
        });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id inválido.' });
      }

      const espaco = await postgres.query(
        `SELECT *
           FROM "condominio-bh".tb_espaco
          WHERE id = :id
            AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: { id, id_condominio: idCondominioToken },
          type: QueryTypes.SELECT
        }
      );

      if (!espaco || espaco.length === 0) {
        return res.status(404).json({ message: 'Espaço não encontrado.' });
      }

      return res.status(200).json({ data: espaco[0] });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar espaço.',
        detail: error.message
      });
    }
  }

  _parseJsonLogEspaco(texto) {
    if (!texto) return null;
    try {
      return JSON.parse(texto);
    } catch (e) {
      return null;
    }
  }

  /**
   * Consulta paginada de tb_espaco_log. Só lê a tabela de log (sem JOIN em
   * tb_espaco), então o histórico continua disponível após excluir a sala.
   */
  async _buscarLogsEspaco({ idCondominio, filtros, page, pageSize }) {
    const whereParts = ['l.id_condominio = :id_condominio'];
    const replacements = { id_condominio: idCondominio };

    if (filtros.idEspaco) {
      whereParts.push('l.id_espaco = :id_espaco');
      replacements.id_espaco = filtros.idEspaco;
    }
    if (filtros.acao) {
      whereParts.push('l.acao = :acao');
      replacements.acao = filtros.acao;
    }
    if (filtros.idUsuario) {
      whereParts.push('l.id_usuario = :id_usuario');
      replacements.id_usuario = filtros.idUsuario;
    }
    if (filtros.dataInicio) {
      whereParts.push('l.created_at >= :data_inicio::date');
      replacements.data_inicio = filtros.dataInicio.toISOString().slice(0, 10);
    }
    if (filtros.dataFim) {
      // data_fim inclusiva: tudo antes do dia seguinte.
      whereParts.push('l.created_at < (:data_fim::date + 1)');
      replacements.data_fim = filtros.dataFim.toISOString().slice(0, 10);
    }

    const whereClause = whereParts.join(' AND ');

    const totalRows = await postgres.query(
      `SELECT COUNT(*)::int AS total FROM "condominio-bh".tb_espaco_log l WHERE ${whereClause}`,
      { replacements, type: QueryTypes.SELECT }
    );

    const rows = await postgres.query(
      `SELECT l.*
         FROM "condominio-bh".tb_espaco_log l
        WHERE ${whereClause}
        ORDER BY l.created_at DESC, l.id DESC
        LIMIT :limit OFFSET :offset`,
      {
        replacements: { ...replacements, limit: pageSize, offset: (page - 1) * pageSize },
        type: QueryTypes.SELECT
      }
    );

    const total = totalRows[0]?.total || 0;
    const data = rows.map((row) => {
      const dadosAnteriores = this._parseJsonLogEspaco(row.dados_anteriores);
      const dadosNovos = this._parseJsonLogEspaco(row.dados_novos);
      return {
        id: this._toInt(row.id, null),
        id_espaco: this._toInt(row.id_espaco, null),
        nome_espaco: dadosNovos?.nome || dadosAnteriores?.nome || null,
        acao: row.acao,
        usuario: {
          id: this._toInt(row.id_usuario, null),
          nome: row.nome_usuario,
          email: row.email_usuario,
          perfil: row.perfil_usuario
        },
        campos_alterados: this._parseJsonLogEspaco(row.campos_alterados) || [],
        dados_anteriores: dadosAnteriores,
        dados_novos: dadosNovos,
        created_at: row.created_at
      };
    });

    return {
      page,
      pageSize,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
      data
    };
  }

  _validarAcessoLogsEspaco(req, res) {
    const idCondominioToken = this._toInt(req.id_condominio, null);
    if (!idCondominioToken) {
      res.status(403).json({ message: 'Token sem id_condominio para consultar logs de salas.' });
      return null;
    }
    // Log expõe e-mail de quem editou — restrito a Admin (1), Síndico (3) e Sub-Síndico (4).
    if (![1, 3, 4].includes(this._toInt(req.IdPerfil, null))) {
      res.status(403).json({ message: 'Usuário sem permissão para consultar logs de salas.' });
      return null;
    }
    return idCondominioToken;
  }

  _paginacaoLogsEspaco(req) {
    const page = Math.max(this._toInt(req.query.page, 1), 1);
    const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 100);
    return { page, pageSize };
  }

  // GET /espacos/:id/logs — histórico de uma sala (inclusive já excluída).
  async listarLogsEspaco(req, res) {
    try {
      const idCondominio = this._validarAcessoLogsEspaco(req, res);
      if (!idCondominio) return;

      const idEspaco = this._toInt(req.params.id, null);
      if (!idEspaco) {
        return res.status(400).json({ message: 'Id inválido.' });
      }

      const resultado = await this._buscarLogsEspaco({
        idCondominio,
        filtros: { idEspaco },
        ...this._paginacaoLogsEspaco(req)
      });

      return res.status(200).json(resultado);
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar logs da sala.',
        detail: error.message
      });
    }
  }

  // GET /espacos/logs — histórico de todas as salas do condomínio, com filtros.
  async listarLogsEspacosCondominio(req, res) {
    try {
      const idCondominio = this._validarAcessoLogsEspaco(req, res);
      if (!idCondominio) return;

      const resultado = await this._buscarLogsEspaco({
        idCondominio,
        filtros: {
          idEspaco: this._toInt(req.query.id_espaco, null),
          acao: this._normalizarTextoOuNull(req.query.acao),
          idUsuario: this._toInt(req.query.id_usuario, null),
          dataInicio: this._parseDataAgendamento(req.query.data_inicio),
          dataFim: this._parseDataAgendamento(req.query.data_fim)
        },
        ...this._paginacaoLogsEspaco(req)
      });

      return res.status(200).json(resultado);
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar logs de salas.',
        detail: error.message
      });
    }
  }

  async listarEspacosPaginado(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar espaços.'
        });
      }

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 10), 1), 100);
      const offset = (page - 1) * pageSize;
      const liDados = String(req.query.liDados || '').trim().toLowerCase();
      const listarTodosDados = liDados === 'all';
      const orderField = req.query.orderBy === 'nome' ? 'nome' : 'id';
      const orderClause = orderField === 'nome' ? 'nome ASC' : 'id DESC';
      const filtroAtivo =
        typeof req.query.ativo === 'boolean'
          ? req.query.ativo
          : typeof req.query.ativo === 'string'
            ? ['true', '1'].includes(req.query.ativo.toLowerCase())
            : null;

      const whereParts = [];
      const baseReplacements = {};
      if (!ehAdmin) {
        whereParts.push('e.id_condominio = :idCondominio');
        baseReplacements.idCondominio = idCondominioToken;
      }
      if (filtroAtivo !== null) {
        whereParts.push('e.ativo = :ativo');
        baseReplacements.ativo = filtroAtivo;
      }
      const whereClause = whereParts.length > 0 ? whereParts.join(' AND ') : '1 = 1';

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh".tb_espaco e
           LEFT JOIN "condominio-bh"."tb-condominios" c
             ON c.id = e.id_condominio
          WHERE ${whereClause}`,
        {
          replacements: baseReplacements,
          type: QueryTypes.SELECT
        }
      );

      const data = await postgres.query(
        `SELECT e.*, c.nome AS nome_condominio,
            c.escrita_bloco,
            c.qtde_ap_bloco,
            c.modelo_fatura,
            c.qtde_blocos
           FROM "condominio-bh".tb_espaco e
           LEFT JOIN "condominio-bh"."tb-condominios" c
             ON c.id = e.id_condominio
          WHERE ${whereClause}
          ORDER BY ${orderClause}
          LIMIT :limit OFFSET :offset`,
        {
          replacements: {
            ...baseReplacements,
            limit: pageSize,
            offset
          },
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar espaços.',
        detail: error.message
      });
    }
  }

  async listarSalasReservadas(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idUsuarioToken = this._toInt(req.idcliente, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);
      const ehMorador = idPerfilToken === 2;

      if (!ehAdmin && !idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar reservas.'
        });
      }

      if (ehMorador && !idUsuarioToken) {
        return res.status(403).json({
          message: 'Token sem id de usuário para listar reservas do morador.'
        });
      }

      const hasPageParam = req.query.page !== undefined;
      const hasPageSizeParam = req.query.pageSize !== undefined;
      const usePagination = hasPageParam || hasPageSizeParam;
      const liDados = String(req.query.liDados || '').trim().toLowerCase();
      const listarTodosDados = liDados === 'all';
      const dataInicioRaw = req.query.data_inicio;
      const dataFimRaw = req.query.data_fim;
      const usarPeriodo = Boolean(dataInicioRaw || dataFimRaw);

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 10), 1), 100);
      const offset = (page - 1) * pageSize;

      const whereParts = ['1 = 1'];
      const baseReplacements = {};

      const idCondominioFiltro = this._toInt(req.query.id_condominio, null);
      if (idCondominioFiltro && !ehAdmin && idCondominioFiltro !== idCondominioToken) {
        return res.status(403).json({
          message: 'Sem permissão para consultar reservas de outro condomínio.'
        });
      }
      if (!ehAdmin || idCondominioFiltro) {
        whereParts.push('ea.id_condominio = :idCondominio');
        baseReplacements.idCondominio = idCondominioFiltro || idCondominioToken;
      }

      // Para calendário por período, morador precisa enxergar a ocupação do espaço.
      if (ehMorador && !listarTodosDados && !usarPeriodo) {
        whereParts.push('ea.id_usuario = :id_usuario_token');
        baseReplacements.id_usuario_token = idUsuarioToken;
      }

      const idEspacoFiltro = this._toInt(req.query.id_espaco, null);
      if (idEspacoFiltro) {
        whereParts.push('ea.id_espaco = :id_espaco');
        baseReplacements.id_espaco = idEspacoFiltro;
      }

      const aba = req.query.aba ? String(req.query.aba).trim().toLowerCase() : null;
      let statusList = [];

      if (req.query.status) {
        statusList = String(req.query.status)
          .split(',')
          .map((item) => this._toInt(item.trim(), null))
          .filter((item) => item !== null && item > 0);
      } else if (aba === 'em_andamento') {
        statusList = [1, 2];
      } else if (aba === 'concluidos') {
        statusList = [3, 4, 5];
      }

      if (statusList.length === 1) {
        whereParts.push('(ea.status) = :status');
        baseReplacements.status = Number(statusList[0]);
      } else if (statusList.length > 1) {
        whereParts.push('(ea.status) IN (:status_list)');
        baseReplacements.status_list = statusList.map((item) => Number(item));
      }

      if (usarPeriodo) {
        if (!dataInicioRaw || !dataFimRaw) {
          return res.status(400).json({
            message: 'Informe os parâmetros data_inicio e data_fim para filtrar por período.'
          });
        }

        const dataInicio = this._parseDataAgendamento(dataInicioRaw);
        const dataFim = this._parseDataAgendamento(dataFimRaw);

        if (!dataInicio || !dataFim) {
          return res.status(400).json({
            message: 'Parâmetros data_inicio/data_fim inválidos. Use ISO 8601 ou dd/mm/aaaa.'
          });
        }

        if (dataInicio.getTime() > dataFim.getTime()) {
          return res.status(400).json({
            message: 'Parâmetro data_inicio não pode ser maior que data_fim.'
          });
        }

        baseReplacements.data_inicio = dataInicio.toISOString().slice(0, 10);
        baseReplacements.data_fim = dataFim.toISOString().slice(0, 10);
        whereParts.push('ea.data_agendamento::date BETWEEN :data_inicio AND :data_fim');

        if (!req.query.status && !aba) {
          whereParts.push('(ea.status) IN (1, 2, 3, 4, 5)');
        }
      }

      if (req.query.data_agendamento) {
        const dataFiltro = this._parseDataAgendamento(req.query.data_agendamento);
        if (!dataFiltro) {
          return res.status(400).json({
            message: 'Parâmetro data_agendamento inválido. Use ISO 8601 ou dd/mm/aaaa.'
          });
        }

        const dataFiltroIso = dataFiltro.toISOString().slice(0, 10);
        whereParts.push('ea.data_agendamento::date = :data_agendamento');
        baseReplacements.data_agendamento = dataFiltroIso;
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh".tb_espaco_agenda ea
          WHERE ${whereClause}`,
        {
          replacements: baseReplacements,
          type: QueryTypes.SELECT
        }
      );

      const selectBaseQuery = `SELECT
            tu.nome,
        tu.email,
            tu.apartamento,
            tu.bloco,
			      ea.*,
            ea.id_usuario_cadastro,
            tuc.nome AS usuario_cadastro_nome,
            tuc.sobrenome AS usuario_cadastro_sobrenome,
            TRIM(COALESCE(tuc.nome, '') || ' ' || COALESCE(tuc.sobrenome, '')) AS usuario_cadastro_nome_completo,
            tuc.tipo_perfil_id AS usuario_cadastro_tipo_perfil_id,
            CASE
              WHEN ea.id_usuario_cadastro IS NOT NULL
                AND COALESCE(tuc.tipo_perfil_id::text, '0') = '3'
              THEN true
              ELSE false
            END AS reserva_feita_por_sindico,
            CASE
              WHEN ea.id_usuario_cadastro IS NOT NULL
                AND COALESCE(tuc.tipo_perfil_id::text, '0') = '3'
              THEN 'sindico'
              ELSE 'morador'
            END AS origem_reserva,
            c.nome AS nome_condominio,
              c.escrita_bloco,
              c.qtde_ap_bloco,
              c.modelo_fatura,
              c.qtde_blocos,
            e.nome AS espaco_nome,
            e.localizacao AS espaco_localizacao,
            e.sala_bloqueia_outras AS bloqueia_outras_salas,
              COALESCE(ea.taxa_reserva, e.taxa_reserva) AS taxa_reserva,
              COALESCE(ea.custo_limpeza, e.custo_limpeza) AS custo_limpeza,
            tt.descricao_status
          FROM "condominio-bh".tb_espaco_agenda ea
          INNER JOIN "condominio-bh".tb_espaco e
             ON e.id = ea.id_espaco
          inner join  "condominio-bh"."tb-usuarios" tu 
            on ea.id_usuario = tu.id
          left join "condominio-bh"."tb-usuarios" tuc
            on tuc.id::text = ea.id_usuario_cadastro::text
          left join "condominio-bh"."tb-condominios" c
            on c.id = ea.id_condominio
          LEFT JOIN "condominio-bh".tb_status_tratamento tt
            ON ea.status = tt.id
          WHERE ${whereClause}
          ORDER BY COALESCE(ea.data_agendamento, ea.created_at) DESC, ea.id DESC`;

      const data = usePagination
        ? await postgres.query(
            `${selectBaseQuery}
          LIMIT :limit OFFSET :offset`,
            {
              replacements: {
                ...baseReplacements,
                limit: pageSize,
                offset
              },
              type: QueryTypes.SELECT
            }
          )
        : await postgres.query(selectBaseQuery, {
            replacements: baseReplacements,
            type: QueryTypes.SELECT
          });

      const podeVisualizarDadosMorador = await this._podeVisualizarDadosMorador(req);
      const dataResposta = podeVisualizarDadosMorador
        ? data
        : ehMorador
          ? data.map((row) => {
              const ehDoProprioMorador = this._toInt(row.id_usuario, null) === idUsuarioToken;

              if (ehDoProprioMorador) {
                return row;
              }

              return {
                ...row,
                nome: '****',
                email: '****',
                apartamento: '****',
                bloco: '****'
              };
            })
          : data.map((row) => ({
              ...row,
              nome: '****',
              email: '****',
              apartamento: '****',
              bloco: '****'
            }));

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      if (!usePagination) {
        return res.status(200).json({
          total,
          data: dataResposta
        });
      }

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        data: dataResposta
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar reservas de salas.',
        detail: error.message
      });
    }
  }

  async listarReservasMesCorrente(req, res) {
    try {
      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idUsuarioToken = this._toInt(req.idcliente, null);
      const ehMorador = idPerfilToken === 2;

      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar reservas do mês corrente.'
        });
      }

      if (ehMorador && !idUsuarioToken) {
        return res.status(403).json({
          message: 'Token sem id de usuário para listar reservas do mês corrente do morador.'
        });
      }

      const whereParts = ['ea.id_condominio = :idCondominio'];
      const replacements = { idCondominio: idCondominioToken };

      const dataInicioRaw = req.query.data_inicio;
      const dataFimRaw = req.query.data_fim;
      const usarPeriodo = Boolean(dataInicioRaw || dataFimRaw);

      if (usarPeriodo) {
        if (!dataInicioRaw || !dataFimRaw) {
          return res.status(400).json({
            message: 'Informe os parâmetros data_inicio e data_fim para filtrar por período.'
          });
        }

        const dataInicio = this._parseDataAgendamento(dataInicioRaw);
        const dataFim = this._parseDataAgendamento(dataFimRaw);

        if (!dataInicio || !dataFim) {
          return res.status(400).json({
            message: 'Parâmetros data_inicio/data_fim inválidos. Use ISO 8601 ou dd/mm/aaaa.'
          });
        }

        if (dataInicio.getTime() > dataFim.getTime()) {
          return res.status(400).json({
            message: 'Parâmetro data_inicio não pode ser maior que data_fim.'
          });
        }

        replacements.data_inicio = dataInicio.toISOString().slice(0, 10);
        replacements.data_fim = dataFim.toISOString().slice(0, 10);
        whereParts.push('ea.data_agendamento::date BETWEEN :data_inicio AND :data_fim');
      }

      const whereClause = whereParts.join(' AND ');

      const data = await postgres.query(
        `SELECT
            ea.id_usuario,
            ea.id_usuario_cadastro,
            tu.nome AS nome_usuario,
            e.nome AS sala,
            tu.apartamento,
            tu.bloco,
            TRIM(COALESCE(tuc.nome, '') || ' ' || COALESCE(tuc.sobrenome, '')) AS usuario_cadastro_nome_completo,
            CASE
              WHEN ea.id_usuario_cadastro IS NOT NULL
                AND COALESCE(tuc.tipo_perfil_id::text, '0') = '3'
              THEN true
              ELSE false
            END AS reserva_feita_por_sindico,
            CASE
              WHEN ea.id_usuario_cadastro IS NOT NULL
                AND COALESCE(tuc.tipo_perfil_id::text, '0') = '3'
              THEN 'sindico'
              ELSE 'morador'
            END AS origem_reserva,
            tt.descricao_status AS status_reserva,
            ea.data_agendamento::date AS data_reserva
          FROM "condominio-bh".tb_espaco_agenda ea
          INNER JOIN "condominio-bh".tb_espaco e
             ON e.id = ea.id_espaco
          INNER JOIN "condominio-bh"."tb-usuarios" tu
             ON tu.id = ea.id_usuario
          LEFT JOIN "condominio-bh"."tb-usuarios" tuc
             ON tuc.id::text = ea.id_usuario_cadastro::text
           LEFT JOIN "condominio-bh".tb_status_tratamento tt
             ON tt.id = ea.status
          WHERE ${whereClause}
          ORDER BY ea.data_agendamento::date ASC, ea.id ASC`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const podeVisualizarDadosMorador = await this._podeVisualizarDadosMorador(req);
      const dataResposta = podeVisualizarDadosMorador
        ? data.map(({ id_usuario, ...row }) => row)
        : ehMorador
          ? data.map(({ id_usuario, ...row }) => {
              const ehDoProprioMorador = this._toInt(id_usuario, null) === idUsuarioToken;

              if (ehDoProprioMorador) {
                return row;
              }

              return {
                ...row,
                nome_usuario: '****',
                apartamento: '****',
                bloco: '****'
              };
            })
          : data.map(({ id_usuario, ...row }) => ({
              ...row,
              nome_usuario: '****',
              apartamento: '****',
              bloco: '****'
            }));
          //  AND ea.data_agendamento::date >= date_trunc('month', CURRENT_DATE)::date
          //   AND ea.data_agendamento::date < (date_trunc('month', CURRENT_DATE) + interval '1 month')::date
   
      return res.status(200).json({
        total: dataResposta.length,
        data: dataResposta
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar reservas do mês corrente.',
        detail: error.message
      });
    }
  }

  async listarMinhasReservas(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar minhas reservas.'
        });
      }

      const idUsuarioToken = this._toInt(req.idcliente, null);
      if (!idUsuarioToken) {
        return res.status(403).json({
          message: 'Token sem id de usuário para listar minhas reservas.'
        });
      }

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 10), 1), 100);
      const offset = (page - 1) * pageSize;

      const whereParts = ['ea.id_condominio = :idCondominio', 'ea.id_usuario = :id_usuario'];
      const baseReplacements = {
        idCondominio: idCondominioToken,
        id_usuario: idUsuarioToken
      };

      const idEspacoFiltro = this._toInt(req.query.id_espaco, null);
      if (idEspacoFiltro) {
        whereParts.push('ea.id_espaco = :id_espaco');
        baseReplacements.id_espaco = idEspacoFiltro;
      }

      const aba = req.query.aba ? String(req.query.aba).trim().toLowerCase() : null;
      let statusList = [];

      if (req.query.status) {
        statusList = String(req.query.status)
          .split(',')
          .map((item) => this._toInt(item.trim(), null))
          .filter((item) => item !== null && item > 0);
      } else if (aba === 'em_andamento') {
        statusList = [1, 2];
      } else if (aba === 'concluidos') {
        statusList = [3, 4, 5];
      }

      if (statusList.length === 1) {
        whereParts.push('(ea.status) = :status');
        baseReplacements.status = Number(statusList[0]);
      } else if (statusList.length > 1) {
        whereParts.push('(ea.status) IN (:status_list)');
        baseReplacements.status_list = statusList.map((item) => Number(item));
      }

      if (req.query.data_agendamento) {
        const dataFiltro = this._parseDataAgendamento(req.query.data_agendamento);
        if (!dataFiltro) {
          return res.status(400).json({
            message: 'Parâmetro data_agendamento inválido. Use ISO 8601 ou dd/mm/aaaa.'
          });
        }

        const dataFiltroIso = dataFiltro.toISOString().slice(0, 10);
        whereParts.push('ea.data_agendamento::date = :data_agendamento');
        baseReplacements.data_agendamento = dataFiltroIso;
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh".tb_espaco_agenda ea
          WHERE ${whereClause}`,
        {
          replacements: baseReplacements,
          type: QueryTypes.SELECT
        }
      );

      const data = await postgres.query(
        `SELECT
            ea.*,
            ea.id_usuario_cadastro,
            tuc.nome AS usuario_cadastro_nome,
            tuc.sobrenome AS usuario_cadastro_sobrenome,
            TRIM(COALESCE(tuc.nome, '') || ' ' || COALESCE(tuc.sobrenome, '')) AS usuario_cadastro_nome_completo,
            tuc.tipo_perfil_id AS usuario_cadastro_tipo_perfil_id,
            CASE
              WHEN ea.id_usuario_cadastro IS NOT NULL
                AND COALESCE(tuc.tipo_perfil_id::text, '0') = '3'
              THEN true
              ELSE false
            END AS reserva_feita_por_sindico,
            CASE
              WHEN ea.id_usuario_cadastro IS NOT NULL
                AND COALESCE(tuc.tipo_perfil_id::text, '0') = '3'
              THEN 'sindico'
              ELSE 'morador'
            END AS origem_reserva,
            e.nome AS espaco_nome,
            e.localizacao AS espaco_localizacao,
            tt.descricao_status 
          FROM "condominio-bh".tb_espaco_agenda ea
          INNER JOIN "condominio-bh".tb_espaco e
             ON e.id = ea.id_espaco
          LEFT JOIN "condominio-bh"."tb-usuarios" tuc
             ON tuc.id::text = ea.id_usuario_cadastro::text
          inner join  "condominio-bh"."tb_status_tratamento" tt
            on ea.status = tt.id     
          WHERE ${whereClause}
          ORDER BY COALESCE(ea.data_agendamento, ea.created_at) DESC, ea.id DESC
          LIMIT :limit OFFSET :offset`,
        {
          replacements: {
            ...baseReplacements,
            limit: pageSize,
            offset
          },
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar minhas reservas de salas.',
        detail: error.message
      });
    }
  }

  async agendarEspaco(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para agendar sala.'
        });
      }

      const idUsuarioToken = this._toInt(req.idcliente, null);
      if (!idUsuarioToken) {
        return res.status(403).json({
          message: 'Token sem id de usuário para agendar sala.'
        });
      }

      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const ehMorador = idPerfilToken === 2;

      const idUsuarioBody = this._toInt(
        req.body.usuario_id ?? req.body.id_usuario ?? req.body.solicitante_id,
        null
      );

      let idUsuarioReserva = idUsuarioToken;
      let idUsuarioCadastro = null;

      if (ehMorador) {
        idUsuarioReserva = idUsuarioToken;
        idUsuarioCadastro = null;
      } else {
        if (!idUsuarioBody) {
          return res.status(400).json({
            message: 'Campo usuario_id é obrigatório para agendamento feito por síndico/administrador.'
          });
        }

        idUsuarioReserva = idUsuarioBody;
        idUsuarioCadastro = idUsuarioToken;
      }

      const usuarioReservaRows = await postgres.query(
        `SELECT id, nome, email, apartamento, bloco
           FROM "condominio-bh"."tb-usuarios"
          WHERE id = :id_usuario
            AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id_usuario: idUsuarioReserva,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!usuarioReservaRows || usuarioReservaRows.length === 0) {
        return res.status(400).json({
          message: 'usuario_id inválido para este condomínio.'
        });
      }

      const idEspaco = this._toInt(req.params.id ?? req.body.id_espaco, null);
      if (!idEspaco) {
        return res.status(400).json({ message: 'Id do espaço inválido.' });
      }

      const espaco = await postgres.query(
        `SELECT id, nome, periodo_modo, taxa_reserva, custo_limpeza, max_res_unid_ano, max_dias_permite_agendar, sala_bloqueia_outras
           FROM "condominio-bh".tb_espaco
          WHERE id = :idEspaco
            AND id_condominio = :idCondominio
          LIMIT 1`,
        {
          replacements: { idEspaco, idCondominio: idCondominioToken },
          type: QueryTypes.SELECT
        }
      );

      if (!espaco || espaco.length === 0) {
        return res.status(404).json({ message: 'Espaço não encontrado para este condomínio.' });
      }

      const taxaReservaAgenda =
        espaco[0].taxa_reserva === undefined || espaco[0].taxa_reserva === null
          ? null
          : Number(espaco[0].taxa_reserva);

      const custoLimpezaAgenda =
        espaco[0].custo_limpeza === undefined || espaco[0].custo_limpeza === null
          ? null
          : Number(espaco[0].custo_limpeza);

      const periodo_manha = Math.max(this._toInt(req.body.periodo_manha, 0), 0) ? 1 : 0;
      const periodo_tarde = Math.max(this._toInt(req.body.periodo_tarde, 0), 0) ? 1 : 0;
      const periodo_noite = Math.max(this._toInt(req.body.periodo_noite, 0), 0) ? 1 : 0;

      if (periodo_manha + periodo_tarde + periodo_noite === 0) {
        return res.status(400).json({ message: 'Selecione ao menos um período para reservar.' });
      }

      let status = this._toInt(req.body.status_code, null);
      const statusRaw =
        req.body.status === undefined || req.body.status === null
          ? null
          : String(req.body.status).trim();

      if (!status && statusRaw) {
        const statusFromText = await postgres.query(
          `SELECT id
             FROM "condominio-bh".tb_status_tratamento
            WHERE lower(descricao_status) = lower(:descricao_status)
            LIMIT 1`,
          {
            replacements: { descricao_status: statusRaw },
            type: QueryTypes.SELECT
          }
        );

        if (statusFromText && statusFromText.length > 0) {
          status = this._toInt(statusFromText[0].id, null);
        }
      }

      if (!status) {
        status = 1;
      }

      const statusExists = await postgres.query(
        `SELECT id
           FROM "condominio-bh".tb_status_tratamento
          WHERE id = :id_status
          LIMIT 1`,
        {
          replacements: { id_status: status },
          type: QueryTypes.SELECT
        }
      );

      if (!statusExists || statusExists.length === 0) {
        return res.status(400).json({
          message: 'status_code inválido para tb_status_tratamento.'
        });
      }

      const observacoes = req.body.observacoes ? String(req.body.observacoes).trim() : null;
      const modo_sala = req.body.modo_sala ? String(req.body.modo_sala).trim() : null;
      const hasDataAgendamentoInput =
        req.body.data_agendamento !== undefined &&
        req.body.data_agendamento !== null &&
        String(req.body.data_agendamento).trim() !== '';
      const data_agendamento = this._parseDataAgendamento(req.body.data_agendamento);

      if (!hasDataAgendamentoInput) {
        return res.status(400).json({
          message: 'Campo data_agendamento é obrigatório para reservar sala.'
        });
      }

      if (!data_agendamento) {
        return res.status(400).json({
          message: 'Campo data_agendamento inválido. Use ISO 8601 ou dd/mm/aaaa.'
        });
      }

      const dataAgendamentoIso = data_agendamento.toISOString().slice(0, 10);
      const inicioDiaUtc = new Date(`${dataAgendamentoIso}T00:00:00.000Z`);
      const fimDiaUtc = new Date(`${dataAgendamentoIso}T00:00:00.000Z`);
      fimDiaUtc.setUTCDate(fimDiaUtc.getUTCDate() + 1);

      // Regra: max_dias_permite_agendar — data da reserva não pode ultrapassar hoje + N dias
      const maxDiasAgendar = this._toInt(espaco[0].max_dias_permite_agendar, null);
      if (maxDiasAgendar !== null && maxDiasAgendar >= 0) {
        const hoje = new Date();
        hoje.setUTCHours(0, 0, 0, 0);
        const dataLimite = new Date(hoje);
        dataLimite.setUTCDate(dataLimite.getUTCDate() + maxDiasAgendar);
        if (inicioDiaUtc > dataLimite) {
          return res.status(400).json({
            message: `Reserva permitida com no máximo ${maxDiasAgendar} dia(s) de antecedência.`
          });
        }
      }

      // Regra: max_res_unid_ano — limite de reservas ativas por usuário/ano neste espaço
      // Conta status 1 (Em andamento), 2 (Em Reserva) e 3 (Reservado)
      const maxResUnidAno = this._toInt(espaco[0].max_res_unid_ano, null);
      if (maxResUnidAno !== null && maxResUnidAno >= 0) {
        const anoAtual = new Date().getUTCFullYear();
        const [{ total }] = await postgres.query(
          `SELECT COUNT(*) AS total
             FROM "condominio-bh".tb_espaco_agenda
            WHERE id_espaco    = :id_espaco
              AND id_usuario   = :id_usuario
              AND id_condominio = :id_condominio
              AND status IN (1, 2, 3)
              AND EXTRACT(YEAR FROM data_agendamento AT TIME ZONE 'UTC') = :ano`,
          {
            replacements: {
              id_espaco: idEspaco,
              id_usuario: idUsuarioReserva,
              id_condominio: idCondominioToken,
              ano: anoAtual
            },
            type: QueryTypes.SELECT
          }
        );
        if (Number(total) >= maxResUnidAno) {
          return res.status(409).json({
            message: `Limite de ${maxResUnidAno} reserva(s) por ano para este espaço atingido.`
          });
        }
      }

      const espacoBloqueador = this._toInt(espaco[0].sala_bloqueia_outras, 0) === 1;

      if (espacoBloqueador) {
        const [{ total: totalReservasDia }] = await postgres.query(
          `SELECT COUNT(*) AS total
             FROM "condominio-bh".tb_espaco_agenda
            WHERE id_condominio = :id_condominio
              AND data_agendamento >= :data_agendamento_inicio
              AND data_agendamento <  :data_agendamento_fim
              AND status IN (1, 2, 3)`,
          {
            replacements: {
              id_condominio: idCondominioToken,
              data_agendamento_inicio: inicioDiaUtc,
              data_agendamento_fim: fimDiaUtc
            },
            type: QueryTypes.SELECT
          }
        );
        if (Number(totalReservasDia) > 0) {
          return res.status(409).json({
            message: 'Esta sala bloqueia todas as outras. Já existe reserva nesta data.'
          });
        }
      }

      const bloqueadorJaReservado = await postgres.query(
        `SELECT ea.id
           FROM "condominio-bh".tb_espaco_agenda ea
           JOIN "condominio-bh".tb_espaco e ON e.id = ea.id_espaco
          WHERE ea.id_condominio = :id_condominio
            AND ea.data_agendamento >= :data_agendamento_inicio
            AND ea.data_agendamento <  :data_agendamento_fim
            AND ea.status IN (1, 2, 3)
            AND e.sala_bloqueia_outras = 1
          LIMIT 1`,
        {
          replacements: {
            id_condominio: idCondominioToken,
            data_agendamento_inicio: inicioDiaUtc,
            data_agendamento_fim: fimDiaUtc
          },
          type: QueryTypes.SELECT
        }
      );
      if (bloqueadorJaReservado.length > 0) {
        return res.status(409).json({
          message: 'Existe uma sala exclusiva já reservada para esta data. Nenhuma outra sala pode ser reservada.'
        });
      }

      const reservasMesmoDia = await postgres.query(
        `SELECT id, status, periodo_manha, periodo_tarde, periodo_noite, modo_sala
           FROM "condominio-bh".tb_espaco_agenda
          WHERE id_condominio = :id_condominio
            AND id_espaco = :id_espaco
            AND data_agendamento >= :data_agendamento_inicio
            AND data_agendamento < :data_agendamento_fim
            AND status IN (1, 2, 3)`,
        {
          replacements: {
            id_condominio: idCondominioToken,
            id_espaco: idEspaco,
            data_agendamento_inicio: inicioDiaUtc,
            data_agendamento_fim: fimDiaUtc
          },
          type: QueryTypes.SELECT
        }
      );

      const periodoModoEspaco = String(espaco[0].periodo_modo || '').trim().toLowerCase();
      const modoSalaSolicitado = String(
        modo_sala || (periodo_manha && periodo_tarde && periodo_noite ? 'dia_inteiro' : 'blocos')
      )
        .trim()
        .toLowerCase();

      if (periodoModoEspaco === 'blocos') {
        const existeDiaInteiro = reservasMesmoDia.some(
          (item) => String(item.modo_sala || '').trim().toLowerCase() === 'dia_inteiro'
        );

        if (existeDiaInteiro) {
          return res.status(409).json({
            message: 'Existe agendamento em andamento para sala e não é possível.'
          });
        }

        if (modoSalaSolicitado === 'dia_inteiro' && reservasMesmoDia.length > 0) {
          return res.status(409).json({
            message: 'Existe agendamento em andamento para sala e não é possível.'
          });
        }

        const conflitoPorPeriodo = reservasMesmoDia.some((item) => {
          const itemModoSala = String(item.modo_sala || '').trim().toLowerCase();
          if (itemModoSala === 'dia_inteiro') {
            return true;
          }

          const itemManha = this._toInt(item.periodo_manha, 0) ? 1 : 0;
          const itemTarde = this._toInt(item.periodo_tarde, 0) ? 1 : 0;
          const itemNoite = this._toInt(item.periodo_noite, 0) ? 1 : 0;

          return (
            (periodo_manha === 1 && itemManha === 1) ||
            (periodo_tarde === 1 && itemTarde === 1) ||
            (periodo_noite === 1 && itemNoite === 1)
          );
        });

        if (conflitoPorPeriodo) {
          return res.status(409).json({
            message: 'Existe agendamento em andamento para sala e não é possível.'
          });
        }
      } else if (reservasMesmoDia.length > 0) {
        return res.status(409).json({
          message: 'Existe agendamento em andamento para sala e não é possível.'
        });
      }

      let agendaCriada = null;
      const transaction = await postgres.transaction();

      try {
        const insert = await postgres.query(
          `INSERT INTO "condominio-bh".tb_espaco_agenda (
             id_condominio,
             id_espaco,
             id_usuario,
             id_usuario_cadastro,
             taxa_reserva,
             custo_limpeza,
             status,
             observacoes,
             periodo_manha,
             periodo_tarde,
             periodo_noite,
             modo_sala,
             data_agendamento,
             created_at,
             updated_at
           ) VALUES (
             :id_condominio,
             :id_espaco,
             :id_usuario,
             :id_usuario_cadastro,
             :taxa_reserva,
             :custo_limpeza,
             :status,
             :observacoes,
             :periodo_manha,
             :periodo_tarde,
             :periodo_noite,
             :modo_sala,
             :data_agendamento,
             now(),
             now()
           )
           RETURNING *`,
          {
            replacements: {
              id_condominio: idCondominioToken,
              id_espaco: idEspaco,
              id_usuario: idUsuarioReserva,
              id_usuario_cadastro: idUsuarioCadastro,
              taxa_reserva: taxaReservaAgenda,
              custo_limpeza: custoLimpezaAgenda,
              status,
              observacoes,
              periodo_manha,
              periodo_tarde,
              periodo_noite,
              modo_sala,
              data_agendamento
            },
            transaction
          }
        );

        agendaCriada = insert[0][0];

        const logMotivoPendente =
          req.body.motivo_pendencia !== undefined
            ? req.body.motivo_pendencia
            : req.body.tratamento_motivo_pendente;
        const logObservacao =
          req.body.tratamento_observacao !== undefined
            ? req.body.tratamento_observacao
            : req.body.observacoes;

        let logTaxaPaga = 0;
        if (req.body.taxa_paga_flag !== undefined && req.body.taxa_paga_flag !== null) {
          logTaxaPaga = this._toInt(req.body.taxa_paga_flag, 0) ? 1 : 0;
        } else if (req.body.taxa_paga !== undefined && req.body.taxa_paga !== null) {
          const taxaPagaRaw = String(req.body.taxa_paga).trim().toLowerCase();
          logTaxaPaga = ['1', 'true', 'sim', 'yes'].includes(taxaPagaRaw) ? 1 : 0;
        }

        await postgres.query(
          `INSERT INTO "condominio-bh".tb_log_tratamento_reserva (
             id_pedido,
             id_tratamento_status,
             tratamento_motivo_pendente,
             tratamento_taxa_paga,
             tratamento_observacao,
             id_usuario,
             created_at
           ) VALUES (
             :id_pedido,
             :id_tratamento_status,
             :tratamento_motivo_pendente,
             :tratamento_taxa_paga,
             :tratamento_observacao,
             :id_usuario,
             now()
           )`,
          {
            replacements: {
              id_pedido: agendaCriada.id,
              id_tratamento_status: status,
              tratamento_motivo_pendente:
                logMotivoPendente === undefined || logMotivoPendente === null
                  ? null
                  : String(logMotivoPendente).trim() || null,
              tratamento_taxa_paga: logTaxaPaga,
              tratamento_observacao:
                logObservacao === undefined || logObservacao === null
                  ? null
                  : String(logObservacao).trim() || null,
              id_usuario: idUsuarioToken
            },
            transaction
          }
        );

        const notificacaoTipoRows = await postgres.query(
          `SELECT id, titulo, descricao_padrao
             FROM "condominio-bh".tb_notificacao_tipo
            WHERE codigo = :codigo
              AND ativo = true
            LIMIT 1`,
          {
            replacements: {
              codigo: '2'
            },
            type: QueryTypes.SELECT,
            transaction
          }
        );

        if (notificacaoTipoRows && notificacaoTipoRows.length > 0) {
          const notificacaoTipo = notificacaoTipoRows[0];

          const usuariosDestino = await postgres.query(
            `SELECT tu.id
               FROM "condominio-bh"."tb-usuarios" tu
              WHERE tu.id_condominio = :id_condominio
                AND COALESCE(tu.tipo_perfil_id::text, '0') IN ('3', '4')
                AND COALESCE(tu.status, '') IN ('ativo', 'Ativo')`,
            {
              replacements: {
                id_condominio: idCondominioToken
              },
              type: QueryTypes.SELECT,
              transaction
            }
          );

          const mensagemNotificacao = [
            notificacaoTipo.titulo || 'Pedido Reserva',
            espaco[0]?.nome ? `- ${espaco[0].nome}` : null,
            dataAgendamentoIso ? `(${dataAgendamentoIso})` : null
          ]
            .filter((parte) => parte)
            .join(' ');

          for (const usuarioDestino of usuariosDestino) {
            const idUsuarioDestino = this._toInt(usuarioDestino.id, null);
            if (!idUsuarioDestino) {
              continue;
            }

            if (idUsuarioDestino === idUsuarioToken) {
              continue;
            }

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
                  id_notificacao_tipo: this._toInt(notificacaoTipo.id, null),
                  id_usuario: idUsuarioDestino,
                  mensagem: mensagemNotificacao || notificacaoTipo.descricao_padrao || 'Pedido de reserva de espaço',
                  id_usuario_pedido: idUsuarioToken,
                  id_condominio: idCondominioToken,
                  id_codigo: this._toInt(agendaCriada.id, null)
                },
                type: QueryTypes.INSERT,
                transaction
              }
            );
          }
        }

        await transaction.commit();
      } catch (transactionError) {
        await transaction.rollback();
        throw transactionError;
      }

      // Disparo assíncrono de email — não bloqueia a resposta
      waitUntil((async () => {
        try {
          const [condominioRow] = await postgres.query(
            `SELECT nome FROM "condominio-bh"."tb-condominios" WHERE id = :id LIMIT 1`,
            { replacements: { id: idCondominioToken }, type: QueryTypes.SELECT }
          );

          const gestoresRows = await postgres.query(
            `SELECT email FROM "condominio-bh"."tb-usuarios"
              WHERE id_condominio = :id_condominio
                AND COALESCE(tipo_perfil_id::text, '0') IN ('3', '4')
                AND COALESCE(status, '') IN ('ativo', 'Ativo')
                AND email IS NOT NULL AND email <> ''`,
            { replacements: { id_condominio: idCondominioToken }, type: QueryTypes.SELECT }
          );

          const solicitante = usuarioReservaRows[0];
          const emailsGestores = [...new Set(gestoresRows.map((r) => r.email).filter(Boolean))];

          const periodos = [];
          if (periodo_manha) periodos.push('Manhã');
          if (periodo_tarde) periodos.push('Tarde');
          if (periodo_noite) periodos.push('Noite');
          const periodoTexto =
            modoSalaSolicitado === 'dia_inteiro' ? 'Dia Inteiro' : periodos.join(', ') || '-';

          const dataFormatada = dataAgendamentoIso
            ? dataAgendamentoIso.split('-').reverse().join('/')
            : '';

          await despacharEmailReserva({
            _id_agenda: agendaCriada.id,
            template: 'reserva_solicitacao',
            emails: emailsGestores,
            email_copia: solicitante?.email || null,
            solicitante: {
              nome: solicitante?.nome || '',
              email: solicitante?.email || '',
              apartamento: solicitante?.apartamento || '',
              bloco: solicitante?.bloco || ''
            },
            reserva: {
              id: String(agendaCriada.id),
              sala_nome: espaco[0]?.nome || '',
              data: dataFormatada,
              periodo: periodoTexto,
              observacao: observacoes || '',
              condominio_nome: condominioRow?.nome || ''
            }
          });
        } catch (emailErr) {
          console.error('[emailDispatch] Erro ao montar payload:', emailErr?.message);
        }
      })());

      return res.status(201).json({
        message: 'Sala agendada com sucesso.',
        data: agendaCriada
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao agendar sala.',
        detail: error.message
      });
    }
  }

  async atualizarTratamentoAgenda(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para atualizar tratamento da reserva.'
        });
      }

      const idAgenda = this._toInt(req.params.id ?? req.body.id, null);
      if (!idAgenda) {
        return res.status(400).json({ message: 'Id da agenda inválido.' });
      }

      let idStatus = null;
      const statusCode = this._toInt(req.body.status_code, null);
      const statusRaw =
        req.body.status === undefined || req.body.status === null
          ? null
          : String(req.body.status).trim();

      if (statusCode) {
        idStatus = statusCode;
      } else if (statusRaw) {
        const statusFromText = await postgres.query(
          `SELECT id
             FROM "condominio-bh".tb_status_tratamento
            WHERE lower(descricao_status) = lower(:descricao_status)
            LIMIT 1`,
          {
            replacements: { descricao_status: statusRaw },
            type: QueryTypes.SELECT
          }
        );

        if (!statusFromText || statusFromText.length === 0) {
          return res.status(400).json({
            message: 'Status informado não existe em tb_status_tratamento.'
          });
        }

        idStatus = this._toInt(statusFromText[0].id, null);
      }

      if (!idStatus) {
        return res.status(400).json({
          message: 'Informe status_code ou status para atualizar o tratamento.'
        });
      }

      if (![1, 2, 3, 4, 5].includes(idStatus)) {
        return res.status(400).json({
          success: false,
          message: 'Status inválido. Use 1 (em andamento), 2 (pendente), 3 (aprovado), 4 (recusado) ou 5 (cancelado).'
        });
      }

      const statusExists = await postgres.query(
        `SELECT id, descricao_status
           FROM "condominio-bh".tb_status_tratamento
          WHERE id = :id_status
          LIMIT 1`,
        {
          replacements: { id_status: idStatus },
          type: QueryTypes.SELECT
        }
      );

      if (!statusExists || statusExists.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'Status inválido. Use 1 (em andamento), 2 (pendente), 3 (aprovado), 4 (recusado) ou 5 (cancelado).'
        });
      }

      const statusDescricao = String(statusExists[0].descricao_status || '');

      const observacaoInput =
        req.body.observacoes !== undefined ? req.body.observacoes : req.body.tratamento_observacao;
      const motivoInput =
        req.body.motivo_pendencia !== undefined
          ? req.body.motivo_pendencia
          : req.body.tratamento_motivo_pendente;

      const observacao =
        observacaoInput === undefined || observacaoInput === null
          ? null
          : String(observacaoInput).trim() || null;
      const motivoPendente =
        motivoInput === undefined || motivoInput === null ? null : String(motivoInput).trim() || null;

      let taxaPaga = null;
      if (req.body.taxa_paga_flag !== undefined && req.body.taxa_paga_flag !== null) {
        taxaPaga = this._toInt(req.body.taxa_paga_flag, 0) ? 1 : 0;
      } else if (req.body.taxa_paga !== undefined && req.body.taxa_paga !== null) {
        const taxaPagaRaw = String(req.body.taxa_paga).trim().toLowerCase();
        taxaPaga = ['1', 'true', 'sim', 'yes'].includes(taxaPagaRaw) ? 1 : 0;
      }

      const idUsuarioToken = this._toInt(req.idcliente, null);
      // Quem tratou é sempre o usuário autenticado (antes vinha do body).
      const idUsuarioTratamento = idUsuarioToken;

      // Gestor (1/3/4) trata qualquer reserva do condomínio. Demais perfis só
      // podem CANCELAR (status 5) a própria reserva — mesma regra do app.
      if (!permissoes.ehGestor(req)) {
        const STATUS_CANCELADO = 5;
        if (idStatus !== STATUS_CANCELADO) {
          return res.status(403).json({ message: 'Seu perfil só pode cancelar a própria reserva.' });
        }
        const [donoReserva] = await postgres.query(
          `SELECT id_usuario
             FROM "condominio-bh".tb_espaco_agenda
            WHERE id = :id AND id_condominio = :id_condominio
            LIMIT 1`,
          { replacements: { id: idAgenda, id_condominio: idCondominioToken }, type: QueryTypes.SELECT }
        );
        if (!donoReserva) {
          return res.status(404).json({ message: 'Reserva de agenda não encontrada para este condomínio.' });
        }
        if (this._toInt(donoReserva.id_usuario, null) !== idUsuarioToken) {
          return res.status(403).json({ message: 'Você só pode cancelar as suas próprias reservas.' });
        }
      }

      const avisarPortaria =
        req.body.avisar_portaria === true ||
        req.body.avisar_portaria === 'true' ||
        req.body.avisar_portaria === 1;
      const avisarColaborador =
        req.body.avisar_colaborador === true ||
        req.body.avisar_colaborador === 'true' ||
        req.body.avisar_colaborador === 1;

      const transaction = await postgres.transaction();
      let update = null;

      try {
        update = await postgres.query(
          `UPDATE "condominio-bh".tb_espaco_agenda
              SET status = :status,
                  tratamento_motivo_pendente = :tratamento_motivo_pendente,
                  tratamento_taxa_paga = COALESCE(:tratamento_taxa_paga, tratamento_taxa_paga),
                  tratamento_observacao = :tratamento_observacao,
                  id_usuario_tratamento = :id_usuario_tratamento,
                  data_tratamento = now(),
                  updated_at = now()
            WHERE id = :id
              AND id_condominio = :id_condominio
          RETURNING *`,
          {
            replacements: {
              id: idAgenda,
              id_condominio: idCondominioToken,
              status: idStatus,
              tratamento_motivo_pendente: motivoPendente,
              tratamento_taxa_paga: taxaPaga,
              tratamento_observacao: observacao,
              id_usuario_tratamento: idUsuarioTratamento
            },
            transaction
          }
        );

        if (!update[0] || update[0].length === 0) {
          await transaction.rollback();
          return res.status(404).json({
            message: 'Reserva de agenda não encontrada para este condomínio.'
          });
        }

        const updatedRow = update[0][0];

        await postgres.query(
          `INSERT INTO "condominio-bh".tb_log_tratamento_reserva (
             id_pedido,
             id_tratamento_status,
             tratamento_motivo_pendente,
             tratamento_taxa_paga,
             tratamento_observacao,
             id_usuario,
             created_at
           ) VALUES (
             :id_pedido,
             :id_tratamento_status,
             :tratamento_motivo_pendente,
             :tratamento_taxa_paga,
             :tratamento_observacao,
             :id_usuario,
             now()
           )`,
          {
            replacements: {
              id_pedido: idAgenda,
              id_tratamento_status: idStatus,
              tratamento_motivo_pendente: updatedRow.tratamento_motivo_pendente || null,
              tratamento_taxa_paga: this._toInt(updatedRow.tratamento_taxa_paga, 0),
              tratamento_observacao: updatedRow.tratamento_observacao || null,
              id_usuario: idUsuarioTratamento
            },
            transaction
          }
        );

        if (idStatus === 3 && !updatedRow.id_receita_gerada && !updatedRow.id_despesa_gerada) {
          const dadosReserva = await postgres.query(
            `SELECT e.nome AS espaco_nome, tu.nome AS morador_nome, tu.id_unidade_predio AS id_unidade
               FROM "condominio-bh".tb_espaco e, "condominio-bh"."tb-usuarios" tu
              WHERE e.id = :id_espaco AND tu.id = :id_usuario`,
            { replacements: { id_espaco: updatedRow.id_espaco, id_usuario: updatedRow.id_usuario }, transaction, type: QueryTypes.SELECT }
          );
          const espacoNome = dadosReserva[0]?.espaco_nome || '';
          const moradorNome = dadosReserva[0]?.morador_nome || '';
          const idUnidadeMorador = dadosReserva[0]?.id_unidade || null;

          const dataEvento = updatedRow.data_agendamento
            ? new Date(updatedRow.data_agendamento).toISOString().slice(0, 10)
            : new Date().toISOString().slice(0, 10);
          const competenciaEvento = `${dataEvento.slice(0, 7)}-01`;

          let idReceitaGerada = null;
          const valorTaxaReserva = Number(updatedRow.taxa_reserva || 0);
          if (valorTaxaReserva > 0) {
            const grupoReceita = await postgres.query(
              `SELECT nome, origem FROM "condominio-bh".tb_fin_grupo_receita WHERE id = 14 LIMIT 1`,
              { transaction, type: QueryTypes.SELECT }
            );
            const [insertReceita] = await postgres.query(
              `INSERT INTO "condominio-bh".tb_fin_receitas (
                  id_condominio, id_unidade, id_usuario, id_usuario_cadastro, categoria, descricao, valor,
                  competencia, data_vencimento, data_pagamento, situacao,
                  id_grupo_receita, id_categoria, grupo_receita, created_at, updated_at
                ) VALUES (
                  :id_condominio, :id_unidade, :id_usuario, :id_usuario_cadastro, :categoria, :descricao, :valor,
                  :competencia::date, :data_vencimento::date, :data_pagamento::date, 'pago',
                  14, '14', :grupo_receita, now(), now()
                ) RETURNING id`,
              {
                replacements: {
                  id_condominio: idCondominioToken,
                  id_unidade: idUnidadeMorador,
                  id_usuario: updatedRow.id_usuario,
                  id_usuario_cadastro: idUsuarioTratamento,
                  categoria: grupoReceita[0]?.nome || 'Locação de Área Comum',
                  descricao: `Locação de Área Comum - ${espacoNome} - ${moradorNome}`,
                  valor: valorTaxaReserva,
                  competencia: competenciaEvento,
                  data_vencimento: dataEvento,
                  data_pagamento: dataEvento,
                  grupo_receita: grupoReceita[0]?.origem || 'MORADOR',
                },
                transaction,
              }
            );
            idReceitaGerada = insertReceita[0]?.id || null;
          }

          let idDespesaGerada = null;
          const valorCustoLimpeza = Number(updatedRow.custo_limpeza || 0);
          if (valorCustoLimpeza > 0) {
            const [insertDespesa] = await postgres.query(
              `INSERT INTO "condominio-bh".tb_fin_despesas (
                  id_condominio, fornecedor, categoria, descricao, valor,
                  competencia, data_despesa, data_pagamento, situacao, created_at, updated_at
                ) VALUES (
                  :id_condominio, 'Fornecedor Diversos', 'Salão de Festas', :descricao, :valor,
                  :competencia::date, :data_despesa::date, :data_pagamento::date, 'pago', now(), now()
                ) RETURNING id`,
              {
                replacements: {
                  id_condominio: idCondominioToken,
                  descricao: `Custo de Limpeza - ${espacoNome} - ${moradorNome}`,
                  valor: valorCustoLimpeza,
                  competencia: competenciaEvento,
                  data_despesa: dataEvento,
                  data_pagamento: dataEvento,
                },
                transaction,
              }
            );
            idDespesaGerada = insertDespesa[0]?.id || null;
          }

          if (idReceitaGerada || idDespesaGerada) {
            await postgres.query(
              `UPDATE "condominio-bh".tb_espaco_agenda
                  SET id_receita_gerada = COALESCE(:id_receita_gerada, id_receita_gerada),
                      id_despesa_gerada = COALESCE(:id_despesa_gerada, id_despesa_gerada)
                WHERE id = :id`,
              { replacements: { id: idAgenda, id_receita_gerada: idReceitaGerada, id_despesa_gerada: idDespesaGerada }, transaction }
            );
            updatedRow.id_receita_gerada = idReceitaGerada || updatedRow.id_receita_gerada;
            updatedRow.id_despesa_gerada = idDespesaGerada || updatedRow.id_despesa_gerada;
          }
        }

        if (idStatus === 5 && (updatedRow.id_receita_gerada || updatedRow.id_despesa_gerada)) {
          if (updatedRow.id_receita_gerada) {
            await postgres.query(
              `UPDATE "condominio-bh".tb_fin_receitas SET situacao = 'cancelado', updated_at = now()
                WHERE id = :id AND id_condominio = :id_condominio`,
              { replacements: { id: updatedRow.id_receita_gerada, id_condominio: idCondominioToken }, transaction }
            );
          }
          if (updatedRow.id_despesa_gerada) {
            await postgres.query(
              `UPDATE "condominio-bh".tb_fin_despesas SET situacao = 'cancelado', updated_at = now()
                WHERE id = :id AND id_condominio = :id_condominio`,
              { replacements: { id: updatedRow.id_despesa_gerada, id_condominio: idCondominioToken }, transaction }
            );
          }
        }

        const statusNormalizado = this._normalizarPerfil(statusDescricao);
        const statusEhAprovacao = statusNormalizado.includes('aprov');
        const statusEhReprovacao =
          statusNormalizado.includes('reprov') ||
          statusNormalizado.includes('recus') ||
          statusNormalizado.includes('negad');
        const statusEhCancelamento = idStatus === 5 || statusNormalizado.includes('cancel');

        if (statusEhAprovacao || statusEhReprovacao || statusEhCancelamento) {
          const codigoPreferencial = statusEhAprovacao ? '1' : statusEhReprovacao ? '3' : '5';
          const termoBusca = statusEhAprovacao ? '%aprov%' : statusEhReprovacao ? '%reprov%' : '%cancel%';

          const notificacaoTipoRows = await postgres.query(
            `SELECT id, titulo, descricao_padrao
               FROM "condominio-bh".tb_notificacao_tipo
              WHERE ativo = true
                AND (
                  codigo = :codigo_preferencial
                  OR lower(COALESCE(titulo, '')) LIKE :termo_busca
                  OR lower(COALESCE(descricao_padrao, '')) LIKE :termo_busca
                )
              ORDER BY CASE WHEN codigo = :codigo_preferencial THEN 0 ELSE 1 END, id ASC
              LIMIT 1`,
            {
              replacements: {
                codigo_preferencial: codigoPreferencial,
                termo_busca: termoBusca
              },
              type: QueryTypes.SELECT,
              transaction
            }
          );

          const idUsuarioMorador = this._toInt(updatedRow.id_usuario, null);
          const notificacaoTipo = notificacaoTipoRows && notificacaoTipoRows.length > 0 ? notificacaoTipoRows[0] : null;

          if (idUsuarioMorador && notificacaoTipo) {
            const espacoReservaRows = await postgres.query(
              `SELECT nome
                 FROM "condominio-bh".tb_espaco
                WHERE id = :id_espaco
                LIMIT 1`,
              {
                replacements: {
                  id_espaco: this._toInt(updatedRow.id_espaco, null)
                },
                type: QueryTypes.SELECT,
                transaction
              }
            );

            const nomeEspacoReserva =
              espacoReservaRows && espacoReservaRows.length > 0
                ? String(espacoReservaRows[0].nome || '').trim() || null
                : null;
            const idReservaMensagem = this._toInt(updatedRow.id, null) || idAgenda;
            const mensagemBase = statusEhAprovacao
              ? `Reserva número ${idReservaMensagem} aprovada${nomeEspacoReserva ? ` para o espaço ${nomeEspacoReserva}` : ''}`
              : statusEhReprovacao
                ? `Reserva número ${idReservaMensagem} reprovada${nomeEspacoReserva ? ` para o espaço ${nomeEspacoReserva}` : ''}`
                : `Ocorreu cancelamento da reserva do espaço${nomeEspacoReserva ? ` ${nomeEspacoReserva}` : ''} (reserva número ${idReservaMensagem})`;

            const mensagemNotificacao = [
              mensagemBase,
              updatedRow.tratamento_observacao ? `- ${updatedRow.tratamento_observacao}` : null
            ]
              .filter((parte) => parte)
              .join(' ');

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
                  id_notificacao_tipo: this._toInt(notificacaoTipo.id, null),
                  id_usuario: idUsuarioMorador,
                  mensagem: mensagemNotificacao || notificacaoTipo.descricao_padrao,
                  id_usuario_pedido: idUsuarioTratamento,
                  id_condominio: idCondominioToken,
                  id_codigo: idAgenda
                },
                type: QueryTypes.INSERT,
                transaction
              }
            );
          }
        }

        await transaction.commit();
      } catch (transactionError) {
        await transaction.rollback();
        throw transactionError;
      }

      // Email ao morador somente para aprovação (3), reprovação (4) ou cancelamento (5)
      if ([3, 4, 5].includes(idStatus)) {
        waitUntil((async () => {
          try {
            const [moradorReserva] = await postgres.query(
              `SELECT tu.nome, tu.email, tu.apartamento, tu.bloco,
                      te.nome AS espaco_nome,
                      tc.nome AS condominio_nome,
                      ea.data_agendamento, ea.tratamento_observacao
                 FROM "condominio-bh".tb_espaco_agenda ea
                 JOIN "condominio-bh"."tb-usuarios" tu ON tu.id = ea.id_usuario
                 JOIN "condominio-bh".tb_espaco te ON te.id = ea.id_espaco
                 JOIN "condominio-bh"."tb-condominios" tc ON tc.id::text = ea.id_condominio::text
                WHERE ea.id = :id_agenda LIMIT 1`,
              { replacements: { id_agenda: idAgenda }, type: QueryTypes.SELECT }
            );
            if (!moradorReserva?.email) return;

            const statusTexto = idStatus === 3 ? 'Aprovada' : idStatus === 4 ? 'Reprovada' : 'Cancelada';
            const dataFormatada = moradorReserva.data_agendamento
              ? new Date(moradorReserva.data_agendamento).toISOString().slice(0, 10).split('-').reverse().join('/')
              : '';

            await despacharEmailReserva({
              _id_agenda: idAgenda,
              template: 'reserva_status',
              emails: [moradorReserva.email],
              solicitante: {
                nome: moradorReserva.nome || '',
                email: moradorReserva.email || '',
                apartamento: moradorReserva.apartamento || '',
                bloco: moradorReserva.bloco || ''
              },
              reserva: {
                sala_nome: moradorReserva.espaco_nome || '',
                data: dataFormatada,
                status: statusTexto,
                justificativa: moradorReserva.tratamento_observacao || observacao || '',
                condominio_nome: moradorReserva.condominio_nome || ''
              }
            });
          } catch (emailErr) {
            console.error('[emailDispatch] Erro status reserva:', emailErr?.message);
          }
        })());
      }

      // Aviso a Portaria/Colaborador — somente quando o tratamento é aprovação e ao menos uma flag veio true
      if (idStatus === 3 && (avisarPortaria || avisarColaborador)) {
        waitUntil((async () => {
          try {
            const perfisAvisar = [];
            if (avisarPortaria) perfisAvisar.push(5);
            if (avisarColaborador) perfisAvisar.push(54);

            const destinatarios = await postgres.query(
              `SELECT DISTINCT u.email
                 FROM "condominio-bh"."tb-usuarios" u
                WHERE u.id_condominio = :id_condominio
                  AND LOWER(COALESCE(u.status, '')) = 'ativo'
                  AND u.tipo_perfil_id IN (:perfis)
                  AND u.email IS NOT NULL AND u.email <> ''`,
              {
                replacements: { id_condominio: idCondominioToken, perfis: perfisAvisar },
                type: QueryTypes.SELECT
              }
            );

            const emails = destinatarios.map((d) => d.email).filter(Boolean);
            if (emails.length === 0) return;

            const [dadosReserva] = await postgres.query(
              `SELECT tu.nome, tu.email AS email_solicitante, tu.apartamento, tu.bloco,
                      te.nome AS espaco_nome,
                      tc.nome AS condominio_nome,
                      ea.data_agendamento, ea.tratamento_observacao
                 FROM "condominio-bh".tb_espaco_agenda ea
                 JOIN "condominio-bh"."tb-usuarios" tu ON tu.id = ea.id_usuario
                 JOIN "condominio-bh".tb_espaco te ON te.id = ea.id_espaco
                 JOIN "condominio-bh"."tb-condominios" tc ON tc.id::text = ea.id_condominio::text
                WHERE ea.id = :id_agenda LIMIT 1`,
              { replacements: { id_agenda: idAgenda }, type: QueryTypes.SELECT }
            );
            if (!dadosReserva) return;

            const dataFormatada = dadosReserva.data_agendamento
              ? new Date(dadosReserva.data_agendamento).toISOString().slice(0, 10).split('-').reverse().join('/')
              : '';

            await despacharEmailReserva({
              _id_agenda: idAgenda,
              template: 'reserva_status',
              emails,
              solicitante: {
                nome: dadosReserva.nome || '',
                email: dadosReserva.email_solicitante || '',
                apartamento: dadosReserva.apartamento || '',
                bloco: dadosReserva.bloco || ''
              },
              reserva: {
                sala_nome: dadosReserva.espaco_nome || '',
                data: dataFormatada,
                status: 'Aprovada',
                justificativa: dadosReserva.tratamento_observacao || observacao || '',
                condominio_nome: dadosReserva.condominio_nome || ''
              }
            });
          } catch (emailErr) {
            console.error('[emailDispatch] Erro aviso Portaria/Colaborador:', emailErr?.message);
          }
        })());
      }

      const agendaAtualizada = await postgres.query(
        `SELECT
            ea.*,
            tt.descricao_status
          FROM "condominio-bh".tb_espaco_agenda ea
          INNER JOIN "condominio-bh".tb_status_tratamento tt
             ON tt.id = ea.status
          WHERE ea.id = :id
            AND ea.id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id: idAgenda,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      const logsTratamento = await this._buscarLogsTratamentoReserva(idAgenda);

      return res.status(200).json({
        message: 'Tratamento da reserva atualizado com sucesso.',
        data: agendaAtualizada[0] || update[0][0],
        logs: {
          total: logsTratamento.length,
          data: logsTratamento
        }
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao atualizar tratamento da reserva.',
        detail: error.message
      });
    }
  }

  async listarLogsTratamentoAgenda(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar logs de tratamento.'
        });
      }

      const idAgenda = this._toInt(req.params.id, null);
      if (!idAgenda) {
        return res.status(400).json({ message: 'Id da agenda inválido.' });
      }

      const reserva = await postgres.query(
        `SELECT id
           FROM "condominio-bh".tb_espaco_agenda
          WHERE id = :id
            AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id: idAgenda,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!reserva || reserva.length === 0) {
        return res.status(404).json({
          message: 'Reserva de agenda não encontrada para este condomínio.'
        });
      }

      const logs = await this._buscarLogsTratamentoReserva(idAgenda);

      return res.status(200).json({
        total: logs.length,
        data: logs
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar logs de tratamento da reserva.',
        detail: error.message
      });
    }
  }

  async listarNotificacoesUsuario(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar notificações.'
        });
      }

      const idUsuarioToken = this._toInt(req.idcliente, null);
      if (!idUsuarioToken) {
        return res.status(403).json({
          message: 'Token sem id de usuário para listar notificações.'
        });
      }

      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      const idUsuario = this._toInt(req.params.id_usuario, null);
      if (!idUsuario) {
        return res.status(400).json({
          message: 'Parâmetro id_usuario inválido.'
        });
      }

      if (!ehAdmin && idUsuario !== idUsuarioToken) {
        return res.status(403).json({
          message: 'Não autorizado a listar notificações de outro usuário.'
        });
      }

      const data = await postgres.query(
        `SELECT
            nl.id,
            nl.id_notificacao_tipo,
            nt.codigo AS notificacao_codigo,
            nt.icone AS notificacao_icone,
            nt.cor AS notificacao_cor,
            nt.titulo AS notificacao_titulo,
            nt.descricao_padrao AS notificacao_descricao_padrao,
            nl.id_usuario,
            nl.id_usuario_pedido,
            solicitante.nome AS solicitante_nome,
            solicitante.sobrenome AS solicitante_sobrenome,
            nl.id_codigo,
            nl.mensagem,
            nl.lida_em,
            nl.created_at
          FROM "condominio-bh".tb_notificacao_log nl
          LEFT JOIN "condominio-bh".tb_notificacao_tipo nt
            ON nt.id = nl.id_notificacao_tipo
          LEFT JOIN "condominio-bh"."tb-usuarios" solicitante
            ON solicitante.id = nl.id_usuario_pedido
          WHERE nl.id_condominio = :id_condominio
            AND nl.id_usuario = :id_usuario
          ORDER BY
            CASE WHEN nl.lida_em IS NULL THEN 0 ELSE 1 END,
            nl.created_at DESC,
            nl.id DESC`,
        {
          replacements: {
            id_condominio: idCondominioToken,
            id_usuario: idUsuario
          },
          type: QueryTypes.SELECT
        }
      );

      const dataFormatada = data.map((item) => {
        const codigoNotificacao = String(item.notificacao_codigo || '').trim();
        const mensagemNormalizada = this._normalizarPerfil(item.mensagem || '');
        const ehNotificacaoTratamento =
          codigoNotificacao === '1' ||
          codigoNotificacao === '3' ||
          mensagemNormalizada.includes('aprovad') ||
          mensagemNormalizada.includes('reprov');

        if (!ehNotificacaoTratamento) {
          return item;
        }

        return {
          ...item,
          tratamento_nome: item.solicitante_nome || null,
          tratamento_sobrenome: item.solicitante_sobrenome || null,
          solicitante_nome: null,
          solicitante_sobrenome: null
        };
      });

      return res.status(200).json({
        total: dataFormatada.length,
        data: dataFormatada
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar notificações.',
        detail: error.message
      });
    }
  }

  async marcarNotificacaoComoLida(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para atualizar notificação.'
        });
      }

      const idUsuarioToken = this._toInt(req.idcliente, null);
      if (!idUsuarioToken) {
        return res.status(403).json({
          message: 'Token sem id de usuário para atualizar notificação.'
        });
      }

      const idPerfilToken = this._toInt(req.IdPerfil, null);
      const ehAdmin = permissoes.ehSuperAdmin(req);

      const idNotificacao = this._toInt(req.params.id, null);
      if (!idNotificacao) {
        return res.status(400).json({
          message: 'Parâmetro id inválido.'
        });
      }

      const notificacao = await postgres.query(
        `SELECT
            id,
            id_usuario,
            lida_em
          FROM "condominio-bh".tb_notificacao_log
          WHERE id = :id
            AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id: idNotificacao,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!notificacao || notificacao.length === 0) {
        return res.status(404).json({
          message: 'Notificação não encontrada para este condomínio.'
        });
      }

      const idUsuarioNotificacao = this._toInt(notificacao[0].id_usuario, null);
      if (!ehAdmin && idUsuarioNotificacao !== idUsuarioToken) {
        return res.status(403).json({
          message: 'Não autorizado a atualizar esta notificação.'
        });
      }

      const update = await postgres.query(
        `UPDATE "condominio-bh".tb_notificacao_log
            SET lida_em = COALESCE(lida_em, now())
          WHERE id = :id
            AND id_condominio = :id_condominio
          RETURNING
            id,
            id_notificacao_tipo,
            id_usuario,
            id_usuario_pedido,
            id_codigo,
            mensagem,
            lida_em,
            created_at`,
        {
          replacements: {
            id: idNotificacao,
            id_condominio: idCondominioToken
          }
        }
      );

      return res.status(200).json({
        message: 'Notificação atualizada com sucesso.',
        data: update[0][0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao atualizar notificação.',
        detail: error.message
      });
    }
  }

  async listarRegulamentos(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar regulamentos.'
        });
      }

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 100);
      const offset = (page - 1) * pageSize;

      const whereParts = ['r.id_condominio = :id_condominio'];
      const replacements = {
        id_condominio: idCondominioToken
      };

      if (req.query.ativo !== undefined) {
        whereParts.push('r.ativo = :ativo');
        replacements.ativo = Boolean(req.query.ativo);
      }

      if (req.query.q !== undefined && String(req.query.q).trim() !== '') {
        whereParts.push(
          '(r.titulo ILIKE :q OR r.observacao ILIKE :q OR r.documento_salvo ILIKE :q OR r.tipo ILIKE :q OR r.descricao_regulamento ILIKE :q)'
        );
        replacements.q = `%${String(req.query.q).trim()}%`;
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh".tb_regulamento r
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const data = await postgres.query(
        `SELECT
            r.id,
            r.id_condominio,
            r.titulo,
            r.documento_salvo,
            r.tipo AS tipo_regulamento,
            r.descricao_regulamento,
            r.publicado_em,
            r.publicado_por,
            tu.nome AS nome,
            tu.tipo AS tipo,
            r.ativo,
            r.observacao
          FROM "condominio-bh".tb_regulamento r
          LEFT JOIN "condominio-bh"."tb-usuarios" tu
             ON tu.id = r.publicado_por
            AND tu.id_condominio = r.id_condominio
          WHERE ${whereClause}
          ORDER BY r.ativo DESC, r.publicado_em DESC, r.id DESC
          LIMIT :limit OFFSET :offset`,
        {
          replacements: {
            ...replacements,
            limit: pageSize,
            offset
          },
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar regulamentos.',
        detail: error.message
      });
    }
  }

  async buscarRegulamentoAtivo(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para buscar regulamento ativo.'
        });
      }

      const rows = await postgres.query(
        `SELECT
            r.id,
            r.id_condominio,
            r.titulo,
            r.documento_salvo,
            r.tipo AS tipo_regulamento,
            r.descricao_regulamento,
            r.publicado_em,
            r.publicado_por,
            tu.nome AS nome,
            tu.tipo AS tipo,
            r.ativo,
            r.observacao
           FROM "condominio-bh".tb_regulamento r
          LEFT JOIN "condominio-bh"."tb-usuarios" tu
             ON tu.id = r.publicado_por
            AND tu.id_condominio = r.id_condominio
          WHERE r.id_condominio = :id_condominio
            AND r.ativo = true
          ORDER BY r.publicado_em DESC, r.id DESC
          LIMIT 1`,
        {
          replacements: { id_condominio: idCondominioToken },
          type: QueryTypes.SELECT
        }
      );

      if (!rows || rows.length === 0) {
        return res.status(404).json({
          message: 'Regulamento ativo não encontrado para este condomínio.'
        });
      }

      return res.status(200).json({
        data: rows[0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar regulamento ativo.',
        detail: error.message
      });
    }
  }

  async buscarRegulamentoPorId(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para buscar regulamento.'
        });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id do regulamento inválido.' });
      }

      const rows = await postgres.query(
        `SELECT
            r.id,
            r.id_condominio,
            r.titulo,
            r.documento_salvo,
            r.tipo AS tipo_regulamento,
            r.descricao_regulamento,
            r.publicado_em,
            r.publicado_por,
            tu.nome AS nome,
            tu.tipo AS tipo,
            r.ativo,
            r.observacao
           FROM "condominio-bh".tb_regulamento r
          LEFT JOIN "condominio-bh"."tb-usuarios" tu
             ON tu.id = r.publicado_por
            AND tu.id_condominio = r.id_condominio
          WHERE r.id = :id
            AND r.id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!rows || rows.length === 0) {
        return res.status(404).json({
          message: 'Regulamento não encontrado para este condomínio.'
        });
      }

      return res.status(200).json({
        data: rows[0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar regulamento.',
        detail: error.message
      });
    }
  }

  async registrarAceiteRegulamentoAtivo(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para registrar aceite do regulamento.'
        });
      }

      const idUsuarioToken = this._toInt(req.idcliente, null);
      if (!idUsuarioToken) {
        return res.status(403).json({
          message: 'Token sem id de usuario para registrar aceite do regulamento.'
        });
      }

      const idRegulamentoBody = this._toInt(req.body.id_regulamento, null);

      const regulamentoAtivoRows = await postgres.query(
        `SELECT id, id_condominio, titulo, ativo, publicado_em
           FROM "condominio-bh".tb_regulamento
          WHERE id_condominio = :id_condominio
            AND ativo = true
          ORDER BY publicado_em DESC, id DESC
          LIMIT 1`,
        {
          replacements: { id_condominio: idCondominioToken },
          type: QueryTypes.SELECT
        }
      );

      if (!regulamentoAtivoRows || regulamentoAtivoRows.length === 0) {
        return res.status(404).json({
          message: 'Regulamento ativo nao encontrado para este condominio.'
        });
      }

      const regulamentoAtivo = regulamentoAtivoRows[0];

      if (idRegulamentoBody && idRegulamentoBody !== this._toInt(regulamentoAtivo.id, null)) {
        return res.status(409).json({
          message: 'Somente o regulamento ativo pode receber aceite.'
        });
      }

      const usuarioRows = await postgres.query(
        `SELECT id
           FROM "condominio-bh"."tb-usuarios"
          WHERE id = :id_usuario
            AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id_usuario: idUsuarioToken,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!usuarioRows || usuarioRows.length === 0) {
        return res.status(403).json({
          message: 'Usuario nao pertence ao condominio informado no token.'
        });
      }

      const existenteRows = await postgres.query(
        `SELECT id, id_regulamento, id_usuario, aceito_em, ip
           FROM "condominio-bh".tb_regulamento_aceite
          WHERE id_regulamento = :id_regulamento
            AND id_usuario = :id_usuario
          LIMIT 1`,
        {
          replacements: {
            id_regulamento: regulamentoAtivo.id,
            id_usuario: idUsuarioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (existenteRows && existenteRows.length > 0) {
        return res.status(200).json({
          message: 'Aceite ja registrado para o regulamento ativo.',
          data: existenteRows[0]
        });
      }

      const ip = this._resolveRequestIp(req);

      const insert = await postgres.query(
        `INSERT INTO "condominio-bh".tb_regulamento_aceite (
            id_regulamento,
            id_usuario,
            aceito_em,
            ip
        ) VALUES (
            :id_regulamento,
            :id_usuario,
            now(),
            :ip
        )
        RETURNING id, id_regulamento, id_usuario, aceito_em, ip`,
        {
          replacements: {
            id_regulamento: regulamentoAtivo.id,
            id_usuario: idUsuarioToken,
            ip
          }
        }
      );

      return res.status(201).json({
        message: 'Aceite do regulamento registrado com sucesso.',
        data: insert[0][0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao registrar aceite do regulamento.',
        detail: error.message
      });
    }
  }

  async buscarAceiteRegulamentoAtivo(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para buscar aceite do regulamento ativo.'
        });
      }

      const idUsuarioToken = this._toInt(req.idcliente, null);
      if (!idUsuarioToken) {
        return res.status(403).json({
          message: 'Token sem id de usuario para buscar aceite do regulamento ativo.'
        });
      }

      const regulamentoAtivoRows = await postgres.query(
        `SELECT
            r.id,
            r.id_condominio,
            r.titulo,
            r.documento_salvo,
            r.tipo AS tipo_regulamento,
            r.descricao_regulamento,
            r.publicado_em,
            r.publicado_por,
            tu.nome AS nome,
            tu.tipo AS tipo,
            r.ativo,
            r.observacao
           FROM "condominio-bh".tb_regulamento r
          LEFT JOIN "condominio-bh"."tb-usuarios" tu
             ON tu.id = r.publicado_por
            AND tu.id_condominio = r.id_condominio
          WHERE r.id_condominio = :id_condominio
            AND r.ativo = true
          ORDER BY r.publicado_em DESC, r.id DESC
          LIMIT 1`,
        {
          replacements: { id_condominio: idCondominioToken },
          type: QueryTypes.SELECT
        }
      );

      if (!regulamentoAtivoRows || regulamentoAtivoRows.length === 0) {
        return res.status(404).json({
          message: 'Regulamento ativo nao encontrado para este condominio.'
        });
      }

      const regulamentoAtivo = regulamentoAtivoRows[0];

      const aceiteRows = await postgres.query(
        `SELECT id, id_regulamento, id_usuario, aceito_em, ip
           FROM "condominio-bh".tb_regulamento_aceite
          WHERE id_regulamento = :id_regulamento
            AND id_usuario = :id_usuario
          ORDER BY aceito_em DESC, id DESC
          LIMIT 1`,
        {
          replacements: {
            id_regulamento: regulamentoAtivo.id,
            id_usuario: idUsuarioToken
          },
          type: QueryTypes.SELECT
        }
      );

      const moradorDeuAceite = Boolean(aceiteRows && aceiteRows.length > 0);

      return res.status(200).json({
        morador_deu_aceite: moradorDeuAceite,
        data: {
          regulamento: regulamentoAtivo,
          aceitou: moradorDeuAceite,
          morador_deu_aceite: moradorDeuAceite,
          aceite: aceiteRows && aceiteRows.length > 0 ? aceiteRows[0] : null
        }
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar aceite do regulamento ativo.',
        detail: error.message
      });
    }
  }

  async listarAceitesRegulamento(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para listar aceites do regulamento.'
        });
      }

      const page = Math.max(this._toInt(req.query.page, 1), 1);
      const pageSize = Math.min(Math.max(this._toInt(req.query.pageSize, 25), 1), 100);
      const offset = (page - 1) * pageSize;

      const whereParts = ['r.id_condominio = :id_condominio'];
      const replacements = {
        id_condominio: idCondominioToken
      };

      const idRegulamento = this._toInt(req.query.id_regulamento, null);
      if (idRegulamento) {
        whereParts.push('a.id_regulamento = :id_regulamento');
        replacements.id_regulamento = idRegulamento;
      }

      const idUsuario = this._toInt(req.query.id_usuario, null);
      if (idUsuario) {
        whereParts.push('a.id_usuario = :id_usuario');
        replacements.id_usuario = idUsuario;
      }

      if (req.query.ativo !== undefined) {
        whereParts.push('r.ativo = :ativo');
        replacements.ativo = Boolean(req.query.ativo);
      }

      const whereClause = whereParts.join(' AND ');

      const totalRows = await postgres.query(
        `SELECT COUNT(*)::int AS total
           FROM "condominio-bh".tb_regulamento_aceite a
           INNER JOIN "condominio-bh".tb_regulamento r
              ON r.id = a.id_regulamento
          WHERE ${whereClause}`,
        {
          replacements,
          type: QueryTypes.SELECT
        }
      );

      const data = await postgres.query(
        `SELECT
            a.id,
            a.id_regulamento,
            a.id_usuario,
            a.aceito_em,
            a.ip,
            r.titulo AS regulamento_titulo,
            r.ativo AS regulamento_ativo,
            u.nome AS usuario_nome,
            u.tipo AS usuario_tipo
           FROM "condominio-bh".tb_regulamento_aceite a
           INNER JOIN "condominio-bh".tb_regulamento r
              ON r.id = a.id_regulamento
           LEFT JOIN "condominio-bh"."tb-usuarios" u
              ON u.id = a.id_usuario
             AND u.id_condominio = r.id_condominio
          WHERE ${whereClause}
          ORDER BY a.aceito_em DESC, a.id DESC
          LIMIT :limit OFFSET :offset`,
        {
          replacements: {
            ...replacements,
            limit: pageSize,
            offset
          },
          type: QueryTypes.SELECT
        }
      );

      const total = totalRows[0]?.total || 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      return res.status(200).json({
        page,
        pageSize,
        total,
        totalPages,
        data
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao listar aceites do regulamento.',
        detail: error.message
      });
    }
  }

  async buscarAceiteRegulamentoPorId(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para buscar aceite do regulamento.'
        });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id do aceite invalido.' });
      }

      const rows = await postgres.query(
        `SELECT
            a.id,
            a.id_regulamento,
            a.id_usuario,
            a.aceito_em,
            a.ip,
            r.id_condominio,
            r.titulo AS regulamento_titulo,
            r.ativo AS regulamento_ativo,
            u.nome AS usuario_nome,
            u.tipo AS usuario_tipo
           FROM "condominio-bh".tb_regulamento_aceite a
           INNER JOIN "condominio-bh".tb_regulamento r
              ON r.id = a.id_regulamento
           LEFT JOIN "condominio-bh"."tb-usuarios" u
              ON u.id = a.id_usuario
             AND u.id_condominio = r.id_condominio
          WHERE a.id = :id
            AND r.id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!rows || rows.length === 0) {
        return res.status(404).json({
          message: 'Aceite do regulamento nao encontrado para este condominio.'
        });
      }

      return res.status(200).json({
        data: rows[0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao buscar aceite do regulamento.',
        detail: error.message
      });
    }
  }

  async editarAceiteRegulamento(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para editar aceite do regulamento.'
        });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id do aceite invalido.' });
      }

      const atualRows = await postgres.query(
        `SELECT a.id, a.id_regulamento, a.id_usuario, a.aceito_em, a.ip
           FROM "condominio-bh".tb_regulamento_aceite a
           INNER JOIN "condominio-bh".tb_regulamento r
              ON r.id = a.id_regulamento
          WHERE a.id = :id
            AND r.id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: {
            id,
            id_condominio: idCondominioToken
          },
          type: QueryTypes.SELECT
        }
      );

      if (!atualRows || atualRows.length === 0) {
        return res.status(404).json({
          message: 'Aceite do regulamento nao encontrado para este condominio.'
        });
      }

      const atual = atualRows[0];

      let idRegulamento = this._toInt(atual.id_regulamento, null);
      if (req.body.id_regulamento !== undefined) {
        idRegulamento = this._toInt(req.body.id_regulamento, null);
        if (!idRegulamento) {
          return res.status(400).json({ message: 'Campo id_regulamento invalido.' });
        }

        const regulamentoRows = await postgres.query(
          `SELECT id
             FROM "condominio-bh".tb_regulamento
            WHERE id = :id
              AND id_condominio = :id_condominio
            LIMIT 1`,
          {
            replacements: {
              id: idRegulamento,
              id_condominio: idCondominioToken
            },
            type: QueryTypes.SELECT
          }
        );

        if (!regulamentoRows || regulamentoRows.length === 0) {
          return res.status(404).json({
            message: 'Regulamento informado nao encontrado para este condominio.'
          });
        }
      }

      let idUsuario = this._toInt(atual.id_usuario, null);
      if (req.body.id_usuario !== undefined) {
        idUsuario = this._toInt(req.body.id_usuario, null);
        if (!idUsuario) {
          return res.status(400).json({ message: 'Campo id_usuario invalido.' });
        }

        const usuarioRows = await postgres.query(
          `SELECT id
             FROM "condominio-bh"."tb-usuarios"
            WHERE id = :id_usuario
              AND id_condominio = :id_condominio
            LIMIT 1`,
          {
            replacements: {
              id_usuario: idUsuario,
              id_condominio: idCondominioToken
            },
            type: QueryTypes.SELECT
          }
        );

        if (!usuarioRows || usuarioRows.length === 0) {
          return res.status(404).json({
            message: 'Usuario informado nao encontrado para este condominio.'
          });
        }
      }

      const conflitoRows = await postgres.query(
        `SELECT id
           FROM "condominio-bh".tb_regulamento_aceite
          WHERE id <> :id
            AND id_regulamento = :id_regulamento
            AND id_usuario = :id_usuario
          LIMIT 1`,
        {
          replacements: {
            id,
            id_regulamento: idRegulamento,
            id_usuario: idUsuario
          },
          type: QueryTypes.SELECT
        }
      );

      if (conflitoRows && conflitoRows.length > 0) {
        return res.status(409).json({
          message: 'Ja existe aceite para este usuario e regulamento.'
        });
      }

      const aceitoEmInput = req.body.aceito_em;
      const aceitoEm =
        aceitoEmInput !== undefined && aceitoEmInput !== null && String(aceitoEmInput).trim() !== ''
          ? new Date(aceitoEmInput)
          : new Date(atual.aceito_em);

      if (Number.isNaN(aceitoEm.getTime())) {
        return res.status(400).json({ message: 'Campo aceito_em invalido.' });
      }

      const ip =
        req.body.ip !== undefined
          ? req.body.ip === null || String(req.body.ip).trim() === ''
            ? null
            : String(req.body.ip).trim()
          : atual.ip;

      const update = await postgres.query(
        `UPDATE "condominio-bh".tb_regulamento_aceite
            SET id_regulamento = :id_regulamento,
                id_usuario = :id_usuario,
                aceito_em = :aceito_em,
                ip = :ip
          WHERE id = :id
        RETURNING id, id_regulamento, id_usuario, aceito_em, ip`,
        {
          replacements: {
            id,
            id_regulamento: idRegulamento,
            id_usuario: idUsuario,
            aceito_em: aceitoEm,
            ip
          }
        }
      );

      return res.status(200).json({
        message: 'Aceite do regulamento atualizado com sucesso.',
        data: update[0][0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao editar aceite do regulamento.',
        detail: error.message
      });
    }
  }

  async excluirAceiteRegulamento(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para excluir aceite do regulamento.'
        });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id do aceite invalido.' });
      }

      // Só o próprio usuário (revogar o seu aceite) ou a gestão.
      const gestorAceite = permissoes.ehGestor(req);
      const remove = await postgres.query(
        `DELETE FROM "condominio-bh".tb_regulamento_aceite a
          USING "condominio-bh".tb_regulamento r
          WHERE a.id = :id
            AND r.id = a.id_regulamento
            AND r.id_condominio = :id_condominio
            AND (:gestor = true OR a.id_usuario = :id_usuario)
        RETURNING a.id, a.id_regulamento, a.id_usuario, a.aceito_em, a.ip`,
        {
          replacements: {
            id,
            id_condominio: idCondominioToken,
            gestor: gestorAceite,
            id_usuario: this._toInt(req.idcliente, 0) || 0
          }
        }
      );

      if (!remove[0] || remove[0].length === 0) {
        return res.status(404).json({
          message: 'Aceite do regulamento nao encontrado para este condominio.'
        });
      }

      return res.status(200).json({
        message: 'Aceite do regulamento excluido com sucesso.',
        data: remove[0][0]
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao excluir aceite do regulamento.',
        detail: error.message
      });
    }
  }

  async criarRegulamento(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para criar regulamento.'
        });
      }

      const idUsuarioToken = this._toInt(req.idcliente, null);
      const titulo = String(req.body.titulo || '').trim();
      const documentoSalvo =
        req.body.documento_salvo !== undefined
          ? req.body.documento_salvo
            ? String(req.body.documento_salvo).trim()
            : null
          : null;
      const observacao =
        req.body.observacao !== undefined ? (req.body.observacao ? String(req.body.observacao).trim() : null) : null;
      const tipoInput = req.body.tipo !== undefined ? req.body.tipo : req.body.tipo_regulamento;
      const tipo = tipoInput !== undefined ? (tipoInput ? String(tipoInput).trim() : null) : null;
      const descricaoRegulamento =
        req.body.descricao_regulamento !== undefined
          ? req.body.descricao_regulamento
            ? String(req.body.descricao_regulamento).trim()
            : null
          : null;
      const ativo = req.body.ativo === undefined ? true : Boolean(req.body.ativo);

      let inserted;

      await postgres.transaction(async (transaction) => {
        if (ativo) {
          await postgres.query(
            `UPDATE "condominio-bh".tb_regulamento
                SET ativo = false
              WHERE id_condominio = :id_condominio
                AND ativo = true`,
            {
              replacements: {
                id_condominio: idCondominioToken
              },
              transaction
            }
          );
        }

        const insert = await postgres.query(
          `INSERT INTO "condominio-bh".tb_regulamento (
              id_condominio,
              titulo,
              documento_salvo,
              publicado_em,
              publicado_por,
              ativo,
              observacao,
              tipo,
              descricao_regulamento
          ) VALUES (
              :id_condominio,
              :titulo,
              :documento_salvo,
              now(),
              :publicado_por,
              :ativo,
              :observacao,
              :tipo,
              :descricao_regulamento
          )
          RETURNING *`,
          {
            replacements: {
              id_condominio: idCondominioToken,
              titulo,
              documento_salvo: documentoSalvo,
              publicado_por: idUsuarioToken,
              ativo,
              observacao,
              tipo,
              descricao_regulamento: descricaoRegulamento
            },
            transaction
          }
        );

        inserted = insert[0][0];
      });

      return res.status(201).json({
        message: 'Regulamento criado com sucesso.',
        data: inserted
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao criar regulamento.',
        detail: error.message
      });
    }
  }

  async editarRegulamento(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para editar regulamento.'
        });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id do regulamento inválido.' });
      }

      const idUsuarioToken = this._toInt(req.idcliente, null);
      let updated;

      await postgres.transaction(async (transaction) => {
        const atualRows = await postgres.query(
          `SELECT *
             FROM "condominio-bh".tb_regulamento
            WHERE id = :id
              AND id_condominio = :id_condominio
            LIMIT 1`,
          {
            replacements: {
              id,
              id_condominio: idCondominioToken
            },
            type: QueryTypes.SELECT,
            transaction
          }
        );

        if (!atualRows || atualRows.length === 0) {
          throw new Error('NOT_FOUND');
        }

        const atual = atualRows[0];

        const titulo = req.body.titulo !== undefined ? String(req.body.titulo || '').trim() : atual.titulo;
        const documentoSalvo =
          req.body.documento_salvo !== undefined
            ? req.body.documento_salvo
              ? String(req.body.documento_salvo).trim()
              : null
            : atual.documento_salvo;
        const ativo = req.body.ativo !== undefined ? Boolean(req.body.ativo) : Boolean(atual.ativo);
        const observacao =
          req.body.observacao !== undefined
            ? req.body.observacao
              ? String(req.body.observacao).trim()
              : null
            : atual.observacao;
        const tipoInput = req.body.tipo !== undefined ? req.body.tipo : req.body.tipo_regulamento;
        const tipo = tipoInput !== undefined ? (tipoInput ? String(tipoInput).trim() : null) : atual.tipo;
        const descricaoRegulamento =
          req.body.descricao_regulamento !== undefined
            ? req.body.descricao_regulamento
              ? String(req.body.descricao_regulamento).trim()
              : null
            : atual.descricao_regulamento;

        if (ativo) {
          await postgres.query(
            `UPDATE "condominio-bh".tb_regulamento
                SET ativo = false
              WHERE id_condominio = :id_condominio
                AND id <> :id
                AND ativo = true`,
            {
              replacements: {
                id_condominio: idCondominioToken,
                id
              },
              transaction
            }
          );
        }

        const update = await postgres.query(
          `UPDATE "condominio-bh".tb_regulamento
              SET titulo = :titulo,
                documento_salvo = :documento_salvo,
                  publicado_por = :publicado_por,
                  ativo = :ativo,
                  observacao = :observacao,
                  tipo = :tipo,
                  descricao_regulamento = :descricao_regulamento
            WHERE id = :id
              AND id_condominio = :id_condominio
          RETURNING *`,
          {
            replacements: {
              id,
              id_condominio: idCondominioToken,
              titulo,
              documento_salvo: documentoSalvo,
              publicado_por: idUsuarioToken || atual.publicado_por,
              ativo,
              observacao,
              tipo,
              descricao_regulamento: descricaoRegulamento
            },
            transaction
          }
        );

        updated = update[0][0];
      });

      return res.status(200).json({
        message: 'Regulamento atualizado com sucesso.',
        data: updated
      });
    } catch (error) {
      if (error.message === 'NOT_FOUND') {
        return res.status(404).json({
          message: 'Regulamento não encontrado para este condomínio.'
        });
      }

      return res.status(500).json({
        message: 'Falha ao editar regulamento.',
        detail: error.message
      });
    }
  }

  async excluirRegulamento(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para excluir regulamento.'
        });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id do regulamento inválido.' });
      }

      let deleted;

      await postgres.transaction(async (transaction) => {
        const remove = await postgres.query(
          `DELETE FROM "condominio-bh".tb_regulamento
            WHERE id = :id
              AND id_condominio = :id_condominio
          RETURNING *`,
          {
            replacements: {
              id,
              id_condominio: idCondominioToken
            },
            transaction
          }
        );

        if (!remove[0] || remove[0].length === 0) {
          throw new Error('NOT_FOUND');
        }

        deleted = remove[0][0];

        if (deleted.ativo) {
          const regulamentoMaisRecente = await postgres.query(
            `SELECT id
               FROM "condominio-bh".tb_regulamento
              WHERE id_condominio = :id_condominio
              ORDER BY publicado_em DESC, id DESC
              LIMIT 1`,
            {
              replacements: {
                id_condominio: idCondominioToken
              },
              type: QueryTypes.SELECT,
              transaction
            }
          );

          if (regulamentoMaisRecente && regulamentoMaisRecente.length > 0) {
            await postgres.query(
              `UPDATE "condominio-bh".tb_regulamento
                  SET ativo = true
                WHERE id = :id`,
              {
                replacements: {
                  id: regulamentoMaisRecente[0].id
                },
                transaction
              }
            );
          }
        }
      });

      return res.status(200).json({
        message: 'Regulamento excluído com sucesso.',
        data: deleted
      });
    } catch (error) {
      if (error.message === 'NOT_FOUND') {
        return res.status(404).json({
          message: 'Regulamento não encontrado para este condomínio.'
        });
      }

      return res.status(500).json({
        message: 'Falha ao excluir regulamento.',
        detail: error.message
      });
    }
  }

  async excluirEspaco(req, res) {
    let transaction = null;
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para excluir espaço.'
        });
      }

      const id = this._toInt(req.params.id, null);
      if (!id) {
        return res.status(400).json({ message: 'Id inválido.' });
      }

      transaction = await postgres.transaction();
      const deleted = await postgres.query(
        `DELETE FROM "condominio-bh".tb_espaco
          WHERE id = :id
            AND id_condominio = :id_condominio
        RETURNING *`,
        {
          replacements: { id, id_condominio: idCondominioToken },
          transaction
        }
      );

      if (!deleted[0] || deleted[0].length === 0) {
        await transaction.rollback();
        return res.status(404).json({ message: 'Espaço não encontrado.' });
      }

      await this._registrarLogEspaco({
        req,
        idCondominio: idCondominioToken,
        idEspaco: id,
        acao: 'exclusao',
        anterior: deleted[0][0],
        novo: null,
        transaction
      });
      await transaction.commit();

      return res.status(200).json({
        message: 'Espaço excluído com sucesso.',
        data: deleted[0][0]
      });
    } catch (error) {
      if (transaction && !transaction.finished) {
        await transaction.rollback().catch(() => {});
      }
      return res.status(500).json({
        message: 'Falha ao excluir espaço.',
        detail: error.message
      });
    }
  }

  _ehGestorMensagens(req) {
    return [1, 3, 4].includes(this._toInt(req.IdPerfil, null));
  }

  /**
   * Nome de quem enfileirou (nome + sobrenome, perfil) e nome do condomínio —
   * usado na formatação do Telegram e no payload do e-mail da fila.
   */
  async _resolverRemetenteECondominioFila(item) {
    let remetenteNome = 'e-Morador';
    let remetentePerfil = null;
    if (item.id_usuario_criacao) {
      const remetenteRows = await postgres.query(
        `SELECT tu.nome, tu.sobrenome, p.nome AS perfil_nome
           FROM "condominio-bh"."tb-usuarios" tu
           LEFT JOIN "condominio-bh".tb_sgw_perfil p
             ON p.id::text = tu.tipo_perfil_id::text
          WHERE tu.id = :id AND tu.id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: { id: item.id_usuario_criacao, id_condominio: item.id_condominio },
          type: QueryTypes.SELECT
        }
      );
      const remetente = remetenteRows?.[0];
      if (remetente) {
        remetenteNome = [remetente.nome, remetente.sobrenome].filter(Boolean).join(' ').trim() || remetenteNome;
        remetentePerfil = remetente.perfil_nome || null;
      }
    }

    const [condominioRow] = await postgres.query(
      `SELECT nome FROM "condominio-bh"."tb-condominios" WHERE id = :id LIMIT 1`,
      { replacements: { id: item.id_condominio }, type: QueryTypes.SELECT }
    );

    return { remetenteNome, remetentePerfil, condominioNome: condominioRow?.nome || null };
  }

  /**
   * POST /mensagens/fila/lote — "Enviar Mensagem a Todos": resolve os
   * destinatários ativos pelos perfis e enfileira todos os canais de uma vez.
   * Só enfileira quando o canal é viável (tem e-mail/telefone/Telegram
   * vinculado e o morador não desativou o canal); o resto volta no resumo.
   */
  async criarMensagensFilaLote(req, res) {
    let transaction = null;
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({ message: 'Token sem id_condominio para enfileirar mensagens.' });
      }
      if (!this._ehGestorMensagens(req)) {
        return res.status(403).json({
          message: 'Apenas Admin, Síndico ou Sub-Síndico podem enviar mensagens em lote.'
        });
      }

      const perfilIds = [...new Set((req.body.perfil_ids || []).map((p) => this._toInt(p, null)).filter((p) => p > 0))];
      const tipos = [...new Set((req.body.tipos || []).map((t) => String(t).trim().toLowerCase()))];
      const mensagemBruta = String(req.body.mensagem_bruta || '').trim();
      const assunto = tipos.includes('email') ? this._normalizarTextoOuNull(req.body.assunto) : null;
      const modulo = this._normalizarTextoOuNull(req.body.modulo) || 'mensagem_todos';

      const usuarios = await postgres.query(
        `SELECT id, email, telefone, chat_id_telegram, mensagem_whatsapp, mensagem_telegram
           FROM "condominio-bh"."tb-usuarios"
          WHERE id_condominio = :id_condominio
            AND tipo_perfil_id::text IN (:perfis)
            AND lower(trim(COALESCE(status, ''))) = 'ativo'
          ORDER BY id`,
        {
          replacements: { id_condominio: idCondominioToken, perfis: perfilIds.map(String) },
          type: QueryTypes.SELECT
        }
      );

      const ignoradas = {
        email_sem_endereco: 0,
        whatsapp_sem_telefone: 0,
        whatsapp_desativado: 0,
        whatsapp_canal_desativado: 0,
        telegram_nao_vinculado: 0,
        telegram_desativado: 0
      };
      const itens = [];
      const whatsappAtivo = whatsappHabilitado();

      for (const usuario of usuarios) {
        for (const tipo of tipos) {
          if (tipo === 'email') {
            if (!this._normalizarTextoOuNull(usuario.email)) { ignoradas.email_sem_endereco += 1; continue; }
          } else if (tipo === 'whatsapp') {
            if (!whatsappAtivo) { ignoradas.whatsapp_canal_desativado += 1; continue; }
            if (usuario.mensagem_whatsapp === false) { ignoradas.whatsapp_desativado += 1; continue; }
            if (!this._normalizarTextoOuNull(usuario.telefone)) { ignoradas.whatsapp_sem_telefone += 1; continue; }
          } else if (tipo === 'telegram') {
            if (usuario.mensagem_telegram === false) { ignoradas.telegram_desativado += 1; continue; }
            if (!this._normalizarTextoOuNull(usuario.chat_id_telegram)) { ignoradas.telegram_nao_vinculado += 1; continue; }
          }
          itens.push({ id_usuario_destino: this._toInt(usuario.id, null), tipo });
        }
      }

      if (itens.length === 0) {
        await registrarAuditoria({ req, acao: 'mensagens_lote_enfileiradas', entidade: 'mensagem_fila', entidadeId: null, detalhes: { perfil_ids: req.body?.perfil_ids || null, canais: req.body?.canais || req.body?.tipos || null } });
        return res.status(200).json({
          message: 'Nenhum destinatário elegível para os canais selecionados.',
          destinatarios: usuarios.length,
          enfileiradas: 0,
          ignoradas
        });
      }

      // INSERT multi-linha em blocos (PG 9.2 suporta VALUES (...), (...)).
      // `assunto` só entra no SQL quando há e-mail — mesmo motivo de _enfileirarMensagem.
      const TAMANHO_BLOCO = 500;
      transaction = await postgres.transaction();
      for (let inicio = 0; inicio < itens.length; inicio += TAMANHO_BLOCO) {
        const bloco = itens.slice(inicio, inicio + TAMANHO_BLOCO);
        const replacements = {
          id_condominio: idCondominioToken,
          id_usuario_criacao: this._toInt(req.idcliente, null),
          mensagem_bruta: mensagemBruta,
          modulo
        };
        if (assunto) replacements.assunto = assunto;

        const valores = bloco.map((item, idx) => {
          replacements[`destino_${idx}`] = item.id_usuario_destino;
          replacements[`tipo_${idx}`] = item.tipo;
          replacements[`assunto_${idx}`] = item.tipo === 'email' ? assunto : null;
          return `(:id_condominio, :id_usuario_criacao, :destino_${idx}, :tipo_${idx}, :mensagem_bruta, :modulo${
            assunto ? `, :assunto_${idx}` : ''
          }, 1, now(), now())`;
        });

        await postgres.query(
          `INSERT INTO "condominio-bh".tb_mensagens_fila (
              id_condominio, id_usuario_criacao, id_usuario_destino, tipo, mensagem_bruta, modulo${
                assunto ? ', assunto' : ''
              }, status, created_at, updated_at
           ) VALUES ${valores.join(',\n')}`,
          { replacements, transaction }
        );
      }
      await transaction.commit();

      return res.status(201).json({
        message: 'Mensagens enfileiradas.',
        destinatarios: usuarios.length,
        enfileiradas: itens.length,
        ignoradas
      });
    } catch (error) {
      if (transaction && !transaction.finished) {
        await transaction.rollback().catch(() => {});
      }
      console.error('[filaMensagens] Falha ao enfileirar lote:', sanitizarErro(error && error.message));
      return res.status(500).json({ message: 'Falha ao enfileirar mensagens em lote.' });
    }
  }

  async criarMensagemFila(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      if (!idCondominioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio para enfileirar mensagem.'
        });
      }

      const { id_usuario_destino, tipo, mensagem_bruta, modulo, assunto } = req.body;

      const tipoNormalizado = String(tipo || '').trim().toLowerCase();
      if (!['whatsapp', 'telegram', 'email'].includes(tipoNormalizado)) {
        return res.status(422).json({
          message: 'Campo tipo deve ser "whatsapp", "telegram" ou "email".'
        });
      }

      // E-mail aos moradores é restrito à gestão; WhatsApp/Telegram seguem
      // abertos (usados por outros perfis, ex.: Portaria).
      if (tipoNormalizado === 'email' && !this._ehGestorMensagens(req)) {
        return res.status(403).json({
          message: 'Apenas Admin, Síndico ou Sub-Síndico podem enviar e-mail aos moradores.'
        });
      }

      if (!mensagem_bruta || !String(mensagem_bruta).trim()) {
        return res.status(422).json({
          message: 'Campo mensagem_bruta é obrigatório.'
        });
      }

      const idUsuarioDestino = this._toInt(id_usuario_destino, null);
      // WhatsApp/Telegram para OUTRO usuário: só gestão ou Portaria. Os demais
      // perfis só enfileiram para si mesmos.
      const podeEnviarATerceiros =
        this._ehGestorMensagens(req) || permissoes.temPerfil(req, permissoes.PERFIL.PORTARIA);
      if (!podeEnviarATerceiros && idUsuarioDestino !== this._toInt(req.idcliente, null)) {
        return res.status(403).json({
          message: 'Seu perfil só pode enviar mensagens para o próprio usuário.'
        });
      }

      if (tipoNormalizado === 'whatsapp' && !whatsappHabilitado()) {
        return res.status(422).json({ message: 'Canal WhatsApp desativado.' });
      }
      const destinoRows = await postgres.query(
        `SELECT id FROM "condominio-bh"."tb-usuarios"
          WHERE id = :id AND id_condominio = :id_condominio
          LIMIT 1`,
        {
          replacements: { id: idUsuarioDestino, id_condominio: idCondominioToken },
          type: QueryTypes.SELECT
        }
      );
      if (!destinoRows || destinoRows.length === 0) {
        return res.status(422).json({
          message: 'Destinatário não pertence a este condomínio.'
        });
      }

      const registro = await this._enfileirarMensagem({
        id_condominio: idCondominioToken,
        id_usuario_criacao: this._toInt(req.idcliente, null),
        id_usuario_destino: idUsuarioDestino,
        tipo: tipoNormalizado,
        mensagem_bruta: String(mensagem_bruta).trim(),
        modulo: modulo || null,
        assunto: tipoNormalizado === 'email' ? this._normalizarTextoOuNull(assunto) : null
      });

      return res.status(201).json({
        message: 'Mensagem enfileirada com sucesso.',
        data: registro
      });
    } catch (error) {
      console.error('[filaMensagens] Falha ao enfileirar mensagem:', sanitizarErro(error && error.message));
      return res.status(500).json({ message: 'Falha ao enfileirar mensagem.' });
    }
  }

  // Fila de mensagens (cron externo). Status:
  //   1 pendente | 2 aceito pelo fornecedor (NÃO é entrega confirmada)
  //   3 falha confirmada (nada enviado) | 4 em processamento (reservado)
  //   5 resultado indeterminado (pode ter sido enviado) — revisão manual.
  // Reserva atômica item a item (UPDATE ... FOR UPDATE SKIP LOCKED), fora de
  // transação: só quem recebeu o RETURNING envia. 4 e 5 nunca voltam a 1
  // automaticamente; 2 e 3 nunca são reprocessados.
  async processarFilaMensagens(req, res) {
    const LIMITE = 50;
    const tempoMaxMs = Math.max(1000, Number.parseInt(process.env.FILA_TEMPO_MAX_MS, 10) || 25000);
    const inicio = Date.now();
    const contadores = { sucesso: 0, falha: 0, indeterminadas: 0 };

    try {
      for (let i = 0; i < LIMITE; i += 1) {
        // Orçamento de tempo: se a função for interrompida, no máximo o item
        // em andamento fica em status 4.
        if (Date.now() - inicio >= tempoMaxMs) break;

        const reservados = await postgres.query(
          `UPDATE "condominio-bh".tb_mensagens_fila
              SET status = 4,
                  updated_at = now()
            WHERE status = 1
              AND id = (
                SELECT id
                  FROM "condominio-bh".tb_mensagens_fila
                 WHERE status = 1
                 ORDER BY created_at ASC, id ASC
                 LIMIT 1
                 FOR UPDATE SKIP LOCKED
              )
          RETURNING *`,
          { type: QueryTypes.SELECT }
        );
        const item = reservados && reservados[0];
        if (!item) break;

        const desfecho = await this._processarItemFila(item);
        if (desfecho === 'sucesso') contadores.sucesso += 1;
        else if (desfecho === 'falha') contadores.falha += 1;
        else contadores.indeterminadas += 1;
      }

      let presas = 0;
      try {
        const [linha] = await postgres.query(
          `SELECT count(*) AS total
             FROM "condominio-bh".tb_mensagens_fila
            WHERE status = 4
              AND updated_at < now() - interval '15 minutes'`,
          { type: QueryTypes.SELECT }
        );
        presas = Number.parseInt(linha && linha.total, 10) || 0;
      } catch (_) {
        presas = 0;
      }

      return res.status(200).json({
        processadas: contadores.sucesso + contadores.falha + contadores.indeterminadas,
        sucesso: contadores.sucesso,
        falha: contadores.falha,
        indeterminadas: contadores.indeterminadas,
        presas_em_processamento: presas
      });
    } catch (error) {
      console.error('[filaMensagens] Falha ao processar fila:', sanitizarErro(error && error.message));
      return res.status(500).json({ message: 'Falha ao processar fila de mensagens.' });
    }
  }

  // Grava o desfecho de um item reservado (só sai do status 4).
  async _finalizarItemFila(id, status, falha) {
    await postgres.query(
      `UPDATE "condominio-bh".tb_mensagens_fila
          SET status = :status,
              falha = :falha,
              data_cron_execucao = now(),
              updated_at = now()
        WHERE id = :id
          AND status = 4`,
      {
        replacements: { id, status, falha: falha ? String(falha).slice(0, 800) : null },
        type: QueryTypes.UPDATE
      }
    );
  }

  // Processa um item já reservado. Retorna 'sucesso' | 'falha' | 'indeterminado'.
  // Nunca lança: o erro de um item não interrompe o lote.
  async _processarItemFila(item) {
    const ref = `fila_${item.id}`;
    let envio;

    try {
      const preparado = await this._prepararEnvioFila(item);
      if (preparado.falha) {
        // Pré-condição não atendida: nada foi enviado.
        await this._finalizarItemFila(item.id, 3, preparado.falha);
        return 'falha';
      }
      envio = await preparado.enviar(); // os *Fila nunca lançam
    } catch (error) {
      // Erro antes de qualquer envio (ex.: consulta ao banco): falha confirmada.
      try {
        await this._finalizarItemFila(item.id, 3, `ERRO_PREPARACAO: ${sanitizarErro(error && error.message)}`);
        return 'falha';
      } catch (_) {
        console.error(`[filaMensagens] ref=${ref} preso em processamento (status 4) após erro de preparação`);
        return 'indeterminado';
      }
    }

    if (envio.resultado === RESULTADO_ENVIO.ACEITO) {
      try {
        await this._finalizarItemFila(item.id, 2, null);
        return 'sucesso';
      } catch (_) {
        // Aceito pelo fornecedor, mas o status 2 não foi gravado: indeterminado
        // para revisão. Nunca volta a 1 (não reenvia).
        try {
          await this._finalizarItemFila(item.id, 5, 'ACEITO_SEM_CONFIRMACAO_DB');
        } catch (_) {
          console.error(`[filaMensagens] ref=${ref} aceito pelo fornecedor e preso em processamento (status 4)`);
        }
        return 'indeterminado';
      }
    }

    const status = envio.resultado === RESULTADO_ENVIO.INDETERMINADO ? 5 : 3;
    try {
      await this._finalizarItemFila(item.id, status, envio.codigo || `RESULTADO_${String(envio.resultado).toUpperCase()}`);
    } catch (_) {
      console.error(`[filaMensagens] ref=${ref} preso em processamento (status 4) após resultado=${envio.resultado}`);
      return 'indeterminado';
    }
    return status === 5 ? 'indeterminado' : 'falha';
  }

  // Resolve destinatário e conteúdo. Retorna { falha } (nada a enviar) ou
  // { enviar: () => Promise<{ resultado, codigo }> }. Isolamento: destinatário
  // e remetente sempre filtrados por item.id_condominio.
  async _prepararEnvioFila(item) {
    const ref = `fila_${item.id}`;

    if (!['whatsapp', 'email', 'telegram'].includes(item.tipo)) {
      return { falha: 'TIPO_NAO_SUPORTADO' };
    }
    if (item.tipo === 'whatsapp' && !whatsappHabilitado()) {
      return { falha: 'WHATSAPP_DESATIVADO' };
    }

    const destinatarioRows = await postgres.query(
      `SELECT telefone, email, chat_id_telegram, nome, sobrenome, apartamento, bloco, tipo_perfil_id
         FROM "condominio-bh"."tb-usuarios"
        WHERE id = :id
          AND id_condominio = :id_condominio
        LIMIT 1`,
      {
        replacements: { id: item.id_usuario_destino, id_condominio: item.id_condominio },
        type: QueryTypes.SELECT
      }
    );
    const destinatario = destinatarioRows && destinatarioRows[0];
    if (!destinatario) {
      return { falha: 'DESTINATARIO_NAO_ENCONTRADO_NO_CONDOMINIO' };
    }

    // Lembretes dos crons (aprovação/manutenção/reserva): revalida no envio os
    // mesmos critérios da seleção (destinatário, condomínio, e na reserva
    // também a própria reserva e seus detalhes). Falhou → falha definitiva,
    // sem envio. Demais módulos: inalterados.
    let emailCron;
    if (exigeRevalidacaoDestinatarioCron(item.modulo)) {
      const revalidacao = await revalidarDestinatarioCron(item);
      if (revalidacao.falha) return { falha: revalidacao.falha };
      emailCron = revalidacao.email;
    }

    if (item.tipo === 'whatsapp') {
      const telefone = this._normalizarTextoOuNull(destinatario.telefone);
      if (!telefone) return { falha: 'WHATSAPP_SEM_TELEFONE' };
      const mensagem = item.mensagem_tratada_ia || item.mensagem_bruta;
      return { enviar: () => enviarWhatsappFila({ telefone, mensagem, ref }) };
    }

    if (item.tipo === 'email') {
      const email = emailCron || this._normalizarTextoOuNull(destinatario.email);
      if (!email) return { falha: 'EMAIL_SEM_ENDERECO' };
      // Payload estruturado (coluna aditiva, migration 20261130000001): só
      // módulos da allowlist de templatesFila, validados campo a campo; o
      // HTML é do PHP. payload NULL (todas as mensagens antigas) segue o
      // caminho original abaixo, sem nenhuma diferença.
      if (item.payload !== null && item.payload !== undefined) {
        const resolvido = resolverTemplateFila(item.modulo, item.payload);
        if (!resolvido) return { falha: 'PAYLOAD_INVALIDO' };
        return {
          enviar: () => enviarEmailFila({
            _ref: ref,
            template: resolvido.template,
            emails: [email],
            assunto: item.assunto || '',
            dados: resolvido.dados
          }, { httpIndeterminado: resolvido.httpIndeterminado })
        };
      }
      const { remetenteNome, condominioNome } = await this._resolverRemetenteECondominioFila(item);
      // Template `mensagem_morador` já existe no public-email-dispatch.php.
      return {
        enviar: () => enviarEmailFila({
          _ref: ref,
          template: 'mensagem_morador',
          emails: [email],
          mensagem: {
            assunto: item.assunto || '',
            texto: item.mensagem_bruta,
            remetente_nome: remetenteNome,
            condominio_nome: condominioNome || ''
          }
        })
      };
    }

    // telegram
    const chatId = destinatario.chat_id_telegram;
    if (!chatId) return { falha: 'TELEGRAM_NAO_VINCULADO' };

    let mensagemFinal = item.mensagem_tratada_ia || item.mensagem_bruta;
    let parseMode = item.mensagem_tratada_ia ? 'HTML' : null;

    if (!item.mensagem_tratada_ia) {
      try {
        const destinatarioNomeCompleto = [destinatario.nome, destinatario.sobrenome]
          .filter(Boolean)
          .join(' ')
          .trim() || 'morador';

        const remetenteInfo = await this._resolverRemetenteECondominioFila(item);
        const remetenteNomeCompleto = remetenteInfo.remetenteNome;
        const remetentePerfil = remetenteInfo.remetentePerfil;
        const condominioNome = remetenteInfo.condominioNome || 'seu condomínio';

        const { icone, rotulo } = this._iconeModuloTelegram(item.modulo);

        const linhaLocalizacao = destinatario.apartamento
          ? ` — Apto ${this._escapeHtmlTelegram(destinatario.apartamento)}${
              destinatario.bloco ? `, Bloco ${this._escapeHtmlTelegram(destinatario.bloco)}` : ''
            }`
          : '';

        const linhas = [
          `Olá ${this._escapeHtmlTelegram(destinatarioNomeCompleto)} 👋, do ${this._escapeHtmlTelegram(condominioNome)}.`,
          `Eu sou o e-Morador e tenho uma nova notificação para você:`,
          '',
          `${icone} <b>${this._escapeHtmlTelegram(rotulo)}</b>`,
          '',
          `✍️ <b>Enviado por:</b> ${this._escapeHtmlTelegram(remetenteNomeCompleto)}${
            remetentePerfil ? ` (${this._escapeHtmlTelegram(remetentePerfil)})` : ''
          }`,
          `📍 <b>Para:</b> ${this._escapeHtmlTelegram(destinatarioNomeCompleto)}${linhaLocalizacao}`,
          `🏢 <b>Condomínio:</b> ${this._escapeHtmlTelegram(condominioNome)}`,
          '',
          `💬 ${this._escapeHtmlTelegram(item.mensagem_bruta)}`
        ];

        const mensagemEnriquecida = linhas.join('\n');

        await postgres.query(
          `UPDATE "condominio-bh".tb_mensagens_fila
              SET mensagem_tratada_ia = :mensagem_tratada_ia,
                  updated_at = now()
            WHERE id = :id
              AND status = 4`,
          {
            replacements: { id: item.id, mensagem_tratada_ia: mensagemEnriquecida },
            type: QueryTypes.UPDATE
          }
        );

        mensagemFinal = mensagemEnriquecida;
        parseMode = 'HTML';
      } catch (_) {
        console.error(`[filaMensagens] ref=${ref} falha ao formatar mensagem enriquecida; usando texto simples`);
      }
    }

    return {
      enviar: () => enviarTelegramFila({ chat_id: chatId, mensagem: mensagemFinal, parse_mode: parseMode, ref })
    };
  }

  async gerarVinculoTelegram(req, res) {
    try {
      const idCondominioToken = this._toInt(req.id_condominio, null);
      const idUsuarioToken = this._toInt(req.idcliente, null);

      if (!idCondominioToken || !idUsuarioToken) {
        return res.status(403).json({
          message: 'Token sem id_condominio/id_usuário para gerar vínculo do Telegram.'
        });
      }

      const botUsername = process.env.TELEGRAM_BOT_USERNAME || 'emorador_bot';
      const expiraEm = new Date(Date.now() + 15 * 60 * 1000);

      let codigo = null;
      for (let tentativa = 0; tentativa < 5 && !codigo; tentativa += 1) {
        const candidato = String(crypto.randomInt(100000, 1000000));
        const existente = await postgres.query(
          `SELECT id FROM "condominio-bh".tb_telegram_vinculo_codigos
            WHERE codigo = :codigo AND expira_em > now()
            LIMIT 1`,
          { replacements: { codigo: candidato }, type: QueryTypes.SELECT }
        );
        if (!existente || existente.length === 0) {
          codigo = candidato;
        }
      }

      if (!codigo) {
        return res.status(500).json({ message: 'Falha ao gerar código de vínculo único, tente novamente.' });
      }

      await postgres.query(
        `INSERT INTO "condominio-bh".tb_telegram_vinculo_codigos (
            codigo,
            id_usuario,
            id_condominio,
            expira_em,
            created_at
        ) VALUES (
            :codigo,
            :id_usuario,
            :id_condominio,
            :expira_em,
            now()
        )`,
        {
          replacements: {
            codigo,
            id_usuario: idUsuarioToken,
            id_condominio: idCondominioToken,
            expira_em: expiraEm
          }
        }
      );

      return res.status(201).json({
        codigo,
        link: `https://t.me/${botUsername}?start=${codigo}`,
        expira_em: expiraEm
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao gerar vínculo do Telegram.',
        detail: error.message
      });
    }
  }

  async telegramWebhook(req, res) {
    try {
      const mensagem = req.body?.message;
      const texto = String(mensagem?.text || '').trim();
      const chatId = mensagem?.chat?.id ? String(mensagem.chat.id) : null;

      if (!chatId) {
        return res.status(200).json({ ok: true });
      }

      const matchStart = texto.match(/^\/start\s+(\S+)/);
      const matchManual = /^\d{6}$/.test(texto) ? texto : null;
      const codigo = matchStart?.[1] || matchManual;

      if (!codigo) {
        // /start sem código, ou qualquer outra mensagem que não seja um código de 6 dígitos
        if (texto && texto !== '/start') {
          try {
            await despacharTelegram({
              chat_id: chatId,
              mensagem:
                'Não reconheci esse código. Copie o código de 6 dígitos mostrado no app e envie aqui, ou gere um novo em Meu Perfil → Notificações → Telegram.',
              _ref: `webhook_orientacao_${chatId}`
            });
          } catch (avisoError) {
            console.error('[telegramWebhook] Falha ao enviar mensagem de orientação:', avisoError.message);
          }
        }
        return res.status(200).json({ ok: true });
      }

      const vinculoRows = await postgres.query(
        `SELECT id, id_usuario, id_condominio
           FROM "condominio-bh".tb_telegram_vinculo_codigos
          WHERE codigo = :codigo
            AND usado_em IS NULL
            AND expira_em > now()
          LIMIT 1`,
        {
          replacements: { codigo },
          type: QueryTypes.SELECT
        }
      );

      if (!vinculoRows || vinculoRows.length === 0) {
        console.warn(`[telegramWebhook] Código de vínculo inválido/expirado: ${codigo}`);
        try {
          await despacharTelegram({
            chat_id: chatId,
            mensagem:
              'Esse código expirou ou já foi usado. Gere um novo em Meu Perfil → Notificações → Telegram e tente novamente.',
            _ref: `webhook_expirado_${chatId}`
          });
        } catch (avisoError) {
          console.error('[telegramWebhook] Falha ao enviar mensagem de código expirado:', avisoError.message);
        }
        return res.status(200).json({ ok: true });
      }

      const vinculo = vinculoRows[0];

      await postgres.query(
        `UPDATE "condominio-bh".tb_telegram_vinculo_codigos
            SET usado_em = now()
          WHERE id = :id`,
        { replacements: { id: vinculo.id }, type: QueryTypes.UPDATE }
      );

      await postgres.query(
        `UPDATE "condominio-bh"."tb-usuarios"
            SET chat_id_telegram = :chat_id,
                updated_at = now()
          WHERE id = :id
            AND id_condominio = :id_condominio`,
        {
          replacements: {
            chat_id: chatId,
            id: vinculo.id_usuario,
            id_condominio: vinculo.id_condominio
          },
          type: QueryTypes.UPDATE
        }
      );

      try {
        await despacharTelegram({
          chat_id: chatId,
          mensagem: 'Vínculo confirmado! Você receberá notificações do e-Morador por aqui.',
          _ref: `vinculo_${vinculo.id}`
        });
      } catch (avisoError) {
        console.error('[telegramWebhook] Falha ao enviar mensagem de confirmação:', avisoError.message);
      }

      return res.status(200).json({ ok: true });
    } catch (error) {
      console.error('[telegramWebhook] Erro ao processar update:', error.message);
      return res.status(200).json({ ok: true });
    }
  }

  _urlWebhookTelegramOficial() {
    const valor = String(process.env.TELEGRAM_WEBHOOK_URL || '').trim();
    if (!valor) return null;
    try {
      const url = new URL(valor);
      if (url.protocol !== 'https:' || url.username || url.password) return null;
      return url.toString();
    } catch (_) {
      return null;
    }
  }

  async configurarWebhookTelegram(req, res) {
    try {
      // Incidente 22/11/2026: o webhook_url vinha do body, e um Admin podia
      // apontar o bot para um servidor de terceiros (que receberia todos os
      // updates e o TELEGRAM_WEBHOOK_SECRET). Agora a URL é fixa, configurada
      // em TELEGRAM_WEBHOOK_URL (https), e só o super-admin aciona.
      if (!permissoes.ehSuperAdmin(req)) {
        return res.status(403).json({ message: 'Apenas o administrador da plataforma pode configurar o webhook do Telegram.' });
      }

      const botToken = process.env.TELEGRAM_BOT_TOKEN;
      const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
      const webhookUrl = this._urlWebhookTelegramOficial();
      if (req.body?.webhook_url !== undefined && req.body.webhook_url !== webhookUrl) {
        console.warn('[telegramWebhook] webhook_url do body ignorado; usando TELEGRAM_WEBHOOK_URL.');
      }

      if (!botToken) {
        return res.status(500).json({ message: 'TELEGRAM_BOT_TOKEN não configurado.' });
      }
      if (!webhookSecret) {
        return res.status(500).json({ message: 'TELEGRAM_WEBHOOK_SECRET não configurado.' });
      }
      if (!webhookUrl) {
        return res.status(500).json({ message: 'TELEGRAM_WEBHOOK_URL não configurado (precisa ser https).' });
      }

      const resp = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: webhookUrl, secret_token: webhookSecret })
      });

      const data = await resp.json();

      if (!resp.ok || !data?.ok) {
        return res.status(502).json({
          message: 'Falha ao configurar webhook do Telegram.',
          detail: data?.description || `HTTP ${resp.status}`
        });
      }

      await registrarAuditoria({
        req,
        acao: 'telegram_webhook_configurado',
        entidade: 'telegram',
        detalhes: { host: new URL(webhookUrl).host }
      });

      return res.status(200).json({ message: 'Webhook do Telegram configurado com sucesso.', data });
    } catch (error) {
      return res.status(500).json({
        message: 'Falha ao configurar webhook do Telegram.',
        detail: error.message
      });
    }
  }
}

module.exports = CondominioController;