import { describe, expect, it } from "vitest";
import {
  formatLines,
  formatRepeated,
  planReplacement,
  summarizeImport,
} from "@/lib/import-summary";

const mapping = { text: "texto", title: "", external_id: "id" };
const csv = (rows: [string, string][]) => ({
  rows: rows.map(([id, texto]) => ({ id, texto })),
  columns: ["id", "texto"],
});

describe("summarizeImport", () => {
  it("separa sem texto, ID repetido e texto repetido, com a linha do arquivo", () => {
    const file = csv([
      ["1", "A"], ["2", ""], ["3", "  "], ["4", "A"], ["1", "B"], ["", "C"], ["", "D"],
    ]);
    expect(summarizeImport(file, mapping, true)).toEqual({
      totalLines: 7,
      withoutText: [3, 4],
      repeatedTexts: [{ line: 5, sameAs: 2 }],
      repeatedIds: [{ line: 6, sameAs: 2 }],
      rowsToImport: [0, 3, 5, 6],
    });
    expect(summarizeImport(file, mapping, false).rowsToImport).toEqual([0, 5, 6]);
  });

  it("linha descartada pelo texto não faz outra sair pelo ID", () => {
    const file = csv([["X", "T"], ["A", "T"], ["A", "T2"]]);
    expect(summarizeImport(file, mapping, true).rowsToImport).toEqual([0, 1]);
    expect(summarizeImport(file, mapping, false)).toMatchObject({
      repeatedTexts: [{ line: 3, sameAs: 2 }],
      repeatedIds: [],
      rowsToImport: [0, 2],
    });
  });

  it("sem coluna de ID, nenhum ID se repete", () => {
    const summary = summarizeImport(csv([["1", "A"], ["1", "B"]]), { ...mapping, external_id: "" }, true);
    expect(summary.repeatedIds).toEqual([]);
    expect(summary.rowsToImport).toEqual([0, 1]);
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

describe("planReplacement com texto trocado", () => {
  it("a linha de texto igual ao antigo entra como nova se o documento muda de texto", () => {
    const docs = [{ text: "antigo" }, { text: "corrigido" }];
    const plan = planReplacement(docs, [
      { csvIndex: 0, existingDocId: "d1", matchType: "text_hash" },
      { csvIndex: 1, existingDocId: "d1", matchType: "external_id" },
    ]);
    expect(plan.docs).toEqual(docs);
    expect(plan.duplicates).toEqual([
      { csvIndex: 1, existingDocId: "d1", matchType: "external_id" },
    ]);
    expect(plan.leftOut).toEqual([]);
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
