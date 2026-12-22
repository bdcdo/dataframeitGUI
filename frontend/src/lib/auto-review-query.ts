import type { AutoReviewDecision } from "@/lib/auto-review-computed";
import { fetchAllAfterId, type PagedRead } from "@/lib/supabase/fetch-all-paged";
import type { SupabaseServerClient } from "@/lib/supabase/server";

/**
 * As decisões vigentes da auto-revisão no projeto, ou só num documento. Com o cliente do usuário, a
 * RLS dá todas ao coordenador, e ao pesquisador só as que ele decidiu ou
 * arbitra: para ele, a célula decidida por outra pessoa sai como pendente.
 */
export function fetchAutoReviewDecisions(
  client: Pick<SupabaseServerClient, "from">,
  projectId: string,
  documentId?: string,
): PagedRead<AutoReviewDecision> {
  return fetchAllAfterId<AutoReviewDecision>(() =>
    client
      .from("field_reviews")
      .select(
        "id, document_id, field_name, field_hash, self_reviewer_id, human_response_id, llm_response_id, human_answer_snapshot, llm_answer_snapshot, self_verdict, self_reviewed_at, final_verdict, final_decided_at, arbitrator_comment, self_justification",
      )
      .match({ project_id: projectId, document_id: documentId })
      .is("superseded_at", null)
      .not("self_verdict", "is", null),
  );
}
