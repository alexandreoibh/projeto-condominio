'use strict';

const { QueryTypes } = require('sequelize');
const permissoes = require('../helpers/permissoes');
const { registrarAuditoria } = require('../helpers/auditoria');
const postgres = require('../database/postgres');
const credentialCipher = require('../integrations/shared/credentialCipher');
const bankingProviderRegistry = require('../integrations/bankingProviderRegistry');
const bankingGuard = require('../integrations/shared/bankingGuard');
const { responderErroBancario, BankingIntegrationInactiveError } = bankingGuard;
const { situacaoBancaria, estadoIntegracao } = require('../integrations/shared/situacaoBancaria');
const { codigoErroBancario, ultimoErroExibivel, logSeguro } = require('../integrations/shared/erroBancario');
const normalizacao = require('../integrations/shared/normalizacaoBancaria');
const { revogarIntegracao, RevogacaoError } = require('../integrations/shared/revogacaoCredenciais');

const CODIGO_REVOGADA = 'BANKING_CREDENTIALS_REVOKED';

const PERFIS_GESTAO = new Set(['Admin', 'Sindico', 'Sub-Sindico']);
const AMBIENTES_VALIDOS = new Set(['sandbox', 'production']);

class IntegracaoBancariaController {
  // Por id numérico do perfil (JWT), não pelo nome — o nome deriva da coluna
  // editável "tb-usuarios".tipo.
  _isGestor(req) {
    return permissoes.ehGestor(req);
  }

  // AAAA-MM-DD de calendário válido.
  _dataValida(texto) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(texto));
    if (!m) return false;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
  }

  _normalizarTextoOuNull(value) {
    if (value === undefined || value === null) return null;
    const text = String(value).trim();
    return text === '' ? null : text;
  }

  /**
   * Formato exposto ao front — nunca inclui colunas cifradas
   * (client_secret_cifrado, certificado_cifrado, chave_privada_cifrada,
   * access_token_cifrado), nem mascaradas.
   */
  _serializar(row) {
    return {
      id: row.id,
      provider: row.provider,
      ambiente: row.ambiente,
      client_id: row.client_id,
      conta_corrente: row.conta_corrente,
      agencia: row.agencia,
      chave_pix: row.chave_pix,
      status_conexao: row.status_conexao,
      // B2.1.2: só mensagem local conhecida (registros antigos → genérica).
      ultimo_erro: ultimoErroExibivel(row.ultimo_erro),
      ultima_verificacao_em: row.ultima_verificacao_em,
      ativo: row.ativo,
      // B2.1.1: operacional | bloqueada (interruptor global) | inativa.
      estado: estadoIntegracao(row),
      // undefined enquanto a migration 20260929000002 não for aplicada — as
      // leituras usam SELECT * justamente para não quebrar a listagem nesse caso.
      multa_percentual: row.multa_percentual != null ? Number(row.multa_percentual) : null,
      juros_mora_percentual_mes: row.juros_mora_percentual_mes != null ? Number(row.juros_mora_percentual_mes) : null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  // ─── Listagem ───────────────────────────────────────────────────────────

  async listarIntegracoes(req, res) {
    try {
      const rows = await postgres.query(
        `SELECT * FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id_condominio = :idCondominio
            AND ativo = true
          ORDER BY provider, ambiente`,
        { replacements: { idCondominio: req.id_condominio }, type: QueryTypes.SELECT }
      );

      // B2.1.1: situação do condomínio (sem_integracao | inativa | bloqueada | operacional), aditiva.
      const situacao = await situacaoBancaria(req.id_condominio);
      // B2.1.3: sinal explícito do interruptor global (só o booleano, nunca a
      // configuração). "sem_integracao"/"inativa" NÃO autorizam conectar: a UI
      // só oferece "Conectar" quando operacoes_bancarias_habilitadas === true.
      const operacoesBancariasHabilitadas = bankingGuard.habilitado() === true;
      return res.status(200).json({
        data: rows.map((row) => this._serializar(row)),
        situacao,
        operacoes_bancarias_habilitadas: operacoesBancariasHabilitadas
      });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao listar integrações bancárias.', codigo: codigoErroBancario(error) });
    }
  }

  // ─── Conectar (upload de credenciais) ──────────────────────────────────

  async conectarInter(req, res) {
    try {
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const clientId = this._normalizarTextoOuNull(req.body.client_id);
      const clientSecret = this._normalizarTextoOuNull(req.body.client_secret);
      const ambiente = this._normalizarTextoOuNull(req.body.ambiente) || 'production';

      if (!clientId || !clientSecret) {
        return res.status(422).json({ message: 'client_id e client_secret são obrigatórios.' });
      }
      if (!AMBIENTES_VALIDOS.has(ambiente)) {
        return res.status(422).json({ message: 'ambiente deve ser "sandbox" ou "production".' });
      }

      const arquivoCertificado = req.files?.certificado?.[0];
      const arquivoChave = req.files?.chave_privada?.[0];
      if (!arquivoCertificado || !arquivoChave) {
        return res.status(422).json({ message: 'É necessário enviar os arquivos "certificado" e "chave_privada".' });
      }

      const certificadoBase64 = arquivoCertificado.buffer.toString('base64');
      const chavePrivadaBase64 = arquivoChave.buffer.toString('base64');

      const provider = bankingProviderRegistry.getProvider('inter');
      const teste = await provider.testarConexao({
        ambiente,
        clientId,
        clientSecret,
        certificadoBase64,
        chavePrivadaBase64,
      });

      if (!teste.ok) {
        return res.status(422).json({ message: 'Não foi possível validar a conexão com o Inter.', detail: teste.erro, codigo: teste.codigo });
      }

      const clientSecretCifrado = credentialCipher.encrypt(clientSecret);
      const certificadoCifrado = credentialCipher.encrypt(certificadoBase64);
      const chavePrivadaCifrada = credentialCipher.encrypt(chavePrivadaBase64);

      const [existente] = await postgres.query(
        `SELECT id FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id_condominio = :idCondominio AND provider = 'inter' AND ambiente = :ambiente`,
        { replacements: { idCondominio: req.id_condominio, ambiente }, type: QueryTypes.SELECT }
      );

      // Obrigatórios e já validados na rota (validacoesMultaJuros).
      const multaPercentual = Number(req.body.multa_percentual);
      const jurosMoraPercentualMes = Number(req.body.juros_mora_percentual_mes);

      let idIntegracao;
      if (existente) {
        idIntegracao = existente.id;
        await postgres.query(
          `UPDATE "condominio-bh".tb_fin_integracao_bancaria
              SET client_id = :clientId,
                  client_secret_cifrado = :clientSecretCifrado,
                  certificado_cifrado = :certificadoCifrado,
                  chave_privada_cifrada = :chavePrivadaCifrada,
                  multa_percentual = :multaPercentual,
                  juros_mora_percentual_mes = :jurosMoraPercentualMes,
                  status_conexao = 'ativo',
                  ultimo_erro = NULL,
                  ultima_verificacao_em = NOW(),
                  access_token_cifrado = NULL,
                  access_token_expira_em = NULL,
                  ativo = true,
                  updated_at = NOW()
            WHERE id = :id`,
          {
            replacements: {
              id: idIntegracao, clientId, clientSecretCifrado, certificadoCifrado, chavePrivadaCifrada,
              multaPercentual, jurosMoraPercentualMes,
            },
            type: QueryTypes.UPDATE,
          }
        );
      } else {
        const [rows] = await postgres.query(
          `INSERT INTO "condominio-bh".tb_fin_integracao_bancaria
             (id_condominio, provider, ambiente, client_id, client_secret_cifrado,
              certificado_cifrado, chave_privada_cifrada, status_conexao,
              ultima_verificacao_em, id_usuario_cadastro,
              multa_percentual, juros_mora_percentual_mes)
           VALUES (:idCondominio, 'inter', :ambiente, :clientId, :clientSecretCifrado,
                   :certificadoCifrado, :chavePrivadaCifrada, 'ativo',
                   NOW(), :idUsuarioCadastro,
                   :multaPercentual, :jurosMoraPercentualMes)
           RETURNING id`,
          {
            replacements: {
              idCondominio: req.id_condominio,
              ambiente,
              clientId,
              clientSecretCifrado,
              certificadoCifrado,
              chavePrivadaCifrada,
              idUsuarioCadastro: req.idcliente,
              multaPercentual,
              jurosMoraPercentualMes,
            },
            type: QueryTypes.INSERT,
          }
        );
        idIntegracao = rows[0].id;
      }

      this._logarTaxaAcimaDoLimite({
        req, idIntegracao, multa: multaPercentual, juros: jurosMoraPercentualMes,
      });

      const [linhaFinal] = await postgres.query(
        `SELECT * FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id = :id`,
        { replacements: { id: idIntegracao }, type: QueryTypes.SELECT }
      );

      await registrarAuditoria({ req, acao: 'integracao_conectada', entidade: 'integracao_bancaria', detalhes: { provider: 'inter' } });
      return res.status(200).json({ data: this._serializar(linhaFinal) });
    } catch (error) {
      if (responderErroBancario(res, error)) return undefined; // B2.1: 503/409 neutros
      logSeguro('integracao-bancaria', error);
      return res.status(500).json({ message: 'Falha ao conectar integração bancária.', codigo: codigoErroBancario(error) });
    }
  }

  // ─── Conectar Itaú (client_id/client_secret + certificado opcional) ────

  async conectarItau(req, res) {
    try {
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const clientId = this._normalizarTextoOuNull(req.body.client_id);
      const clientSecret = this._normalizarTextoOuNull(req.body.client_secret);
      const ambiente = this._normalizarTextoOuNull(req.body.ambiente) || 'production';

      if (!clientId || !clientSecret) {
        return res.status(422).json({ message: 'client_id e client_secret são obrigatórios.' });
      }
      if (!AMBIENTES_VALIDOS.has(ambiente)) {
        return res.status(422).json({ message: 'ambiente deve ser "sandbox" ou "production".' });
      }

      // TODO confirmar contra sandbox real se o Itaú exige certificado mTLS
      // (diferente do Inter, onde é sempre obrigatório) — por ora, opcional.
      const arquivoCertificado = req.files?.certificado?.[0];
      const arquivoChave = req.files?.chave_privada?.[0];
      // B2.2.1: certificado e chave formam PAR (mesma regra do CHECK do banco).
      if (Boolean(arquivoCertificado) !== Boolean(arquivoChave)) {
        return res.status(422).json({ message: 'Envie o certificado e a chave privada juntos, ou nenhum dos dois.' });
      }
      const certificadoBase64 = arquivoCertificado ? arquivoCertificado.buffer.toString('base64') : null;
      const chavePrivadaBase64 = arquivoChave ? arquivoChave.buffer.toString('base64') : null;

      const provider = bankingProviderRegistry.getProvider('itau');
      const teste = await provider.testarConexao({
        ambiente,
        clientId,
        clientSecret,
        certificadoBase64: certificadoBase64 || undefined,
        chavePrivadaBase64: chavePrivadaBase64 || undefined,
      });

      if (!teste.ok) {
        return res.status(422).json({ message: 'Não foi possível validar a conexão com o Itaú.', detail: teste.erro, codigo: teste.codigo });
      }

      const clientSecretCifrado = credentialCipher.encrypt(clientSecret);
      const certificadoCifrado = certificadoBase64 ? credentialCipher.encrypt(certificadoBase64) : null;
      const chavePrivadaCifrada = chavePrivadaBase64 ? credentialCipher.encrypt(chavePrivadaBase64) : null;

      const [existente] = await postgres.query(
        `SELECT id FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id_condominio = :idCondominio AND provider = 'itau' AND ambiente = :ambiente`,
        { replacements: { idCondominio: req.id_condominio, ambiente }, type: QueryTypes.SELECT }
      );

      let idIntegracao;
      if (existente) {
        idIntegracao = existente.id;
        await postgres.query(
          `UPDATE "condominio-bh".tb_fin_integracao_bancaria
              SET client_id = :clientId,
                  client_secret_cifrado = :clientSecretCifrado,
                  certificado_cifrado = :certificadoCifrado,
                  chave_privada_cifrada = :chavePrivadaCifrada,
                  status_conexao = 'ativo',
                  ultimo_erro = NULL,
                  ultima_verificacao_em = NOW(),
                  access_token_cifrado = NULL,
                  access_token_expira_em = NULL,
                  ativo = true,
                  updated_at = NOW()
            WHERE id = :id`,
          {
            replacements: { id: idIntegracao, clientId, clientSecretCifrado, certificadoCifrado, chavePrivadaCifrada },
            type: QueryTypes.UPDATE,
          }
        );
      } else {
        const [rows] = await postgres.query(
          `INSERT INTO "condominio-bh".tb_fin_integracao_bancaria
             (id_condominio, provider, ambiente, client_id, client_secret_cifrado,
              certificado_cifrado, chave_privada_cifrada, status_conexao,
              ultima_verificacao_em, id_usuario_cadastro)
           VALUES (:idCondominio, 'itau', :ambiente, :clientId, :clientSecretCifrado,
                   :certificadoCifrado, :chavePrivadaCifrada, 'ativo',
                   NOW(), :idUsuarioCadastro)
           RETURNING id`,
          {
            replacements: {
              idCondominio: req.id_condominio,
              ambiente,
              clientId,
              clientSecretCifrado,
              certificadoCifrado,
              chavePrivadaCifrada,
              idUsuarioCadastro: req.idcliente,
            },
            type: QueryTypes.INSERT,
          }
        );
        idIntegracao = rows[0].id;
      }

      const [linhaFinal] = await postgres.query(
        `SELECT * FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id = :id`,
        { replacements: { id: idIntegracao }, type: QueryTypes.SELECT }
      );

      await registrarAuditoria({ req, acao: 'integracao_conectada', entidade: 'integracao_bancaria', detalhes: { provider: 'itau' } });
      return res.status(200).json({ data: this._serializar(linhaFinal) });
    } catch (error) {
      if (responderErroBancario(res, error)) return undefined; // B2.1: 503/409 neutros
      logSeguro('integracao-bancaria', error);
      return res.status(500).json({ message: 'Falha ao conectar integração bancária.', codigo: codigoErroBancario(error) });
    }
  }

  // ─── Conectar Bradesco (client_id/client_secret + certificado obrigatório) ──

  async conectarBradesco(req, res) {
    try {
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const clientId = this._normalizarTextoOuNull(req.body.client_id);
      const clientSecret = this._normalizarTextoOuNull(req.body.client_secret);
      const ambiente = this._normalizarTextoOuNull(req.body.ambiente) || 'production';

      if (!clientId || !clientSecret) {
        return res.status(422).json({ message: 'client_id e client_secret são obrigatórios.' });
      }
      if (!AMBIENTES_VALIDOS.has(ambiente)) {
        return res.status(422).json({ message: 'ambiente deve ser "sandbox" ou "production".' });
      }

      // mTLS é sempre obrigatório no Bradesco (confirmado no guia do
      // portal: nenhuma credencial é gerada sem certificado) — mesmo
      // padrão do Inter, diferente do Itaú.
      const arquivoCertificado = req.files?.certificado?.[0];
      const arquivoChave = req.files?.chave_privada?.[0];
      if (!arquivoCertificado || !arquivoChave) {
        return res.status(422).json({ message: 'É necessário enviar os arquivos "certificado" e "chave_privada".' });
      }

      const certificadoBase64 = arquivoCertificado.buffer.toString('base64');
      const chavePrivadaBase64 = arquivoChave.buffer.toString('base64');

      const provider = bankingProviderRegistry.getProvider('bradesco');
      const teste = await provider.testarConexao({
        ambiente,
        clientId,
        clientSecret,
        certificadoBase64,
        chavePrivadaBase64,
      });

      if (!teste.ok) {
        return res.status(422).json({ message: 'Não foi possível validar a conexão com o Bradesco.', detail: teste.erro, codigo: teste.codigo });
      }

      const clientSecretCifrado = credentialCipher.encrypt(clientSecret);
      const certificadoCifrado = credentialCipher.encrypt(certificadoBase64);
      const chavePrivadaCifrada = credentialCipher.encrypt(chavePrivadaBase64);

      const [existente] = await postgres.query(
        `SELECT id FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id_condominio = :idCondominio AND provider = 'bradesco' AND ambiente = :ambiente`,
        { replacements: { idCondominio: req.id_condominio, ambiente }, type: QueryTypes.SELECT }
      );

      let idIntegracao;
      if (existente) {
        idIntegracao = existente.id;
        await postgres.query(
          `UPDATE "condominio-bh".tb_fin_integracao_bancaria
              SET client_id = :clientId,
                  client_secret_cifrado = :clientSecretCifrado,
                  certificado_cifrado = :certificadoCifrado,
                  chave_privada_cifrada = :chavePrivadaCifrada,
                  status_conexao = 'ativo',
                  ultimo_erro = NULL,
                  ultima_verificacao_em = NOW(),
                  access_token_cifrado = NULL,
                  access_token_expira_em = NULL,
                  ativo = true,
                  updated_at = NOW()
            WHERE id = :id`,
          {
            replacements: { id: idIntegracao, clientId, clientSecretCifrado, certificadoCifrado, chavePrivadaCifrada },
            type: QueryTypes.UPDATE,
          }
        );
      } else {
        const [rows] = await postgres.query(
          `INSERT INTO "condominio-bh".tb_fin_integracao_bancaria
             (id_condominio, provider, ambiente, client_id, client_secret_cifrado,
              certificado_cifrado, chave_privada_cifrada, status_conexao,
              ultima_verificacao_em, id_usuario_cadastro)
           VALUES (:idCondominio, 'bradesco', :ambiente, :clientId, :clientSecretCifrado,
                   :certificadoCifrado, :chavePrivadaCifrada, 'ativo',
                   NOW(), :idUsuarioCadastro)
           RETURNING id`,
          {
            replacements: {
              idCondominio: req.id_condominio,
              ambiente,
              clientId,
              clientSecretCifrado,
              certificadoCifrado,
              chavePrivadaCifrada,
              idUsuarioCadastro: req.idcliente,
            },
            type: QueryTypes.INSERT,
          }
        );
        idIntegracao = rows[0].id;
      }

      const [linhaFinal] = await postgres.query(
        `SELECT * FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id = :id`,
        { replacements: { id: idIntegracao }, type: QueryTypes.SELECT }
      );

      await registrarAuditoria({ req, acao: 'integracao_conectada', entidade: 'integracao_bancaria', detalhes: { provider: 'bradesco' } });
      return res.status(200).json({ data: this._serializar(linhaFinal) });
    } catch (error) {
      if (responderErroBancario(res, error)) return undefined; // B2.1: 503/409 neutros
      logSeguro('integracao-bancaria', error);
      return res.status(500).json({ message: 'Falha ao conectar integração bancária.', codigo: codigoErroBancario(error) });
    }
  }

  // ─── Testar conexão sob demanda ────────────────────────────────────────

  async testarIntegracao(req, res) {
    try {
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const id = this._normalizarTextoOuNull(req.params.id);
      const [credencial] = await postgres.query(
        `SELECT * FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id = :id AND id_condominio = :idCondominio`,
        { replacements: { id, idCondominio: req.id_condominio }, type: QueryTypes.SELECT }
      );

      if (!credencial) return res.status(404).json({ message: 'Integração não encontrada.' });
      // B2.1.1: cadastrada mas inativa → 409 (antes: 404), sem decifrar nada.
      if (credencial.ativo !== true) return responderErroBancario(res, new BankingIntegrationInactiveError()) && undefined;
      // B2.2: revogada/incompleta nunca é testada (409, sem decifrar).
      bankingGuard.exigirCredenciaisCompletas(credencial);

      const provider = bankingProviderRegistry.getProvider(credencial.provider);
      const teste = await provider.testarConexao({
        ambiente: credencial.ambiente,
        clientId: credencial.client_id,
        clientSecret: credentialCipher.decrypt(credencial.client_secret_cifrado),
        certificadoBase64: credentialCipher.decrypt(credencial.certificado_cifrado),
        chavePrivadaBase64: credentialCipher.decrypt(credencial.chave_privada_cifrada),
      });

      await postgres.query(
        `UPDATE "condominio-bh".tb_fin_integracao_bancaria
            SET status_conexao = :status, ultimo_erro = :ultimoErro,
                ultima_verificacao_em = NOW(), updated_at = NOW()
          WHERE id = :id AND ativo = true`, // B2.2: não sobrescreve 'revogada' se revogada durante o teste
        {
          replacements: {
            id: credencial.id,
            status: teste.ok ? 'ativo' : 'erro',
            ultimoErro: teste.ok ? null : teste.erro,
          },
          type: QueryTypes.UPDATE,
        }
      );

      return res.status(200).json(teste.ok ? { ok: true } : { ok: false, erro: teste.erro, codigo: teste.codigo });
    } catch (error) {
      if (responderErroBancario(res, error)) return undefined; // B2.1: 503/409 neutros
      logSeguro('integracao-bancaria', error);
      return res.status(500).json({ message: 'Falha ao testar integração bancária.', codigo: codigoErroBancario(error) });
    }
  }

  // ─── Consultar saldo ────────────────────────────────────────────────────

  async consultarSaldo(req, res) {
    try {
      const id = this._normalizarTextoOuNull(req.params.id);
      const [credencial] = await postgres.query(
        `SELECT * FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id = :id AND id_condominio = :idCondominio`,
        { replacements: { id, idCondominio: req.id_condominio }, type: QueryTypes.SELECT }
      );

      if (!credencial) return res.status(404).json({ message: 'Integração não encontrada.' });
      // B2.1.1: cadastrada mas inativa → 409 (antes: 404), sem decifrar nada.
      if (credencial.ativo !== true) return responderErroBancario(res, new BankingIntegrationInactiveError()) && undefined;

      // B2.1.2: formato não homologado → indisponível ANTES de chamar o banco.
      normalizacao.exigirFormatoAceito(credencial.provider, 'saldo');
      const provider = bankingProviderRegistry.getProvider(credencial.provider);
      const { bruto } = await provider.consultarSaldo(credencial);
      const { saldo } = normalizacao.normalizarSaldo(credencial.provider, bruto);

      await registrarAuditoria({ req, acao: 'integracao_saldo_consultado', entidade: 'integracao_bancaria', entidadeId: credencial.id });

      // Objeto novo: nunca a resposta do banco.
      return res.status(200).json({ saldo, atualizado_em: new Date().toISOString() });
    } catch (error) {
      if (responderErroBancario(res, error)) return undefined; // B2.1: 503/409 neutros
      logSeguro('integracao-bancaria', error);
      if (error instanceof normalizacao.BankingDataUnavailableError) return res.status(502).json({ message: error.message, codigo: error.codigo });
      return res.status(502).json({ message: 'Falha ao consultar saldo bancário.', codigo: codigoErroBancario(error) });
    }
  }

  // ─── Consultar extrato ──────────────────────────────────────────────────

  async consultarExtrato(req, res) {
    try {
      const id = this._normalizarTextoOuNull(req.params.id);
      const dataInicio = this._normalizarTextoOuNull(req.query.dataInicio);
      const dataFim = this._normalizarTextoOuNull(req.query.dataFim);

      if (!dataInicio || !dataFim) {
        return res.status(422).json({ message: 'dataInicio e dataFim são obrigatórios.', codigo: 'EXTRATO_PERIODO_OBRIGATORIO' });
      }
      if (!this._dataValida(dataInicio) || !this._dataValida(dataFim) || dataInicio > dataFim) {
        return res.status(422).json({ message: 'Período do extrato inválido (use AAAA-MM-DD, com início até o fim).', codigo: 'EXTRATO_PERIODO_INVALIDO' });
      }

      const [credencial] = await postgres.query(
        `SELECT * FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id = :id AND id_condominio = :idCondominio`,
        { replacements: { id, idCondominio: req.id_condominio }, type: QueryTypes.SELECT }
      );

      if (!credencial) return res.status(404).json({ message: 'Integração não encontrada.' });
      // B2.1.1: cadastrada mas inativa → 409 (antes: 404), sem decifrar nada.
      if (credencial.ativo !== true) return responderErroBancario(res, new BankingIntegrationInactiveError()) && undefined;

      // B2.1.2: formato não homologado → indisponível ANTES de chamar o banco.
      normalizacao.exigirFormatoAceito(credencial.provider, 'extrato');
      const provider = bankingProviderRegistry.getProvider(credencial.provider);
      const { bruto, segredos } = await provider.consultarExtrato(credencial, dataInicio, dataFim);
      const transacoes = normalizacao.normalizarExtrato(credencial.provider, bruto, {
        segredos: normalizacao.segredosDaCredencial(credencial, segredos),
      });

      await registrarAuditoria({
        req,
        acao: 'integracao_extrato_consultado',
        entidade: 'integracao_bancaria',
        entidadeId: credencial.id,
        detalhes: { data_inicio: dataInicio, data_fim: dataFim }
      });

      return res.status(200).json({ data: transacoes });
    } catch (error) {
      if (responderErroBancario(res, error)) return undefined; // B2.1: 503/409 neutros
      logSeguro('integracao-bancaria', error);
      if (error instanceof normalizacao.BankingDataUnavailableError) return res.status(502).json({ message: error.message, codigo: error.codigo });
      return res.status(502).json({ message: 'Falha ao consultar extrato bancário.', codigo: codigoErroBancario(error) });
    }
  }

  // ─── Regras de cobrança por atraso (multa / juros de mora) ─────────────

  /**
   * Não bloqueia valores acima do limite legal de condomínio (multa 2%,
   * juros 1% a.m. — CC art. 1.336 §1º): o front exige confirmação de
   * aprovação em convenção/assembleia. Só deixa rastro nos logs.
   */
  _logarTaxaAcimaDoLimite({ req, idIntegracao, multa, juros }) {
    if (!(multa > 2 || juros > 1)) return;
    registrarAuditoria({ req, acao: 'integracao_taxa_acima_limite', entidade: 'integracao_bancaria', entidadeId: idIntegracao, detalhes: { multa_percentual: multa, juros_mora_percentual_mes: juros } });
    console.warn('[auditoria-integracao-bancaria] taxa acima do limite legal', JSON.stringify({
      id_condominio: req.id_condominio,
      id_integracao: idIntegracao,
      id_usuario: req.idcliente,
      email: req.emailUsuario,
      multa_percentual: multa,
      juros_mora_percentual_mes: juros,
      em: new Date().toISOString(),
    }));
  }

  /**
   * PUT /:id — atualiza só multa/juros (ambos obrigatórios, validados na
   * rota), sem exigir reenvio de credenciais. 0 = boleto sai sem aquele item.
   * Vale para boletos emitidos a partir daqui — os já emitidos não mudam.
   */
  async atualizarRegrasCobranca(req, res) {
    try {
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const id = this._normalizarTextoOuNull(req.params.id);
      const [atual] = await postgres.query(
        `SELECT * FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id = :id AND id_condominio = :idCondominio AND ativo = true`,
        { replacements: { id, idCondominio: req.id_condominio }, type: QueryTypes.SELECT }
      );

      if (!atual) return res.status(404).json({ message: 'Integração não encontrada.' });

      const multa = Number(req.body.multa_percentual);
      const juros = Number(req.body.juros_mora_percentual_mes);

      await postgres.query(
        `UPDATE "condominio-bh".tb_fin_integracao_bancaria
            SET multa_percentual = :multa,
                juros_mora_percentual_mes = :juros,
                updated_at = NOW()
          WHERE id = :id`,
        {
          replacements: {
            id: atual.id,
            multa,
            juros,
          },
          type: QueryTypes.UPDATE,
        }
      );

      this._logarTaxaAcimaDoLimite({ req, idIntegracao: atual.id, multa, juros });

      const [linhaFinal] = await postgres.query(
        `SELECT * FROM "condominio-bh".tb_fin_integracao_bancaria
          WHERE id = :id`,
        { replacements: { id: atual.id }, type: QueryTypes.SELECT }
      );

      return res.status(200).json({ data: this._serializar(linhaFinal) });
    } catch (error) {
      return res.status(500).json({ message: 'Falha ao atualizar regras de cobrança.', codigo: codigoErroBancario(error) });
    }
  }

  // ─── Desativar ──────────────────────────────────────────────────────────

  async desativarIntegracao(req, res) {
    try {
      if (!this._isGestor(req)) return res.status(403).json({ message: 'Acesso negado.' });

      const idTexto = this._normalizarTextoOuNull(req.params.id);
      if (!idTexto || !/^\d{1,10}$/.test(idTexto)) return res.status(404).json({ message: 'Integração não encontrada.' });
      const id = Number(idTexto);

      // B2.2: desativação + eliminação das credenciais numa única transação
      // (local: não depende do interruptor; nada é decifrado).
      const resultado = await revogarIntegracao({ id, idCondominio: req.id_condominio, idUsuario: req.idcliente });
      if (!resultado.encontrada) return res.status(404).json({ message: 'Integração não encontrada.' });

      // Depois do commit (registrarAuditoria não participa de transação). Sem valores sensíveis.
      await registrarAuditoria({
        req,
        acao: 'integracao_desativada',
        entidade: 'integracao_bancaria',
        entidadeId: id,
        detalhes: { provider: resultado.provider, credenciais_eliminadas: true, efeito: resultado.efeito }
      });

      return res.status(200).json({ message: 'Integração desativada.', codigo: CODIGO_REVOGADA, credenciais_eliminadas: true });
    } catch (error) {
      if (error instanceof RevogacaoError) {
        logSeguro('integracao-bancaria-revogacao', error, { sqlstate: error.sqlstate });
        return res.status(error.status).json({ message: error.message, codigo: error.codigo });
      }
      logSeguro('integracao-bancaria-revogacao', error);
      return res.status(500).json({ message: 'Falha ao desativar integração bancária.', codigo: codigoErroBancario(error) });
    }
  }
}

module.exports = IntegracaoBancariaController;
