"use client";

import { useState } from "react";
import { preparePdfUpload, registerPdfDocument } from "@/actions/document-pdfs";
import { revalidateProjectDocuments } from "@/actions/documents";
import { openPdfFileReader, sendPdf, type PdfFileReader } from "@/lib/browser/pdf-file";
import { titleFromFileName } from "@/lib/document-pdf";
import { UserFacingError, withErrorCode } from "@/lib/server-error";
import { utf8Bytes } from "@/lib/upload-chunking";

export interface PdfImportResult {
  fileName: string;
  outcome: "imported" | "without-text" | "duplicate" | "failed";
  /** Só em `failed`. */
  reason?: string;
}

type PdfImportState =
  | { kind: "idle" }
  | { kind: "importing"; done: number; total: number }
  | { kind: "finished"; results: PdfImportResult[] };

// Folga sobre o teto de corpo da Server Action (`SERVER_ACTION_BODY_LIMIT`), que
// leva o texto escapado em JSON.
const MAX_TEXT_BYTES = 8 * 1024 * 1024;

const failureReason = (error: unknown): string =>
  error instanceof UserFacingError
    ? error.message
    : withErrorCode(error, "Não foi possível importar o arquivo. Tente novamente.");

async function importPdf(
  projectId: string,
  file: File,
  reader: PdfFileReader,
): Promise<PdfImportResult["outcome"]> {
  const { hash: pdfHash, text } = await reader.read(file);
  // Antes do envio, para não deixar no Storage um arquivo que não será gravado.
  if (utf8Bytes(text) > MAX_TEXT_BYTES) {
    throw new UserFacingError("O texto extraído do PDF é grande demais para importar.");
  }
  const upload = await preparePdfUpload({ projectId, pdfHash });
  if (upload.status === "error") throw new UserFacingError(upload.error);
  if (upload.status === "duplicate") return "duplicate";

  await sendPdf(upload.uploadUrl, file);
  const saved = await registerPdfDocument({
    projectId,
    documentId: upload.documentId,
    pdfHash,
    title: titleFromFileName(file.name),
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
    const reader = openPdfFileReader();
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
    if (results.some(({ outcome }) => outcome === "imported" || outcome === "without-text")) {
      try {
        await revalidateProjectDocuments(projectId);
      } catch (error) {
        console.error("[usePdfImport] a lista não foi atualizada", error);
      }
    }
  };

  return { state, importFiles };
}
