import { describe, expect, it } from "vitest";
import { gabaritoMinResponses, minResponsesError } from "@/lib/min-responses";

describe("minResponsesError", () => {
  it.each([[2, 1], [2, 0], [2, 5], [5, 5]])("aceita %d com %d membros", (value, members) => {
    expect(minResponsesError(value, members)).toBeNull();
  });

  it.each([[0, 5], [1, 5], [6, 5], [50, 5], [2.5, 5], [NaN, 5], [3, 2]])("recusa %d com %d membros", (value, members) => {
    expect(minResponsesError(value, members)).toMatch(/mínimo/);
  });
});

describe("gabaritoMinResponses", () => {
  it("o mínimo alto só vale no modo que o mostra", () => {
    expect(gabaritoMinResponses("compare_humans", 3)).toBe(3);
    expect(gabaritoMinResponses("compare_llm", 3)).toBe(2);
  });

  it("o projeto de auto-revisão que está em 1 exporta como antes", () => {
    expect(gabaritoMinResponses("auto_review_llm", 1)).toBe(1);
    expect(gabaritoMinResponses("auto_review_llm", null)).toBe(2);
  });
});
