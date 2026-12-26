import * as fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { PYDANTIC_FIELD_PROPERTY_KEYS, parseSaveablePydanticFields } from "@/lib/pydantic-field-schema";
import { snapshotOf, stableStringify } from "@/lib/schema-utils";
import type { PydanticField } from "@/lib/types";
import { schemaArbitrary } from "./pydantic-field-arbitrary";

// O que "mesmo campo" quer dizer no app: a serialização canônica de
// `snapshotOf` (default implícito resolvido) mais a identidade, que o snapshot
// deixa de fora de propósito.
const canonical = (field: PydanticField) => ({ id: field.id, ...snapshotOf(field) });

describe("gerador de casos", () => {
  let schemas: PydanticField[][];
  beforeAll(async () => {
    schemas = await fc.sample(schemaArbitrary(), { seed: 525, numRuns: 60 });
  });

  it("sorteia schemas salváveis", () => {
    for (const fields of schemas) {
      expect(parseSaveablePydanticFields(fields).errors).toEqual([]);
    }
  });

  it("sorteia toda propriedade de PydanticField fora do default", () => {
    // Propriedade nova no schema Zod sem entrada no gerador de casos reprova
    // aqui: sem ela no sorteio, os testes de propriedade não a exercitariam. Não basta a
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
