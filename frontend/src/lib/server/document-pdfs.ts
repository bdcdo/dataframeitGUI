import "server-only";

import { createHash } from "node:crypto";
import { AwsClient, AwsV4Signer } from "aws4fetch";
import type { SignedPdfUpload } from "@/lib/document-pdf";
import type { ServerError } from "@/lib/server-error";
import { errorMessage } from "@/lib/utils";

// Tudo o que o app faz com o arquivo do PDF passa por aqui. O arquivo fica no
// R2, que não conhece a RLS: quem chama já conferiu, pelo banco, que a pessoa lê
// o documento (ler) ou coordena o projeto (enviar e apagar).

export interface StoredPdf {
  projectId: string;
  documentId: string;
  pdfHash: string;
}

type Result<T> = { data: T; error: null } | { data: null; error: ServerError };

// O endereço é assinado antes da extração do texto, que leva até um minuto num
// PDF grande; o envio só precisa começar dentro do prazo.
const UPLOAD_SECONDS = 15 * 60;
const REQUEST_TIMEOUT_MS = 10_000;

function config() {
  const { R2_BUCKET_URL: bucketUrl, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey } = process.env;
  if (!bucketUrl || !accessKeyId || !secretAccessKey) {
    throw new Error("Os PDFs exigem R2_BUCKET_URL, R2_ACCESS_KEY_ID e R2_SECRET_ACCESS_KEY");
  }
  return { bucketUrl: bucketUrl.replace(/\/+$/, ""), credentials: { accessKeyId, secretAccessKey, service: "s3", region: "auto" } };
}

// Com o hash no caminho, dois arquivos enviados ao mesmo tempo para um documento não disputam o lugar.
const pathOf = ({ projectId, documentId, pdfHash }: StoredPdf) => `${projectId}/${documentId}/${pdfHash}.pdf`;

async function attempt<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { data: await run(), error: null };
  } catch (error) {
    return { data: null, error: { message: errorMessage(error) } };
  }
}

async function presign(
  pdf: StoredPdf,
  { method, seconds, headers }: { method: "GET" | "PUT"; seconds: number; headers?: Record<string, string> },
): Promise<string> {
  const { bucketUrl, credentials } = config();
  const signer = new AwsV4Signer({
    ...credentials,
    method,
    url: `${bucketUrl}/${pathOf(pdf)}?X-Amz-Expires=${seconds}`,
    headers,
    signQuery: true,
    allHeaders: true,
  });
  return (await signer.sign()).url.toString();
}

async function request(path: string, init: RequestInit): Promise<Response> {
  const { bucketUrl, credentials } = config();
  // Sem novas tentativas: o AwsClient as faria com o mesmo `signal`, já quase vencido.
  return new AwsClient({ ...credentials, retries: 0 }).fetch(`${bucketUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

/**
 * Endereço para o navegador enviar o arquivo. Tamanho, tipo e SHA-256 entram na
 * assinatura: o arquivo que chega é o que foi declarado, ou não chega.
 */
export async function signPdfUpload(pdf: StoredPdf, size: number): Promise<Result<SignedPdfUpload>> {
  const headers = {
    "content-type": "application/pdf",
    "x-amz-checksum-sha256": Buffer.from(pdf.pdfHash, "hex").toString("base64"),
  };
  return attempt(async () => ({
    headers,
    // `content-length` fica fora do retorno: o navegador o põe sozinho e não deixa a página pôr.
    url: await presign(pdf, {
      method: "PUT",
      seconds: UPLOAD_SECONDS,
      headers: { ...headers, "content-length": String(size) },
    }),
  }));
}

export async function pdfIsStored(pdf: StoredPdf): Promise<Result<boolean>> {
  return attempt(async () => {
    const { ok, status } = await request(`/${pathOf(pdf)}`, { method: "HEAD" });
    if (!ok && status !== 404) throw new Error(`HEAD respondeu ${status}`);
    return ok;
  });
}

/** Endereço de leitura; null quando o arquivo não está no bucket (assinar não confere). */
export async function signPdfRead(pdf: StoredPdf, seconds: number): Promise<Result<string | null>> {
  const stored = await pdfIsStored(pdf);
  if (!stored.data) return stored.error ? stored : { data: null, error: null };
  return attempt(() => presign(pdf, { method: "GET", seconds }));
}

/** Apaga PDFs, até 1.000 por chamada; arquivo que não existe não é erro. */
export async function removeDocumentPdfs(pdfs: readonly StoredPdf[]): Promise<ServerError | null> {
  // Os caminhos são só UUIDs e hexadecimais: não há o que escapar no XML.
  const keys = pdfs.map((pdf) => `<Object><Key>${pathOf(pdf)}</Key></Object>`).join("");
  const body = `<Delete><Quiet>true</Quiet>${keys}</Delete>`;
  const { error } = await attempt(async () => {
    const response = await request("?delete=", {
      method: "POST",
      headers: {
        "content-type": "application/xml",
        "content-md5": createHash("md5").update(body).digest("base64"),
      },
      body,
    });
    const answer = await response.text();
    // A falha de um arquivo vem no corpo de uma resposta 200.
    if (!response.ok || answer.includes("<Error>")) {
      throw new Error(`DELETE respondeu ${response.status}: ${answer.slice(0, 500)}`);
    }
  });
  return error;
}
