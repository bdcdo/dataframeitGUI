// O PDF original de um documento: onde fica, que limite tem e que endereço a
// tela usa. O contrato do banco está em 20261223235000_documents_pdf.sql.

export const MAX_PDF_BYTES = 50 * 1024 * 1024;

/**
 * Onde fica o arquivo no bucket. Com o hash no caminho, dois arquivos diferentes
 * enviados ao mesmo tempo para um documento não disputam o lugar.
 */
export function pdfObjectPath(projectId: string, documentId: string, pdfHash: string): string {
  return `${projectId}/${documentId}/${pdfHash}.pdf`;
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
