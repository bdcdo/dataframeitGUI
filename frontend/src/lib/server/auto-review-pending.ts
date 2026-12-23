import {
  summarizePendingAutoReviews,
  type PendingAutoReviewsResult,
} from "@/lib/auto-review-pending";
import { loadAutoReviewQueue } from "@/lib/server/auto-review-queue";
import type { SupabaseServerClient } from "@/lib/supabase/server";
import { errorMessage } from "@/lib/utils";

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
