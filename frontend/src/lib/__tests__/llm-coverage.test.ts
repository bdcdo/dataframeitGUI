import { describe, expect, it } from "vitest";
import { hasMissingAnswers } from "@/lib/llm-coverage";

describe("hasMissingAnswers", () => {
  it.each([
    ["íntegra", false, null, false],
    ["metade respondida", false, "cobertura incompleta (2/4); sem resposta: q3, q4", true],
    ["abaixo do limite", true, "cobertura baixa (1/4)", true],
    ["um lote de campos falhou", false, "dataframeit: 503 UNAVAILABLE", true],
    ["íntegra antiga que passou por retry", false, "dataframeit: Sucesso após 1 retry(s)", false],
  ])("%s", (_name, is_partial, llm_error, expected) => {
    expect(hasMissingAnswers({ is_partial, llm_error })).toBe(expected);
  });
});
