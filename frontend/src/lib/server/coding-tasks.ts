import {
  coderKey,
  planReopening,
  type CodedResponse,
  type CodingTask,
  type CodingTaskState,
  type ReopenPlan,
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

async function readTasks(client: SupabaseServerClient, projectId: string, roundId: string): Promise<TaskRow[]> {
  return rowsOrThrow("assignments", await fetchAllAfterId<TaskRow>(() =>
    client
      .from("assignments")
      .select("id, document_id, user_id, reopened_fields, documents!inner(excluded_at)")
      .eq("project_id", projectId)
      .eq("type", "codificacao")
      .eq("round_id", roundId) as never,
  ));
}

async function readCodings(client: SupabaseServerClient, projectId: string, roundId: string) {
  const [responses, members] = await Promise.all([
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
  return { responseByCoder, memberIds };
}

function joinCodings(
  tasks: readonly TaskRow[],
  { responseByCoder, memberIds }: Awaited<ReturnType<typeof readCodings>>,
): LoadedCodingTask[] {
  return tasks.map((task) => ({
    task,
    response: responseByCoder.get(coderKey(task.document_id, task.user_id)) ?? null,
    isMember: memberIds.has(task.user_id),
    isArchived: task.documents.excluded_at !== null,
  }));
}

/** As tarefas de codificação da rodada corrente, com a resposta de cada uma. */
export async function loadCodingTasks(
  client: SupabaseServerClient,
  projectId: string,
  roundId: string | null,
): Promise<LoadedCodingTask[]> {
  if (!roundId) return [];
  const [tasks, codings] = await Promise.all([
    readTasks(client, projectId, roundId),
    readCodings(client, projectId, roundId),
  ]);
  return joinCodings(tasks, codings);
}

/**
 * O que o save do formulário muda nas perguntas em aberto. `null`: nenhuma foi
 * pedida e nenhuma está em aberto, e as respostas nem são lidas.
 */
export async function loadReopenPlan(
  client: SupabaseServerClient,
  projectId: string,
  roundId: string | null,
  fields: PydanticField[],
  asked: readonly string[],
): Promise<ReopenPlan | null> {
  if (!roundId) return null;
  const tasks = await readTasks(client, projectId, roundId);
  if (asked.length === 0 && tasks.every((task) => task.reopened_fields.length === 0)) return null;
  return planReopening(fields, joinCodings(tasks, await readCodings(client, projectId, roundId)), asked);
}
