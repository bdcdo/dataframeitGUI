// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { attachPdf, preparePdfUpload, registerPdfDocument } from "@/actions/document-pdfs";
import { revalidateProjectDocuments } from "@/actions/documents";
import { hashPdf, sendPdf } from "@/lib/browser/pdf-file";
import { UserFacingError } from "@/lib/server-error";
import { usePdfImport } from "../usePdfImport";

const reader = vi.hoisted(() => ({ read: vi.fn(), close: vi.fn() }));
vi.mock("@/actions/document-pdfs", () => ({ attachPdf: vi.fn(), preparePdfUpload: vi.fn(), registerPdfDocument: vi.fn() }));
vi.mock("@/actions/documents", () => ({ revalidateProjectDocuments: vi.fn() }));
vi.mock("@/lib/browser/pdf-file", () => ({ openPdfTextReader: () => reader, hashPdf: vi.fn(), sendPdf: vi.fn() }));

const file = (name: string) => new File(["%PDF-"], name, { type: "application/pdf" });

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(hashPdf).mockImplementation(async ({ name }) => `h-${name}`);
  reader.read.mockImplementation(async ({ name }: File) => `texto ${name}`);
  vi.mocked(preparePdfUpload).mockImplementation(async ({ pdfHash }) => ({
    status: "upload", documentId: `id-${pdfHash}`, file: { url: `https://storage/${pdfHash}`, headers: {} }, attach: false,
  }));
  vi.mocked(registerPdfDocument).mockResolvedValue({ status: "imported" });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

async function run(names: string[]) {
  const { result } = renderHook(() => usePdfImport("p1"));
  await act(() => result.current.importFiles(names.map(file)));
  return result.current.state;
}

it("a falha de um arquivo não impede os outros, e cada um sai com o seu resultado", async () => {
  vi.mocked(hashPdf).mockImplementation(async ({ name }) => {
    if (name === "quebrado.pdf") throw new UserFacingError("O arquivo não é um PDF.");
    return `h-${name}`;
  });
  reader.read.mockImplementation(async ({ name }: File) => (name === "escaneado.pdf" ? "" : "texto"));
  vi.mocked(sendPdf).mockImplementation(async (_url, { name }) => {
    if (name === "sem-rede.pdf") throw new UserFacingError("O envio do arquivo falhou.");
  });
  vi.mocked(preparePdfUpload).mockImplementation(async ({ pdfHash }) =>
    pdfHash === "h-repetido.pdf"
      ? { status: "duplicate" }
      : { status: "upload", documentId: "d", file: { url: "u", headers: {} }, attach: false });

  expect(await run(["quebrado.pdf", "sem-rede.pdf", "repetido.pdf", "escaneado.pdf", "bom.pdf"])).toEqual({
    kind: "finished",
    results: [
      { fileName: "quebrado.pdf", outcome: "failed", reason: "O arquivo não é um PDF." },
      { fileName: "sem-rede.pdf", outcome: "failed", reason: "O envio do arquivo falhou." },
      { fileName: "repetido.pdf", outcome: "duplicate" },
      { fileName: "escaneado.pdf", outcome: "without-text" },
      { fileName: "bom.pdf", outcome: "imported" },
    ],
  });
  // O repetido é acusado pelo hash, sem extrair o texto.
  expect(reader.read.mock.calls.map(([{ name }]) => name)).toEqual(["sem-rede.pdf", "escaneado.pdf", "bom.pdf"]);
  // O arquivo que não chegou ao bucket não vira documento.
  expect(vi.mocked(registerPdfDocument)).toHaveBeenCalledTimes(2);
  expect(vi.mocked(revalidateProjectDocuments)).toHaveBeenCalledTimes(1);
  expect(reader.close).toHaveBeenCalledTimes(1);
});

it("grava o título do nome do arquivo, o texto extraído e o hash do arquivo enviado", async () => {
  await run(["Parecer 1.pdf"]);
  expect(vi.mocked(registerPdfDocument)).toHaveBeenCalledWith({
    projectId: "p1", documentId: "id-h-Parecer 1.pdf", pdfHash: "h-Parecer 1.pdf",
    title: "Parecer 1", text: "texto Parecer 1.pdf",
  });
});

it("erro do navegador sai em português, e texto grande demais nem chega a ser enviado", async () => {
  // 6 MB que passam de 10 MB com as quebras de linha escapadas em JSON.
  reader.read.mockImplementation(async ({ name }: File) =>
    name === "enorme.pdf" ? "\n".repeat(6 * 1024 * 1024) : "texto");
  vi.mocked(sendPdf).mockRejectedValue(new TypeError("Failed to fetch"));
  expect(await run(["enorme.pdf", "sem-rede.pdf"])).toMatchObject({
    results: [
      { reason: "O texto extraído do PDF é grande demais para importar." },
      { reason: "Não foi possível importar o arquivo. Tente novamente." },
    ],
  });
  expect(vi.mocked(sendPdf)).toHaveBeenCalledTimes(1);
});

it("PDF de documento que já existe só é juntado, sem criar documento, e o que não abre é recusado", async () => {
  vi.mocked(preparePdfUpload).mockResolvedValue({ status: "upload", documentId: "d1", file: { url: "u", headers: {} }, attach: true });
  vi.mocked(attachPdf).mockResolvedValue({ status: "attached" });
  expect(await run(["EXT-1.pdf"])).toMatchObject({ results: [{ outcome: "attached" }] });
  expect(vi.mocked(preparePdfUpload)).toHaveBeenCalledWith({ projectId: "p1", pdfHash: "h-EXT-1.pdf", externalId: "EXT-1", size: 5 });
  expect(vi.mocked(attachPdf)).toHaveBeenCalledWith({ projectId: "p1", documentId: "d1", pdfHash: "h-EXT-1.pdf" });
  expect(vi.mocked(sendPdf)).toHaveBeenCalledWith({ url: "u", headers: {} }, expect.any(File));
  expect(vi.mocked(registerPdfDocument)).not.toHaveBeenCalled();
  expect(vi.mocked(revalidateProjectDocuments)).toHaveBeenCalledTimes(1);

  // Arquivo que já chegou num envio interrompido: só falta registrar.
  vi.mocked(preparePdfUpload).mockResolvedValue({ status: "upload", documentId: "d1", file: null, attach: true });
  expect(await run(["EXT-1.pdf"])).toMatchObject({ results: [{ outcome: "attached" }] });
  expect(vi.mocked(sendPdf)).toHaveBeenCalledTimes(1);

  reader.read.mockRejectedValue(new UserFacingError("corrompido"));
  expect(await run(["EXT-1.pdf"])).toMatchObject({ results: [{ outcome: "failed", reason: "corrompido" }] });
  expect(vi.mocked(attachPdf)).toHaveBeenCalledTimes(2);
});

it("lote sem nada importado não revalida a lista", async () => {
  vi.mocked(preparePdfUpload).mockResolvedValue({ status: "error", error: "Apenas coordenador" });
  expect(await run(["a.pdf"])).toMatchObject({ results: [{ outcome: "failed", reason: "Apenas coordenador" }] });
  expect(vi.mocked(revalidateProjectDocuments)).not.toHaveBeenCalled();
});
