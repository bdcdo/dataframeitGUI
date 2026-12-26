import "server-only";

import type { SupabaseServerClient } from "@/lib/supabase/server";
import type { ComparisonCandidate } from "@/lib/comparison-set";
import type { PydanticField } from "@/lib/types";
import { groupValueEquivalencesByField, type ValueEquivalence } from "@/lib/equivalence";
import { STALE_STATE_SQLSTATE } from "@/lib/pg-errors";
import { rowOrThrow, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";
import { fetchProjectValueEquivalences } from "@/lib/server/value-equivalence-query";
import {
  COMPARE_PROJECT_SELECT,
  COMPARE_RESPONSE_SELECT,
  compareFieldsToResolve,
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

export interface CompareCell {
  projectId: string;
  documentId: string;
  reviewerId: string;
}

/** O schema do projeto, com o que o cálculo da divergência precisa dele. */
export async function loadCompareProject(
  supabase: SupabaseServerClient,
  projectId: string,
): Promise<SyncProjectRow | null> {
  const read = await supabase
    .from("projects")
    .select(`${COMPARE_PROJECT_SELECT}, current_round_id, schema_revision`)
    .eq("id", projectId)
    .maybeSingle();
  return rowOrThrow("projects", read) as SyncProjectRow | null;
}

export function fieldNamed(project: CompareProjectRow | null, name: string): PydanticField | undefined {
  return project?.pydantic_fields?.find((field) => field.name === name);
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
  project: SyncProjectRow | null,
  { projectId, documentId, reviewerId }: CompareCell,
  equivalencesAfterWrite: EquivalencesAfterWrite = (current) => current,
): Promise<ComparisonRead> {
  if (!project?.current_round_id) return null;

  // Sem o filtro de rodada, o revisor com comparação do documento em duas
  // rodadas devolve duas linhas, e o `maybeSingle` falha com PGRST116.
  const assignment = rowOrThrow("assignments", await supabase
    .from("assignments")
    .select("id")
    .eq("project_id", projectId)
    .eq("document_id", documentId)
    .eq("user_id", reviewerId)
    .eq("type", "comparacao")
    .eq("round_id", project.current_round_id)
    .maybeSingle());
  if (!assignment) return null;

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
    if (e instanceof PostgrestWriteError && e.code === STALE_STATE_SQLSTATE) return attempt();
    throw e;
  }
}

/** A recusa do banco a mudar o status, que `sync_own_compare_assignment` descreve. */
export interface BlockedCompareStatus {
  assignmentId: string;
  previousStatus: string;
  intendedStatus: string;
  errorCode: string;
}

/**
 * O veredito foi gravado e a comparação ficou como estava, de propósito: já há
 * outra ativa no documento (#497), ou quem compara o codificou depois de
 * concluir. Só registra.
 */
export function logBlockedCompareStatus(
  { projectId, documentId, reviewerId }: CompareCell,
  blocked: BlockedCompareStatus | null | undefined,
): void {
  if (!blocked) return;
  console.warn(`[compare-sync] ${JSON.stringify({
    event: blocked.errorCode === "23505"
      ? "regression_blocked_by_active_assignment"
      : "regression_blocked_by_own_coding",
    projectId,
    documentId,
    userId: reviewerId,
    ...blocked,
  })}`);
}
