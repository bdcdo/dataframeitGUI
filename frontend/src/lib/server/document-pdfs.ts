import "server-only";

import { PDF_BUCKET, pdfObjectPath } from "@/lib/document-pdf";
import type { ServerError } from "@/lib/server-error";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import type { SupabaseServerClient } from "@/lib/supabase/server";

// Tudo o que o app faz com o arquivo do PDF passa por aqui. Enviar e ler usam o
// cliente da pessoa: quem autoriza são as policies do bucket, ao assinar.

export interface StoredPdf {
  projectId: string;
  documentId: string;
  pdfHash: string;
}

const pathOf = ({ projectId, documentId, pdfHash }: StoredPdf) => pdfObjectPath(projectId, documentId, pdfHash);

/** Endereço para o navegador enviar o arquivo; `url` null = ele já chegou num envio anterior. */
export async function signPdfUpload(
  supabase: SupabaseServerClient,
  pdf: StoredPdf,
): Promise<{ url: string | null; error: null } | { url: null; error: ServerError }> {
  const { data, error } = await supabase.storage.from(PDF_BUCKET).createSignedUploadUrl(pathOf(pdf));
  if (!error) return { url: data.signedUrl, error: null };
  // O Storage não assina por cima de arquivo que já existe, e ali só pode estar
  // este mesmo, porque o caminho leva o hash.
  return (await missingPdfError(supabase, pdf)) ? { url: null, error } : { url: null, error: null };
}

/** O erro de quem procura um arquivo que não chegou, ou null quando ele está lá. */
export async function missingPdfError(supabase: SupabaseServerClient, pdf: StoredPdf): Promise<ServerError | null> {
  const { error } = await supabase.storage.from(PDF_BUCKET).info(pathOf(pdf));
  return error;
}

export async function signPdfRead(supabase: SupabaseServerClient, pdf: StoredPdf, seconds: number) {
  return supabase.storage.from(PDF_BUCKET).createSignedUrl(pathOf(pdf), seconds);
}

/**
 * Apaga PDFs; arquivo que não existe não é erro. Usa a service key porque o
 * bucket não tem policy de DELETE: assim ninguém tira pela API do Storage o
 * arquivo de um documento que ainda existe. Quem chama já conferiu que a pessoa
 * é coordenadora do projeto.
 */
export async function removeDocumentPdfs(pdfs: readonly StoredPdf[]): Promise<ServerError | null> {
  const { error } = await createSupabaseAdmin().storage.from(PDF_BUCKET).remove(pdfs.map(pathOf));
  return error;
}
