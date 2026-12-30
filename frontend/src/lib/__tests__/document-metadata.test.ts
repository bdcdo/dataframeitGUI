import { describe, expect, it } from "vitest";
import { mergeDocumentMetadata } from "@/lib/document-metadata";

const metadata = (row: Record<string, string>, text_column: string) => ({
  original_row: row,
  original_columns: Object.keys(row),
  text_column,
});

describe("mergeDocumentMetadata", () => {
  it("sem um dos lados, vale o outro", () => {
    const one = metadata({ texto: "T" }, "texto");
    expect(mergeDocumentMetadata(null, one)).toBe(one);
    expect(mergeDocumentMetadata(one, undefined)).toBe(one);
    expect(mergeDocumentMetadata(undefined, null)).toBeNull();
  });

  it("a coluna do texto substituído sai quando o arquivo novo usa outra", () => {
    expect(
      mergeDocumentMetadata(
        metadata({ texto: "antigo", relator: "R" }, "texto"),
        metadata({ conteudo: "novo" }, "conteudo"),
      ),
    ).toEqual(metadata({ relator: "R", conteudo: "novo" }, "conteudo"));
  });
});
