import "server-only";

import { documentPdfUrl } from "@/lib/document-pdf";
import { fetchAllIn, readAllOrThrow, type PagedRead } from "@/lib/supabase/fetch-all-paged";
import type { SupabaseServerClient } from "@/lib/supabase/server";

export interface ReviewQueueDocumentRow {
  id: string;
  project_id: string;
  title: string | null;
  external_id: string | null;
  text: string;
  pdf_hash: string | null;
}

export interface ReviewQueueDocument<TField> {
  docId: string;
  title: string | null;
  externalId: string | null;
  text: string;
  pdfUrl: string | null;
  fields: TField[];
}

const QUEUE_FAILED = "Não foi possível carregar a fila de revisão";

/** Os documentos ativos da fila, com o texto que o revisor lê. */
export function loadReviewQueueDocuments(
  supabase: SupabaseServerClient,
  documentIds: readonly string[],
): Promise<ReviewQueueDocumentRow[]> {
  return readAllOrThrow(QUEUE_FAILED, fetchAllIn<ReviewQueueDocumentRow>(documentIds, (chunk) =>
    supabase
      .from("documents")
      .select("id, project_id, title, external_id, text, pdf_hash")
      .in("id", chunk)
      .is("excluded_at", null)
      .is("exclusion_pending_at", null),
  ));
}

/**
 * A fila da arbitragem, em duas fases: os ciclos primeiro, e o `text` só dos
 * documentos que têm ciclo, porque `documentIds` vem dos assignments abertos e
 * o documento sem campo pendente sai da fila. Leitura que falha lança, em vez
 * de abrir a fila sem uma parte dos documentos (P3).
 */
export async function loadReviewQueueRows<
  TFieldReview extends { document_id: string },
>(
  supabase: SupabaseServerClient,
  documentIds: string[],
  loadFieldReviews: (documentIds: string[]) => PagedRead<TFieldReview>,
): Promise<{
  documents: ReviewQueueDocumentRow[];
  fieldReviews: TFieldReview[];
}> {
  if (documentIds.length === 0) return { documents: [], fieldReviews: [] };
  const fieldReviews = await readAllOrThrow(QUEUE_FAILED, loadFieldReviews(documentIds));
  const reviewed = new Set(fieldReviews.map((review) => review.document_id));
  const documents = await loadReviewQueueDocuments(supabase, documentIds.filter((id) => reviewed.has(id)));
  return { documents, fieldReviews };
}

export function buildReviewQueueDocumentMap<TField>(
  documents: readonly ReviewQueueDocumentRow[],
): Map<string, ReviewQueueDocument<TField>> {
  return new Map(
    documents.map((document) => [
      document.id,
      {
        docId: document.id,
        title: document.title,
        externalId: document.external_id,
        text: document.text,
        pdfUrl: documentPdfUrl(document.project_id, document.id, document.pdf_hash),
        fields: [],
      },
    ]),
  );
}
