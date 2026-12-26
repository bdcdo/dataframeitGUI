import { describe, expect, it } from "vitest";
import { stripLikePython } from "@/lib/pydantic-field";
import { parseSaveablePydanticFields } from "@/lib/pydantic-field-schema";
import type { PydanticField } from "@/lib/types";

// Os textos do schema atravessam duas linguagens: o backend os apara com `str.strip()` antes de mandá-los ao
// LLM. Aqui ficam os casos de regressão nomeados (#525).

const field = (over: Partial<PydanticField>): PydanticField => ({
  id: "00000000-0000-4000-8000-000000000525",
  name: "q",
  type: "text",
  options: null,
  description: "Pergunta",
  ...over,
});

describe("stripLikePython", () => {
  // Os brancos em que `trim()` e `str.strip()` discordavam.
  it.each(["\x1c", "\x1d", "\x1e", "\x1f", "\x85"])(
    "remove %j das bordas, como o Python (o trim() do JS mantinha)",
    (ch) => {
      expect(stripLikePython(`${ch} abc ${ch}`)).toBe("abc");
    },
  );

  it("mantém \\ufeff, que o Python não considera branco (o trim() do JS removia)", () => {
    expect(stripLikePython("﻿abc﻿")).toBe("﻿abc﻿");
  });

  it("remove os brancos comuns e mantém os internos", () => {
    expect(stripLikePython(" \t\n\r\v\f 　a \x1f b ")).toBe("a \x1f b");
    expect(stripLikePython(" \x85 ")).toBe("");
  });
});

describe("parseSaveablePydanticFields — texto que o banco não grava", () => {
  // `pydantic_fields` é jsonb: `\u0000` e surrogate isolado passavam na
  // validação e só falhavam na RPC de save.
  it.each([
    ["description", { description: "a\x00b" }],
    ["help_text", { help_text: "a\x00b" }],
    ["opção", { type: "single", options: ["Sim", "N\ud800o"] }],
    ["subcampo", {
      subfields: [{ key: "x", label: "\udc00" }],
    }],
    ["valor de condição", { condition: { field: "outro", equals: "a\x00" } }],
  ] as const)("recusa %s com NUL ou surrogate isolado", (_, over) => {
    const { errors } = parseSaveablePydanticFields([
      field(over as Partial<PydanticField>),
    ]);
    expect(errors.join("\n")).toMatch(/caractere inválido/);
  });

  it("aceita emoji (par de surrogates completo)", () => {
    const { errors } = parseSaveablePydanticFields([
      field({ description: "Pergunta 😀" }),
    ]);
    expect(errors).toEqual([]);
  });
});
