/**
 * health.ts — avaliação pura da saúde do Postgres de produção.
 *
 * Recebe as leituras que `check-db-health.ts` faz pela Management API e decide,
 * sem rede, o que reprova. Os limites ficam todos em `LIMITS`, cada um com o
 * porquê do valor; calibrados contra a leitura de produção de 2026-12-01 e
 * contra o incidente de CPU de 2026-08-20 (#706, #708).
 */

export const LIMITS = {
  /**
   * Intervalo entre as duas leituras de `pg_stat_database`. Os contadores são
   * cumulativos desde o último reset (o de produção já carrega 32 milhões de
   * rollbacks do incidente), então só o delta numa janela diz o que acontece
   * agora. 60 s dá ~36 transações num dia comum, o bastante para o delta não
   * ser ruído, e cabe com folga num job de minuto.
   */
  windowSeconds: 60,
  /**
   * Rollbacks por segundo a partir dos quais a janela reprova (se a fração
   * abaixo também passar). Em 2026-12-01 o banco fez 0,03 rollback/s e
   * 0,6 commit/s; no incidente, 1.695 rollbacks/s. 1/s é 30 vezes o normal e
   * mais que o tráfego total de um dia comum: só um laço de retry ou uma
   * escrita em massa que falha chega lá.
   */
  rollbacksPerSecond: 1,
  /**
   * Fração rollback/(commit+rollback) que acompanha a taxa acima. A taxa sozinha
   * reprovaria uma importação legítima com muitas transações e algumas falhas;
   * a fração sozinha reprovaria 2 rollbacks contra 1 commit numa madrugada.
   * Juntas pedem volume e predominância de falha. Hoje: 5%; no incidente,
   * 99,99% (1.695 contra 0,2 commit/s).
   */
  rollbackShare: 0.5,
  /**
   * Consulta em `active` há mais que isto reprova. O `statement_timeout` global
   * é de 2 min (e o de `authenticated`/`anon` é menor), então passar de 5 min
   * exige um papel sem timeout — o que nenhuma consulta do app deveria ter.
   */
  activeQueryMinutes: 5,
  /**
   * Transação aberta e ociosa há mais que isto reprova. Produção roda com
   * `idle_in_transaction_session_timeout = 0`: nada a encerra, e ela segura
   * locks e impede o vacuum até alguém agir. O app não abre transação
   * interativa (PostgREST fecha cada requisição), então 5 min já é vazamento.
   */
  idleInTransactionMinutes: 5,
  /**
   * Fração de `max_connections` ocupada por backends de cliente a partir da
   * qual reprova. Em 2026-12-01: 17 de 120 (14%). Com 80% ainda sobram ~24
   * conexões para o Supabase operar e para alguém investigar.
   */
  connectionShare: 0.8,
  /** Quantas consultas de `pg_stat_statements` o relatório lista (não reprova). */
  topStatements: 10,
} as const;

export type Limits = typeof LIMITS;

/** Uma leitura de `pg_stat_database` (e da soma de `total_exec_time`). */
export interface XactSample {
  commits: number;
  rollbacks: number;
  /** Instante da leitura (ISO 8601), do relógio do banco. */
  at: string;
  /** Soma de `total_exec_time` (ms) em `pg_stat_statements` no instante. */
  execMs: number;
}

/** Backend de cliente fora de `idle`, de `pg_stat_activity`. */
export interface Backend {
  pid: number;
  usename: string | null;
  applicationName: string | null;
  state: string;
  /** Há quantos segundos a consulta (ativa) ou a transação (ociosa) começou. */
  seconds: number;
  queryId: string | null;
  query: string;
}

export interface Statement {
  queryId: string;
  calls: number;
  totalMs: number;
  meanMs: number;
  query: string;
}

export interface HealthSnapshot {
  before: XactSample;
  after: XactSample;
  backends: Backend[];
  connections: { used: number; max: number };
  statements: Statement[];
  /** Desde quando `pg_stat_statements` acumula (ISO 8601), ou null. */
  statementsSince: string | null;
}

export interface Check {
  name: string;
  ok: boolean;
  summary: string;
  /** Linhas de detalhe (backends envolvidos), só quando reprova. */
  details: Backend[];
}

export interface HealthResult {
  ok: boolean;
  checks: Check[];
  windowSeconds: number;
  /** Núcleos de CPU-equivalentes gastos em execução na janela (informativo). */
  execCores: number;
  statements: Statement[];
  statementsSince: string | null;
}

const fmt = (n: number, digits = 2) =>
  n.toLocaleString("pt-BR", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const pct = (n: number) => `${fmt(n * 100, 1)}%`;

function rollbackCheck(before: XactSample, after: XactSample, limits: Limits): Check & { seconds: number } {
  const seconds = (Date.parse(after.at) - Date.parse(before.at)) / 1000;
  const commits = after.commits - before.commits;
  const rollbacks = after.rollbacks - before.rollbacks;
  const name = "taxa de rollback";
  // Contador que volta (reset das estatísticas entre as leituras) ou relógio
  // que não anda tornam a janela inválida: reprova em vez de passar com zero.
  if (!(seconds > 0) || commits < 0 || rollbacks < 0) {
    return {
      name,
      ok: false,
      summary: `medição inválida: ${commits} commits e ${rollbacks} rollbacks em ${fmt(seconds, 1)} s (contadores zerados entre as leituras?)`,
      details: [],
      seconds: Math.max(seconds, 0),
    };
  }
  const rate = rollbacks / seconds;
  const share = commits + rollbacks === 0 ? 0 : rollbacks / (commits + rollbacks);
  const ok = !(rate >= limits.rollbacksPerSecond && share >= limits.rollbackShare);
  return {
    name,
    ok,
    summary:
      `${fmt(rate)} rollback/s e ${fmt(commits / seconds)} commit/s em ${fmt(seconds, 0)} s ` +
      `(${pct(share)} das transações; reprova com >= ${limits.rollbacksPerSecond}/s e >= ${pct(limits.rollbackShare)})`,
    details: [],
    seconds,
  };
}

function backendCheck(
  name: string,
  backends: Backend[],
  matches: (state: string) => boolean,
  minutes: number,
): Check {
  const stuck = backends
    .filter((b) => matches(b.state) && b.seconds >= minutes * 60)
    .sort((a, b) => b.seconds - a.seconds);
  return {
    name,
    ok: stuck.length === 0,
    summary: stuck.length === 0 ? `nenhuma há >= ${minutes} min` : `${stuck.length} há >= ${minutes} min`,
    details: stuck,
  };
}

export function evaluateHealth(snapshot: HealthSnapshot, limits: Limits = LIMITS): HealthResult {
  const { seconds, ...rollbacks } = rollbackCheck(snapshot.before, snapshot.after, limits);
  const { used, max } = snapshot.connections;
  const share = max > 0 ? used / max : 1;
  const checks: Check[] = [
    rollbacks,
    backendCheck("consultas presas", snapshot.backends, (s) => s === "active", limits.activeQueryMinutes),
    backendCheck(
      "transações ociosas abertas",
      snapshot.backends,
      (s) => s.startsWith("idle in transaction"),
      limits.idleInTransactionMinutes,
    ),
    {
      name: "conexões",
      ok: share < limits.connectionShare,
      summary: `${used} de ${max} (${pct(share)}; reprova com >= ${pct(limits.connectionShare)})`,
      details: [],
    },
  ];
  const execMs = snapshot.after.execMs - snapshot.before.execMs;
  return {
    ok: checks.every((c) => c.ok),
    checks,
    windowSeconds: seconds,
    execCores: seconds > 0 && execMs > 0 ? execMs / (seconds * 1000) : 0,
    statements: snapshot.statements.slice(0, limits.topStatements),
    statementsSince: snapshot.statementsSince,
  };
}

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * Relatório em texto simples. Com `redact`, nenhum texto de consulta sai: no
 * repositório público, o log do Actions e a issue são públicos, e o texto de
 * `pg_stat_activity` traz valores literais (dado de pesquisa). Sobra o
 * `query_id`, que se cruza com `pg_stat_statements` rodando o script local.
 */
export function formatReport(result: HealthResult, { redact }: { redact: boolean }): string {
  const lines = [`Saúde do Postgres: ${result.ok ? "OK" : "FALHA"}`, ""];
  for (const check of result.checks) {
    lines.push(`${check.ok ? "OK   " : "FALHA"}  ${check.name}: ${check.summary}`);
    for (const b of check.details) {
      const who = `pid ${b.pid}, ${b.usename ?? "?"}${b.applicationName ? ` (${b.applicationName})` : ""}`;
      const what = redact ? `query_id ${b.queryId ?? "?"}` : oneLine(b.query, 120);
      lines.push(`       - ${fmt(b.seconds / 60, 1)} min, ${b.state}, ${who}: ${what}`);
    }
  }
  lines.push(
    "",
    `Execução na janela: ${fmt(result.execCores)} núcleo(s) em média (soma de total_exec_time / ${fmt(result.windowSeconds, 0)} s; inclui espera, não é só CPU).`,
  );
  if (result.statements.length > 0) {
    lines.push(
      "",
      `Top ${result.statements.length} de pg_stat_statements por total_exec_time` +
        (result.statementsSince ? ` (acumulado desde ${result.statementsSince.slice(0, 10)})` : "") +
        ", só informativo:",
    );
    for (const s of result.statements) {
      const text = redact ? "" : `  ${oneLine(s.query, 100)}`;
      lines.push(
        `  ${fmt(s.totalMs / 1000, 0).padStart(9)} s  ${s.calls.toLocaleString("pt-BR").padStart(12)} chamadas  ` +
          `${fmt(s.meanMs, 1).padStart(9)} ms/chamada  queryid ${s.queryId}${text}`,
      );
    }
  }
  return lines.join("\n");
}
