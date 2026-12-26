import "server-only";

import type { SupabaseServerClient } from "@/lib/supabase/server";
import { ambiguityCommentBody } from "@/lib/reviews/ambiguity-comment";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";
import {
  logBlockedCompareStatus,
  type BlockedCompareStatus,
  type CompareCell,
  type FieldsToResolve,
} from "@/lib/server/compare-sync";

// O que as RPCs de equivalência devolvem: o campo e os valores gravados ou
// separados.
export interface ChangedEquivalence {
  field_name: string;
  field_hash?: string;
  value_a: unknown;
  value_b: unknown;
}

export interface CompareVerdictWrite {
  fieldName: string;
  verdict: string;
  chosenResponseId?: string;
  comment?: string;
  responseSnapshot?: unknown[];
  /** Linhas de `record_value_equivalences`, quando o voto funde respostas. */
  equivalences?: object[];
  fieldsToResolve: FieldsToResolve;
}

/**
 * Grava o veredito numa transação (`submit_compare_verdict`): a equivalência, se
 * houver, o veredito, o comentário de ambiguidade e o status da tarefa do
 * revisor. Devolve as equivalências novas.
 */
export async function writeCompareVerdict(
  supabase: SupabaseServerClient,
  cell: CompareCell,
  write: CompareVerdictWrite,
): Promise<ChangedEquivalence[]> {
  const { data, error } = await supabase.rpc("submit_compare_verdict", {
    p_project_id: cell.projectId,
    p_document_id: cell.documentId,
    p_field_name: write.fieldName,
    p_verdict: write.verdict,
    p_chosen_response_id: write.chosenResponseId || null,
    p_comment: write.comment || null,
    p_response_snapshot: write.responseSnapshot ?? null,
    p_ambiguity_body: ambiguityCommentBody(write.comment),
    p_equivalences: write.equivalences ?? null,
    p_fields_to_resolve: write.fieldsToResolve,
  });
  if (error) throw new PostgrestWriteError(error);
  const result = data as { equivalences: ChangedEquivalence[]; blocked: BlockedCompareStatus | null };
  logBlockedCompareStatus(cell, result.blocked);
  return result.equivalences;
}
