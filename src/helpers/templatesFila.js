'use strict';

// Templates de e-mail da fila com payload estruturado (coluna
// tb_mensagens_fila.payload, JSONB). Só módulos nesta ALLOWLIST podem usar
// payload; o HTML é gerado no frontend PHP (public-email-dispatch.php), que
// recebe apenas DADOS em texto puro e escapa tudo. Nenhum HTML é aceito aqui.
//
// Contrato: docs/integracoes/contrato-fila-aprovacao-pendente.md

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

function _hostsPermitidos() {
  const hosts = new Set([HOST_PADRAO]);
  const host = _hostBaseConfiavel();
  if (host) hosts.add(host);
  return hosts;
}

// Mesma regra do PHP (aprovacao_pendente_link_ok): https, host confiável, sem
// usuário/senha/porta/query/fragmento, caminho exatamente /aprovacao. href
// idêntico ao texto recusa ":443", barra final ou espaços que o URL
// normalizaria e o parse_url do PHP enxergaria.
function linkValido(link) {
  if (typeof link !== 'string' || link.length > 300 || /[\s\u0000-\u001f\u007f-\u009f]/.test(link)) return false;
  try {
    const url = new URL(link);
    return url.href === link
      && url.protocol === 'https:'
      && !url.username && !url.password && !url.port && !url.search && !url.hash
      && url.pathname === '/aprovacao'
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

// modulo (tb_mensagens_fila.modulo) → template do PHP + validador.
const TEMPLATES_FILA = Object.freeze({
  cron_aprovacao_pendente: Object.freeze({
    template: 'aprovacao_pendente', // nome a confirmar com o frontend
    validar: validarAprovacaoPendente,
    // HTTP 500/503 do PHP podem vir depois de o provedor aceitar o e-mail:
    // indeterminado (status 5), não falha definitiva. Só para este template.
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
  textoSeguro,
  linkAprovacao,
  linkValido,
  PAYLOAD_MAX_BYTES,
  MAX_PEDIDOS
};
