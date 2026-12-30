import "server-only";

import type { SupabaseServerClient } from "@/lib/supabase/server";
import type { PydanticField } from "@/lib/types";
import { ambiguityCommentBody } from "@/lib/reviews/ambiguity-comment";
import { awaitingByDocument } from "@/lib/reopened-questions";
import { rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import { copiedVerdictInDomain, OUT_OF_DOMAIN_VOTE_MESSAGE } from "@/lib/review-validity";
import { UserFacingError } from "@/lib/server-error";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";
import {
  logBlockedCompareStatus,
  type BlockedCompareStatus,
  type CompareCell,
  type CompareProjectRow,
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

const AWAITING_ANSWER_MESSAGE =
  "Esta pergunta mudou e quem codificou ainda vai respondê-la de novo. Ela volta à comparação depois disso.";

/** As codificações do documento com perguntas reabertas; quase sempre nenhuma. */
async function readReopenedTasks(supabase: SupabaseServerClient, { projectId, documentId }: CompareCell) {
  // Uma tarefa por codificador do documento em cada rodada.
  return rowsOrThrow("assignments", await supabase
    .from("assignments")
    .select("document_id, user_id, round_id, reopened_fields")
    .eq("project_id", projectId)
    .eq("document_id", documentId)
    .eq("type", "codificacao")
    .neq("reopened_fields", "{}")
    .limit(1000));
}

/**
 * Recusa o voto em pergunta reaberta que alguém ainda vai responder. A fila já a
 * esconde, mas a aba aberta antes disso ainda a mostra, e o voto valeria sobre
 * respostas que vão ser refeitas.
 */
async function assertNoAnswerPending(
  supabase: SupabaseServerClient,
  { projectId, documentId }: CompareCell,
  project: CompareProjectRow | null,
  tasks: Awaited<ReturnType<typeof readReopenedTasks>>,
  fieldName: string,
): Promise<void> {
  if (!project || !tasks.some((task) => task.reopened_fields.includes(fieldName))) return;
  const responses = rowsOrThrow("responses", await supabase
    .from("responses")
    .select("id, document_id, respondent_type, respondent_id, is_partial, created_at, answers, answer_field_hashes")
    .eq("project_id", projectId)
    .eq("document_id", documentId)
    .eq("is_latest", true)
    .limit(1000));
  const awaiting = awaitingByDocument({
    fields: project.pydantic_fields ?? [], tasks, currentRoundId: project.current_round_id, responses,
  }).get(documentId);
  if (awaiting?.has(fieldName)) throw new UserFacingError(AWAITING_ANSWER_MESSAGE);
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
    const [state, reopenedTasks] = await Promise.all([
      loadCompareState(supabase, cell),
      readReopenedTasks(supabase, cell),
    ]);
    const field = fieldNamed(state.project, fieldName);

    // Voto copiado de uma resposta cujo valor saiu das opções: gravaria com
    // sucesso um veredito que nasce sem validade (`review-validity.ts`). O
    // digitado ("Nenhuma correta") passa: com o hash atual ele vale fora das
    // opções.
    if (chosenResponseId && !copiedVerdictInDomain(verdict, field)) {
      throw new UserFacingError(OUT_OF_DOMAIN_VOTE_MESSAGE);
    }

    await assertNoAnswerPending(supabase, cell, state.project, reopenedTasks, fieldName);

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
