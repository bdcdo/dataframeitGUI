import "server-only";

import type { SupabaseServerClient } from "@/lib/supabase/server";
import type { ComparisonCandidate } from "@/lib/comparison-set";
import { groupValueEquivalencesByField, type ValueEquivalence } from "@/lib/equivalence";
import { STALE_STATE_SQLSTATE } from "@/lib/pg-errors";
import { rowOrThrow, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";
import { fetchProjectValueEquivalences } from "@/lib/server/value-equivalence-query";
import {
  COMPARE_PROJECT_SELECT,
  COMPARE_RESPONSE_SELECT,
  compareFieldsToResolve,
  type CompareCell,
  type CompareProjectRow,
} from "@/lib/server/compare-assignment-sync";

type SyncProjectRow = CompareProjectRow & { current_round_id: string | null; schema_revision: number };

/**
 * O `p_comparison` das RPCs da Comparação: os campos que o revisor precisa
 * resolver para concluir o documento, e a leitura de que saíram, que o banco
 * confere. `null`: não há tarefa dele na rodada corrente, ou não há par a
 * comparar, e o status fica como está.
 */
export type ComparisonRead = {
  fields_to_resolve: string[];
  schema_revision: number;
  responses: Record<string, string>;
} | null;

/** As equivalências como ficam depois da ação que está para ser gravada. */
export type EquivalencesAfterWrite = (
  current: ValueEquivalence[],
  responses: readonly ComparisonCandidate[],
) => ValueEquivalence[];

/** O schema do projeto e se o revisor tem comparação do documento na rodada corrente. */
export interface CompareState {
  project: SyncProjectRow | null;
  hasAssignment: boolean;
}

export async function loadCompareState(
  supabase: SupabaseServerClient,
  { projectId, documentId, reviewerId }: CompareCell,
): Promise<CompareState> {
  const [projectRead, assignmentsRead] = await Promise.all([
    supabase
      .from("projects")
      .select(`${COMPARE_PROJECT_SELECT}, current_round_id, schema_revision`)
      .eq("id", projectId)
      .maybeSingle(),
    // Uma linha por rodada em que o revisor comparou o documento.
    supabase
      .from("assignments")
      .select("round_id")
      .eq("project_id", projectId)
      .eq("document_id", documentId)
      .eq("user_id", reviewerId)
      .eq("type", "comparacao")
      .limit(1000),
  ]);
  const project = rowOrThrow("projects", projectRead) as SyncProjectRow | null;
  const roundId = project?.current_round_id;
  return {
    project,
    hasAssignment: rowsOrThrow("assignments", assignmentsRead)
      .some((assignment) => !!roundId && assignment.round_id === roundId),
  };
}

/**
 * Lê o documento e calcula os campos a resolver. Os vereditos ficam com o banco:
 * `sync_own_compare_assignment` os confere na transação que grava o novo.
 *
 * Só a rodada corrente (`projects.current_round_id`) conta, a mesma regra da
 * ressincronização do projeto. Comparação de rodada antiga é histórico:
 * reabri-la chamaria um segundo revisor para a célula que a rodada corrente já
 * cobre, ou bateria no gatilho contra autoarbitragem quando o revisor antigo
 * codificou o documento na rodada corrente.
 */
export async function readComparison(
  supabase: SupabaseServerClient,
  { project, hasAssignment }: CompareState,
  { projectId, documentId }: CompareCell,
  equivalencesAfterWrite: EquivalencesAfterWrite = (current) => current,
): Promise<ComparisonRead> {
  if (!project || !hasAssignment) return null;

  const [responsesRead, equivalences] = await Promise.all([
    supabase
      .from("responses")
      .select(`${COMPARE_RESPONSE_SELECT}, updated_at`)
      .eq("project_id", projectId)
      .eq("document_id", documentId),
    // Equivalência de valor vale no projeto inteiro.
    fetchProjectValueEquivalences(supabase, projectId),
  ]);
  const responses = rowsOrThrow("responses", responsesRead) as unknown as Array<
    ComparisonCandidate & { updated_at: string }
  >;
  const fields = compareFieldsToResolve({
    project,
    responses,
    equivalencesByField: groupValueEquivalencesByField(
      equivalencesAfterWrite(rowsOrThrow("value_equivalences", equivalences), responses),
    ),
  });
  return fields && {
    fields_to_resolve: fields,
    schema_revision: project.schema_revision,
    responses: Object.fromEntries(responses.map((response) => [response.id, response.updated_at])),
  };
}

/**
 * Lê e grava de novo, uma vez, quando o banco recusa porque o documento mudou
 * entre a leitura e a escrita. `attempt` refaz a leitura.
 */
export async function retryStaleComparison<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (e) {
    if (!(e instanceof PostgrestWriteError && e.code === STALE_STATE_SQLSTATE)) throw e;
    // Sinal de frequência da corrida, como em saveResponse.
    console.warn("[compare-sync] o documento mudou entre a leitura e a gravação; repetindo");
    return attempt();
  }
}
