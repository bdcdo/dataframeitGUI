"use client";

import { useState } from "react";
import { attachPdf, preparePdfUpload, registerPdfDocument } from "@/actions/document-pdfs";
import { revalidateProjectDocuments } from "@/actions/documents";
import { hashPdf, openPdfTextReader, sendPdf, type PdfTextReader } from "@/lib/browser/pdf-file";
import { titleFromFileName } from "@/lib/document-pdf";
import { UserFacingError, withErrorCode } from "@/lib/server-error";
import { SERVER_ACTION_BODY_LIMIT_BYTES } from "@/lib/server-action-body-limit";
import { utf8Bytes } from "@/lib/upload-chunking";

export interface PdfImportResult {
  fileName: string;
  outcome: "imported" | "attached" | "without-text" | "duplicate" | "failed";
  /** Só em `failed`. */
  reason?: string;
}

export const wasImported = (outcome: PdfImportResult["outcome"]): boolean =>
  outcome !== "duplicate" && outcome !== "failed";

type PdfImportState =
  | { kind: "idle" }
  | { kind: "importing"; done: number; total: number }
  | { kind: "finished"; results: PdfImportResult[] };

// O texto vai no corpo da Server Action, escapado em JSON; a folga é dos outros campos.
const MAX_TEXT_BYTES = SERVER_ACTION_BODY_LIMIT_BYTES - 64 * 1024;

const failureReason = (error: unknown): string =>
  error instanceof UserFacingError
    ? error.message
    : withErrorCode(error, "Não foi possível importar o arquivo. Tente novamente.");

async function importPdf(
  projectId: string,
  file: File,
  reader: PdfTextReader,
): Promise<PdfImportResult["outcome"]> {
  const pdfHash = await hashPdf(file);
  const title = titleFromFileName(file.name);
  const upload = await preparePdfUpload({ projectId, pdfHash, externalId: title });
  if (upload.status === "error") throw new UserFacingError(upload.error);
  // Antes de extrair: reenviar uma pasta não relê os PDFs que já entraram.
  if (upload.status === "duplicate") return "duplicate";

  const text = await reader.read(file);
  if (upload.attach) {
    // O texto do documento fica, porque as respostas e o LLM se apoiam nele: a
    // leitura do PDF serve só para recusar o que não abre.
    if (upload.uploadUrl) await sendPdf(upload.uploadUrl, file);
    const attached = await attachPdf({ projectId, documentId: upload.documentId, pdfHash });
    if (attached.status === "error") throw new UserFacingError(attached.error);
    return attached.status;
  }

  // Antes do envio, para não deixar no Storage um arquivo que não será gravado.
  if (utf8Bytes(JSON.stringify(text)) > MAX_TEXT_BYTES) {
    throw new UserFacingError("O texto extraído do PDF é grande demais para importar.");
  }

  if (upload.uploadUrl) await sendPdf(upload.uploadUrl, file);
  const saved = await registerPdfDocument({
    projectId,
    documentId: upload.documentId,
    pdfHash,
    title,
    text,
  });
  if (saved.status === "error") throw new UserFacingError(saved.error);
  if (saved.status === "duplicate") return "duplicate";
  return text ? "imported" : "without-text";
}

/**
 * Importa PDFs um a um: cada arquivo é gravado por inteiro ou não é, e a falha
 * de um não impede os seguintes. Em série também para que um arquivo repetido
 * dentro do lote já encontre o primeiro gravado.
 */
export function usePdfImport(projectId: string) {
  const [state, setState] = useState<PdfImportState>({ kind: "idle" });

  const importFiles = async (files: File[]) => {
    if (files.length === 0 || state.kind === "importing") return;
    setState({ kind: "importing", done: 0, total: files.length });
    const results: PdfImportResult[] = [];
    const reader = openPdfTextReader();
    try {
      for (const file of files) {
        try {
          // react-doctor-disable-next-line react-doctor/async-await-in-loop
          results.push({ fileName: file.name, outcome: await importPdf(projectId, file, reader) });
        } catch (error) {
          console.error("[usePdfImport] importação falhou", { file: file.name, error });
          results.push({
            fileName: file.name,
            outcome: "failed",
            reason: failureReason(error),
          });
        }
        setState({ kind: "importing", done: results.length, total: files.length });
      }
    } finally {
      reader.close();
    }
    setState({ kind: "finished", results });
    if (results.some(({ outcome }) => wasImported(outcome))) {
      try {
        await revalidateProjectDocuments(projectId);
      } catch (error) {
        console.error("[usePdfImport] a lista não foi atualizada", error);
      }
    }
  };

  return { state, importFiles };
}
