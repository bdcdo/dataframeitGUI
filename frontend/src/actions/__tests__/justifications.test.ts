import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFilterAwareSupabaseMock, type QueryError } from "@/test-utils/supabase-mock";

let tableData: Record<string, unknown[]>;
let queryErrors: Record<string, QueryError>;
const { getUser } = vi.hoisted(() => ({ getUser: vi.fn<() => Promise<{ id: string } | null>>() }));

vi.mock("@/lib/auth", () => ({ getAuthUser: () => getUser() }));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () => makeFilterAwareSupabaseMock({ tableData, queryErrors, writeCalls: [] }),
}));

import { loadDocumentJustifications, loadVerdictJustifications } from "@/actions/justifications";

beforeEach(() => {
  getUser.mockResolvedValue({ id: "u1" });
  queryErrors = {};
  tableData = {
    responses: [
      { id: "r1", project_id: "p1", document_id: "d1", is_latest: true, justifications: { q1: "porque sim" } },
      { id: "r2", project_id: "p1", document_id: "d1", is_latest: true, justifications: null },
      { id: "outro-doc", project_id: "p1", document_id: "d2", is_latest: true, justifications: { q1: "x" } },
      { id: "outro-projeto", project_id: "p2", document_id: "d1", is_latest: true, justifications: { q1: "x" } },
    ],
    reviews: [{
      id: "v1", project_id: "p1",
      response_snapshot: [{ id: "r1", answer: "a", justification: "a que o árbitro viu" }, { id: "r2", answer: "b" }],
    }],
  };
});

describe("justificativas sob demanda", () => {
  it("traz as das respostas do documento, só desse projeto", async () => {
    expect(await loadDocumentJustifications("p1", "d1")).toEqual({ value: { r1: { q1: "porque sim" }, r2: {} } });
  });

  it("a do veredito vem do snapshot, e não da resposta atual", async () => {
    expect(await loadVerdictJustifications("p1", "v1")).toEqual({ value: { r1: "a que o árbitro viu" } });
    expect(await loadVerdictJustifications("p2", "v1")).toEqual({ value: {} });
  });

  it("leitura que falha devolve erro, e não uma justificativa vazia", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    queryErrors = { "responses:select": { message: "timeout" }, "reviews:select": { message: "timeout" } };
    for (const result of [await loadDocumentJustifications("p1", "d1"), await loadVerdictJustifications("p1", "v1")]) {
      expect(result.value).toBeUndefined();
      expect(result.error).toMatch(/Não foi possível carregar a justificativa/);
    }
  });

  it("sem sessão, nada é lido", async () => {
    getUser.mockResolvedValue(null);
    expect(await loadDocumentJustifications("p1", "d1")).toEqual({ error: "Não autenticado" });
    expect(await loadVerdictJustifications("p1", "v1")).toEqual({ error: "Não autenticado" });
  });
});
