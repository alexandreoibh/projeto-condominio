'use strict';

const express = require('express');
const multer = require('multer');
const { validarUploads } = require('../helpers/uploadPolicy');
const router = express.Router();
const { body } = require('express-validator');

const IntegracaoBancariaController = require('../controllers/integracaoBancariaController');
const auth = require('../helpers/auth');
const { exigirGestor, exigirPerfis, PERFIL } = require('../helpers/permissoes');
const { exigirSenhaAtual } = require('../helpers/reautenticacao');
const { bloquearSeDesabilitado } = require('../integrations/shared/bankingGuard');

// Incidente 22/11/2026: conectar, alterar ou desativar a integração bancária
// decide para onde vão os pagamentos. Exige Admin (local) ou Síndico e a
// senha do próprio usuário (senha_atual) — um JWT roubado não basta.
const exigirGestaoBancaria = [exigirPerfis(PERFIL.ADMIN, PERFIL.SINDICO)];
const validate = require('../helpers/validate');

const controller = new IntegracaoBancariaController();

// Multa/juros por atraso: obrigatórios, 0–100, até 2 casas ("2.00", "2" ou 2).
// Acima do limite legal (2% / 1% a.m.) é aceito — o front exige confirmação
// e o controller registra log de auditoria.
function validarTaxaObrigatoria(campo, mensagemObrigatoria) {
  return body(campo)
    .exists({ checkNull: true, checkFalsy: false })
    .withMessage(mensagemObrigatoria)
    .bail()
    .custom((value) => String(value).trim() !== '')
    .withMessage(mensagemObrigatoria)
    .bail()
    .custom((value) => /^\d{1,3}(\.\d{1,2})?$/.test(String(value).trim()) && Number(value) <= 100)
    .withMessage(`${campo} deve ser um número entre 0 e 100 com até 2 casas decimais (ex.: "2.00").`);
}

const validacoesMultaJuros = [
  validarTaxaObrigatoria('multa_percentual', 'Multa por atraso é obrigatória.'),
  validarTaxaObrigatoria('juros_mora_percentual_mes', 'Juros de mora são obrigatórios.'),
];

const uploadCertificado = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1 * 1024 * 1024 },
});

// ── Listagem ──────────────────────────────────────────────────────────────

router.get('/', auth, exigirGestor, controller.listarIntegracoes.bind(controller));

// ── Conectar Inter (multipart: client_id, client_secret, ambiente + arquivos) ──

router.post(
  '/inter/conectar',
  auth,
  ...exigirGestaoBancaria,
  bloquearSeDesabilitado, // B2.1: interruptor global (503 BANKING_DISABLED)
  uploadCertificado.fields([
    { name: 'certificado', maxCount: 1 },
    { name: 'chave_privada', maxCount: 1 },
  ]),
  validarUploads('certificado'),
  exigirSenhaAtual('integracao_bancaria'),
  [
    body('client_id').notEmpty().withMessage('client_id é obrigatório.'),
    body('client_secret').notEmpty().withMessage('client_secret é obrigatório.'),
    body('ambiente').optional({ nullable: true, checkFalsy: true }).isIn(['sandbox', 'production']).withMessage('ambiente deve ser "sandbox" ou "production".'),
    ...validacoesMultaJuros,
  ],
  validate,
  controller.conectarInter.bind(controller)
);

// ── Conectar Itaú (multipart: client_id, client_secret, ambiente + arquivos opcionais) ──

router.post(
  '/itau/conectar',
  auth,
  ...exigirGestaoBancaria,
  bloquearSeDesabilitado, // B2.1: interruptor global (503 BANKING_DISABLED)
  uploadCertificado.fields([
    { name: 'certificado', maxCount: 1 },
    { name: 'chave_privada', maxCount: 1 },
  ]),
  validarUploads('certificado'),
  exigirSenhaAtual('integracao_bancaria'),
  [
    body('client_id').notEmpty().withMessage('client_id é obrigatório.'),
    body('client_secret').notEmpty().withMessage('client_secret é obrigatório.'),
    body('ambiente').optional({ nullable: true, checkFalsy: true }).isIn(['sandbox', 'production']).withMessage('ambiente deve ser "sandbox" ou "production".'),
  ],
  validate,
  controller.conectarItau.bind(controller)
);

// ── Conectar Bradesco (multipart: client_id, client_secret, ambiente + arquivos) ──

router.post(
  '/bradesco/conectar',
  auth,
  ...exigirGestaoBancaria,
  bloquearSeDesabilitado, // B2.1: interruptor global (503 BANKING_DISABLED)
  uploadCertificado.fields([
    { name: 'certificado', maxCount: 1 },
    { name: 'chave_privada', maxCount: 1 },
  ]),
  validarUploads('certificado'),
  exigirSenhaAtual('integracao_bancaria'),
  [
    body('client_id').notEmpty().withMessage('client_id é obrigatório.'),
    body('client_secret').notEmpty().withMessage('client_secret é obrigatório.'),
    body('ambiente').optional({ nullable: true, checkFalsy: true }).isIn(['sandbox', 'production']).withMessage('ambiente deve ser "sandbox" ou "production".'),
  ],
  validate,
  controller.conectarBradesco.bind(controller)
);

// ── Regras de cobrança por atraso (multa % / juros de mora % ao mês) ─────────

// Atualiza só multa/juros (JSON) — não mexe em credenciais/certificado.
router.put(
  '/:id',
  auth,
  ...exigirGestaoBancaria,
  exigirSenhaAtual('integracao_bancaria'),
  validacoesMultaJuros,
  validate,
  controller.atualizarRegrasCobranca.bind(controller)
);

// ── Testar / Saldo / Desativar ───────────────────────────────────────────────
// GET /, PUT /:id (só multa/juros) e DELETE /:id (desativação) são LOCAIS:
// continuam disponíveis com o interruptor desligado.

// B2.1: comunicação bancária → interruptor global depois da autorização.
router.post('/:id/testar', auth, exigirGestor, bloquearSeDesabilitado, controller.testarIntegracao.bind(controller));
router.get('/:id/saldo', auth, exigirGestor, bloquearSeDesabilitado, controller.consultarSaldo.bind(controller));
router.get('/:id/extrato', auth, exigirGestor, bloquearSeDesabilitado, controller.consultarExtrato.bind(controller));
router.delete('/:id', auth, ...exigirGestaoBancaria, exigirSenhaAtual('integracao_bancaria'), controller.desativarIntegracao.bind(controller));

module.exports = router;
