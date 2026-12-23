import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openPdfFileReader, sendPdf } from "../pdf-file";

type Behavior = (worker: FakeWorker) => void;
let behaviors: Behavior[] = [];
let created: FakeWorker[] = [];

class FakeWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  terminate = vi.fn();
  constructor() {
    created.push(this);
  }
  postMessage() {
    const behavior = behaviors.shift()!;
    queueMicrotask(() => behavior(this));
  }
}

const answers = (data: unknown): Behavior => (worker) => worker.onmessage?.({ data });
const crashes: Behavior = (worker) => worker.onerror?.({ message: "" });
const file = (content = "%PDF-1.4") => new File([content], "a.pdf");

beforeEach(() => {
  behaviors = [];
  created = [];
  vi.stubGlobal("Worker", FakeWorker);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("devolve o SHA-256 do arquivo e o texto, com um worker só para o lote", async () => {
  behaviors = [answers({ ok: true, text: "um" }), answers({ ok: true, text: "" })];
  const reader = openPdfFileReader();
  expect(await reader.read(file("%PDF-abc"))).toEqual({
    hash: "1e8a7587529cc956d46dea481f38c623395a879a1179c277f476a9cdb88a540d",
    text: "um",
  });
  expect((await reader.read(file())).text).toBe("");
  expect(created).toHaveLength(1);
  reader.close();
  expect(created[0].terminate).toHaveBeenCalledTimes(1);
});

it("arquivo que não é PDF nem chega ao worker", async () => {
  await expect(openPdfFileReader().read(file("texto"))).rejects.toThrow("O arquivo não é um PDF.");
  expect(created).toHaveLength(0);
});

it("falha do leitor não acusa o arquivo, e o próximo ganha um worker novo", async () => {
  behaviors = [crashes, answers({ ok: true, text: "dois" })];
  const reader = openPdfFileReader();
  await expect(reader.read(file())).rejects.toThrow("O leitor de PDF não carregou ou parou.");
  expect((await reader.read(file())).text).toBe("dois");
  expect(created).toHaveLength(2);
});

it("PDF ilegível sai como corrompido ou protegido", async () => {
  behaviors = [answers({ ok: false, error: "password" })];
  await expect(openPdfFileReader().read(file())).rejects.toThrow("corrompido ou protegido por senha");
});

it("envio recusado pelo Storage lança", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("cheio", { status: 413 })));
  await expect(sendPdf("https://storage/x", file())).rejects.toThrow("O envio do arquivo falhou.");
});
