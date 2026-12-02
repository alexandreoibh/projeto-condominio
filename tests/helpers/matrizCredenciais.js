'use strict';

// B2.2.1 — matriz ÚNICA de casos da regra "credenciais completas", usada no
// teste do guard em JS (bankingGeracaoCredenciais.test.js) e no teste do CHECK
// em PostgreSQL real (pg/bankingRevogacaoCredenciais.pg.test.js). O resultado
// esperado é fixo aqui (não calculado por nenhuma das duas implementações).
// Caracteres de controle por código (evita escapes ambíguos no fonte).

const TAB = String.fromCharCode(9);
const NL = String.fromCharCode(10);
const VT = String.fromCharCode(11);
const FF = String.fromCharCode(12);
const CR = String.fromCharCode(13);

const OK = { client_id: 'cid', client_secret_cifrado: 'sec', certificado_cifrado: 'cert', chave_privada_cifrada: 'key' };
const SEM_PAR = { certificado_cifrado: null, chave_privada_cifrada: null };

// [descrição, provider, sobrescritas, esperado]
const CASOS = [
  ['inter completo', 'inter', {}, true],
  ['inter client_id vazio', 'inter', { client_id: '' }, false],
  ['inter client_id só espaços', 'inter', { client_id: '   ' }, false],
  ['inter client_id tab+quebra', 'inter', { client_id: TAB + NL }, false],
  ['inter client_id com espaços nas bordas', 'inter', { client_id: '  cid  ' }, true],
  ['inter segredo NULL', 'inter', { client_secret_cifrado: null }, false],
  ['inter segredo CR/FF/VT', 'inter', { client_secret_cifrado: CR + FF + VT }, false],
  ['inter sem certificado', 'inter', { certificado_cifrado: null }, false],
  ['inter chave só espaço', 'inter', { chave_privada_cifrada: ' ' }, false],
  ['bradesco completo', 'bradesco', {}, true],
  ['bradesco sem certificado e chave', 'bradesco', SEM_PAR, false],
  ['bradesco certificado vazio', 'bradesco', { certificado_cifrado: '' }, false],
  ['itau completo (com par)', 'itau', {}, true],
  ['itau sem certificado e sem chave', 'itau', SEM_PAR, true],
  ['itau só certificado', 'itau', { chave_privada_cifrada: null }, false],
  ['itau só chave', 'itau', { certificado_cifrado: null }, false],
  ['itau certificado vazio e chave NULL', 'itau', { certificado_cifrado: '', chave_privada_cifrada: null }, false],
  ['itau par só espaços', 'itau', { certificado_cifrado: '  ', chave_privada_cifrada: TAB }, false],
  ['itau client_id NULL', 'itau', { ...SEM_PAR, client_id: null }, false],
  ['itau segredo vazio', 'itau', { ...SEM_PAR, client_secret_cifrado: '' }, false],
  // B2.2.2: provider NULL ou desconhecido nunca é aceito numa linha ativa.
  ['provider NULL completo', null, {}, false],
  ['provider NULL sem par (não herda a exceção do Itaú)', null, SEM_PAR, false],
  ['provider desconhecido completo', 'outro', {}, false],
  ['provider desconhecido sem par', 'outro', SEM_PAR, false],
  ['provider com maiúsculas (não é o mesmo valor)', 'Inter', {}, false]
];

// Esperado do CHECK inteiro para cada valor de ativo: inativa sempre aceita;
// ativo NULL sempre recusado; ativa segue a regra de credenciais.
const esperadoCheck = (caso, ativo) => (ativo === true ? caso[3] : ativo === false);
const ATIVOS = [true, false, null];

const linhaDoCaso = ([, provider, extra]) => ({ provider, ...OK, ...extra });

module.exports = { CASOS, linhaDoCaso, OK, ATIVOS, esperadoCheck };
