import { describe, expect, it } from "vitest";
import {
  answersCurrentQuestion,
  buildFieldHashMap,
  fieldExistedWhenCoded,
  isFieldStale,
  parseAnswerProvenance,
  serializeAnswerProvenance,
  withProvenance,
} from "@/lib/answer-staleness";
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";

const field = (input: Partial<PydanticField> & { name: string }): PydanticField =>
  ({ type: "text", options: null, description: input.name, ...input }) as PydanticField;

describe("buildFieldHashMap", () => {
  it("inclui todo campo e usa null quando o hash é desconhecido", () => {
    const result = buildFieldHashMap([
      field({ name: "a", hash: "h1" }),
      field({ name: "sem_hash" }),
      field({ name: "constructor", hash: "hc" }),
    ]);

    expect(result).toEqual({ a: "h1", sem_hash: null, constructor: "hc" });
    expect(Object.hasOwn(result, "constructor")).toBe(true);
  });
});

// O único lugar que olha o valor cru da coluna: os demais leitores só conhecem a
// união, e por isso não têm como esquecer um dos vazios (#575, #654).
describe("parseAnswerProvenance", () => {
  it.each([
    ["NULL", null],
    ["coluna ausente", undefined],
    ["{}", {}],
  ])("%s é legado", (_label, raw) => {
    expect(parseAnswerProvenance(raw)).toEqual({ kind: "legacy_unknown" });
  });

  it("mapa populado é por campo, mesmo só com hash null", () => {
    expect(parseAnswerProvenance({ q: "h1" })).toEqual({ kind: "per_field", hashes: { q: "h1" } });
    expect(parseAnswerProvenance({ q: null })).toEqual({ kind: "per_field", hashes: { q: null } });
  });

  it("legado volta ao banco como NULL, nunca como {}", () => {
    expect(serializeAnswerProvenance(parseAnswerProvenance({}))).toBeNull();
    expect(serializeAnswerProvenance(parseAnswerProvenance(null))).toBeNull();
    expect(serializeAnswerProvenance(parseAnswerProvenance({ q: "h1" }))).toEqual({ q: "h1" });
  });

  it("withProvenance interpreta a coluna da linha", () => {
    expect(withProvenance({ id: "r1", answers: { q: "a" }, answer_field_hashes: {} })).toEqual({
      id: "r1",
      answers: { q: "a" },
      provenance: { kind: "legacy_unknown" },
    });
  });
});

describe("fieldExistedWhenCoded", () => {
  it("usa a presença própria da chave, inclusive quando o hash é null", () => {
    expect(fieldExistedWhenCoded(parseAnswerProvenance({ q: null }), "q")).toBe(true);
    expect(fieldExistedWhenCoded(parseAnswerProvenance({ a: "h1" }), "b")).toBe(false);
    expect(fieldExistedWhenCoded(parseAnswerProvenance({ a: "h1" }), "constructor")).toBe(false);
  });

  it("trata null, undefined e objeto vazio como legacy", () => {
    expect(fieldExistedWhenCoded(parseAnswerProvenance(null), "q")).toBe(true);
    expect(fieldExistedWhenCoded(parseAnswerProvenance(undefined), "q")).toBe(true);
    expect(fieldExistedWhenCoded(parseAnswerProvenance({}), "q")).toBe(true);
  });
});

describe("isFieldStale", () => {
  const base = {
    pydanticHash: "p1",
    fieldName: "q",
    currentFieldHashes: { q: "h1" },
    projectPydanticHash: "p1",
  };

  it("compara hashes conhecidos", () => {
    expect(isFieldStale({ ...base, provenance: parseAnswerProvenance({ q: "h1" }) })).toBe(false);
    expect(isFieldStale({ ...base, provenance: parseAnswerProvenance({ q: "h-old" }) })).toBe(true);
  });

  it("um hash próprio prevalece sobre o schema, mesmo com nome do protótipo", () => {
    const input = {
      ...base,
      pydanticHash: "p-old",
      fieldName: "constructor",
      provenance: parseAnswerProvenance({ constructor: "hc" }),
    };
    expect(isFieldStale({ ...input, currentFieldHashes: { constructor: "hc" } })).toBe(false);
    expect(isFieldStale(input)).toBe(true);
  });

  it("hash null ou chave própria ausente é stale", () => {
    expect(isFieldStale({ ...base, provenance: parseAnswerProvenance({ q: null }) })).toBe(true);
    expect(
      isFieldStale({
        ...base,
        fieldName: "constructor",
        provenance: parseAnswerProvenance({ q: "h1" }),
        currentFieldHashes: { constructor: "hc" },
      }),
    ).toBe(true);
  });

  it("null e objeto vazio usam o fallback do schema inteiro", () => {
    expect(
      isFieldStale({
        ...base,
        provenance: parseAnswerProvenance(null),
        pydanticHash: "p-old",
        projectPydanticHash: "p-new",
      }),
    ).toBe(true);
    expect(isFieldStale({ ...base, provenance: parseAnswerProvenance({}) })).toBe(false);
    expect(
      isFieldStale({
        ...base,
        provenance: parseAnswerProvenance({}),
        pydanticHash: "p-old",
        projectPydanticHash: "p-new",
      }),
    ).toBe(true);
  });
});

// A matriz é a mesma de `response_answers_current_question` em
// `supabase/tests/judgments_follow_question.test.sql`: as duas cópias da regra
// falham juntas quando uma derivar.
describe("answersCurrentQuestion", () => {
  const current = { name: "q", hash: "aaaaaaaaaaaa" };
  const cases: Array<{
    label: string;
    hashes: AnswerFieldHashes | undefined;
    field: Parameters<typeof answersCurrentQuestion>[1];
    expected: boolean;
  }> = [
    { label: "hash igual ao atual", hashes: { q: "aaaaaaaaaaaa" }, field: current, expected: true },
    { label: "hash de outra versão da pergunta", hashes: { q: "ffffffffffff" }, field: current, expected: false },
    { label: "campo removido ou renomeado", hashes: { q: "aaaaaaaaaaaa" }, field: undefined, expected: false },
    { label: "mapa nulo (legado)", hashes: null, field: current, expected: true },
    { label: "mapa ausente (legado)", hashes: undefined, field: current, expected: true },
    { label: "mapa vazio (legado)", hashes: {}, field: current, expected: true },
    { label: "chave ausente em mapa não vazio", hashes: { outro: "bbbbbbbbbbbb" }, field: current, expected: true },
    { label: "hash nulo do campo", hashes: { q: null }, field: current, expected: true },
    { label: "campo atual sem hash e resposta com hash", hashes: { q: "aaaaaaaaaaaa" }, field: { name: "q" }, expected: false },
    { label: "campo atual sem hash e resposta sem hash", hashes: { q: null }, field: { name: "q" }, expected: true },
  ];

  it.each(cases)("$label", ({ hashes, field: currentField, expected }) => {
    expect(answersCurrentQuestion(parseAnswerProvenance(hashes), currentField)).toBe(expected);
  });

  it("campo com nome de propriedade do protótipo não confunde a leitura", () => {
    expect(answersCurrentQuestion(parseAnswerProvenance({ q: "aaaaaaaaaaaa" }), { name: "constructor", hash: "x" })).toBe(true);
    expect(answersCurrentQuestion(parseAnswerProvenance({ constructor: "velho0000000" }), { name: "constructor", hash: "x" })).toBe(false);
  });
});
