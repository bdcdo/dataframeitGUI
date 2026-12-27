import {
  coderKey,
  planReopening,
  type CodedResponse,
  type CodingTask,
  type CodingTaskState,
  type ReopenPlan,
  type ReopenRequest,
} from "@/lib/reopened-questions";
import { fetchAllAfterId, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import type { SupabaseServerClient } from "@/lib/supabase/server";
import type { PydanticField } from "@/lib/types";

type TaskRow = CodingTask & { documents: { excluded_at: string | null } };
type ResponseRow = CodedResponse & { id: string; document_id: string; respondent_id: string | null };

export interface LoadedCodingTask extends CodingTaskState {
  /** Documento arquivado: a marca vale se ele voltar, mas não entra na contagem. */
  isArchived: boolean;
}

/** As tarefas de codificação da rodada corrente, com a resposta de cada uma. */
export async function loadCodingTasks(
  client: SupabaseServerClient,
  projectId: string,
  roundId: string | null,
): Promise<LoadedCodingTask[]> {
  if (!roundId) return [];
  const [tasks, responses, members] = await Promise.all([
    fetchAllAfterId<TaskRow>(() =>
      client
        .from("assignments")
        .select("id, document_id, user_id, reopened_fields, documents!inner(excluded_at)")
        .eq("project_id", projectId)
        .eq("type", "codificacao")
        .eq("round_id", roundId) as never,
    ),
    fetchAllAfterId<ResponseRow>(() =>
      client
        .from("responses")
        .select("id, document_id, respondent_id, answers, answer_field_hashes, is_partial, updated_at")
        .eq("project_id", projectId)
        .eq("respondent_type", "humano")
        .eq("round_id", roundId)
        .eq("is_latest", true),
    ),
    fetchAllAfterId<{ id: string; user_id: string | null }>(() =>
      client.from("project_members").select("id, user_id").eq("project_id", projectId),
    ),
  ]);
  const responseByCoder = new Map(
    rowsOrThrow("responses", responses).map((row) => [coderKey(row.document_id, row.respondent_id), row]),
  );
  const memberIds = new Set(rowsOrThrow("project_members", members).map((member) => member.user_id));
  return rowsOrThrow("assignments", tasks).map((task) => ({
    task,
    response: responseByCoder.get(coderKey(task.document_id, task.user_id)) ?? null,
    isMember: memberIds.has(task.user_id),
    isArchived: task.documents.excluded_at !== null,
  }));
}

async function hasReopenedTask(client: SupabaseServerClient, projectId: string, roundId: string) {
  const tasks = rowsOrThrow("assignments", await client
    .from("assignments")
    .select("id")
    .eq("project_id", projectId)
    .eq("type", "codificacao")
    .eq("round_id", roundId)
    .neq("reopened_fields", "{}")
    .limit(1));
  return tasks.length > 0;
}

/**
 * O que o save do formulário muda nas perguntas em aberto. `null`: nenhuma foi
 * pedida e nenhuma está em aberto, e as codificações nem são lidas.
 */
export async function loadReopenPlan(
  client: SupabaseServerClient,
  projectId: string,
  roundId: string | null,
  fields: PydanticField[],
  request: ReopenRequest,
): Promise<ReopenPlan | null> {
  if (!roundId) return null;
  if (request.asked.length === 0 && !(await hasReopenedTask(client, projectId, roundId))) return null;
  return planReopening(fields, await loadCodingTasks(client, projectId, roundId), request);
}
