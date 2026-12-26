import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { makeFilterAwareSupabaseMock, type ReadCall, type RpcCall } from "@/test-utils/supabase-mock";

const captured = vi.hoisted(() => ({ view: null as Record<string, unknown> | null }));
let tableData: Record<string, unknown[]>;
let readCalls: ReadCall[];
let rpcCalls: RpcCall[];
let afterRead: ((source: string) => void) | undefined;
let rpcResults: Parameters<typeof makeFilterAwareSupabaseMock>[0]["rpcResults"];

vi.mock("@/lib/auth/page-auth", () => ({ requirePageAuthUser: async () => ({ id: "u1" }) }));
vi.mock("@/lib/auth", () => ({ getProjectAccessContext: async () => ({ status: "resolved", canResolve: true }) }));
vi.mock("@/lib/project-access", () => ({ coordinatorGate: () => true }));
vi.mock("@/components/stats/LlmInsightsView", () => ({
  LlmInsightsView: (props: Record<string, unknown>) => {
    captured.view = props;
    return null;
  },
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () => makeFilterAwareSupabaseMock({
    tableData, readCalls, rpcCalls, rpcResults, afterRead, writeCalls: [], projectColumns: true,
  }),
}));

let Page: typeof import("../page")["default"];
beforeAll(async () => { Page = (await import("../page")).default; }, 30_000);
beforeEach(() => {
  captured.view = null;
  readCalls = [];
  rpcCalls = [];
  afterRead = undefined;
  rpcResults = { read_error_resolutions: { data: [] } };
  tableData = {
    projects: [{ id: "p1", pydantic_fields: [], schema_revision: 0, automation_mode: null }],
    responses: [], reviews: [], documents: [], value_equivalences: [], field_reviews: [],
  };
});

async function renderPage() {
  return renderToStaticMarkup(await Page({ params: Promise.resolve({ id: "p1" }) }));
}

describe("LLM Insights — cursor nas fontes reais", () => {
  it("mantém 1001 documentos LLM após remoção antes da segunda página", async () => {
    tableData.documents = Array.from({ length: 1001 }, (_, i) => ({
      id: `d${String(i).padStart(4, "0")}`, title: null, external_id: null,
      project_id: "p1", excluded_at: null, exclusion_pending_at: null,
    }));
    tableData.responses = Array.from({ length: 1001 }, (_, i) => ({
      id: `r${String(i).padStart(4, "0")}`, document_id: `d${String(i).padStart(4, "0")}`,
      project_id: "p1", respondent_type: "llm", is_latest: true,
      answers: {}, justifications: {}, answer_field_hashes: {}, created_at: "2026-01-01",
      schema_version_major: 1, schema_version_minor: 0, schema_version_patch: 0,
    }));
    let responseReads = 0;
    afterRead = (source) => {
      if (source === "responses" && ++responseReads === 1) tableData.responses.shift();
    };

    await renderPage();
    expect((captured.view?.summary as { totalLlmDocs: number }).totalLlmDocs).toBe(1001);
    expect(responseReads).toBe(2);
    expect(readCalls.filter((call) => call.table === "responses")[1].filters).toContainEqual(["gt", "id", "r0999"]);
  });

  it("consulta a RPC e as decisões da auto-revisão por id além de 1000 linhas", async () => {
    tableData.projects = [{ id: "p1", pydantic_fields: [], schema_revision: 0, automation_mode: "auto_review_llm" }];
    tableData.field_reviews = Array.from({ length: 1001 }, (_, i) => ({
      id: `fr${String(i).padStart(4, "0")}`, project_id: "p1", document_id: "d1", field_name: "campo",
      superseded_at: null, self_verdict: "admite_erro",
    }));
    rpcResults = { read_error_resolutions: { data: Array.from({ length: 1001 }, (_, i) => ({ id: `r${String(i).padStart(4, "0")}` })) } };

    await renderPage();
    expect(rpcCalls.filter((call) => call.fn === "read_error_resolutions")).toHaveLength(2);
    const decisionReads = readCalls.filter((call) => call.table === "field_reviews");
    expect(decisionReads).toHaveLength(2);
    expect(decisionReads[1].filters).toContainEqual(["gt", "id", "fr0999"]);
  });

  describe("decisão da auto-revisão", () => {
    const response = (id: string, type: string, value: string, isLatest = true) => ({
      id, document_id: "d1", project_id: "p1", respondent_type: type, respondent_id: type === "humano" ? "ana" : null,
      respondent_name: id, is_latest: isLatest, is_partial: false, answers: { q1: value }, justifications: {},
      answer_field_hashes: { q1: "h" }, created_at: "2026-01-01",
      schema_version_major: 1, schema_version_minor: 0, schema_version_patch: 0,
    });
    beforeEach(() => {
      const field = { id: "11111111-1111-4111-8111-111111111111", name: "q1", type: "text", options: null, description: "P", hash: "h" };
      tableData.projects = [{ id: "p1", pydantic_fields: [field], schema_revision: 0, automation_mode: "auto_review_llm" }];
      tableData.documents = [{ id: "d1", title: "Doc", external_id: null, project_id: "p1", excluded_at: null, exclusion_pending_at: null }];
      // A geração antiga do LLM concorda com a pessoa: se contasse, daria consenso.
      tableData.responses = [response("h1", "humano", "Sim"), response("l0", "llm", "Sim", false), response("l1", "llm", "Não")];
      tableData.field_reviews = [{
        id: "fr1", project_id: "p1", document_id: "d1", field_name: "q1", field_hash: "h", self_reviewer_id: "ana",
        human_response_id: "h1", llm_response_id: "l1", human_answer_snapshot: "Sim", llm_answer_snapshot: "Não",
        self_verdict: "contesta_llm", self_reviewed_at: "2026-01-02", superseded_at: null,
        final_verdict: "humano", final_decided_at: "2026-01-03", arbitrator_comment: null,
      }];
    });

    it("arbitragem a favor da pessoa vira erro do LLM na tela", async () => {
      await renderPage();
      expect(captured.view?.errors).toMatchObject([{ documentId: "d1", fieldName: "q1", source: "auto_revisao" }]);
      expect(captured.view?.reviewedEntries).toHaveLength(1);
    });

    it("sem a decisão, a divergência fica pendente e fora da taxa", async () => {
      tableData.field_reviews = [];
      await renderPage();
      expect(captured.view?.errors).toEqual([]);
      expect(captured.view?.reviewedEntries).toEqual([]);
    });
  });

  it("fora da auto-revisão, só lê o conteúdo dos documentos com veredito, e conta todos os do LLM", async () => {
    const field = { id: "11111111-1111-4111-8111-111111111111", name: "q1", type: "text", options: null, description: "P", hash: "h" };
    tableData.projects = [{ id: "p1", pydantic_fields: [field], schema_revision: 0, automation_mode: "compare_humans" }];
    const answer = (id: string, documentId: string, type: string, value: string, isLatest = true) => ({
      id, document_id: documentId, project_id: "p1", respondent_type: type, respondent_id: type === "humano" ? "ana" : null,
      respondent_name: id, is_latest: isLatest, is_partial: false, answers: { q1: value }, justifications: {},
      answer_field_hashes: { q1: "h" }, created_at: "2026-01-01",
      schema_version_major: 1, schema_version_minor: 0, schema_version_patch: 0,
    });
    tableData.documents = ["d1", "d2"].map((id) => ({ id, title: id, external_id: null, project_id: "p1", excluded_at: null, exclusion_pending_at: null }));
    // A escolhida pela arbitragem já foi substituída: ainda precisa ser lida.
    tableData.responses = [
      answer("h0", "d1", "humano", "Sim", false), answer("h1", "d1", "humano", "Talvez"), answer("l1", "d1", "llm", "Não"),
      answer("l2", "d2", "llm", "Não"),
    ];
    tableData.reviews = [{
      id: "rv1", project_id: "p1", document_id: "d1", field_name: "q1", verdict: "Sim", chosen_response_id: "h0",
      comment: null, reviewer_role: null, decided_at: "2026-01-02", field_hash: "h",
    }];

    await renderPage();
    expect(captured.view?.errors).toMatchObject([{ documentId: "d1", chosenVerdict: "Sim", chosenValue: "Sim", llmAnswer: "Não" }]);
    expect(captured.view?.summary).toEqual({ totalLlmDocs: 2, unreviewedLlmDocs: 1 });
    const contentReads = readCalls.filter((call) => call.table === "responses" && /\banswers\b/.test(call.columns));
    expect(contentReads).toHaveLength(1);
    expect(contentReads[0].filters).toContainEqual(["in", "document_id", ["d1"]]);
  });

  it("erro intermediário na RPC impede taxa calculada sobre dados parciais", async () => {
    rpcResults = { read_error_resolutions: [
      { data: Array.from({ length: 1000 }, (_, i) => ({ id: `r${String(i).padStart(4, "0")}` })) },
      { error: { message: "RPC interrompida" } },
    ] };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const html = await renderPage();
    expect(html).toContain("Não foi possível carregar a taxa de erro do LLM agora.");
    expect(captured.view).toBeNull();
    consoleError.mockRestore();
  });
});
