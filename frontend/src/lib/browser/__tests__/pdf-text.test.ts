import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import init from "@llamaindex/liteparse-wasm";
import { beforeAll, expect, it } from "vitest";
import { readPdfText } from "../pdf-text";

/** PDF mínimo com uma página por item; "" é uma página sem texto, como a digitalizada. */
function pdf(pages: string[]): Uint8Array {
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ");
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Kids[${kids}]/Count ${pages.length}>>`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
    ...pages.flatMap((text, i) => {
      const content = text ? `BT /F1 12 Tf 72 700 Td (${text}) Tj ET` : "0.8 g 72 72 300 300 re f";
      return [
        `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R>>>>/Contents ${5 + i * 2} 0 R>>`,
        `<</Length ${content.length}>>stream\n${content}\nendstream`,
      ];
    }),
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj${object}endobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(body);
}

beforeAll(async () => {
  const wasm = createRequire(import.meta.url).resolve("@llamaindex/liteparse-wasm/liteparse_wasm_bg.wasm");
  await init({ module_or_path: readFileSync(wasm) });
});

it("lê o texto de todas as páginas", async () => {
  const text = await readPdfText(pdf(["Primeira pagina", "", "Terceira pagina"]));
  expect(text).toContain("Primeira pagina");
  expect(text).toContain("Terceira pagina");
});

it("digitalização de várias páginas não tem texto: o separador de página não conta", async () => {
  expect(await readPdfText(pdf(["", "", ""]))).toBe("");
});

it("arquivo corrompido lança", async () => {
  await expect(readPdfText(new TextEncoder().encode("%PDF-1.4 lixo"))).rejects.toThrow();
});
