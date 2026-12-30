import { describe, expect, it } from "vitest";
import { withoutBlankText } from "@/lib/blank-text";
import { isFieldVisible } from "@/lib/conditional";
import type { PydanticField } from "@/lib/types";

describe("withoutBlankText", () => {
  it.each([
    ["   ", ""], ["\n\t", ""], ["Outro:   ", ""], [["a", "Outro:  "], ["a"]], [["Outro: "], []],
    [{ cid: "  ", nome: "x " }, { cid: "", nome: "x " }],
    // O que tem conteúdo fica como foi digitado.
    [" x ", " x "], ["Outro: y", "Outro: y"], [["a", "Outro: y"], ["a", "Outro: y"]], [null, null], [undefined, undefined],
  ])("%j → %j", (value, expected) => {
    expect(withoutBlankText(value)).toEqual(expected);
  });

  it("só espaços no gatilho não abre a condicional `exists`, na tela como na gravação", () => {
    const field = { name: "q2", type: "text", condition: { field: "q1", exists: true } } as PydanticField;
    expect(isFieldVisible(field, { q1: "   " })).toBe(false);
    expect(isFieldVisible(field, { q1: withoutBlankText("   ") })).toBe(false);
    expect(isFieldVisible(field, { q1: "x" })).toBe(true);
  });
});
