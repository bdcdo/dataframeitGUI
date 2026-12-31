import { describe, expect, it } from "vitest";
import { formatAnswerDisplay, formatFieldAnswer } from "@/lib/format-answer";

const GROUP = { subfields: [{ key: "a", label: "Nome" }, { key: "b", label: "CID" }] };

describe("formatFieldAnswer", () => {
  it("põe o rótulo em cada subcampo, inclusive o que ficou em branco", () => {
    expect(formatFieldAnswer(GROUP, { a: "Asma" })).toBe(`Nome: Asma; CID: ${formatAnswerDisplay(undefined)}`);
  });

  it("texto anterior aos subcampos e pergunta sem subcampos saem como estão", () => {
    expect(formatFieldAnswer(GROUP, "texto antigo")).toBe("texto antigo");
    expect(formatFieldAnswer({}, ["x", "y"])).toBe(formatAnswerDisplay(["x", "y"]));
  });
});
