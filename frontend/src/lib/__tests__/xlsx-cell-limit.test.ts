import { describe, expect, it } from "vitest";
import { XLSX_CELL_LIMIT, fitSheetToExcel } from "@/lib/export/xlsx-cell-limit";

const EMOJI = "😀"; // duas unidades UTF-16

const fitCell = (text: string) => {
  const { sheet, splitCells } = fitSheetToExcel({ headers: ["id", "texto"], rows: [["1", text]] });
  return { ...sheet, splitCells, parts: sheet.rows[0].slice(1) };
};

describe("fitSheetToExcel", () => {
  it("no limite exato devolve a própria aba", () => {
    const sheet = { headers: ["texto"], rows: [["a".repeat(XLSX_CELL_LIMIT)], [""]] };
    const fitted = fitSheetToExcel(sheet);
    expect(fitted.sheet).toBe(sheet);
    expect(fitted.splitCells).toBe(0);
  });

  it("um acima do limite passa um caractere para a continuação", () => {
    const { headers, parts, splitCells } = fitCell("a".repeat(XLSX_CELL_LIMIT) + "Z");
    expect(headers).toEqual(["id", "texto", "texto (continuação 2)"]);
    expect(parts).toEqual(["a".repeat(XLSX_CELL_LIMIT), "Z"]);
    expect(splitCells).toBe(1);
  });

  it("muito acima usa quantas colunas precisar, todas dentro do limite, sem perder texto", () => {
    const text = Array.from({ length: 30_000 }, (_, i) => `linha ${i}\n`).join("");
    const { headers, parts, splitCells } = fitCell(text);
    expect(parts).toHaveLength(Math.ceil(text.length / XLSX_CELL_LIMIT));
    expect(headers.at(-1)).toBe(`texto (continuação ${parts.length})`);
    expect(parts.every((part) => part.length <= XLSX_CELL_LIMIT)).toBe(true);
    expect(parts.join("")).toBe(text);
    expect(splitCells).toBe(1);
  });

  it("conta emoji como dois e não o parte ao meio", () => {
    const within = EMOJI.repeat((XLSX_CELL_LIMIT - 1) / 2) + "Z";
    expect(within.length).toBe(XLSX_CELL_LIMIT);
    expect(fitCell(within).splitCells).toBe(0);

    // 16.384 caracteres, 32.768 unidades: o corte cairia no meio do último.
    const { parts } = fitCell(EMOJI.repeat((XLSX_CELL_LIMIT + 1) / 2));
    expect(parts).toEqual([EMOJI.repeat((XLSX_CELL_LIMIT - 1) / 2), EMOJI]);
  });

  it("não separa o par CRLF, que viraria duas quebras de linha", () => {
    const { parts } = fitCell("a".repeat(XLSX_CELL_LIMIT - 1) + "\r\nZ");
    expect(parts).toEqual(["a".repeat(XLSX_CELL_LIMIT - 1), "\r\nZ"]);
  });

  it("várias colunas e linhas: as originais ficam no lugar e as continuações vão ao fim", () => {
    const long = (letter: string, extra: number) => letter.repeat(XLSX_CELL_LIMIT + extra);
    const rows = [
      ["curto", "x", "curto"],
      ["curto", "x", long("c", 1)],
      [long("a", XLSX_CELL_LIMIT + 1), "x", long("c", 2)],
    ];
    const original = structuredClone(rows);
    const { sheet, splitCells } = fitSheetToExcel({ headers: ["a", "b", "c"], rows });
    expect(sheet.headers).toEqual(["a", "b", "c", "a (continuação 2)", "a (continuação 3)", "c (continuação 2)"]);
    expect(sheet.rows[0]).toEqual(["curto", "x", "curto", "", "", ""]);
    expect(sheet.rows[1].slice(3)).toEqual(["", "", "c"]);
    expect(sheet.rows[2].slice(3)).toEqual(["a".repeat(XLSX_CELL_LIMIT), "a", "cc"]);
    expect(splitCells).toBe(3);
    expect(rows).toEqual(original);
  });

  it("não repete o nome de uma coluna que já existe", () => {
    const { sheet } = fitSheetToExcel({
      headers: ["texto", "texto (continuação 2)"],
      rows: [["a".repeat(XLSX_CELL_LIMIT + 1), "importada"]],
    });
    expect(sheet.headers).toEqual(["texto", "texto (continuação 2)", "texto (continuação 2)_2"]);
    expect(sheet.rows[0][1]).toBe("importada");
  });
});
