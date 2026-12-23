// Extração do texto do PDF fora da thread da tela: um arquivo de centenas de
// páginas leva dezenas de segundos e congelaria a aba.
import init from "@llamaindex/liteparse-wasm";
import { readPdfText } from "./pdf-text";

export type PdfTextReply = { ok: true; text: string } | { ok: false; error: string };

const ready = init();

self.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  // Biblioteca que não carregou não é defeito do arquivo: vira erro do worker,
  // e `openPdfFileReader` o descarta e cria outro.
  try {
    await ready;
  } catch (error) {
    reportError(error);
    return;
  }
  let reply: PdfTextReply;
  try {
    reply = { ok: true, text: await readPdfText(new Uint8Array(data)) };
  } catch (error) {
    reply = { ok: false, error: String(error) };
  }
  self.postMessage(reply);
};
