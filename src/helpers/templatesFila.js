'use strict';

// Templates de e-mail da fila com payload estruturado (coluna
// tb_mensagens_fila.payload, JSONB). Só módulos nesta ALLOWLIST podem usar
// payload; o HTML é gerado no frontend PHP (public-email-dispatch.php), que
// recebe apenas DADOS em texto puro e escapa tudo. Nenhum HTML é aceito aqui.
//
// Contratos: docs/integracoes/contrato-fila-aprovacao-pendente.md e
// docs/cron-lembrete-manutencao-rotina.md (manutencao_lembrete).

const PAYLOAD_MAX_BYTES = 128 * 1024;
const MAX_PEDIDOS = 300;
const LINK_PADRAO = 'https://emorador.com.br/aprovacao';
const HOST_PADRAO = 'emorador.com.br';

// Texto puro: sem caracteres de controle e sem < >. Corta no tamanho máximo.
function textoSeguro(valor, max) {
  if (valor === null || valor === undefined) return null;
  const limpo = String(valor)
    .replace(/[\u0000-\u001f\u007f-\u009f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return limpo ? limpo.slice(0, max) : null;
}

// Host de APP_BASE_URL, pela MESMA regra do PHP (aprovacao_pendente_trusted_hosts):
// só https, sem usuário/senha, sem porta e hostname simples. Senão, null.
function _hostBaseConfiavel() {
  const base = String(process.env.APP_BASE_URL || '').trim();
  if (!base) return null;
  try {
    const url = new URL(base);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (!/^[a-z0-9.-]+$/i.test(url.hostname)) return null;
    return url.hostname.toLowerCase();
  } catch (_) {
    return null;
  }
}

// Link do botão: sempre https://<host>/aprovacao (sem porta, query ou
// fragmento); host de APP_BASE_URL só se confiável, senão o padrão.
function linkAprovacao() {
  const host = _hostBaseConfiavel();
  return host ? `https://${host}/aprovacao` : LINK_PADRAO;
}

// Link do lembrete de manutenção: https://<host confiável>/manutencao/lista.
const CAMINHO_MANUTENCAO = '/manutencao/lista';
function linkManutencao() {
  return `https://${_hostBaseConfiavel() || HOST_PADRAO}${CAMINHO_MANUTENCAO}`;
}

// Link do lembrete de reserva: https://<host confiável>/agenda/calendar-events.
const CAMINHO_RESERVA = '/agenda/calendar-events';
function linkReserva() {
  return `https://${_hostBaseConfiavel() || HOST_PADRAO}${CAMINHO_RESERVA}`;
}

function _hostsPermitidos() {
  const hosts = new Set([HOST_PADRAO]);
  const host = _hostBaseConfiavel();
  if (host) hosts.add(host);
  return hosts;
}

// Mesma regra do PHP (aprovacao_pendente_link_ok): https, host confiável, sem
// usuário/senha/porta/query/fragmento, caminho exatamente `caminho` (padrão /aprovacao). href
// idêntico ao texto recusa ":443", barra final ou espaços que o URL
// normalizaria e o parse_url do PHP enxergaria.
function linkValido(link, caminho = '/aprovacao') {
  if (typeof link !== 'string' || link.length > 300 || /[\s\u0000-\u001f\u007f-\u009f]/.test(link)) return false;
  try {
    const url = new URL(link);
    return url.href === link
      && url.protocol === 'https:'
      && !url.username && !url.password && !url.port && !url.search && !url.hash
      && url.pathname === caminho
      && _hostsPermitidos().has(url.hostname.toLowerCase());
  } catch (_) {
    return false;
  }
}

const RE_DATA = /^\d{2}\/\d{2}\/\d{4}$/;
const RE_BRL = /^R\$\s?\d{1,3}(\.\d{3})*,\d{2}$/;
const PROIBIDO = /[\u0000-\u001f\u007f-\u009f<>]/;

function _texto(valor, max, { nulo = false } = {}) {
  if (valor === null) return nulo;
  return typeof valor === 'string' && valor.length > 0 && valor.length <= max && !PROIBIDO.test(valor);
}

function _inteiro(valor, max) {
  return Number.isInteger(valor) && valor >= 0 && valor <= max;
}

function _somenteCampos(objeto, campos) {
  if (!objeto || typeof objeto !== 'object' || Array.isArray(objeto)) return false;
  const chaves = Object.keys(objeto);
  return chaves.length === campos.length && chaves.every((chave) => campos.includes(chave));
}

const CAMPOS_PEDIDO = [
  'unidade_rotulo', 'bloco', 'apartamento', 'morador_nome', 'espaco_nome',
  'taxa_reserva', 'custo_limpeza', 'data_solicitacao', 'data_evento'
];
const CAMPOS_RAIZ = ['versao', 'condominio_nome', 'total_pendentes', 'pedidos_omitidos', 'link', 'pedidos'];

function _pedidoValido(p) {
  return _somenteCampos(p, CAMPOS_PEDIDO)
    && _texto(p.unidade_rotulo, 20)
    && _texto(p.bloco, 40, { nulo: true })
    && _texto(p.apartamento, 40, { nulo: true })
    && _texto(p.morador_nome, 150)
    && _texto(p.espaco_nome, 150)
    && (p.taxa_reserva === null || (_texto(p.taxa_reserva, 30) && RE_BRL.test(p.taxa_reserva)))
    && (p.custo_limpeza === null || (_texto(p.custo_limpeza, 30) && RE_BRL.test(p.custo_limpeza)))
    && (p.data_solicitacao === null || (typeof p.data_solicitacao === 'string' && RE_DATA.test(p.data_solicitacao)))
    && typeof p.data_evento === 'string' && RE_DATA.test(p.data_evento);
}

function validarAprovacaoPendente(payload) {
  let dados = payload;
  if (typeof dados === 'string') {
    if (Buffer.byteLength(dados, 'utf8') > PAYLOAD_MAX_BYTES) return false;
    try { dados = JSON.parse(dados); } catch (_) { return false; }
  }
  if (Buffer.byteLength(JSON.stringify(dados ?? null), 'utf8') > PAYLOAD_MAX_BYTES) return false;
  if (!_somenteCampos(dados, CAMPOS_RAIZ)) return false;
  if (dados.versao !== 1) return false;
  if (!_texto(dados.condominio_nome, 200)) return false;
  if (!_inteiro(dados.total_pendentes, 1000000) || dados.total_pendentes < 1) return false;
  if (!_inteiro(dados.pedidos_omitidos, 1000000)) return false;
  if (!Array.isArray(dados.pedidos) || dados.pedidos.length < 1 || dados.pedidos.length > MAX_PEDIDOS) return false;
  if (dados.pedidos.length + dados.pedidos_omitidos !== dados.total_pendentes) return false;
  if (!dados.pedidos.every(_pedidoValido)) return false;
  if (!linkValido(dados.link)) return false;
  return dados;
}

// ------------------------------------------- lembrete de manutenção (v1)
const MANUTENCAO_PAYLOAD_MAX_BYTES = 8 * 1024;
const MARCOS_MANUTENCAO = Object.freeze([30, 15, 3]);
const CAMPOS_MANUTENCAO = [
  'versao', 'condominio_nome', 'rotina_nome', 'tipo_nome', 'local', 'fornecedor_nome',
  'data_prevista', 'dias_restantes', 'titulo', 'mensagem', 'link'
];

// Limites em CODE POINTS (= mb_strlen do PHP), não em unidades UTF-16; recusa
// surrogate órfão (UTF-8 inválido, que o jsonb do PostgreSQL rejeita).
const SURROGATE_ORFAO = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function _textoCp(valor, max, { nulo = false } = {}) {
  if (valor === null) return nulo;
  if (typeof valor !== 'string' || valor.length === 0 || PROIBIDO.test(valor) || SURROGATE_ORFAO.test(valor)) return false;
  return Array.from(valor).length <= max;
}

function validarManutencaoLembrete(payload) {
  let dados = payload;
  if (typeof dados === 'string') {
    if (Buffer.byteLength(dados, 'utf8') > MANUTENCAO_PAYLOAD_MAX_BYTES) return false;
    try { dados = JSON.parse(dados); } catch (_) { return false; }
  }
  if (Buffer.byteLength(JSON.stringify(dados ?? null), 'utf8') > MANUTENCAO_PAYLOAD_MAX_BYTES) return false;
  if (!_somenteCampos(dados, CAMPOS_MANUTENCAO)) return false;
  const ok = dados.versao === 1
    && _textoCp(dados.condominio_nome, 200)
    && _textoCp(dados.rotina_nome, 150)
    && _textoCp(dados.tipo_nome, 100, { nulo: true })
    && _textoCp(dados.local, 150, { nulo: true })
    && _textoCp(dados.fornecedor_nome, 200, { nulo: true })
    && typeof dados.data_prevista === 'string' && RE_DATA.test(dados.data_prevista)
    && MARCOS_MANUTENCAO.includes(dados.dias_restantes)
    && _textoCp(dados.titulo, 100)
    && _textoCp(dados.mensagem, 600)
    && linkValido(dados.link, CAMINHO_MANUTENCAO);
  return ok ? dados : false;
}

// --------------------------------------------- lembrete de reserva (v1)
const RESERVA_PAYLOAD_MAX_BYTES = 8 * 1024;
const CAMPOS_RESERVA = [
  'versao', 'papel', 'situacao', 'condominio_nome', 'espaco_nome', 'data_reserva', 'periodo',
  'morador_nome', 'unidade', 'codigo_reserva', 'dias_restantes', 'titulo', 'mensagem', 'link'
];

function validarReservaLembrete(payload) {
  let dados = payload;
  if (typeof dados === 'string') {
    if (Buffer.byteLength(dados, 'utf8') > RESERVA_PAYLOAD_MAX_BYTES) return false;
    try { dados = JSON.parse(dados); } catch (_) { return false; }
  }
  if (Buffer.byteLength(JSON.stringify(dados ?? null), 'utf8') > RESERVA_PAYLOAD_MAX_BYTES) return false;
  if (!_somenteCampos(dados, CAMPOS_RESERVA)) return false;
  const ok = dados.versao === 1
    && (dados.papel === 'morador' || dados.papel === 'sindico')
    && (dados.situacao === 'confirmada' || dados.situacao === 'aguardando_aprovacao')
    && _textoCp(dados.condominio_nome, 200)
    && _textoCp(dados.espaco_nome, 150)
    && typeof dados.data_reserva === 'string' && RE_DATA.test(dados.data_reserva)
    && _textoCp(dados.periodo, 40)
    && _textoCp(dados.morador_nome, 150)
    && _textoCp(dados.unidade, 60, { nulo: true })
    && Number.isSafeInteger(dados.codigo_reserva) && dados.codigo_reserva >= 1 && dados.codigo_reserva <= 2147483647
    && dados.dias_restantes === 3
    && _textoCp(dados.titulo, 120)
    && _textoCp(dados.mensagem, 600)
    && linkValido(dados.link, CAMINHO_RESERVA);
  return ok ? dados : false;
}

// Formato ARMAZENADO na fila (só backend): os 14 campos externos + bloco
// interno `_controle` { versao: 1, id_espaco, id_usuario }, usado pela
// revalidação para detectar troca de espaço/morador com nomes idênticos.
// O bloco é removido aqui e NUNCA chega ao PHP. Tamanhos validados em
// separado: interno (≤ 8 KiB + 512) e externo (≤ 8 KiB, validarReservaLembrete).
const RESERVA_INTERNO_MAX_BYTES = RESERVA_PAYLOAD_MAX_BYTES + 512;
const CAMPOS_CONTROLE_RESERVA = ['versao', 'id_espaco', 'id_usuario'];
const _idInterno = (v) => Number.isSafeInteger(v) && v >= 1 && v <= 2147483647;

function separarReservaInterno(payload) {
  let bruto = payload;
  if (typeof bruto === 'string') {
    if (Buffer.byteLength(bruto, 'utf8') > RESERVA_INTERNO_MAX_BYTES) return null;
    try { bruto = JSON.parse(bruto); } catch (_) { return null; }
  }
  if (Buffer.byteLength(JSON.stringify(bruto ?? null), 'utf8') > RESERVA_INTERNO_MAX_BYTES) return null;
  if (!_somenteCampos(bruto, [...CAMPOS_RESERVA, '_controle'])) return null;
  const controle = bruto._controle;
  if (!_somenteCampos(controle, CAMPOS_CONTROLE_RESERVA) || controle.versao !== 1
    || !_idInterno(controle.id_espaco) || !_idInterno(controle.id_usuario)) return null;
  const externo = {};
  for (const campo of CAMPOS_RESERVA) externo[campo] = bruto[campo];
  const dados = validarReservaLembrete(externo);
  return dados ? { dados, controle: { versao: 1, id_espaco: controle.id_espaco, id_usuario: controle.id_usuario } } : null;
}

function validarReservaInterno(payload) {
  const separado = separarReservaInterno(payload);
  return separado ? separado.dados : false;
}

// modulo (tb_mensagens_fila.modulo) → template do PHP + validador.
const TEMPLATES_FILA = Object.freeze({
  cron_aprovacao_pendente: Object.freeze({
    template: 'aprovacao_pendente', // nome a confirmar com o frontend
    validar: validarAprovacaoPendente,
    // HTTP 500/503 do PHP podem vir depois de o provedor aceitar o e-mail:
    // indeterminado (status 5), não falha definitiva. Só para este template.
    httpIndeterminado: Object.freeze([500, 503])
  }),
  cron_lembrete_manutencao: Object.freeze({
    template: 'manutencao_lembrete',
    validar: validarManutencaoLembrete,
    // Mesmo critério conservador: 500/503 do PHP → indeterminado, sem reenvio.
    httpIndeterminado: Object.freeze([500, 503])
  }),
  // Novo template; o reserva_lembrete legado (outros fluxos) não é tocado.
  cron_lembrete_reserva: Object.freeze({
    template: 'reserva_lembrete_cron',
    // Recebe o formato armazenado; devolve SÓ os 14 campos externos (sem _controle).
    validar: validarReservaInterno,
    httpIndeterminado: Object.freeze([500, 503])
  })
});

// Retorna { template, dados, httpIndeterminado } ou null (módulo fora da
// allowlist ou payload inválido).
function resolverTemplateFila(modulo, payload) {
  if (!Object.prototype.hasOwnProperty.call(TEMPLATES_FILA, modulo)) return null;
  const definicao = TEMPLATES_FILA[modulo];
  const dados = definicao.validar(payload);
  return dados ? { template: definicao.template, dados, httpIndeterminado: [...definicao.httpIndeterminado] } : null;
}

module.exports = {
  TEMPLATES_FILA,
  resolverTemplateFila,
  validarAprovacaoPendente,
  validarManutencaoLembrete,
  validarReservaLembrete,
  separarReservaInterno,
  RESERVA_INTERNO_MAX_BYTES,
  textoSeguro,
  linkAprovacao,
  linkManutencao,
  linkReserva,
  RESERVA_PAYLOAD_MAX_BYTES,
  linkValido,
  MANUTENCAO_PAYLOAD_MAX_BYTES,
  PAYLOAD_MAX_BYTES,
  MAX_PEDIDOS
};
