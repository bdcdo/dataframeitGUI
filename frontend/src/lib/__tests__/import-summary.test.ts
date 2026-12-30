import { describe, expect, it } from "vitest";
import {
  formatLines,
  formatRepeated,
  planReplacement,
  rowsToImport,
  summarizeImport,
} from "@/lib/import-summary";

const mapping = { text: "texto", title: "", external_id: "id" };
const csv = (rows: [string, string][]) => ({
  rows: rows.map(([id, texto]) => ({ id, texto })),
  columns: ["id", "texto"],
});

describe("summarizeImport", () => {
  it("separa sem texto, ID repetido e texto repetido, com a linha do arquivo", () => {
    const summary = summarizeImport(
      csv([["1", "A"], ["2", ""], ["3", "  "], ["4", "A"], ["1", "B"], ["", "C"], ["", "D"]]),
      mapping,
    );
    expect(summary).toEqual({
      totalLines: 7,
      withoutText: [3, 4],
      repeatedTexts: [{ line: 5, sameAs: 2 }],
      repeatedIds: [{ line: 6, sameAs: 2 }],
      candidates: [0, 3, 5, 6],
    });
    expect(rowsToImport(summary, true)).toEqual([0, 3, 5, 6]);
    expect(rowsToImport(summary, false)).toEqual([0, 5, 6]);
  });

  it("sem coluna de ID, nenhum ID se repete", () => {
    const summary = summarizeImport(csv([["1", "A"], ["1", "B"]]), { ...mapping, external_id: "" });
    expect(summary.repeatedIds).toEqual([]);
    expect(summary.candidates).toEqual([0, 1]);
  });
});

describe("planReplacement", () => {
  it("dá uma linha a cada documento, a de mesmo ID na frente da de mesmo texto", () => {
    const docs = ["T", "T", "novo", "T"].map((text) => ({ text }));
    const plan = planReplacement(docs, [
      { csvIndex: 1, existingDocId: "d1", matchType: "external_id" },
      { csvIndex: 0, existingDocId: "d1", matchType: "text_hash" },
      { csvIndex: 3, existingDocId: "d1", matchType: "text_hash" },
    ]);
    expect(plan.docs).toEqual([docs[1], docs[2]]);
    expect(plan.duplicates).toEqual([
      { csvIndex: 0, existingDocId: "d1", matchType: "external_id" },
    ]);
    expect(plan.leftOut).toEqual([0, 3]);
  });
});

describe("texto das linhas", () => {
  it("junta vizinhas e corta lista longa dizendo quantas faltam", () => {
    expect(formatLines([4])).toBe("linha 4");
    expect(formatLines([4, 7, 8, 9, 12])).toBe("linhas 4, 7 a 9 e 12");
    const odd = Array.from({ length: 25 }, (_, i) => 2 * i + 1);
    expect(formatLines(odd)).toMatch(/, 39 e mais 5$/);
  });

  it("diz de qual linha cada repetida é cópia", () => {
    expect(formatRepeated([{ line: 5, sameAs: 3 }])).toBe("linha 5 (igual à 3)");
    expect(formatRepeated([{ line: 5, sameAs: 3 }, { line: 8, sameAs: 2 }])).toBe(
      "linhas 5 (igual à 3) e 8 (igual à 2)",
    );
  });
});
