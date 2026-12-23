import { LiteParse } from "@llamaindex/liteparse-wasm";

/** O texto do PDF, ou "" quando nenhuma página tem texto (digitalização). */
export async function readPdfText(bytes: Uint8Array): Promise<string> {
  const parser = new LiteParse({
    ocrEnabled: false,
    outputFormat: "markdown",
    imageMode: "off",
    quiet: true,
    // O padrão da biblioteca corta em 1.000 páginas sem avisar.
    maxPages: 1_000_000,
  });
  const { text, pages, pageErrors } = await parser.parse(bytes);
  // Página ilegível sairia do texto em silêncio, e o LLM leria o documento incompleto.
  if (pageErrors.length > 0) {
    throw new Error(pageErrors.map(({ pageNum, message }) => `página ${pageNum}: ${message}`).join("; "));
  }
  // O `text` traz um separador entre páginas mesmo quando todas estão vazias.
  return pages.some((page) => page.text.trim() !== "") ? text.trim() : "";
}
