import type { CompareDocumentText } from "@/lib/compare-types";
import { documentPdfUrl } from "@/lib/document-pdf";
import { fetchAllAfterId } from "@/lib/supabase/fetch-all-paged";
import type { SupabaseServerClient } from "@/lib/supabase/server";

export async function readCompareTexts(
  supabase: Pick<SupabaseServerClient, "from">,
  projectId: string,
  documentIds: string[],
  assignedTo: string | null,
) {
  const { data, error } = await fetchAllAfterId<{ id: string; text: string | null; pdf_hash: string | null }>(() => {
    const documents = supabase.from("documents");
    const query = assignedTo === null
      ? documents.select("id, text, pdf_hash")
      : documents.select("id, text, pdf_hash, assignments!inner(id)")
          .eq("assignments.project_id", projectId)
          .eq("assignments.user_id", assignedTo)
          .eq("assignments.type", "comparacao");
    return query
      .eq("project_id", projectId)
      .in("id", documentIds)
      .is("excluded_at", null)
      .is("exclusion_pending_at", null);
  });
  const texts: CompareDocumentText[] = data.map(({ id, text, pdf_hash }) => ({
    id, text: text ?? "", pdfUrl: documentPdfUrl(projectId, id, pdf_hash),
  }));
  return { texts, error };
}
