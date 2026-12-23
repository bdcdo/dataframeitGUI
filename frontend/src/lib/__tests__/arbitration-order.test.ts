import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { verdictOfSide } from "@/lib/server/arbitration-order";

describe("verdictOfSide", () => {
  // Mudar estes valores troca A e B de arbitragens em andamento.
  it.each([
    ["00000000-0000-0000-0000-000000000001", "llm"],
    ["11111111-1111-1111-1111-111111111111", "humano"],
    ["field-review-a", "llm"],
    ["field-review-b", "humano"],
  ])("o lado A de %s é %s", (id, verdict) => {
    expect(verdictOfSide(id, "a")).toBe(verdict);
  });

  it("os dois lados nunca são a mesma pessoa, e o sorteio não pende para um deles", () => {
    const ids = Array.from({ length: 200 }, () => crypto.randomUUID());
    for (const id of ids) expect(verdictOfSide(id, "a")).not.toBe(verdictOfSide(id, "b"));
    const humanFirst = ids.filter((id) => verdictOfSide(id, "a") === "humano").length;
    expect(humanFirst).toBeGreaterThan(60);
    expect(humanFirst).toBeLessThan(140);
  });
});
