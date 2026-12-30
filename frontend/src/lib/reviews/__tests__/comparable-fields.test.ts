import { describe, it, expect, vi } from "vitest";
import { fetchReviewBaseData } from "@/lib/server/reviews/queries";
import { withProvenance } from "@/lib/answer-staleness";
import { computeDivergentFieldNames } from "@/lib/compare-divergence";
import { isMeasurableField } from "@/lib/llm-error-metrics";
import type { PydanticField } from "@/lib/types";
import { makeFilterAwareSupabaseMock } from "@/test-utils/supabase-mock";

// Troca o default de `target` para `none`: se algum consumidor da
// Comparacao ainda re-derivar "ausente = all" no call site, o campo legado
// continua nele. Prova a regra (c2) do CLAUDE.md (issue #500).
vi.mock("@/lib/pydantic-field", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/pydantic-field")>();
  type Field = Parameters<typeof actual.isHumanField>[0];
  const resolved = <F extends Field>(field: F): F => ({ ...field, target: field.target ?? "none" });
  return {
    ...actual,
    resolveTarget: (value: Parameters<typeof actual.resolveTarget>[0]) => value ?? "none",
    isHumanField: (field: Field) => actual.isHumanField(resolved(field)),
  };
});

const legacy = { name: "legado", type: "text", options: null, description: "" } as PydanticField;
const all = { ...legacy, name: "todos", target: "all" } as PydanticField;

describe("o default de `target` da Comparação vem de `resolveTarget` (issue #500)", () => {
  it("gabarito, fila de divergência e métricas do LLM seguem o resolvedor", async () => {
    const client = makeFilterAwareSupabaseMock({
      tableData: {
        projects: [{ id: "p1", pydantic_fields: [legacy, all], created_by: "owner" }],
        responses: [],
        reviews: [],
        documents: [],
        profiles: [],
      },
      writeCalls: [],
      rpcResults: { read_error_resolutions: { data: [] } },
    });
    const ctx = await fetchReviewBaseData(client as never, "p1");
    expect(ctx.comparableFields.map((f) => f.name)).toEqual(["todos"]);

    const divergent = computeDivergentFieldNames([legacy, all], [
      { id: "1", respondent_type: "humano", answers: { legado: "a", todos: "a" } },
      { id: "2", respondent_type: "llm", answers: { legado: "b", todos: "b" } },
    ].map((row) => ({ ...withProvenance(row), respondent_type: row.respondent_type })));
    expect(divergent).toEqual(["todos"]);

    expect(isMeasurableField(legacy)).toBe(false);
  });
});
