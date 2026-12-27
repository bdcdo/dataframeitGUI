import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFilterAwareSupabaseMock, type RpcCall, type RpcResult } from "@/test-utils/supabase-mock";
import { FIELD, projectRow } from "./schema-test-fixtures";

const state = vi.hoisted(() => ({
  tableData: {} as Record<string, unknown[]>,
  rpcs: [] as RpcCall[],
  rpcResults: {} as Record<string, RpcResult | RpcResult[]>,
  isCoordinator: true,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  requireCoordinator: async (_projectId: string, message: string) =>
    state.isCoordinator ? { ok: true, user: { id: "coord" } } : { ok: false, error: message },
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () => makeFilterAwareSupabaseMock({
    tableData: state.tableData, writeCalls: [], rpcCalls: state.rpcs, rpcResults: state.rpcResults,
  }),
}));

const concludeSettledComparisons = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/server/compare-assignment-sync", () => ({ concludeSettledComparisons }));

import { previewOutdatedQuestions, requestOutdatedQuestions } from "../reopened-questions";

const OTHER = { ...FIELD, id: "00000000-0000-4000-8000-0000000000ff", name: "q2", description: "Outra", hash: "q2-novo" };
const DETAIL = {
  ...FIELD, id: "00000000-0000-4000-8000-0000000000fe", name: "q3", description: "Detalhe", hash: "q3-novo",
  condition: { field: "q2", equals: "sim" },
};
const task = (n: number, archived = false) => ({
  id: `a${n}`, project_id: "p1", document_id: `d${n}`, user_id: "ana", type: "codificacao", round_id: "atual",
  reopened_fields: [], documents: { excluded_at: archived ? "2026-12-01T00:00:00Z" : null },
});
const response = (n: number, q2: string) => ({
  id: `r${n}`, project_id: "p1", document_id: `d${n}`, respondent_type: "humano", respondent_id: "ana", round_id: "atual",
  is_latest: true, is_partial: false, answers: { q1: "x", q2, q3: "y" }, updated_at: `em-r${n}`,
  answer_field_hashes: { q1: "q1-novo", q2: "velho", q3: "velho" },
});

beforeEach(() => {
  concludeSettledComparisons.mockClear();
  state.isCoordinator = true;
  state.rpcs = [];
  state.rpcResults = { request_reopened_questions: { data: null } };
  state.tableData = {
    projects: [projectRow({
      pydantic_fields: [{ ...FIELD, hash: "q1-novo" }, OTHER, DETAIL], current_round_id: "atual", schema_revision: 4,
    })],
    assignments: [task(1), task(2), task(3, true)],
    responses: [response(1, "sim"), response(2, "não"), response(3, "sim")],
    project_members: [{ id: "m1", project_id: "p1", user_id: "ana" }],
  };
});

describe("perguntas que já tinham mudado", () => {
  it("lista as alteradas com quantas codificações voltariam, só de quem vê cada uma", async () => {
    expect(await previewOutdatedQuestions("p1")).toEqual({
      questions: [
        { name: "q2", description: "Outra", codings: 2, open: 0 },
        { name: "q3", description: "Detalhe", codings: 1, open: 0 },
      ],
    });
  });

  it("reabre só as escolhidas, sobre a revisão lida", async () => {
    expect(await requestOutdatedQuestions("p1", { asked: ["q3"], kept: [] })).toEqual({ codings: 1 });
    expect(state.rpcs).toEqual([{
      fn: "request_reopened_questions",
      args: {
        p_project_id: "p1", p_expected_revision: 4,
        p_plan: {
          read: { a1: ["em-r1", []], a2: ["em-r2", []], a3: ["em-r3", []] },
          updates: ["a1", "a3"].map((id) => ({ id, reopened_fields: ["q3"] })),
        },
      },
    }]);
  });

  it("retira o pedido já feito, e a contagem mostra o que está em aberto", async () => {
    state.tableData.assignments = [{ ...task(1), reopened_fields: ["q2"] }, task(2)];
    expect(await previewOutdatedQuestions("p1")).toMatchObject({ questions: [{ name: "q2", codings: 2, open: 1 }, { name: "q3" }] });
    expect(await requestOutdatedQuestions("p1", { asked: [], kept: ["q2"] })).toEqual({ codings: 0 });
    expect(state.rpcs[0].args).toMatchObject({ p_plan: { updates: [{ id: "a1", reopened_fields: [] }] } });
    // A tarefa volta a concluída sem envio, e a comparação do documento a esperava.
    expect(concludeSettledComparisons.mock.calls).toEqual([[expect.anything(), "p1", ["d1"]]]);
  });

  it("codificação enviada no meio: relê e tenta de novo", async () => {
    state.rpcResults = { request_reopened_questions: [{ error: { code: "P0R02", message: "mudou" } }, { data: null }] };
    expect(await requestOutdatedQuestions("p1", { asked: ["q2"], kept: [] })).toEqual({ codings: 2 });
    expect(state.rpcs).toHaveLength(2);
  });

  it("só a coordenação conta e pede", async () => {
    state.isCoordinator = false;
    expect(await previewOutdatedQuestions("p1")).toEqual({ error: expect.any(String) });
    expect(await requestOutdatedQuestions("p1", { asked: ["q2"], kept: [] })).toEqual({ error: expect.any(String) });
    expect(state.rpcs).toEqual([]);
  });
});
