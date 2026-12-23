"use server";

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireCoordinator } from "@/lib/auth";
import { PDF_BUCKET, pdfObjectPath } from "@/lib/document-pdf";
import { md5 } from "@/lib/hash";
import { serverErrorScope } from "@/lib/server-error";
import { removeDocumentPdfs } from "@/lib/server/document-pdfs";
import { createSupabaseServer } from "@/lib/supabase/server";

const pdfServerError = serverErrorScope("document-pdfs");
const DENIED = "Apenas coordenador pode importar documentos";
const UPLOAD_FAILED = "Não foi possível enviar o PDF. Tente novamente.";
const UNIQUE_VIOLATION = "23505";

const pdfHash = z.string().regex(/^[0-9a-f]{64}$/);
const uploadRequest = z.strictObject({ projectId: z.guid(), pdfHash });
const registration = z.strictObject({
  projectId: z.guid(),
  documentId: z.guid(),
  pdfHash,
  title: z.string().min(1),
  text: z.string(),
});

type PdfUpload =
  | { status: "upload"; documentId: string; uploadUrl: string }
  | { status: "duplicate" }
  | { status: "error"; error: string };

type PdfRegistration = { status: "imported" | "duplicate" } | { status: "error"; error: string };

/**
 * Primeira metade da importação: o endereço assinado para o navegador enviar o
 * arquivo direto ao Storage (a Server Action tem teto de corpo). Quem autoriza
 * é a policy de INSERT do bucket, conferida ao assinar.
 */
export async function preparePdfUpload(input: z.infer<typeof uploadRequest>): Promise<PdfUpload> {
  const parsed = uploadRequest.safeParse(input);
  if (!parsed.success) return { status: "error", error: UPLOAD_FAILED };
  const { projectId, pdfHash } = parsed.data;
  const gate = await requireCoordinator(projectId, DENIED);
  if (!gate.ok) return { status: "error", error: gate.error };

  const supabase = await createSupabaseServer();
  const existing = await supabase
    .from("documents")
    .select("id")
    .eq("project_id", projectId)
    .eq("pdf_hash", pdfHash)
    .is("excluded_at", null)
    .maybeSingle();
  if (existing.error) {
    return { status: "error", error: pdfServerError("busca de PDF repetido", existing.error, UPLOAD_FAILED) };
  }
  if (existing.data) return { status: "duplicate" };

  const documentId = randomUUID();
  const { data, error } = await supabase.storage
    .from(PDF_BUCKET)
    .createSignedUploadUrl(pdfObjectPath(projectId, documentId));
  if (error) return { status: "error", error: pdfServerError("assinatura do envio", error, UPLOAD_FAILED) };
  return { status: "upload", documentId, uploadUrl: data.signedUrl };
}

/** Segunda metade: grava o documento depois de o arquivo ter chegado. */
export async function registerPdfDocument(
  input: z.infer<typeof registration>,
): Promise<PdfRegistration> {
  const parsed = registration.safeParse(input);
  if (!parsed.success) return { status: "error", error: UPLOAD_FAILED };
  const { projectId, documentId, pdfHash, title, text } = parsed.data;
  const gate = await requireCoordinator(projectId, DENIED);
  if (!gate.ok) return { status: "error", error: gate.error };

  const supabase = await createSupabaseServer();
  // Sem esta conferência, um envio perdido viraria documento que não abre.
  const uploaded = await supabase.storage.from(PDF_BUCKET).info(pdfObjectPath(projectId, documentId));
  if (uploaded.error) {
    return { status: "error", error: pdfServerError("conferência do envio", uploaded.error, UPLOAD_FAILED) };
  }

  const { error } = await supabase.from("documents").insert({
    id: documentId,
    project_id: projectId,
    title,
    text,
    // Texto vazio não identifica documento: o hash dele casaria dois escaneados.
    text_hash: text ? md5(text) : null,
    pdf_hash: pdfHash,
  });
  if (!error) return { status: "imported" };

  await discardUnregisteredPdf(supabase, projectId, documentId);
  if (error.code === UNIQUE_VIOLATION) return { status: "duplicate" };
  return { status: "error", error: pdfServerError("inserção do documento", error, UPLOAD_FAILED) };
}

// Só descarta o arquivo que nenhum documento usa: a chamada repetida depois de
// um sucesso cuja resposta se perdeu também falha no INSERT, pelo id. Best
// effort: a falha aqui deixa um arquivo privado sobrando, e o erro que importa
// a quem importa é o do INSERT.
async function discardUnregisteredPdf(
  supabase: Awaited<ReturnType<typeof createSupabaseServer>>,
  projectId: string,
  documentId: string,
): Promise<void> {
  const owner = await supabase.from("documents").select("id").eq("id", documentId).maybeSingle();
  if (owner.data) return;
  const error = owner.error ?? (await removeDocumentPdfs(projectId, [documentId]));
  if (error) console.error("[document-pdfs] PDF sem documento ficou no Storage", { projectId, documentId, error });
}
