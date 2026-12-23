import "server-only";

import { PDF_BUCKET, pdfObjectPath } from "@/lib/document-pdf";
import type { ServerError } from "@/lib/server-error";
import { createSupabaseAdmin } from "@/lib/supabase/admin";

/**
 * Apaga os PDFs dos documentos; documento sem PDF não é erro. Usa a service key
 * porque o bucket não tem policy de DELETE: assim ninguém tira pela API do
 * Storage o arquivo de um documento que ainda existe. Quem chama já conferiu
 * que a pessoa é coordenadora de `projectId`, e o caminho fica preso ao projeto.
 */
export async function removeDocumentPdfs(
  projectId: string,
  documentIds: readonly string[],
): Promise<ServerError | null> {
  const { error } = await createSupabaseAdmin()
    .storage.from(PDF_BUCKET)
    .remove(documentIds.map((id) => pdfObjectPath(projectId, id)));
  return error;
}
