'use strict';

// Banco falso para os testes: substitui src/database/postgres (Sequelize).
// Cada teste registra handlers por regex de SQL; o último registrado vence.
// Nenhum teste toca em banco real.

const state = {
  handlers: [],
  usuarios: new Map(), // id -> { id, status, token_version }
  rateLimit: new Map(), // `${chave}|${janela}` -> { chave, janela, contador, atualizado_em }
  loginTentativa: new Map(), // chave -> { chave, tentativas, inicio_em, bloqueado_ate, atualizado_em } (ms)
  relogio: null, // ms fixo para testes de janela/cooldown (null = Date.now())
  calls: []
};

// Testes de integração com PostgreSQL REAL e descartável (tests/pg) podem
// delegar todas as consultas a um Sequelize de verdade. Fora disso, nulo.
let delegado = null;

const _agora = () => (state.relogio === null ? Date.now() : state.relogio);

// tb_rate_limit em memória, com a mesma semântica dos SQL de helpers/rateLimit.js.
// JS é single-thread: cada operação abaixo é atômica, como o upsert no Postgres.
function _rateLimit(sql, r) {
  if (/INSERT INTO "condominio-bh"\.tb_rate_limit/.test(sql) && /to_timestamp\(0\)/.test(sql)) {
    const id = `${r.chave}|0`;
    const atual = state.rateLimit.get(id);
    if (!atual) {
      state.rateLimit.set(id, { chave: r.chave, janela: new Date(0), contador: 1, atualizado_em: _agora() });
      return [{ contador: 1 }];
    }
    if (atual.atualizado_em <= _agora() - Number(r.segundos) * 1000) {
      atual.contador += 1;
      atual.atualizado_em = _agora();
      return [{ contador: atual.contador }];
    }
    return [];
  }
  if (/INSERT INTO "condominio-bh"\.tb_rate_limit/.test(sql)) {
    const tamanho = Number(r.janela_seg) * 1000;
    const janela = new Date(Math.floor(_agora() / tamanho) * tamanho);
    const id = `${r.chave}|${janela.getTime()}`;
    const atual = state.rateLimit.get(id) || { chave: r.chave, janela, contador: 0, atualizado_em: _agora() };
    atual.contador += 1;
    atual.atualizado_em = _agora();
    state.rateLimit.set(id, atual);
    return [{ contador: atual.contador, janela: atual.janela }];
  }
  if (/UPDATE "condominio-bh"\.tb_rate_limit/.test(sql)) {
    const atual = state.rateLimit.get(`${r.chave}|${new Date(r.janela).getTime()}`);
    if (!atual) return [];
    atual.contador = Math.max(atual.contador - 1, 0);
    return [{ contador: atual.contador }];
  }
  if (/DELETE FROM "condominio-bh"\.tb_rate_limit/.test(sql)) {
    let apagadas = 0;
    for (const [id, linha] of state.rateLimit) {
      if (apagadas >= Number(r.lote)) break;
      if (linha.atualizado_em < _agora() - Number(r.horas) * 3600 * 1000) {
        state.rateLimit.delete(id);
        apagadas += 1;
      }
    }
    return [{ apagadas }];
  }
  return null;
}

// tb_login_tentativa em memória, com a mesma semântica dos SQL de
// helpers/loginBruteForce.js (replacements com sufixo _a, _b, ...).
function _sufixos(r) {
  return Object.keys(r).filter((k) => k.startsWith('chave_')).map((k) => k.slice(6));
}

function _loginTentativa(sql, r) {
  const agora = _agora();
  const tab = state.loginTentativa;
  if (/INSERT INTO "condominio-bh"\.tb_login_tentativa/.test(sql)) {
    return _sufixos(r).map((s) => {
      const chave = r[`chave_${s}`];
      const limite = Number(r[`limite_${s}`]);
      const janela = Number(r[`janela_${s}`]) * 1000;
      const bloqueio = Number(r[`bloqueio_${s}`]) * 1000;
      const t = tab.get(chave);
      if (!t) {
        tab.set(chave, { chave, tentativas: 1, inicio_em: agora, bloqueado_ate: limite <= 1 ? agora + bloqueio : null, atualizado_em: agora });
      } else {
        const expirou = (t.bloqueado_ate !== null && t.bloqueado_ate <= agora) || (t.bloqueado_ate === null && t.atualizado_em <= agora - janela);
        if (expirou) {
          t.tentativas = 1;
          t.inicio_em = agora;
          t.bloqueado_ate = limite <= 1 ? agora + bloqueio : null;
        } else {
          if (t.bloqueado_ate !== null) {
            t.tentativas = Math.max(t.tentativas + 1, limite + 1);
          } else {
            if (t.tentativas + 1 >= limite) t.bloqueado_ate = agora + bloqueio;
            t.tentativas += 1;
          }
        }
        t.atualizado_em = agora;
      }
      const linha = tab.get(chave);
      return {
        chave,
        tentativas: linha.tentativas,
        bloqueado_ate: linha.bloqueado_ate === null ? null : new Date(linha.bloqueado_ate),
        limite,
        retry_after: linha.bloqueado_ate === null ? 1 : Math.max(1, Math.ceil((linha.bloqueado_ate - agora) / 1000))
      };
    });
  }
  if (/UPDATE "condominio-bh"\.tb_login_tentativa/.test(sql)) {
    const rows = [];
    for (const s of _sufixos(r)) {
      const t = tab.get(r[`chave_${s}`]);
      if (!t) continue;
      if (r[`limpa_${s}`] === true && t.tentativas - 1 < Number(r[`limite_${s}`])) t.bloqueado_ate = null;
      t.tentativas = Math.max(t.tentativas - 1, 0);
      t.atualizado_em = agora;
      rows.push({ chave: t.chave });
    }
    return rows;
  }
  if (/DELETE FROM "condominio-bh"\.tb_login_tentativa WHERE chave = :chave/.test(sql)) {
    return tab.delete(r.chave) ? [{ chave: r.chave }] : [];
  }
  if (/DELETE FROM "condominio-bh"\.tb_login_tentativa/.test(sql)) {
    let apagadas = 0;
    for (const [chave, t] of tab) {
      if (apagadas >= Number(r.lote)) break;
      if (t.atualizado_em < agora - Number(r.horas) * 3600 * 1000 && (t.bloqueado_ate === null || t.bloqueado_ate < agora)) {
        tab.delete(chave);
        apagadas += 1;
      }
    }
    return [{ apagadas }];
  }
  return null;
}

// Simula chaves de login já bloqueadas (predicado sobre a chave); as demais
// seguem a emulação normal.
function bloquearLogin(predicado, retryAfter = 600) {
  on(/INSERT INTO "condominio-bh"\.tb_login_tentativa/, (r, _o, sql) => {
    const normais = _loginTentativa(sql, r);
    return normais.map((linha) => (predicado(linha.chave)
      ? { ...linha, tentativas: 99, retry_after: retryAfter, bloqueado_ate: new Date(_agora() + retryAfter * 1000) }
      : linha));
  });
}

function on(regex, fn) {
  state.handlers.push({ regex, fn });
}

function setUsuarioSessao(id, { status = 'ativo', token_version = 0 } = {}) {
  state.usuarios.set(Number(id), { id: Number(id), status, token_version });
}

function reset() {
  state.handlers = [];
  state.usuarios = new Map();
  state.rateLimit = new Map();
  state.loginTentativa = new Map();
  state.relogio = null;
  state.calls = [];
}

function callsMatching(regex) {
  return state.calls.filter((call) => regex.test(call.sql));
}

async function query(sql, options = {}) {
  if (delegado) return delegado.query(sql, options);
  const replacements = options.replacements || {};
  state.calls.push({ sql, options, replacements });

  // Qualquer UPDATE que incremente token_version (sozinho ou junto com a
  // senha, na mesma instrução) altera o estado de sessão do usuário.
  const incrementaVersao = /token_version = COALESCE\(token_version, 0\) \+ 1/.test(sql);
  if (incrementaVersao && /WHERE id = :id(?![_a-z])/.test(sql)) {
    const usuario = state.usuarios.get(Number(replacements.id));
    if (usuario) usuario.token_version += 1;
  }

  for (let i = state.handlers.length - 1; i >= 0; i -= 1) {
    const handler = state.handlers[i];
    if (handler.regex.test(sql)) {
      return handler.fn(replacements, options, sql);
    }
  }

  if (/"condominio-bh"\.tb_rate_limit/.test(sql)) {
    const resultado = _rateLimit(sql, replacements);
    if (resultado !== null) return resultado;
  }

  if (/"condominio-bh"\.tb_login_tentativa/.test(sql)) {
    const resultado = _loginTentativa(sql, replacements);
    if (resultado !== null) return resultado;
  }

  // Estado de sessão consultado pelo middleware auth (helpers/sessao.js).
  if (/SELECT id, status, token_version FROM "condominio-bh"\."tb-usuarios"/.test(sql)) {
    const usuario = state.usuarios.get(Number(replacements.id));
    return usuario ? [usuario] : [];
  }
  if (/SET token_version = COALESCE\(token_version, 0\) \+ 1/.test(sql)) {
    return [[], 1];
  }

  if (options.type === 'SELECT') {
    return [];
  }
  if (/^\s*INSERT/i.test(sql)) {
    return [[{ id: 1 }], 1];
  }
  return [[], 0];
}

async function transaction() {
  if (delegado) return delegado.transaction();
  const tx = {
    finished: undefined,
    commit: async () => { tx.finished = 'commit'; },
    rollback: async () => { tx.finished = 'rollback'; }
  };
  return tx;
}

module.exports = {
  query,
  transaction,
  authenticate: async () => {},
  // helpers de teste
  _fake: { state, on, reset, bloquearLogin, setUsuarioSessao, callsMatching, delegarPara: (instancia) => { delegado = instancia; } }
};

