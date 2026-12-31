import { beforeAll, describe, it, expect, beforeEach, vi } from "vitest";
import { copyWithRef } from "@/test-utils/error-ref";
import {
  makeSupabaseAdminModuleMock,
  makeSupabaseServerModuleMock,
  makeFilterAwareSupabaseMock,
  type RpcCall,
  type QueryError,
  type RpcResult,
  type WriteCall,
} from "@/test-utils/supabase-mock";
import { authModuleMock } from "@/test-utils/auth-mock";

// Mock supabase chainable filter-aware: aplica os .eq/.is/.in/.neq das
// queries às linhas de `tableData`, então cada linha carrega as colunas que a
// action filtra (project_id, self_verdict...). Captura a RPC que sorteia e
// atribui; quem ela escolhe está em `auto_review_decision.test.sql`.
let writeCalls: WriteCall[];
let rpcCalls: RpcCall[];
let rpcResults: Record<string, RpcResult>;
let tableData: Record<string, unknown[]>;
let queryErrors: Record<string, QueryError | null>;

// Linhas que satisfazem os filtros da action para o projeto "p1"; `over`
// ajusta só o que o cenário quer variar.
const pendingReview = (
  id: string,
  documentId: string,
  selfReviewerId: string,
  over: Record<string, unknown> = {},
) => ({
  id,
  project_id: "p1",
  document_id: documentId,
  self_reviewer_id: selfReviewerId,
  self_verdict: "contesta_llm",
  superseded_at: null,
  arbitrator_id: null,
  ...over,
});
const arbitrationCalls = () =>
  rpcCalls.filter((call) => call.fn === "assign_arbitrator");

function makeClient() {
  return makeFilterAwareSupabaseMock({
    tableData,
    writeCalls,
    rpcCalls,
    rpcResults,
    queryErrors,
  });
}

// isProjectCoordinator: hoisted para permitir override por teste.
const hoisted = vi.hoisted(() => ({
  isCoord: vi.fn<() => Promise<boolean>>(async () => true),
  adminFactory: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/auth", () => authModuleMock(hoisted.isCoord));
vi.mock("@/lib/supabase/server", () => makeSupabaseServerModuleMock(makeClient));
vi.mock("@/lib/supabase/admin", () =>
  makeSupabaseAdminModuleMock(makeClient, hoisted.adminFactory),
);

beforeEach(() => {
  writeCalls = [];
  rpcCalls = [];
  rpcResults = {
    assign_arbitrator: { data: 1 },
  };
  queryErrors = {};
  tableData = {
    field_reviews: [],
  };
  hoisted.isCoord.mockResolvedValue(true);
  hoisted.adminFactory.mockClear();
});

async function loadRetry() {
  return (await import("@/actions/field-reviews")).retryPendingArbitrations;
}

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/actions/field-reviews");
}, 30_000);

describe("retryPendingArbitrations — guards", () => {
  it("não-coordenador → erro, sem efeito colateral", async () => {
    hoisted.isCoord.mockResolvedValueOnce(false);
    const retry = await loadRetry();
    const r = await retry("p1");
    expect(r.success).toBe(false);
    expect(r.error).toContain("coordenadores");
    expect(r.assigned).toBe(0);
    expect(writeCalls).toHaveLength(0);
  });

  it("sem field_reviews pendentes → assigned 0 e nenhuma RPC", async () => {
    tableData.field_reviews = [];
    const retry = await loadRetry();
    const r = await retry("p1");
    expect(r.success).toBe(true);
    expect(r.assigned).toBe(0);
    expect(r.stillNoPool).toBe(0);
    expect(arbitrationCalls()).toHaveLength(0);
  });
});

describe("retryPendingArbitrations — agrupamento por (document_id, self_reviewer_id)", () => {
  it("um sorteio por documento e auto-revisor, com todos os campos dele", async () => {
    tableData.field_reviews = [
      pendingReview("fr1", "doc1", "userA"),
      pendingReview("fr2", "doc1", "userA"),
      pendingReview("fr3", "doc1", "userC"),
      pendingReview("fr4", "doc2", "userA"),
    ];
    rpcResults.assign_arbitrator = { data: 2 };
    const retry = await loadRetry();
    expect(await retry("p1")).toEqual({ success: true, assigned: 6, stillNoPool: 0 });
    const args = (documentId: string, reviewerId: string, ids: string[]) => ({
      p_project_id: "p1",
      p_document_id: documentId,
      p_self_reviewer_id: reviewerId,
      p_field_review_ids: ids,
    });
    expect(arbitrationCalls().map((call) => call.args)).toEqual([
      args("doc1", "userA", ["fr1", "fr2"]),
      args("doc1", "userC", ["fr3"]),
      args("doc2", "userA", ["fr4"]),
    ]);
    expect(writeCalls).toHaveLength(0);
  });

  it("sem árbitro elegível → conta cada caso em stillNoPool", async () => {
    tableData.field_reviews = [pendingReview("fr1", "doc1", "userA"), pendingReview("fr2", "doc1", "userA")];
    rpcResults.assign_arbitrator = { data: 0 };
    const retry = await loadRetry();
    expect(await retry("p1")).toEqual({ success: true, assigned: 0, stillNoPool: 2 });
  });

  it("acima de 1000 linhas, atribui todos os campos", async () => {
    tableData.field_reviews = Array.from({ length: 1001 }, (_, i) =>
      pendingReview(`fr${String(i).padStart(4, "0")}`, "doc1", "userA"),
    );
    const retry = await loadRetry();
    await retry("p1");
    expect((arbitrationCalls()[0].args as { p_field_review_ids: string[] }).p_field_review_ids).toHaveLength(1001);
  });

  it.each([
    ["já tem árbitro", { arbitrator_id: "userX" }],
    ["foi substituído", { superseded_at: "2026-01-01T00:00:00Z" }],
    ["auto-revisor admitiu o erro", { self_verdict: "admite_erro" }],
    ["é de outro projeto", { project_id: "p2" }],
  ])("field_review que %s não é reprocessado", async (_caso, over) => {
    tableData.field_reviews = [pendingReview("fr1", "doc1", "userA", over)];
    const retry = await loadRetry();
    expect(await retry("p1")).toEqual({ success: true, assigned: 0, stillNoPool: 0 });
    expect(arbitrationCalls()).toHaveLength(0);
  });
});

describe("retryPendingArbitrations — falha", () => {
  // O texto em inglês e o code vão ao log, o toast recebe a copy pt-BR (#502).
  it.each([
    ["da leitura", () => { queryErrors["field_reviews:select"] = { message: "deadlock detected", code: "40P01" }; }],
    ["da RPC", () => { rpcResults.assign_arbitrator = { error: { message: "deadlock detected", code: "40P01" } }; }],
  ])("%s vira a copy pt-BR com código", async (_caso, arrange) => {
    tableData.field_reviews = [pendingReview("fr1", "doc1", "userA")];
    arrange();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const retry = await loadRetry();
    expect(await retry("p1")).toEqual({
      success: false,
      error: copyWithRef("Não foi possível redistribuir as arbitragens pendentes. Tente novamente."),
      assigned: 0,
      stillNoPool: 0,
    });
    expect(consoleError.mock.calls[0]?.join(" ")).toContain("redistribuição das arbitragens falhou");
    consoleError.mockRestore();
  });
});
