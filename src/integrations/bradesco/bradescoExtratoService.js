'use strict';

const { PATHS } = require('./bradescoConfig');
const { requisitar } = require('./bradescoHttpClient');
const { obterAccessToken } = require('./bradescoAuthClient');
const credentialCipher = require('../shared/credentialCipher');

/**
 * Converte uma data ISO (YYYY-MM-DD) para o formato DDMMAAAA (sem
 * separador) exigido pelos endpoints de extrato/saldo do Bradesco —
 * confirmado no exemplo real da collection ("dataInicio=06112024").
 *
 * @param {string} dataIso
 */
function _paraDataBradesco(dataIso) {
  const [ano, mes, dia] = dataIso.split('-');
  return `${dia}${mes}${ano}`;
}

async function _headers(credencial) {
  const accessToken = await obterAccessToken(credencial);
  return {
    accessToken,
    certificadoBase64: credentialCipher.decrypt(credencial.certificado_cifrado),
    chavePrivadaBase64: credentialCipher.decrypt(credencial.chave_privada_cifrada),
  };
}

/**
 * GET /v1/fornecimento-saldos-contas/saldos?agencia=&conta= — path
 * confirmado via collection Postman do sandbox ("Saldo e extrato | cliente"
 * -> "Consulta de Saldos de Contas"). Shape de resposta de sucesso não
 * confirmado nesta sessão (trecho da collection não capturado) — acesso
 * defensivo ao campo de saldo.
 *
 * @param {object} credencial Linha de tb_fin_integracao_bancaria (campos *_cifrado ainda cifrados).
 * @returns {Promise<{bruto: object, segredos: string[]}>} Resposta BRUTA (formato não homologado; B2.1.2).
 */
async function consultarSaldo(credencial) {
  const { accessToken, certificadoBase64, chavePrivadaBase64 } = await _headers(credencial);

  const resposta = await requisitar({
    ambiente: credencial.ambiente,
    path: PATHS.saldo,
    method: 'GET',
    accessToken,
    certificadoBase64,
    chavePrivadaBase64,
    query: { agencia: credencial.agencia, conta: credencial.conta_corrente },
  });

  // TODO confirmar contra chamada real — nome exato do campo de saldo
  // disponível no payload de resposta do Bradesco.
  // B2.1.2: formato NÃO homologado — o controller recusa antes de chamar
  // (normalizacaoBancaria.FORMATOS). Mantido bruto para a futura homologação.
  return { bruto: resposta, segredos: [accessToken] };
}

/**
 * GET /v1/fornecimento-extratos-contas/extratos?agencia=&conta=&tipo=cc&dataInicio=&dataFim=
 * — path, query params e shape de resposta confirmados via collection
 * Postman do sandbox (exemplo real de sucesso 200 e de erro 400 gravados).
 * Datas no formato DDMMAAAA sem separador (diferente do resto do projeto,
 * que usa YYYY-MM-DD — a conversão é feita aqui). Limite confirmado por
 * erro real da collection: intervalo máximo de 1 ano entre dataInicio e
 * dataFim ("PERIODO NAO PERMITIDO" / "Intervalo maximo de pesquisa
 * permitido: 1 ano").
 *
 * A resposta tem 3 seções (extratoUltimosLancamentos,
 * extratoLancamentosFuturos, extratoPorPeriodo) — usamos
 * extratoPorPeriodo.lstLancamentoMensal, a única lista plana com todos os
 * lançamentos do período pedido.
 *
 * @param {object} credencial
 * @param {string} dataInicio Formato YYYY-MM-DD.
 * @param {string} dataFim Formato YYYY-MM-DD.
 * @returns {Promise<{bruto: object, segredos: string[]}>} Resposta BRUTA (só para o normalizador).
 */
async function consultarExtrato(credencial, dataInicio, dataFim) {
  const { accessToken, certificadoBase64, chavePrivadaBase64 } = await _headers(credencial);

  const resposta = await requisitar({
    ambiente: credencial.ambiente,
    path: PATHS.extrato,
    method: 'GET',
    accessToken,
    certificadoBase64,
    chavePrivadaBase64,
    query: {
      agencia: credencial.agencia,
      conta: credencial.conta_corrente,
      tipo: 'cc',
      dataInicio: _paraDataBradesco(dataInicio),
      dataFim: _paraDataBradesco(dataFim),
    },
  });

  // B2.1.2: normalização única em normalizacaoBancaria.normalizarExtrato
  // (validação estrita; item inválido torna o extrato inteiro indisponível).
  // Campos confirmados via collection: dataLancamento "DD/MM/AAAA",
  // sinalLancamento "+"/"-", valorLancamento "700,00", descritivos.
  return { bruto: resposta, segredos: [accessToken] };
}

module.exports = { consultarSaldo, consultarExtrato };
