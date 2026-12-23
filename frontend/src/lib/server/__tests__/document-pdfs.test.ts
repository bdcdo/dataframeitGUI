import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pdfIsStored, removeDocumentPdfs, signPdfRead, signPdfUpload } from "../document-pdfs";

vi.mock("server-only", () => ({}));

const pdf = { projectId: "p1", documentId: "d1", pdfHash: "ab".repeat(32) };
const answer = vi.fn<(request: Request) => Promise<Response>>();

beforeEach(() => {
  vi.stubEnv("R2_BUCKET_URL", "https://conta.example.test/bucket");
  vi.stubEnv("R2_ACCESS_KEY_ID", "id");
  vi.stubEnv("R2_SECRET_ACCESS_KEY", "segredo");
  vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) => answer(new Request(input, init)));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  answer.mockReset();
});

it("o envio assina tipo, tamanho e SHA-256, sem expor a chave", async () => {
  const { data } = await signPdfUpload(pdf, 123);
  const url = new URL(data!.url);
  expect(url.pathname).toBe(`/bucket/p1/d1/${pdf.pdfHash}.pdf`);
  expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host;x-amz-checksum-sha256");
  expect(data!.headers).toEqual({
    "content-type": "application/pdf",
    "x-amz-checksum-sha256": Buffer.from(pdf.pdfHash, "hex").toString("base64"),
  });
  expect(data!.url).not.toContain("segredo");
});

it("a barra no fim do endereço do bucket não muda o caminho do arquivo", async () => {
  vi.stubEnv("R2_BUCKET_URL", "https://conta.example.test/bucket/");
  answer.mockResolvedValueOnce(new Response(null, { status: 200 }));
  expect(new URL((await signPdfRead(pdf, 60)).data!).pathname).toBe(`/bucket/p1/d1/${pdf.pdfHash}.pdf`);
  expect(new URL(answer.mock.calls[0][0].url).pathname).toBe(`/bucket/p1/d1/${pdf.pdfHash}.pdf`);
});

it("a leitura vale pelo tempo pedido, e só é assinada se o arquivo estiver no bucket", async () => {
  answer.mockResolvedValueOnce(new Response(null, { status: 200 }));
  const { data } = await signPdfRead(pdf, 60);
  expect(new URL(data!).searchParams.get("X-Amz-Expires")).toBe("60");
  answer.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await signPdfRead(pdf, 60)).toEqual({ data: null, error: null });
  answer.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect(await signPdfRead(pdf, 60)).toEqual({ data: null, error: { message: "HEAD respondeu 403" } });
});

it("arquivo ausente é resposta, e falha do bucket é erro", async () => {
  answer.mockResolvedValueOnce(new Response(null, { status: 200 }));
  expect(await pdfIsStored(pdf)).toEqual({ data: true, error: null });
  answer.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await pdfIsStored(pdf)).toEqual({ data: false, error: null });
  answer.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect(await pdfIsStored(pdf)).toEqual({ data: null, error: { message: "HEAD respondeu 403" } });
});

it("a falha de um arquivo dentro da resposta 200 do apagar é erro", async () => {
  answer.mockResolvedValueOnce(new Response("<DeleteResult/>"));
  expect(await removeDocumentPdfs([pdf])).toBeNull();
  const request = answer.mock.calls[0][0];
  expect(await request.text()).toContain(`<Key>p1/d1/${pdf.pdfHash}.pdf</Key>`);
  answer.mockResolvedValueOnce(new Response("<DeleteResult><Error><Code>AccessDenied</Code></Error></DeleteResult>"));
  expect(await removeDocumentPdfs([pdf])).toMatchObject({ message: expect.stringContaining("AccessDenied") });
});

it("sem a configuração, devolve o erro em vez de lançar", async () => {
  vi.stubEnv("R2_BUCKET_URL", "");
  expect((await signPdfRead(pdf, 60)).error?.message).toContain("R2_BUCKET_URL");
  expect((await removeDocumentPdfs([pdf]))?.message).toContain("R2_BUCKET_URL");
});
