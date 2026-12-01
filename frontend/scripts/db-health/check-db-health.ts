/**
 * check-db-health.ts — vigia de saúde do Postgres de produção (`npm run db:health`).
 *
 * Lê estatísticas do banco por SQL pela Management API do Supabase, o mesmo
 * caminho da medição do incidente de 2026-08-20 (#708), e reprova quando passa
 * dos limites de `health.ts`. Roda local (com frontend/.env.local ou
 * SUPABASE_ENV_PATH) e de hora em hora no workflow `db-vigia.yml`.
 *
 * Só leitura, garantido pelo servidor e não por disciplina: o endpoint
 * `/database/query/read-only` executa como `supabase_read_only_user` com
 * `transaction_read_only = on`, e um UPDATE ali volta "cannot execute UPDATE
 * in a read-only transaction". As consultas também só leem views de
 * estatística (`pg_stat_*`), nunca tabelas do app.
 *
 * Saída: 0 com tudo dentro dos limites, 1 com limite estourado, 2 quando não
 * foi possível medir (variável faltando, API fora, token inválido).
 */

import { loadEnv } from "../comentarios-relatorio/load-env";
import {
  evaluateHealth,
  formatReport,
  LIMITS,
  type Backend,
  type Statement,
  type XactSample,
} from "./health";

const XACT_SQL = `
select xact_commit as commits, xact_rollback as rollbacks, clock_timestamp() as at,
  (select coalesce(sum(total_exec_time), 0) from extensions.pg_stat_statements) as exec_ms
from pg_stat_database where datname = current_database()`;

// Ativa conta desde o início da consulta; ociosa em transação, desde o início
// da transação, que é o que segura locks.
const BACKENDS_SQL = `
select pid, usename, application_name, state, query_id::text as query_id, left(query, 500) as query,
  extract(epoch from clock_timestamp() - case when state = 'active' then query_start else xact_start end)::float8 as seconds
from pg_stat_activity
where backend_type = 'client backend' and pid <> pg_backend_pid() and state <> 'idle'`;

const CONNECTIONS_SQL = `
select (select count(*) from pg_stat_activity where backend_type = 'client backend') as used,
  current_setting('max_connections')::int as max`;

const STATEMENTS_SQL = `
select queryid::text as query_id, calls, total_exec_time, mean_exec_time, left(query, 500) as query,
  (select stats_reset from extensions.pg_stat_statements_info) as since
from extensions.pg_stat_statements order by total_exec_time desc limit ${LIMITS.topStatements}`;

class MeasurementError extends Error {}

function projectRef(): string {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const ref = url ? new URL(url).hostname.split(".")[0] : "";
  if (!ref || !process.env.SUPABASE_ACCESS_TOKEN) {
    throw new MeasurementError(
      "Faltam NEXT_PUBLIC_SUPABASE_URL e/ou SUPABASE_ACCESS_TOKEN (frontend/.env.local ou SUPABASE_ENV_PATH).",
    );
  }
  return ref;
}

async function query<T>(ref: string, sql: string): Promise<T[]> {
  const response = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query/read-only`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.SUPABASE_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query: sql }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new MeasurementError(`Management API respondeu ${response.status}: ${text.slice(0, 500)}`);
  }
  const body: unknown = await response.json();
  if (!Array.isArray(body)) {
    throw new MeasurementError(`Management API devolveu formato inesperado: ${JSON.stringify(body).slice(0, 500)}`);
  }
  return body as T[];
}

async function xactSample(ref: string): Promise<XactSample> {
  const [row] = await query<{ commits: number; rollbacks: number; at: string; exec_ms: number }>(ref, XACT_SQL);
  if (!row) throw new MeasurementError("pg_stat_database não tem linha para o banco corrente.");
  return {
    commits: Number(row.commits),
    rollbacks: Number(row.rollbacks),
    at: new Date(row.at).toISOString(),
    execMs: Number(row.exec_ms),
  };
}

async function main(): Promise<number> {
  loadEnv();
  const ref = projectRef();
  const before = await xactSample(ref);
  await new Promise((resolve) => setTimeout(resolve, LIMITS.windowSeconds * 1000));
  const [after, backendRows, [connections], statementRows] = await Promise.all([
    xactSample(ref),
    query<{
      pid: number;
      usename: string | null;
      application_name: string | null;
      state: string;
      query_id: string | null;
      query: string;
      seconds: number | null;
    }>(ref, BACKENDS_SQL),
    query<{ used: number; max: number }>(ref, CONNECTIONS_SQL),
    query<{
      query_id: string;
      calls: number;
      total_exec_time: number;
      mean_exec_time: number;
      query: string;
      since: string | null;
    }>(ref, STATEMENTS_SQL),
  ]);
  const backends: Backend[] = backendRows.map((b) => ({
    pid: b.pid,
    usename: b.usename,
    applicationName: b.application_name,
    state: b.state,
    seconds: b.seconds ?? 0,
    queryId: b.query_id,
    query: b.query,
  }));
  const statements: Statement[] = statementRows.map((s) => ({
    queryId: s.query_id,
    calls: Number(s.calls),
    totalMs: Number(s.total_exec_time),
    meanMs: Number(s.mean_exec_time),
    query: s.query,
  }));
  const result = evaluateHealth({
    before,
    after,
    backends,
    connections: { used: Number(connections?.used), max: Number(connections?.max) },
    statements,
    statementsSince: statementRows[0]?.since ?? null,
  });
  // No Actions o log é público (repositório público): sem texto de consulta.
  console.log(formatReport(result, { redact: process.env.GITHUB_ACTIONS === "true" }));
  return result.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`Saúde do Postgres: não foi possível medir — ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  },
);
