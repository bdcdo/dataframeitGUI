import { describe, expect, it } from "vitest";
import { MAX_PDF_BYTES, documentPdfUrl, pdfFileProblem, pdfObjectPath, titleFromFileName } from "@/lib/document-pdf";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("pdfFileProblem", () => {
  it("aceita PDF, inclusive com lixo antes da assinatura", () => {
    expect(pdfFileProblem(10, bytes("%PDF-1.7"))).toBeNull();
    expect(pdfFileProblem(10, bytes("\r\n\0%PDF-1.7"))).toBeNull();
    expect(pdfFileProblem(MAX_PDF_BYTES, bytes("%PDF-1.7"))).toBeNull();
  });

  it("recusa arquivo vazio, grande demais e que não é PDF, dizendo qual", () => {
    expect(pdfFileProblem(0, bytes(""))).toContain("vazio");
    expect(pdfFileProblem(MAX_PDF_BYTES + 1, bytes("%PDF-1.7"))).toContain("limite de 50 MB");
    expect(pdfFileProblem(10, bytes("PK\u0003\u0004"))).toContain("não é um PDF");
  });
});

it("o caminho muda com o arquivo e com o documento, no formato que a policy do bucket aceita", () => {
  const path = pdfObjectPath("p", "d1", "h1");
  expect(path).toMatch(/^p\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.pdf$/);
  expect(pdfObjectPath("p", "d1", "h1")).toBe(path);
  expect(new Set([path, pdfObjectPath("p", "d1", "h2"), pdfObjectPath("p", "d2", "h1")]).size).toBe(3);
});

it("o endereço do PDF só existe para documento com PDF", () => {
  expect(documentPdfUrl("p", "d", "abc")).toBe("/api/projects/p/documents/d/pdf");
  expect(documentPdfUrl("p", "d", null)).toBeNull();
});

it("o título é o nome do arquivo sem a extensão", () => {
  expect(titleFromFileName("Parecer 12.2024.PDF")).toBe("Parecer 12.2024");
  expect(titleFromFileName(".pdf")).toBe(".pdf");
  expect(titleFromFileName("Acórdão.pdf".normalize("NFD"))).toBe("Acórdão".normalize("NFC"));
});
