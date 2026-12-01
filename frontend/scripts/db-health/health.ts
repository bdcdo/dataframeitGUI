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

type Limits = typeof LIMITS;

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

interface Statement {
  queryId: string;
  calls: number;
  totalMs: number;
  meanMs: number;
  query: string;
}

export interface HealthSnapshot {
  /**
   * Leitura gravada pela passada anterior do workflow; ausente na primeira e na
   * execução local. A janela de 60 s numa passada por hora só vê 1/60 do
   * tempo, e um laço de 20 min entre duas passadas passaria: o delta desde
   * esta leitura é avaliado com os mesmos limites de taxa e fração.
   */
  previous?: XactSample | null;
  before: XactSample;
  after: XactSample;
  backends: Backend[];
  connections: { used: number; max: number };
  statements: Statement[];
  /** Desde quando `pg_stat_statements` acumula (ISO 8601), ou null. */
  statementsSince: string | null;
}

interface Check {
  name: string;
  ok: boolean;
  summary: string;
  /** Linhas de detalhe (backends envolvidos), só quando reprova. */
  details: Backend[];
}

/** Núcleos ocupados em execução num intervalo (informativo). */
interface ExecLoad {
  label: string;
  cores: number;
}

interface HealthResult {
  ok: boolean;
  checks: Check[];
  /** Soma de total_exec_time dividida pelo intervalo; inclui espera, não é só CPU. */
  execLoad: ExecLoad[];
  statements: Statement[];
  statementsSince: string | null;
}

const fmt = (n: number, digits = 2) =>
  n.toLocaleString("pt-BR", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const pct = (n: number) => `${fmt(n * 100, 1)}%`;

const elapsedSeconds = (from: XactSample, to: XactSample) => (Date.parse(to.at) - Date.parse(from.at)) / 1000;

/** Intervalo sem contador que volta (reset das estatísticas) nem relógio parado. */
const validInterval = (from: XactSample, to: XactSample) =>
  elapsedSeconds(from, to) > 0 && to.commits >= from.commits && to.rollbacks >= from.rollbacks;

function rollbackCheck(name: string, from: XactSample, to: XactSample, limits: Limits): Check {
  const seconds = elapsedSeconds(from, to);
  const commits = to.commits - from.commits;
  const rollbacks = to.rollbacks - from.rollbacks;
  const rate = rollbacks / seconds;
  const share = commits + rollbacks === 0 ? 0 : rollbacks / (commits + rollbacks);
  const span = seconds >= 120 ? `${fmt(seconds / 60, 0)} min` : `${fmt(seconds, 0)} s`;
  return {
    name,
    ok: !(rate >= limits.rollbacksPerSecond && share >= limits.rollbackShare),
    summary:
      `${fmt(rate)} rollback/s e ${fmt(commits / seconds)} commit/s em ${span} ` +
      `(${pct(share)} das transações; reprova com >= ${limits.rollbacksPerSecond}/s e >= ${pct(limits.rollbackShare)})`,
    details: [],
  };
}

const execCores = (from: XactSample, to: XactSample) =>
  Math.max(to.execMs - from.execMs, 0) / (elapsedSeconds(from, to) * 1000);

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

/** Rollbacks na janela e, havendo leitura anterior, desde ela; mais a carga de execução de cada intervalo. */
function transactionChecks(
  { previous, before, after }: HealthSnapshot,
  limits: Limits,
): { checks: Check[]; execLoad: ExecLoad[] } {
  const checks: Check[] = [];
  const execLoad: ExecLoad[] = [];
  // A janela é medida agora, então inválida reprova em vez de passar com zero.
  const windowName = "taxa de rollback na janela";
  if (validInterval(before, after)) {
    checks.push(rollbackCheck(windowName, before, after, limits));
    execLoad.push({ label: `na janela de ${fmt(elapsedSeconds(before, after), 0)} s`, cores: execCores(before, after) });
  } else {
    checks.push({
      name: windowName,
      ok: false,
      summary: `medição inválida: ${after.commits - before.commits} commits e ${after.rollbacks - before.rollbacks} rollbacks em ${fmt(elapsedSeconds(before, after), 1)} s (contadores zerados entre as leituras?)`,
      details: [],
    });
  }
  if (!previous) return { checks, execLoad };
  // A leitura anterior pode anteceder um reset das estatísticas ou um restart
  // do banco, que zeram os contadores: aí não há delta a avaliar, e não é falha.
  const name = "taxa de rollback desde a passada anterior";
  if (validInterval(previous, after)) {
    checks.push(rollbackCheck(name, previous, after, limits));
    execLoad.push({ label: `desde a passada anterior (${previous.at.slice(0, 16).replace("T", " ")} UTC)`, cores: execCores(previous, after) });
  } else {
    checks.push({ name, ok: true, summary: `contadores zerados desde ${previous.at} (reset ou restart do banco); sem delta a avaliar`, details: [] });
  }
  return { checks, execLoad };
}

function connectionCheck({ used, max }: HealthSnapshot["connections"], limits: Limits): Check {
  const share = max > 0 ? used / max : 1;
  return {
    name: "conexões",
    ok: share < limits.connectionShare,
    summary: `${used} de ${max} (${pct(share)}; reprova com >= ${pct(limits.connectionShare)})`,
    details: [],
  };
}

export function evaluateHealth(snapshot: HealthSnapshot, limits: Limits = LIMITS): HealthResult {
  const { checks, execLoad } = transactionChecks(snapshot, limits);
  checks.push(
    backendCheck("consultas presas", snapshot.backends, (s) => s === "active", limits.activeQueryMinutes),
    backendCheck(
      "transações ociosas abertas",
      snapshot.backends,
      (s) => s.startsWith("idle in transaction"),
      limits.idleInTransactionMinutes,
    ),
    connectionCheck(snapshot.connections, limits),
  );
  return {
    ok: checks.every((c) => c.ok),
    checks,
    execLoad,
    statements: snapshot.statements,
    statementsSince: snapshot.statementsSince,
  };
}

/**
 * Leitura de `pg_stat_database` vinda da API ou do arquivo de estado da
 * passada anterior; `null` quando a forma não bate, para o chamador decidir.
 */
export function parseSample(raw: unknown): XactSample | null {
  if (typeof raw !== "object" || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const at = typeof row.at === "string" ? Date.parse(row.at) : NaN;
  const sample = {
    commits: Number(row.commits),
    rollbacks: Number(row.rollbacks),
    at: Number.isFinite(at) ? new Date(at).toISOString() : "",
    execMs: Number(row.execMs ?? row.exec_ms),
  };
  return [at, sample.commits, sample.rollbacks, sample.execMs].every(Number.isFinite) ? sample : null;
}

/** Contagem de conexões da API; `null` sem linha ou com `max` não positivo (vira "não foi possível medir"). */
export function parseConnections(raw: unknown): HealthSnapshot["connections"] | null {
  const row = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const connections = { used: Number(row.used), max: Number(row.max) };
  return Number.isFinite(connections.used) && connections.max > 0 ? connections : null;
}

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

function formatBackend(b: Backend, redact: boolean): string {
  const who = `pid ${b.pid}, ${b.usename ?? "?"}${b.applicationName ? ` (${b.applicationName})` : ""}`;
  const what = redact ? `query_id ${b.queryId ?? "?"}` : oneLine(b.query, 120);
  return `       - ${fmt(b.seconds / 60, 1)} min, ${b.state}, ${who}: ${what}`;
}

function formatStatements({ statements, statementsSince }: HealthResult, redact: boolean): string[] {
  if (statements.length === 0) return [];
  const since = statementsSince ? ` (acumulado desde ${statementsSince.slice(0, 10)})` : "";
  return [
    "",
    `Top ${statements.length} de pg_stat_statements por total_exec_time${since}, só informativo:`,
    ...statements.map(
      (s) =>
        `  ${fmt(s.totalMs / 1000, 0).padStart(9)} s  ${s.calls.toLocaleString("pt-BR").padStart(12)} chamadas  ` +
        `${fmt(s.meanMs, 1).padStart(9)} ms/chamada  queryid ${s.queryId}${redact ? "" : `  ${oneLine(s.query, 100)}`}`,
    ),
  ];
}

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
    lines.push(...check.details.map((b) => formatBackend(b, redact)));
  }
  if (result.execLoad.length > 0) {
    lines.push("", "Execução em núcleos (soma de total_exec_time / intervalo; inclui espera, não é só CPU):");
    lines.push(...result.execLoad.map((load) => `  ${fmt(load.cores, 3)} ${load.label}`));
  }
  lines.push(...formatStatements(result, redact));
  return lines.join("\n");
}
