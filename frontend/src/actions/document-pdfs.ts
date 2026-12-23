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
const HAS_OTHER_PDF =
  "O documento com este ID externo já tem outro PDF, e o PDF de um documento não pode ser trocado.";
const FILE_IN_OTHER_DOCUMENT =
  "O mesmo arquivo já está em outro documento do projeto. Exclua aquele documento para juntar o PDF ao que tem este ID externo.";
const REPLACED_DURING_UPLOAD = "O documento foi excluído ou recebeu outro PDF durante o envio.";
const UNIQUE_VIOLATION = "23505";

const pdfHash = z.string().regex(/^[0-9a-f]{64}$/);
const uploadRequest = z.strictObject({ projectId: z.guid(), pdfHash, externalId: z.string().min(1) });
const attachment = z.strictObject({ projectId: z.guid(), documentId: z.guid(), pdfHash });
const registration = attachment.extend({
  title: z.string().min(1),
  text: z.string(),
});

type PdfUpload =
  /** `attach`: o documento já existe só com texto, e o PDF entra nele.
   *  `uploadUrl` null: o arquivo já chegou, falta só registrar. */
  | { status: "upload"; documentId: string; uploadUrl: string | null; attach: boolean }
  | { status: "duplicate" }
  | { status: "error"; error: string };

type PdfRegistration = { status: "imported" | "duplicate" } | { status: "error"; error: string };
type PdfAttachment = { status: "attached" | "duplicate" } | { status: "error"; error: string };

/**
 * Primeira metade da importação: o endereço assinado para o navegador enviar o
 * arquivo direto ao Storage (a Server Action tem teto de corpo). Quem autoriza
 * é a policy de INSERT do bucket, conferida ao assinar. O documento ativo cujo ID
 * externo é o nome do arquivo recebe o PDF; sem ele, nasce um documento novo.
 */
export async function preparePdfUpload(input: z.infer<typeof uploadRequest>): Promise<PdfUpload> {
  const parsed = uploadRequest.safeParse(input);
  if (!parsed.success) return { status: "error", error: UPLOAD_FAILED };
  const { projectId, pdfHash, externalId } = parsed.data;
  const gate = await requireCoordinator(projectId, DENIED);
  if (!gate.ok) return { status: "error", error: gate.error };

  const supabase = await createSupabaseServer();
  const [sameFile, sameId] = await Promise.all([
    supabase
      .from("documents")
      .select("id")
      .eq("project_id", projectId)
      .eq("pdf_hash", pdfHash)
      .is("excluded_at", null)
      .maybeSingle(),
    supabase
      .from("documents")
      .select("id, pdf_hash")
      .eq("project_id", projectId)
      .eq("external_id", externalId)
      .is("excluded_at", null)
      .maybeSingle(),
  ]);
  const readError = sameFile.error ?? sameId.error;
  if (readError) {
    return { status: "error", error: pdfServerError("busca do documento do PDF", readError, UPLOAD_FAILED) };
  }
  const target = sameId.data;
  if (sameFile.data && (!target || target.id === sameFile.data.id)) return { status: "duplicate" };
  if (target?.pdf_hash) return { status: "error", error: HAS_OTHER_PDF };
  if (sameFile.data) return { status: "error", error: FILE_IN_OTHER_DOCUMENT };

  const attach = target !== null;
  const documentId = target?.id ?? randomUUID();
  const path = pdfObjectPath(projectId, documentId, pdfHash);
  const { data, error } = await supabase.storage.from(PDF_BUCKET).createSignedUploadUrl(path);
  if (!error) return { status: "upload", documentId, uploadUrl: data.signedUrl, attach };
  // O Storage não assina por cima de arquivo que já existe, e ali só pode estar
  // este mesmo: um envio anterior parou antes do registro.
  const { data: arrived } = await supabase.storage.from(PDF_BUCKET).info(path);
  if (arrived) return { status: "upload", documentId, uploadUrl: null, attach };
  return { status: "error", error: pdfServerError("assinatura do envio", error, UPLOAD_FAILED) };
}

type SupabaseServer = Awaited<ReturnType<typeof createSupabaseServer>>;

/** Sem esta conferência, um envio perdido viraria documento que não abre. */
async function missingUpload(
  supabase: SupabaseServer,
  { projectId, documentId, pdfHash }: z.infer<typeof attachment>,
): Promise<string | null> {
  const { error } = await supabase.storage.from(PDF_BUCKET).info(pdfObjectPath(projectId, documentId, pdfHash));
  return error && pdfServerError("conferência do envio", error, UPLOAD_FAILED);
}

/** Segunda metade, no documento que já existia: só o PDF entra; texto e respostas ficam. */
export async function attachPdf(input: z.infer<typeof attachment>): Promise<PdfAttachment> {
  const parsed = attachment.safeParse(input);
  if (!parsed.success) return { status: "error", error: UPLOAD_FAILED };
  const { projectId, documentId, pdfHash } = parsed.data;
  const gate = await requireCoordinator(projectId, DENIED);
  if (!gate.ok) return { status: "error", error: gate.error };

  const supabase = await createSupabaseServer();
  const missing = await missingUpload(supabase, parsed.data);
  if (missing) return { status: "error", error: missing };

  const { data, error } = await supabase
    .from("documents")
    .update({ pdf_hash: pdfHash })
    .eq("project_id", projectId)
    .eq("id", documentId)
    .is("pdf_hash", null)
    .is("excluded_at", null)
    .select("id");
  if (!error && data.length > 0) return { status: "attached" };

  const registered = await discardUnregisteredPdf(supabase, parsed.data);
  if (registered) return { status: "duplicate" };
  if (!error) return { status: "error", error: REPLACED_DURING_UPLOAD };
  if (error.code === UNIQUE_VIOLATION) return { status: "error", error: FILE_IN_OTHER_DOCUMENT };
  return { status: "error", error: pdfServerError("junção do PDF ao documento", error, UPLOAD_FAILED) };
}

/** Segunda metade, no documento novo: grava-o depois de o arquivo ter chegado. */
export async function registerPdfDocument(
  input: z.infer<typeof registration>,
): Promise<PdfRegistration> {
  const parsed = registration.safeParse(input);
  if (!parsed.success) return { status: "error", error: UPLOAD_FAILED };
  const { projectId, documentId, pdfHash, title, text } = parsed.data;
  const gate = await requireCoordinator(projectId, DENIED);
  if (!gate.ok) return { status: "error", error: gate.error };

  const supabase = await createSupabaseServer();
  const missing = await missingUpload(supabase, parsed.data);
  if (missing) return { status: "error", error: missing };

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

  await discardUnregisteredPdf(supabase, parsed.data);
  if (error.code === UNIQUE_VIOLATION) return { status: "duplicate" };
  return { status: "error", error: pdfServerError("inserção do documento", error, UPLOAD_FAILED) };
}

// Descarta o arquivo que o documento não usa, e diz se ele usa: a chamada
// repetida depois de um sucesso cuja resposta se perdeu também não grava nada.
// Best effort: a falha aqui deixa um arquivo privado sobrando, e o erro que
// importa a quem importa é o da gravação.
async function discardUnregisteredPdf(
  supabase: SupabaseServer,
  { projectId, documentId, pdfHash }: z.infer<typeof attachment>,
): Promise<boolean> {
  const owner = await supabase.from("documents").select("pdf_hash").eq("id", documentId).maybeSingle();
  if (owner.data?.pdf_hash === pdfHash) return true;
  const error = owner.error ?? (await removeDocumentPdfs(projectId, [{ documentId, pdfHash }]));
  if (error) console.error("[document-pdfs] PDF sem documento ficou no Storage", { projectId, documentId, error });
  return false;
}
