import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildLlmPrompt } from "@/lib/llm-prompt";

// Contrato com o backend: `backend/tests/test_build_prompt.py` confere os mesmos
// casos no `_build_prompt`, que monta o prompt da execução.
interface PromptCase {
  name: string;
  description: string | null;
  template: string | null;
  prompt: string;
}

const CASES = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL("../../../../backend/tests/prompt_cases.json", import.meta.url),
    ),
    "utf8",
  ),
) as PromptCase[];

describe("buildLlmPrompt: paridade com o backend", () => {
  it.each(CASES)("$name", ({ description, template, prompt }) => {
    expect(buildLlmPrompt(description, template)).toBe(prompt);
  });
});
