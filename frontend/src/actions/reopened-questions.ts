"use server";

import { revalidatePath } from "next/cache";
import { requireCoordinator } from "@/lib/auth";
import { countOutdated, planReopening, type OutdatedCount, type ReopenRequest } from "@/lib/reopened-questions";
import { loadCodingTasks } from "@/lib/server/coding-tasks";
import { concludeSettledComparisons } from "@/lib/server/compare-assignment-sync";
import { retryStaleWrite } from "@/lib/server/retry-stale-write";
import { caughtErrorCopy } from "@/lib/server-error";
import { rowOrThrow } from "@/lib/supabase/fetch-all-paged";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";
import { createSupabaseServer, type SupabaseServerClient } from "@/lib/supabase/server";
import type { PydanticField } from "@/lib/types";

export interface OutdatedQuestion extends OutdatedCount {
  name: string;
  description: string;
}

const ONLY_COORDINATORS = "Apenas coordenadores podem pedir respostas de novo.";

interface ProjectRow {
  pydantic_fields: PydanticField[] | null;
  schema_revision: number;
  current_round_id: string | null;
}

async function loadProjectCodings(supabase: SupabaseServerClient, projectId: string) {
  const project = rowOrThrow<ProjectRow>("projects", await supabase
    .from("projects")
    .select("pydantic_fields, schema_revision, current_round_id")
    .eq("id", projectId)
    .maybeSingle<ProjectRow>());
  return {
    fields: project?.pydantic_fields ?? [],
    revision: project?.schema_revision,
    tasks: await loadCodingTasks(supabase, projectId, project?.current_round_id ?? null),
  };
}

/** As perguntas que mudaram depois de respondidas, já pedidas de novo ou não. */
export async function previewOutdatedQuestions(
  projectId: string,
): Promise<{ questions: OutdatedQuestion[] } | { error: string }> {
  const gate = await requireCoordinator(projectId, ONLY_COORDINATORS);
  if (!gate.ok) return { error: gate.error };
  try {
    const { fields, tasks } = await loadProjectCodings(await createSupabaseServer(), projectId);
    const counts = countOutdated(fields, tasks.filter((state) => !state.isArchived));
    return {
      questions: fields.flatMap(({ name, description }) =>
        counts[name] ? [{ name, description, ...counts[name] }] : [],
      ),
    };
  } catch (e) {
    return { error: caughtErrorCopy("[reopened-questions] contagem falhou", e, "Não foi possível contar as respostas desatualizadas.") };
  }
}

/**
 * Reabre as perguntas `asked` para quem as respondeu numa versão anterior e retira
 * o pedido das `kept`. Devolve quantas codificações ganharam pergunta em aberto.
 */
export async function requestOutdatedQuestions(
  projectId: string,
  request: ReopenRequest,
): Promise<{ codings: number } | { error: string }> {
  const gate = await requireCoordinator(projectId, ONLY_COORDINATORS);
  if (!gate.ok) return { error: gate.error };
  try {
    const supabase = await createSupabaseServer();
    const { codings, documentIds } = await retryStaleWrite("[reopened-questions]", async () => {
      const { fields, revision, tasks } = await loadProjectCodings(supabase, projectId);
      const plan = planReopening(fields, tasks, request);
      const { error } = await supabase.rpc("request_reopened_questions", {
        p_project_id: projectId,
        p_expected_revision: revision,
        p_plan: plan,
      });
      if (error) throw new PostgrestWriteError(error);
      // A mesma conta do diálogo: documento arquivado e marca que só saiu não entram.
      const marks = new Map(tasks.flatMap(({ task, isArchived }) => (isArchived ? [] : [[task.id, new Set(task.reopened_fields)]])));
      const updated = new Set(plan.updates.map(({ id }) => id));
      const codings = plan.updates.filter(({ id, reopened_fields }) => {
        const before = marks.get(id);
        return before && reopened_fields.some((name) => !before.has(name));
      }).length;
      return { codings, documentIds: [...new Set(tasks.flatMap(({ task }) => (updated.has(task.id) ? [task.document_id] : [])))] };
    });
    // Retirar o pedido conclui a codificação sem envio nenhum, e a comparação que a
    // esperava pode já não ter o que resolver.
    await concludeSettledComparisons(supabase, projectId, documentIds);
    revalidatePath(`/projects/${projectId}/analyze/code`);
    revalidatePath(`/projects/${projectId}/analyze/compare`);
    revalidatePath(`/projects/${projectId}/config`, "layout");
    return { codings };
  } catch (e) {
    return { error: caughtErrorCopy("[reopened-questions] pedido falhou", e, "Não foi possível reabrir as perguntas. Tente novamente.") };
  }
}
