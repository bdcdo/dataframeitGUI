import type { SupabaseServerClient } from "@/lib/supabase/server";
import { fetchAllAfterId, type PagedRead } from "@/lib/supabase/fetch-all-paged";

export interface ActiveDocumentRow {
  id: string;
  title: string | null;
  external_id: string | null;
}

/** Documentos do projeto sem exclusão, confirmada ou pendente, lidos inteiros. */
export function fetchActiveDocuments(
  client: Pick<SupabaseServerClient, "from">,
  projectId: string,
): PagedRead<ActiveDocumentRow> {
  return fetchAllAfterId<ActiveDocumentRow>(() =>
    client
      .from("documents")
      .select("id, title, external_id")
      .eq("project_id", projectId)
      .is("excluded_at", null)
      .is("exclusion_pending_at", null),
  );
}
