import { describe, expect, it } from "vitest";
// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
import "papaparse";
import { parseCsv } from "@/lib/csv-file";

const utf8 = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
// Os caracteres usados aqui têm em Windows-1252 o mesmo código do Unicode.
const windows1252 = (text: string) =>
  Uint8Array.from(text, (char) => char.charCodeAt(0)).buffer as ArrayBuffer;

describe("parseCsv", () => {
  it("lê UTF-8 sem BOM", async () => {
    expect(await parseCsv(utf8("id,texto\n1,Ação de indenização"))).toEqual({
      rows: [{ id: "1", texto: "Ação de indenização" }],
      columns: ["id", "texto"],
      encoding: "UTF-8",
      warningLines: [],
    });
  });

  it("lê UTF-8 com BOM sem deixá-lo no nome da primeira coluna", async () => {
    const csv = await parseCsv(utf8("\uFEFFtítulo;texto\r\nApelação;Ação\r\n"));
    expect(csv.columns).toEqual(["título", "texto"]);
    expect(csv.encoding).toBe("UTF-8");
  });

  it("lê Windows-1252, com separador ; e quebra de linha no fim, sem perder acento", async () => {
    expect(await parseCsv(windows1252("título;texto\r\nApelação;Ação de indenização\r\n"))).toEqual({
      rows: [{ título: "Apelação", texto: "Ação de indenização" }],
      columns: ["título", "texto"],
      encoding: "Windows-1252",
      warningLines: [],
    });
  });

  it("lê UTF-16 com BOM, como o navegador já fazia", async () => {
    const units = Uint16Array.from("\uFEFFid;texto\n1;Ação\n", (char) => char.charCodeAt(0));
    const csv = await parseCsv(units.buffer as ArrayBuffer);
    expect(csv.rows).toEqual([{ id: "1", texto: "Ação" }]);
    expect(csv.encoding).toBe("UTF-16");
  });

  it("a linha vazia no fim não tira o ; da escolha do separador", async () => {
    // Uma vírgula por linha e uma linha vazia: contada, ela empata os dois.
    const csv = await parseCsv(utf8("id;texto\n1;a, b, c\n2;d\n\n\n"));
    expect(csv.columns).toEqual(["id", "texto"]);
    expect(csv.rows).toHaveLength(2);
    expect(csv.warningLines).toEqual([]);
  });

  it("arquivo de uma coluna só não gera aviso", async () => {
    const csv = await parseCsv(utf8("texto\num\ndois\n"));
    expect(csv.rows).toEqual([{ texto: "um" }, { texto: "dois" }]);
    expect(csv.warningLines).toEqual([]);
  });

  it("linha vazia no meio fica, para a posição seguir dizendo a linha do arquivo", async () => {
    const csv = await parseCsv(utf8("id;texto\n1;a\n\n3;c\n;\n;\n"));
    expect(csv.rows.map((row) => row.texto)).toEqual(["a", undefined, "c"]);
    expect(csv.warningLines).toEqual([]);
  });

  it("cita as linhas de colunas a mais ou a menos e de aspas sem par", async () => {
    const mismatched = await parseCsv(utf8('id,texto\n1,"a\nb"\n2,b,sobra\n3\n'));
    // A célula com quebra dentro conta como uma linha, como na planilha.
    expect(mismatched.warningLines).toEqual([3, 4]);
    const quotes = await parseCsv(utf8('id,texto\n1,a\n2,"b\n'));
    expect(quotes.warningLines).toEqual([3]);
  });
});
