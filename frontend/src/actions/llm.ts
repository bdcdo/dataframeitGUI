"use server";

import { createSupabaseServer } from "@/lib/supabase/server";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";
import { rowOrThrow } from "@/lib/supabase/fetch-all-paged";
import { caughtErrorCopy } from "@/lib/server-error";
import { MISSING_ANSWERS_FILTER } from "@/lib/llm-coverage";

export interface LlmRunRecord {
  id: string;
  job_id: string;
  status: "running" | "completed" | "error";
  phase: string | null;
  llm_provider: string | null;
  llm_model: string | null;
  filter_mode: string | null;
  document_count: number | null;
  progress: number;
  total: number;
  error_message: string | null;
  error_type: string | null;
  error_traceback: string | null;
  started_at: string;
  completed_at: string | null;
  // NOT NULL desde 20260811120000_llm_runs_round_id.sql.
  round_id: string;
}

export async function getLlmRuns(
  projectId: string,
  limit = 20
): Promise<LlmRunRecord[]> {
  const supabase = await createSupabaseServer();

  const { data, error } = await supabase
    .from("llm_runs")
    .select(
      "id, job_id, status, phase, llm_provider, llm_model, filter_mode, " +
        "document_count, progress, total, error_message, " +
        "error_type, error_traceback, started_at, completed_at, " +
        "round_id"
    )
    .eq("project_id", projectId)
    .order("started_at", { ascending: false })
    .limit(limit);

  if (error) throw new PostgrestWriteError(error);

  return (data ?? []) as unknown as LlmRunRecord[];
}

/**
 * Runs em curso do projeto, para o badge "LLM em execução". Só conta run com
 * heartbeat nos últimos 10 minutos: o processo do CLI local pode morrer sem
 * fechar a run (terminal fechado, `kill -9`), e só a próxima execução do
 * projeto a marca como abandonada (`mark_stale_runs_as_error`, mesmo corte).
 */
export async function getRunningLlmCount(projectId: string): Promise<number> {
  const supabase = await createSupabaseServer();
  const heartbeatCutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const { count, error } = await supabase
    .from("llm_runs")
    .select("id", { count: "exact", head: true })
    .eq("project_id", projectId)
    .eq("status", "running")
    .gt("heartbeat_at", heartbeatCutoff);
  if (error) throw new PostgrestWriteError(error);
  return count ?? 0;
}

export async function getLlmRunStats(
  jobId: string
): Promise<{ current: number; partial: number }> {
  const supabase = await createSupabaseServer();
  // Usa is_partial (imutável) em vez de is_latest para distinguir complete vs
  // partial. is_latest muda quando uma run posterior roda nos mesmos docs, o
  // que inflaria artificialmente a contagem de parciais de runs antigas.
  const [
    { count: total, error: totalError },
    { count: partial, error: partialError },
  ] = await Promise.all([
    supabase
      .from("responses")
      .select("id", { count: "exact", head: true })
      .eq("llm_job_id", jobId),
    supabase
      .from("responses")
      .select("id", { count: "exact", head: true })
      .eq("llm_job_id", jobId)
      .or(MISSING_ANSWERS_FILTER),
  ]);
  if (totalError) throw new PostgrestWriteError(totalError);
  if (partialError) throw new PostgrestWriteError(partialError);
  return { current: (total ?? 0) - (partial ?? 0), partial: partial ?? 0 };
}

export interface LlmResponseRecord {
  id: string;
  document_id: string;
  llm_job_id: string | null;
  is_latest: boolean;
  is_partial: boolean;
  answers: Record<string, unknown>;
  respondent_name: string | null;
  created_at: string;
  // Diagnostico por documento gravado pelo backend quando a resposta saiu
  // vazia, parcial ou com erro do dataframeit. Null quando a resposta foi
  // integra. Ver migration 20260504000002_responses_llm_error.sql.
  llm_error: string | null;
  document: {
    id: string;
    title: string | null;
    external_id: string | null;
  } | null;
}

export async function getLlmResponsesForProject(
  projectId: string,
  options: { jobId?: string; limit?: number; offset?: number } = {}
): Promise<LlmResponseRecord[]> {
  const supabase = await createSupabaseServer();
  const limit = options.limit ?? 200;
  const offset = options.offset ?? 0;

  let query = supabase
    .from("responses")
    .select(
      "id, document_id, llm_job_id, is_latest, is_partial, answers, " +
        "respondent_name, created_at, llm_error, " +
        "documents(id, title, external_id)"
    )
    .eq("project_id", projectId)
    .eq("respondent_type", "llm")
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);

  if (options.jobId) query = query.eq("llm_job_id", options.jobId);

  const { data, error } = await query;

  if (error) throw new PostgrestWriteError(error);

  return ((data ?? []) as unknown as Array<{
    id: string;
    document_id: string;
    llm_job_id: string | null;
    is_latest: boolean;
    is_partial: boolean;
    answers: Record<string, unknown> | null;
    respondent_name: string | null;
    created_at: string;
    llm_error: string | null;
    documents:
      | { id: string; title: string | null; external_id: string | null }
      | null;
  }>).map((r) => ({
    id: r.id,
    document_id: r.document_id,
    llm_job_id: r.llm_job_id,
    is_latest: r.is_latest,
    is_partial: r.is_partial,
    answers: r.answers ?? {},
    respondent_name: r.respondent_name,
    created_at: r.created_at,
    llm_error: r.llm_error,
    document: r.documents,
  }));
}

/** O que a linha de uma resposta mostra quando aberta. */
export interface LlmResponseContent {
  answers: Record<string, unknown>;
  justifications: Record<string, string> | null;
  llm_error: string | null;
}

export async function getLlmResponseContent(
  projectId: string,
  responseId: string,
): Promise<{ value?: LlmResponseContent; error?: string }> {
  try {
    const supabase = await createSupabaseServer();
    const row = rowOrThrow<LlmResponseContent>(
      "[llm] conteúdo da resposta",
      await supabase
        .from("responses")
        .select("answers, justifications, llm_error")
        .eq("project_id", projectId)
        .eq("id", responseId)
        .maybeSingle(),
    );
    if (!row) return { error: "Esta resposta não existe mais. Recarregue a página." };
    return {
      value: {
        answers: row.answers ?? {},
        justifications: row.justifications,
        llm_error: row.llm_error,
      },
    };
  } catch (e) {
    return {
      error: caughtErrorCopy("[llm] conteúdo da resposta", e, "Não foi possível carregar a resposta. Feche e abra para tentar de novo."),
    };
  }
}
