import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COVERAGE_ERROR_PREFIX, hasMissingAnswers } from "@/lib/llm-coverage";

describe("hasMissingAnswers", () => {
  it("o prefixo é o que o backend grava em llm_error", () => {
    const runner = readFileSync(
      fileURLToPath(
        new URL("../../../../backend/services/llm_runner.py", import.meta.url),
      ),
      "utf8",
    );
    expect(/^_COVERAGE_ERROR_PREFIX = "(.+)"$/m.exec(runner)?.[1]).toBe(
      COVERAGE_ERROR_PREFIX,
    );
  });

  it.each([
    ["íntegra", false, null, false],
    ["metade respondida", false, "cobertura incompleta (2/4); sem resposta: q3, q4", true],
    ["abaixo do limite", true, "cobertura baixa (1/4)", true],
    ["íntegra antiga que passou por retry", false, "dataframeit: Sucesso após 1 retry(s)", false],
  ])("%s", (_name, is_partial, llm_error, expected) => {
    expect(hasMissingAnswers({ is_partial, llm_error })).toBe(expected);
  });
});
