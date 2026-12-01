'use strict';

// B2.1.2 — Contrato único de saldo e extrato (Inter, Itaú, Bradesco).
//
// A resposta do banco NUNCA é repassada: cada valor é validado e copiado para
// um objeto novo, com allowlist explícita de campos. Formato desconhecido,
// valor ausente ou inválido → BankingDataUnavailableError (502 com código
// estável). Saldo ausente/ inválido nunca vira zero; extrato com QUALQUER item
// inválido fica inteiro indisponível (nunca um extrato incompleto apresentado
// como completo).
//
// Status dos formatos (nenhum foi homologado com resposta real de banco neste
// projeto; ver docs/seguranca/banking-contencao-b2-1.md, seção B2.1.2):
//   referencia     — campos confirmados por fonte externa citada no código
//                    (Inter: clientes de referência; Bradesco extrato: exemplo
//                    real da collection Postman do sandbox). Aceito com
//                    validação estrita.
//   nao_homologado — campos supostos ("TODO confirmar" no código). Recusado
//                    ANTES de chamar o banco (sem rede e sem decifrar nada).

const FORMATOS = Object.freeze({
  inter: Object.freeze({ saldo: 'referencia', extrato: 'referencia' }),
  bradesco: Object.freeze({ saldo: 'nao_homologado', extrato: 'referencia' }),
  itau: Object.freeze({ saldo: 'nao_homologado', extrato: 'nao_homologado' })
});

const TIPOS_TRANSACAO = Object.freeze(['PIX', 'PAGAMENTO', 'DEPOSITO_BOLETO', 'BOLETO_COBRANCA', 'INVESTIMENTO', 'ESTORNO', 'JUROS', 'IMPOSTO']);
const MAX_ITENS_EXTRATO = 5000;
const MAX_TITULO = 60;
const MAX_DESCRICAO = 120;
const MAX_ABS_SALDO = 1e13;
const OCULTO = '[oculto]';

const MENSAGENS = Object.freeze({
  saldo: { message: 'Falha ao consultar saldo bancário.', codigo: 'BANKING_BALANCE_UNAVAILABLE' },
  extrato: { message: 'Falha ao consultar extrato bancário.', codigo: 'BANKING_STATEMENT_UNAVAILABLE' }
});

class BankingDataUnavailableError extends Error {
  constructor(tipo, motivo) {
    super(MENSAGENS[tipo].message);
    this.name = 'BankingDataUnavailableError';
    this.codigo = MENSAGENS[tipo].codigo;
    this.status = 502;
    this.natureza = 'formato'; // motivo é fixo do código (nunca dado do banco); só para testes/diagnóstico
    this.motivo = motivo;
  }
}

function formatoAceito(provider, tipo) {
  return Boolean(FORMATOS[provider]) && FORMATOS[provider][tipo] === 'referencia';
}

/** Recusa (sem rede) formato não homologado. */
function exigirFormatoAceito(provider, tipo) {
  if (!formatoAceito(provider, tipo)) throw new BankingDataUnavailableError(tipo, 'formato_nao_homologado');
}

const _objetoSimples = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ─── Valores ─────────────────────────────────────────────────────────────────

/** Number finito com no máximo 2 casas, ou string decimal estrita "1234.56". */
function _decimal(valor, { permitirNegativo }) {
  let n;
  if (typeof valor === 'number') {
    if (!Number.isFinite(valor)) return null;
    n = valor;
  } else if (typeof valor === 'string') {
    const re = permitirNegativo ? /^-?\d{1,13}(\.\d{1,2})?$/ : /^\d{1,13}(\.\d{1,2})?$/;
    if (!re.test(valor)) return null;
    n = Number(valor);
  } else {
    return null;
  }
  if (!permitirNegativo && n < 0) return null;
  if (Math.abs(n) > MAX_ABS_SALDO) return null;
  const centavos = Math.round(n * 100);
  if (Math.abs(centavos - n * 100) > 1e-6) return null; // mais de 2 casas
  return centavos / 100;
}

/** "AAAA-MM-DD" (opcionalmente seguido de "T..."), data de calendário válida. */
function _dataIso(valor) {
  if (typeof valor !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(T[0-9:.+\-Z]{0,30})?$/.exec(valor);
  if (!m) return null;
  const [ano, mes, dia] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(ano, mes - 1, dia));
  if (d.getUTCFullYear() !== ano || d.getUTCMonth() !== mes - 1 || d.getUTCDate() !== dia) return null;
  if (ano < 1990 || ano > 2200) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** "DD/MM/AAAA" (Bradesco) → "AAAA-MM-DD" validada. */
function _dataBr(valor) {
  if (typeof valor !== 'string') return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(valor);
  return m ? _dataIso(`${m[3]}-${m[2]}-${m[1]}`) : null;
}

/** "1.234,56" (Bradesco, sem sinal) → number ≥ 0. */
function _decimalBr(valor) {
  if (typeof valor !== 'string' || !/^\d{1,3}(\.\d{3})*,\d{2}$|^\d{1,13},\d{2}$/.test(valor)) return null;
  return _decimal(valor.replace(/\./g, '').replace(',', '.'), { permitirNegativo: false });
}

// ─── Texto livre (título/descrição do extrato) ──────────────────────────────

/**
 * Texto do banco → texto exibível, sem segredos. Três barreiras:
 * 1) valores CONHECIDOS (credencial da integração e token usado na chamada):
 *    se o texto contiver qualquer um, ele inteiro vira "[oculto]" — comparação
 *    direta, independente de formato;
 * 2) estrutura: palavra com 20+ caracteres de alfabeto de token (base64, hex,
 *    JWT, base64url) misturando letras e dígitos → "[oculto]";
 * 3) sequências com 6+ dígitos (CPF, CNPJ, conta, código) → "[dado]".
 * Remove controle/formatação invisível, colapsa espaços e corta no limite.
 * undefined/null → undefined (campo omitido). Outro tipo → null (inválido).
 */
function protegerTexto(valor, max, segredos = []) {
  if (valor === undefined || valor === null) return undefined;
  if (typeof valor !== 'string') return null;
  let texto = valor.normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, ' ');
  const comparavel = texto.toLowerCase();
  for (const s of segredos) {
    if (typeof s === 'string' && s.length >= 8 && comparavel.includes(s.toLowerCase())) return OCULTO;
  }
  texto = texto
    .split(/\s+/)
    .map((palavra) => {
      const nucleo = palavra.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9=]+$/g, '');
      const pareceToken = nucleo.length >= 20 && /^[A-Za-z0-9+/=_.\-]+$/.test(nucleo)
        && /[A-Za-z]/.test(nucleo) && /\d/.test(nucleo);
      return pareceToken ? OCULTO : palavra;
    })
    .join(' ')
    .replace(/\d[\d.\-/ ]{4,}\d/g, (trecho) => ((trecho.match(/\d/g) || []).length >= 6 ? '[dado]' : trecho))
    .replace(/\s+/g, ' ')
    .trim();
  if (!texto) return undefined;
  return texto.length > max ? texto.slice(0, max).trimEnd() : texto;
}

// ─── Saldo ───────────────────────────────────────────────────────────────────

function normalizarSaldo(provider, bruto) {
  exigirFormatoAceito(provider, 'saldo');
  if (!_objetoSimples(bruto)) throw new BankingDataUnavailableError('saldo', 'estrutura');
  // Inter (referência): { disponivel, bloqueadoCheque, ... } — só "disponivel".
  const saldo = _decimal(bruto.disponivel, { permitirNegativo: true });
  if (saldo === null) throw new BankingDataUnavailableError('saldo', 'valor');
  return { saldo };
}

// ─── Extrato ─────────────────────────────────────────────────────────────────

function _tipoTransacao(...candidatos) {
  for (const c of candidatos) {
    if (typeof c === 'string' && TIPOS_TRANSACAO.includes(c.toUpperCase())) return c.toUpperCase();
  }
  return undefined;
}

function _montarItem({ data, tipoOperacao, valor, tipoTransacao, titulo, descricao }) {
  if (data === null || !['C', 'D'].includes(tipoOperacao) || valor === null || titulo === null || descricao === null) return null;
  const item = { dataEntrada: data, tipoOperacao, valor: valor.toFixed(2) };
  if (tipoTransacao) item.tipoTransacao = tipoTransacao;
  if (titulo !== undefined) item.titulo = titulo;
  if (descricao !== undefined) item.descricao = descricao;
  return item;
}

// Inter (referência): { transacoes: [{ dataEntrada | dataLancamento, tipoTransacao | tipoLancamento,
// tipoOperacao: "C"|"D", valor, titulo, descricao }] }.
function _itemInter(t, segredos) {
  if (!_objetoSimples(t)) return null;
  return _montarItem({
    data: _dataIso(t.dataEntrada !== undefined ? t.dataEntrada : t.dataLancamento),
    tipoOperacao: t.tipoOperacao,
    valor: _decimal(t.valor, { permitirNegativo: false }),
    tipoTransacao: _tipoTransacao(t.tipoTransacao, t.tipoLancamento),
    titulo: protegerTexto(t.titulo, MAX_TITULO, segredos),
    descricao: protegerTexto(t.descricao, MAX_DESCRICAO, segredos)
  });
}

// Bradesco (collection do sandbox): { extratoPorPeriodo: { lstLancamentoMensal: [{ dataLancamento: "DD/MM/AAAA",
// sinalLancamento: "+"|"-", valorLancamento: "1.234,56", descritivoLancamentoAbreviado,
// descritivoLancamentoCompleto | segundaLinhalLancamento }] } }.
function _itemBradesco(t, segredos) {
  if (!_objetoSimples(t) || !['+', '-'].includes(t.sinalLancamento)) return null;
  const completo = t.descritivoLancamentoCompleto !== undefined && t.descritivoLancamentoCompleto !== null && t.descritivoLancamentoCompleto !== ''
    ? t.descritivoLancamentoCompleto
    : t.segundaLinhalLancamento;
  return _montarItem({
    data: _dataBr(t.dataLancamento),
    tipoOperacao: t.sinalLancamento === '-' ? 'D' : 'C',
    valor: _decimalBr(t.valorLancamento),
    tipoTransacao: undefined,
    titulo: protegerTexto(t.descritivoLancamentoAbreviado, MAX_TITULO, segredos),
    descricao: protegerTexto(completo, MAX_DESCRICAO, segredos)
  });
}

const LEITORES_EXTRATO = Object.freeze({
  inter: { lista: (b) => b.transacoes, item: _itemInter },
  bradesco: { lista: (b) => (_objetoSimples(b.extratoPorPeriodo) ? b.extratoPorPeriodo.lstLancamentoMensal : undefined), item: _itemBradesco }
});

function normalizarExtrato(provider, bruto, { segredos = [] } = {}) {
  exigirFormatoAceito(provider, 'extrato');
  const leitor = LEITORES_EXTRATO[provider];
  if (!leitor || !_objetoSimples(bruto)) throw new BankingDataUnavailableError('extrato', 'estrutura');
  const lista = leitor.lista(bruto);
  if (!Array.isArray(lista)) throw new BankingDataUnavailableError('extrato', 'estrutura');
  if (lista.length > MAX_ITENS_EXTRATO) throw new BankingDataUnavailableError('extrato', 'tamanho');
  const itens = [];
  for (const t of lista) {
    const item = leitor.item(t, segredos);
    if (!item) throw new BankingDataUnavailableError('extrato', 'item');
    itens.push(item);
  }
  return itens;
}

/** Valores conhecidos da credencial (linha do banco) para a barreira 1 de protegerTexto. */
function segredosDaCredencial(credencial, extras = []) {
  const campos = ['client_id', 'client_secret_cifrado', 'certificado_cifrado', 'chave_privada_cifrada', 'access_token_cifrado'];
  return [...campos.map((c) => credencial && credencial[c]), ...extras]
    .filter((v) => typeof v === 'string' && v.length >= 8);
}

module.exports = {
  FORMATOS,
  TIPOS_TRANSACAO,
  LIMITES: { MAX_ITENS_EXTRATO, MAX_TITULO, MAX_DESCRICAO, MAX_ABS_SALDO },
  BankingDataUnavailableError,
  formatoAceito,
  exigirFormatoAceito,
  normalizarSaldo,
  normalizarExtrato,
  protegerTexto,
  segredosDaCredencial
};
