// Extração do texto do PDF fora da thread da tela: um arquivo de centenas de
// páginas leva dezenas de segundos e congelaria a aba.
import init, { LiteParse } from "@llamaindex/liteparse-wasm";

export type PdfTextReply = { ok: true; text: string } | { ok: false; error: string };

const ready = init();

self.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  let reply: PdfTextReply;
  try {
    await ready;
    const parser = new LiteParse({
      ocrEnabled: false,
      outputFormat: "markdown",
      imageMode: "off",
      quiet: true,
      // O padrão da biblioteca corta em 1.000 páginas sem avisar.
      maxPages: 1_000_000,
    });
    const { text } = await parser.parse(new Uint8Array(data));
    reply = { ok: true, text: text.trim() };
  } catch (error) {
    reply = { ok: false, error: String(error) };
  }
  self.postMessage(reply);
};
