"use client";

import { useState } from "react";
import { preparePdfUpload, registerPdfDocument } from "@/actions/document-pdfs";
import { revalidateProjectDocuments } from "@/actions/documents";
import { openPdfFileReader, sendPdf, type PdfFileReader } from "@/lib/browser/pdf-file";
import { titleFromFileName } from "@/lib/document-pdf";
import { UserFacingError } from "@/lib/server-error";
import { uploadFailureMessage } from "@/lib/upload-chunking";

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

async function importPdf(
  projectId: string,
  file: File,
  reader: PdfFileReader,
): Promise<PdfImportResult["outcome"]> {
  const { hash: pdfHash, text } = await reader.read(file);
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
            reason: uploadFailureMessage(error, "Não foi possível importar o arquivo."),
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
