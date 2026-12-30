import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFilterAwareSupabaseMock, type QueryError } from "@/test-utils/supabase-mock";
import { planSchemaPersistence } from "@/lib/schema-utils";
import { FIELD, projectRow } from "./schema-test-fixtures";

const state = vi.hoisted(() => ({
  tableData: {} as Record<string, unknown[]>,
  queryErrors: {} as Record<string, QueryError>,
  user: { id: "coord" } as { id: string } | null,
}));
vi.mock("@/lib/auth", () => ({ getAuthUser: async () => state.user }));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () =>
    makeFilterAwareSupabaseMock({ tableData: state.tableData, queryErrors: state.queryErrors, writeCalls: [] }),
}));

import { previewSchemaImpact } from "../schema-impact";

const VERSION = { major: 0, minor: 1, patch: 0 };
const saved = planSchemaPersistence([], [FIELD], VERSION).fieldsWithHash;
const draft = [{ ...FIELD, description: "Pergunta reescrita" }];

beforeEach(() => {
  state.user = { id: "coord" };
  state.queryErrors = {};
  state.tableData = {
    projects: [projectRow({ pydantic_fields: saved, current_round_id: "atual" })],
    responses: [
      {
        id: "r1", project_id: "p1", document_id: "d1", respondent_type: "llm", is_latest: true, is_partial: false,
        "documents.excluded_at": null,
        answer_field_hashes: { [FIELD.name]: saved[0].hash },
        schema_version_major: 0, schema_version_minor: 1, schema_version_patch: 0,
      },
    ],
    reviews: [],
    assignments: ["atual", "antiga"].map((round_id) => ({
      id: `a-${round_id}`, project_id: "p1", document_id: "d1", type: "comparacao", round_id,
      "documents.excluded_at": null,
    })),
  };
});

describe("previewSchemaImpact", () => {
  it("conta a partir do que está gravado, só com as comparações da rodada corrente", async () => {
    expect(await previewSchemaImpact("p1", draft, [FIELD.name])).toEqual({
      impact: { llmResponses: 1, humanResponses: 0, verdicts: 0, comparisons: 1, reopenable: {}, leavingExport: 0 },
    });
  });

  it("não conta documento arquivado", async () => {
    for (const table of ["responses", "assignments"]) {
      state.tableData[table] = state.tableData[table].map((row) => ({
        ...(row as object), "documents.excluded_at": "2026-12-01T00:00:00Z",
      }));
    }
    expect(await previewSchemaImpact("p1", draft, [FIELD.name])).toEqual({
      impact: { llmResponses: 0, humanResponses: 0, verdicts: 0, comparisons: 0, reopenable: {}, leavingExport: 0 },
    });
  });

  it("pergunta que outra sessão mudou não conta como mudança deste rascunho", async () => {
    expect(await previewSchemaImpact("p1", draft, ["outra"])).toEqual({
      impact: { llmResponses: 0, humanResponses: 0, verdicts: 0, comparisons: 0, reopenable: {}, leavingExport: 0 },
    });
  });

  it("leitura que falha é erro, e não impacto zero", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.queryErrors = { "responses:select": { message: "timeout" } };
    expect(await previewSchemaImpact("p1", draft, [FIELD.name])).toEqual({
      error: expect.stringContaining("Não foi possível contar"),
    });
    vi.restoreAllMocks();
  });

  it("sem sessão não lê nada", async () => {
    state.user = null;
    expect(await previewSchemaImpact("p1", draft, [FIELD.name])).toEqual({ error: "Não autenticado" });
  });
});
