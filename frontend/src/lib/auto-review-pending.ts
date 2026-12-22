// Contador da fila de auto-revisão para o coordenador (#681): quantas
// pendências o projeto tem e com quem estão.

import type { PendingSelfReview } from "@/lib/auto-review-computed";
import { loadAutoReviewQueue } from "@/lib/auto-review-queue";
import type { SupabaseServerClient } from "@/lib/supabase/server";
import { errorMessage, groupBy } from "@/lib/utils";

// Duas unidades porque as duas aparecem no produto: a pendência é por campo,
// e a fila do revisor conta documentos.
export interface PendingLoad {
  fields: number;
  documents: number;
}

export interface PendingAutoReviews extends PendingLoad {
  byReviewer: Map<string, PendingLoad>;
}

export type PendingAutoReviewsResult =
  | { data: PendingAutoReviews; error: null }
  | { data: null; error: { message: string } };

/** Nunca rejeita: o contador que falha não derruba a gestão de membros. */
export async function fetchPendingAutoReviews(
  client: SupabaseServerClient,
  projectId: string,
): Promise<PendingAutoReviewsResult> {
  try {
    const { pending } = await loadAutoReviewQueue(client, projectId);
    return { data: summarizePendingAutoReviews(pending), error: null };
  } catch (error) {
    return { data: null, error: { message: errorMessage(error) } };
  }
}

export function summarizePendingAutoReviews(pending: readonly PendingSelfReview[]): PendingAutoReviews {
  const load = (rows: readonly PendingSelfReview[]): PendingLoad => ({
    fields: rows.length,
    documents: new Set(rows.map((row) => row.documentId)).size,
  });
  // A pendência sem dono (só diverge quem saiu do projeto) entra no total e em
  // nenhum revisor. O total de documentos não é a soma dos de cada um: campos
  // de um mesmo documento podem estar com pessoas diferentes.
  const byReviewer = new Map<string, PendingLoad>();
  for (const [reviewerId, rows] of groupBy(pending, (row) => row.human?.respondent_id ?? "")) {
    if (reviewerId) byReviewer.set(reviewerId, load(rows));
  }
  return { ...load(pending), byReviewer };
}

// Membros com pendência, do mais carregado para o menos, e os campos pendentes
// de quem não está na lista de membros.
export function breakDownPendingAutoReviews<
  TMember extends { user_id: string },
>(
  pending: PendingAutoReviews,
  members: readonly TMember[],
): {
  reviewers: Array<{ member: TMember; load: PendingLoad }>;
  outsideMemberList: number;
} {
  const reviewers: Array<{ member: TMember; load: PendingLoad }> = [];
  let fieldsWithMembers = 0;
  for (const member of members) {
    const load = pending.byReviewer.get(member.user_id);
    if (!load) continue;
    reviewers.push({ member, load });
    fieldsWithMembers += load.fields;
  }
  reviewers.sort((a, b) => b.load.fields - a.load.fields);
  return { reviewers, outsideMemberList: pending.fields - fieldsWithMembers };
}
