import "server-only";

import type { SupabaseServerClient } from "@/lib/supabase/server";
import type { PydanticField } from "@/lib/types";
import { ambiguityCommentBody } from "@/lib/reviews/ambiguity-comment";
import { copiedVerdictInDomain, OUT_OF_DOMAIN_VOTE_MESSAGE } from "@/lib/review-validity";
import { UserFacingError } from "@/lib/server-error";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";
import {
  logBlockedCompareStatus,
  type BlockedCompareStatus,
  type CompareCell,
} from "@/lib/server/compare-assignment-sync";
import {
  loadCompareState,
  readComparison,
  type EquivalencesAfterWrite,
} from "@/lib/server/compare-sync";
import { retryStaleWrite } from "@/lib/server/retry-stale-write";
import { fieldNamed } from "@/lib/server/reviews/field-definition";

// O que as RPCs de equivalência devolvem: o campo e os valores gravados ou
// separados.
export interface ChangedEquivalence {
  field_name: string;
  field_hash?: string;
  value_a: unknown;
  value_b: unknown;
}

interface CompareVerdict {
  fieldName: string;
  verdict: string;
  chosenResponseId?: string;
  comment?: string;
  responseSnapshot?: unknown[];
  /** O voto que funde respostas. */
  merge?: {
    /** Linhas de `record_value_equivalences`. */
    rows: object[];
    after: (field: PydanticField | undefined) => EquivalencesAfterWrite;
  };
}

/**
 * Grava o veredito numa transação (`submit_compare_verdict`): a equivalência, se
 * houver, o veredito, o comentário de ambiguidade e o status da tarefa do
 * revisor. Devolve as equivalências novas.
 */
export async function recordCompareVerdict(
  supabase: SupabaseServerClient,
  cell: CompareCell,
  { fieldName, verdict, chosenResponseId, comment, responseSnapshot, merge }: CompareVerdict,
): Promise<ChangedEquivalence[]> {
  return retryStaleWrite("[compare-sync]", async () => {
    const state = await loadCompareState(supabase, cell);
    const field = fieldNamed(state.project, fieldName);

    // Voto copiado de uma resposta cujo valor saiu das opções: gravaria com
    // sucesso um veredito que nasce sem validade (`review-validity.ts`). O
    // digitado ("Nenhuma correta") passa: com o hash atual ele vale fora das
    // opções.
    if (chosenResponseId && !copiedVerdictInDomain(verdict, field)) {
      throw new UserFacingError(OUT_OF_DOMAIN_VOTE_MESSAGE);
    }

    const { data, error } = await supabase.rpc("submit_compare_verdict", {
      p_project_id: cell.projectId,
      p_document_id: cell.documentId,
      p_field_name: fieldName,
      p_verdict: verdict,
      p_chosen_response_id: chosenResponseId || null,
      p_comment: comment || null,
      p_response_snapshot: responseSnapshot ?? null,
      p_ambiguity_body: ambiguityCommentBody(comment),
      p_equivalences: merge?.rows ?? null,
      p_comparison: await readComparison(supabase, state, cell, merge?.after(field)),
    });
    if (error) throw new PostgrestWriteError(error);
    const result = data as { equivalences: ChangedEquivalence[]; blocked: BlockedCompareStatus | null };
    logBlockedCompareStatus(cell, result.blocked);
    return result.equivalences;
  });
}
