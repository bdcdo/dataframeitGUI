// O PDF original de um documento: onde fica, que limite tem e que endereço a
// tela usa. O contrato do banco está em 20261223235000_documents_pdf.sql.

import { md5 } from "@/lib/hash";

export const PDF_BUCKET = "document-pdfs";

// O mesmo `file_size_limit` do bucket: aqui para recusar antes de enviar.
export const MAX_PDF_BYTES = 50 * 1024 * 1024;

/**
 * Onde fica o arquivo. O nome sai do documento e do hash, então dois arquivos
 * diferentes enviados ao mesmo tempo para um documento não disputam o caminho, e
 * o que já está nele é o arquivo certo. O formato de UUID é o que a policy de
 * INSERT do bucket aceita.
 */
export function pdfObjectPath(projectId: string, documentId: string, pdfHash: string): string {
  const name = md5(`${documentId}:${pdfHash}`).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  return `${projectId}/${name}.pdf`;
}

/** Endereço do PDF no app, que confere o acesso; null = documento só de texto. */
export function documentPdfUrl(
  projectId: string,
  documentId: string,
  pdfHash: string | null | undefined,
): string | null {
  return pdfHash ? `/api/projects/${projectId}/documents/${documentId}/pdf` : null;
}

/**
 * O nome do arquivo sem a extensão: título do documento novo e o ID externo que
 * o casa com um documento já existente. NFC porque o macOS entrega o nome com os
 * acentos decompostos, que não casariam com os do CSV.
 */
export function titleFromFileName(fileName: string): string {
  const name = fileName.normalize("NFC");
  return name.replace(/\.pdf$/i, "").trim() || name;
}

/** Por que o arquivo não pode ser importado, pelo tamanho e pelos primeiros bytes. */
export function pdfFileProblem(size: number, head: Uint8Array): string | null {
  if (size === 0) return "O arquivo está vazio.";
  if (size > MAX_PDF_BYTES) {
    return `O arquivo tem ${(size / 1024 / 1024).toFixed(1)} MB, acima do limite de ${MAX_PDF_BYTES / 1024 / 1024} MB.`;
  }
  // A assinatura pode vir depois de lixo no começo do arquivo, e os leitores a
  // procuram nos primeiros 1024 bytes.
  if (!new TextDecoder("latin1").decode(head.subarray(0, 1024)).includes("%PDF-")) {
    return "O arquivo não é um PDF.";
  }
  return null;
}
