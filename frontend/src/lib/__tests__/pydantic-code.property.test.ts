import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PYDANTIC_FIELD_PROPERTY_KEYS, parseSaveablePydanticFields } from "@/lib/pydantic-field";
import { generatePydanticCode, snapshotOf, stableStringify } from "@/lib/schema-utils";
import type { PydanticField } from "@/lib/types";
import {
  buildField,
  fieldSpec,
  schemaArbitrary,
  type FieldSpec,
} from "./pydantic-field-arbitrary";

// O que "mesmo campo" quer dizer no app: a serialização canônica de
// `snapshotOf` (default implícito resolvido) mais a identidade, que o snapshot
// deixa de fora de propósito.
const canonical = (field: PydanticField) => ({ id: field.id, ...snapshotOf(field) });

describe("gerador de casos", () => {
  const schemas = fc.sample(schemaArbitrary(), { seed: 525, numRuns: 60 });

  it("sorteia schemas salváveis", () => {
    for (const fields of schemas) {
      expect(parseSaveablePydanticFields(fields).errors).toEqual([]);
    }
  });

  it("sorteia toda propriedade de PydanticField fora do default", () => {
    // Propriedade nova no schema Zod sem entrada no gerador de casos reprova
    // aqui: sem ela no sorteio, a propriedade abaixo não a testaria. Não basta a
    // chave aparecer: tirá-la de algum campo tem de mudar o campo canônico, senão
    // ela só foi sorteada no default (ou falta em `snapshotOf`, regra (c) do
    // CLAUDE.md). `hash` fica de fora do snapshot por ser derivado.
    const exercised = (key: string) =>
      schemas.some((fields) =>
        fields.some((field) => {
          if (!(key in field)) return false;
          if (key === "hash") return true;
          const without = Object.fromEntries(
            Object.entries(field).filter(([k]) => k !== key),
          ) as PydanticField;
          return stableStringify(canonical(field)) !== stableStringify(canonical(without));
        }),
      );
    expect(PYDANTIC_FIELD_PROPERTY_KEYS.filter((key) => !exercised(key))).toEqual([]);
  });
});

// Dois campos que o app trata como diferentes não podem virar o mesmo código: a
// tela o mostra como o schema inteiro, e o `pydantic_hash`, trava da
// reconciliação da auto-revisão, sai dele. É o que reprova a propriedade que o
// gerador deixa de emitir (#525).
const TRIGGER: PydanticField = {
  id: "00000000-0000-4000-8000-000000000525",
  name: "gatilho",
  type: "single",
  options: ["Sim", "Não"],
  description: "Gatilho",
};

describe("generatePydanticCode (propriedade)", () => {
  it("campos que o snapshot distingue geram códigos distintos", () => {
    const spec = fieldSpec([TRIGGER]).filter((s) => s.name !== TRIGGER.name);
    fc.assert(
      // A chave mutada sai do próprio spec sorteado (`fc.record` emite toda
      // chave, mesmo as `undefined`), então chave nova em `FieldSpec` entra
      // sozinha na mutação.
      fc.property(spec, spec, fc.nat(), (a, b, index) => {
        const keys = Object.keys(a) as Array<keyof FieldSpec>;
        const key = keys[index % keys.length];
        const before = buildField(a);
        const after = buildField({ ...a, [key]: b[key] });
        fc.pre(stableStringify(canonical(before)) !== stableStringify(canonical(after)));
        expect(generatePydanticCode([TRIGGER, after])).not.toBe(
          generatePydanticCode([TRIGGER, before]),
        );
      }),
      { numRuns: 100 },
    );
  });
});
