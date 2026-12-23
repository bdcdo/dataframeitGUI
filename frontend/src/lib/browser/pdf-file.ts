import { pdfFileProblem } from "@/lib/document-pdf";
import { UserFacingError } from "@/lib/server-error";
import type { PdfTextReply } from "./pdf-text.worker";

export interface PdfTextReader {
  /** Um arquivo por vez; lança `UserFacingError` quando não consegue ler. */
  read: (file: File) => Promise<string>;
  close: () => void;
}

const toHex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** O SHA-256 do arquivo; lança `UserFacingError` quando ele não pode ser importado. */
export async function hashPdf(file: File): Promise<string> {
  const problem = pdfFileProblem(file.size, new Uint8Array(await file.slice(0, 1024).arrayBuffer()));
  if (problem) throw new UserFacingError(problem);
  return toHex(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
}

/** Um worker para o lote inteiro: a biblioteca de extração só carrega uma vez. */
export function openPdfTextReader(): PdfTextReader {
  let worker: Worker | null = null;

  const close = () => {
    worker?.terminate();
    worker = null;
  };

  const extract = (bytes: ArrayBuffer) =>
    new Promise<PdfTextReply>((resolve, reject) => {
      // Criado aqui, junto dos handlers: o erro de carregamento de um worker
      // criado antes se perderia, e a importação esperaria para sempre.
      worker ??= new Worker(new URL("./pdf-text.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<PdfTextReply>) => resolve(data);
      worker.onerror = (event) => {
        console.error("[pdf-file] o leitor de PDF parou", event.message);
        // Worker com erro não responde mais; o próximo arquivo ganha um novo.
        close();
        reject(new UserFacingError("O leitor de PDF não carregou ou parou. Tente novamente."));
      };
      worker.postMessage(bytes, [bytes]);
    });

  return {
    async read(file) {
      const reply = await extract(await file.arrayBuffer());
      if (!reply.ok) {
        console.error("[pdf-file] extração falhou", { file: file.name, error: reply.error });
        throw new UserFacingError("Não foi possível ler o PDF: ele está corrompido ou protegido por senha.");
      }
      return reply.text;
    },
    close,
  };
}

/** Envia o arquivo com o hash nos metadados, que o servidor confere ao registrar. */
export async function sendPdf(uploadUrl: string, file: File, pdfHash: string): Promise<void> {
  // O formulário é o do `uploadToSignedUrl` do supabase-js: o arquivo vai no campo sem nome.
  const body = new FormData();
  body.append("metadata", JSON.stringify({ pdfHash }));
  // Tipo explícito: o do `file` sai da extensão, e o bucket recusa o que não for PDF.
  body.append("", new Blob([file], { type: "application/pdf" }));
  const response = await fetch(uploadUrl, { method: "PUT", body });
  if (!response.ok) {
    console.error("[pdf-file] envio recusado", { file: file.name, status: response.status, body: await response.text() });
    throw new UserFacingError("O envio do arquivo falhou. Tente novamente.");
  }
}
