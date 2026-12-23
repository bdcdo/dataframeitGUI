import { pdfFileProblem } from "@/lib/document-pdf";
import { UserFacingError } from "@/lib/server-error";
import type { PdfTextReply } from "./pdf-text.worker";

export interface PdfContent {
  hash: string;
  text: string;
}

export interface PdfFileReader {
  /** Lê um arquivo por vez; lança `UserFacingError` quando ele não serve. */
  read: (file: File) => Promise<PdfContent>;
  close: () => void;
}

const toHex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** Um worker para o lote inteiro: a biblioteca de extração só carrega uma vez. */
export function openPdfFileReader(): PdfFileReader {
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
      const problem = pdfFileProblem(file.size, new Uint8Array(await file.slice(0, 1024).arrayBuffer()));
      if (problem) throw new UserFacingError(problem);
      const bytes = await file.arrayBuffer();
      // Antes de `extract`, que transfere os bytes ao worker.
      const hash = toHex(await crypto.subtle.digest("SHA-256", bytes));
      const reply = await extract(bytes);
      if (!reply.ok) {
        console.error("[pdf-file] extração falhou", { file: file.name, error: reply.error });
        throw new UserFacingError("Não foi possível ler o PDF: ele está corrompido ou protegido por senha.");
      }
      return { hash, text: reply.text };
    },
    close,
  };
}

export async function sendPdf(uploadUrl: string, file: File): Promise<void> {
  const response = await fetch(uploadUrl, {
    method: "PUT",
    headers: { "content-type": "application/pdf" },
    body: file,
  });
  if (!response.ok) {
    console.error("[pdf-file] envio recusado", { file: file.name, status: response.status, body: await response.text() });
    throw new UserFacingError("O envio do arquivo falhou. Tente novamente.");
  }
}
