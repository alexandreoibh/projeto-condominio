'use strict';

// B2.2.3 — os artefatos versionados em docs/seguranca/b2-2/ (pré-checagem
// somente leitura e contrato do frontend) não podem conter caminhos locais,
// e-mails, URLs de conexão, segredos ou material de chave.

const fs = require('fs');
const path = require('path');

const PASTA = path.join(__dirname, '..', 'docs', 'seguranca', 'b2-2');
const ARQUIVOS = fs.readdirSync(PASTA).filter((f) => /\.(sql|md)$/.test(f));

const PROIBIDOS = [
  ['caminho Windows', /\b[A-Za-z]:[\\/]/],
  ['pasta de usuário', /AppData|[\\/]Users[\\/]|[\\/]home[\\/]/i],
  ['scratchpad/temporário', /scratchpad|[\\/]Temp[\\/]|[\\/]tmp[\\/]/i],
  ['e-mail', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ['URL de conexão', /postgres(ql)?:\/\/|neon\.tech|vercel\.app/i],
  ['material de chave', /-----BEGIN [A-Z ]+-----/],
  ['JWT', /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['token longo (base64/hex)', /\b[A-Za-z0-9+/]{40,}={0,2}/]
];

describe('docs/seguranca/b2-2 sem dados locais ou sensíveis', () => {
  test('a pasta contém a pré-checagem, o contrato e o runbook', () => {
    expect(ARQUIVOS).toEqual(expect.arrayContaining([
      'precheck-producao-somente-leitura.sql', 'contrato-api-bancaria-b2-2-3.md', 'runbook-implantacao-b2-2-3.md',
      'portao-final-somente-leitura.sql', 'pos-migration-somente-leitura.sql'
    ]));
  });

  test.each(['portao-final-somente-leitura.sql', 'pos-migration-somente-leitura.sql'])('%s é somente leitura e termina em ROLLBACK', (arquivo) => {
    const sql = fs.readFileSync(path.join(PASTA, arquivo), 'utf8')
      .split('\n').filter((l) => !/^\s*--/.test(l)).join('\n')
      .replace(/'[^']*'/g, "''");
    expect(sql).toMatch(/^\s*BEGIN;\s*SET TRANSACTION READ ONLY;/);
    expect(sql.trim()).toMatch(/ROLLBACK;$/);
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|GRANT|REVOKE|COMMIT|LOCK)\b/i);
  });

  test.each(ARQUIVOS)('%s', (arquivo) => {
    // Hashes hexadecimais puros de commit git (40) e SHA-256 (64) são referências
    // de integridade, não segredos: removidos antes da busca por "token longo".
    const texto = fs.readFileSync(path.join(PASTA, arquivo), 'utf8')
      .replace(/\b[0-9a-f]{64}\b/g, '<sha256>')
      .replace(/\b[0-9a-f]{40}\b/g, '<sha1>');
    for (const [nome, regex] of PROIBIDOS) {
      expect([nome, regex.test(texto)]).toEqual([nome, false]);
    }
  });

  test('a pré-checagem é somente leitura e termina em ROLLBACK', () => {
    const sql = fs.readFileSync(path.join(PASTA, 'precheck-producao-somente-leitura.sql'), 'utf8')
      .split('\n').filter((l) => !/^\s*--/.test(l)).join('\n')
      .replace(/'[^']*'/g, "''"); // palavras-chave em literais (ex.: has_table_privilege(..., 'INSERT')) não contam
    expect(sql).toMatch(/^\s*BEGIN;\s*SET TRANSACTION READ ONLY;/);
    expect(sql.trim()).toMatch(/ROLLBACK;$/);
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|GRANT|REVOKE|COMMIT|LOCK)\b/i);
  });
});
