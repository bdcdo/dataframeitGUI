import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PYDANTIC_RESERVED_NAMES,
  PYTHON_KEYWORDS,
  pydanticFieldNameIssue,
} from "@/lib/pydantic-field";

// Contrato com o backend: o arquivo é a cópia das listas daqui, e
// `backend/tests/test_field_names.py` confere com ele que o Pydantic recusa os
// nomes listados e aceita todo outro atributo do BaseModel. Mudou a lista aqui,
// atualize o arquivo; mudou o que o Pydantic recusa, a suíte de lá reprova (#525).
interface ReservedFieldNames {
  python_keywords: string[];
  pydantic_reserved: string[];
  private_examples: string[];
}

const RESERVED = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL("../../../../backend/tests/reserved_field_names.json", import.meta.url),
    ),
    "utf8",
  ),
) as ReservedFieldNames;

describe("nomes reservados: paridade com o backend", () => {
  it("as listas são as do arquivo que o backend confere", () => {
    expect([...PYTHON_KEYWORDS]).toEqual(RESERVED.python_keywords);
    expect([...PYDANTIC_RESERVED_NAMES]).toEqual(RESERVED.pydantic_reserved);
  });

  it("cada nome do arquivo é recusado pelo motivo certo", () => {
    for (const name of RESERVED.python_keywords) {
      expect(pydanticFieldNameIssue(name), name).toBe("keyword");
    }
    for (const name of RESERVED.pydantic_reserved) {
      expect(pydanticFieldNameIssue(name), name).toBe("pydantic");
    }
    for (const name of RESERVED.private_examples) {
      expect(pydanticFieldNameIssue(name), name).toBe("private");
    }
  });
});
