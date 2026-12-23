// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { preparePdfUpload, registerPdfDocument } from "@/actions/document-pdfs";
import { revalidateProjectDocuments } from "@/actions/documents";
import { sendPdf } from "@/lib/browser/pdf-file";
import { UserFacingError } from "@/lib/server-error";
import { usePdfImport } from "../usePdfImport";

const reader = vi.hoisted(() => ({ read: vi.fn(), close: vi.fn() }));
vi.mock("@/actions/document-pdfs", () => ({ preparePdfUpload: vi.fn(), registerPdfDocument: vi.fn() }));
vi.mock("@/actions/documents", () => ({ revalidateProjectDocuments: vi.fn() }));
vi.mock("@/lib/browser/pdf-file", () => ({ openPdfFileReader: () => reader, sendPdf: vi.fn() }));

const file = (name: string) => new File(["%PDF-"], name, { type: "application/pdf" });

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  reader.read.mockImplementation(async ({ name }: File) => ({ hash: `h-${name}`, text: `texto ${name}` }));
  vi.mocked(preparePdfUpload).mockImplementation(async ({ pdfHash }) => ({
    status: "upload", documentId: `id-${pdfHash}`, uploadUrl: `https://storage/${pdfHash}`,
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
  reader.read.mockImplementation(async ({ name }: File) => {
    if (name === "quebrado.pdf") throw new UserFacingError("O arquivo não é um PDF.");
    return { hash: `h-${name}`, text: name === "escaneado.pdf" ? "" : "texto" };
  });
  vi.mocked(sendPdf).mockImplementation(async (_url, { name }) => {
    if (name === "sem-rede.pdf") throw new UserFacingError("O envio do arquivo falhou.");
  });
  vi.mocked(preparePdfUpload).mockImplementation(async ({ pdfHash }) =>
    pdfHash === "h-repetido.pdf"
      ? { status: "duplicate" }
      : { status: "upload", documentId: "d", uploadUrl: "u" });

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
  // O arquivo que não chegou ao Storage não vira documento.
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
  reader.read.mockImplementation(async ({ name }: File) => ({
    hash: name, text: name === "enorme.pdf" ? "x".repeat(9 * 1024 * 1024) : "texto",
  }));
  vi.mocked(sendPdf).mockRejectedValue(new TypeError("Failed to fetch"));
  expect(await run(["enorme.pdf", "sem-rede.pdf"])).toMatchObject({
    results: [
      { reason: "O texto extraído do PDF é grande demais para importar." },
      { reason: "Não foi possível importar o arquivo. Tente novamente." },
    ],
  });
  expect(vi.mocked(sendPdf)).toHaveBeenCalledTimes(1);
});

it("lote sem nada importado não revalida a lista", async () => {
  vi.mocked(preparePdfUpload).mockResolvedValue({ status: "error", error: "Apenas coordenador" });
  expect(await run(["a.pdf"])).toMatchObject({ results: [{ outcome: "failed", reason: "Apenas coordenador" }] });
  expect(vi.mocked(revalidateProjectDocuments)).not.toHaveBeenCalled();
});
