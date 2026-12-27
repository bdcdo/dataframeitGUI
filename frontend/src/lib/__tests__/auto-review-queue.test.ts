import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseServerClient } from "@/lib/supabase/server";
import { makeFilterAwareSupabaseMock } from "@/test-utils/supabase-mock";

const createSupabaseAdmin = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdmin }));

import { loadAutoReviewQueue, type AutoReviewScope } from "@/lib/server/auto-review-queue";

// As regras de cada célula estão em `auto-review-computed.test.ts`. Aqui, o que
// a fila lê do banco e o que ela deixa de fora.

type Row = Record<string, unknown>;

const response = (documentId: string, respondentId: string | null, answer: string, overrides: Row = {}) => ({
  id: `${respondentId ?? "llm"}-${documentId}`,
  project_id: "p1",
  document_id: documentId,
  respondent_type: respondentId ? "humano" : "llm",
  respondent_id: respondentId,
  is_latest: true,
  is_partial: false,
  answers: { q1: answer },
  answer_field_hashes: { q1: "h1" },
  ...overrides,
});
const document = (id: string, overrides: Row = {}) => ({
  id, project_id: "p1", excluded_at: null, exclusion_pending_at: null, ...overrides,
});
const comparison = (overrides: Row = {}) => ({
  id: "rv1", project_id: "p1", document_id: "d1", field_name: "q1", field_hash: "h1",
  verdict: "sim", chosen_response_id: "ana-d1", ...overrides,
});
const decision = (overrides: Row = {}) => ({
  id: "fr1", project_id: "p1", document_id: "d1", field_name: "q1", field_hash: "h1",
  self_reviewer_id: "ana", human_response_id: "ana-d1", llm_response_id: "llm-d1",
  human_answer_snapshot: "sim", llm_answer_snapshot: "não", self_verdict: "admite_erro",
  self_reviewed_at: "2026-12-01T00:00:00Z", self_justification: null, superseded_at: null,
  final_verdict: null, final_decided_at: null, arbitrator_comment: null, ...overrides,
});

let tables: Record<string, Row[]>;

beforeEach(() => {
  tables = {
    projects: [{
      id: "p1",
      automation_mode: "auto_review_llm",
      pydantic_fields: [{ name: "q1", type: "text", description: "Q1", hash: "h1" }],
    }],
    documents: [document("d1")],
    responses: [response("d1", "ana", "sim"), response("d1", null, "não")],
    project_members: [{ project_id: "p1", user_id: "ana" }],
  };
});

function load(queryErrors: Record<string, { message: string }> = {}, scope?: AutoReviewScope) {
  const { field_reviews = [], ...visible } = tables;
  const client = (tableData: Record<string, Row[]>) => makeFilterAwareSupabaseMock({ tableData, writeCalls: [], queryErrors });
  createSupabaseAdmin.mockReturnValue(client({ field_reviews }));
  return loadAutoReviewQueue(client(visible) as unknown as SupabaseServerClient, "p1", scope);
}
const pendingDocuments = async () => (await load()).pending.map((item) => item.documentId);

describe("loadAutoReviewQueue", () => {
  it("a divergência com o LLM vira pendência de quem codificou", async () => {
    const { pending, responseById } = await load();
    expect(pending).toEqual([
      expect.objectContaining({ documentId: "d1", fieldName: "q1", llmResponseId: "llm-d1", lapsedDecisionId: null }),
    ]);
    expect(pending[0].human?.id).toBe("ana-d1");
    expect(responseById.get("llm-d1")?.answers).toEqual({ q1: "não" });
  });

  it("quem saiu do projeto deixa a pendência sem dono, em vez de sumir com ela", async () => {
    tables.project_members = [{ project_id: "p2", user_id: "ana" }];
    expect((await load()).pending[0].human).toBeNull();
  });

  it("pergunta reaberta sai da fila até a pessoa responder de novo", async () => {
    tables.projects[0].current_round_id = "atual";
    const task = { id: "t1", project_id: "p1", document_id: "d1", user_id: "ana", type: "codificacao", reopened_fields: ["q1"] };
    tables.responses[0].answer_field_hashes = { q1: "h0" };
    tables.assignments = [{ ...task, round_id: "antiga" }];
    const before = await pendingDocuments();
    tables.assignments = [{ ...task, round_id: "atual" }];
    expect(await pendingDocuments()).toEqual([]);
    tables.responses[0].answer_field_hashes = { q1: "h1" };
    expect(await pendingDocuments()).toEqual(["d1"]);
    // A marca de rodada fechada não esconde nada.
    expect(before).toEqual(["d1"]);
  });

  // A decisão é lida com a service key: a RLS só mostra a cada um as próprias.
  it("campo já decidido por outra pessoa não volta à fila", async () => {
    tables.project_members.push({ project_id: "p1", user_id: "bia" });
    tables.responses.push(response("d1", "bia", "talvez"));
    tables.field_reviews = [decision()];
    expect(await pendingDocuments()).toEqual([]);
  });

  it("com um documento, só ele entra na conta", async () => {
    tables.documents.push(document("d2"));
    tables.responses.push(response("d2", "ana", "sim"), response("d2", null, "não"));
    tables.field_reviews = [decision({ document_id: "d2" })];
    expect((await load({}, { documentId: "d1" })).cells.map((cell) => cell.documentId)).toEqual(["d1"]);
    expect((await load({}, { documentId: "d2" })).pending).toEqual([]);
  });

  // A responsável por um campo depende dos outros codificadores do documento, e
  // o recorte por pessoa não pode perdê-los.
  it("com uma pessoa, a fila dela é a mesma da leitura do projeto inteiro", async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => `d${String(i).padStart(4, "0")}`);
    const pick = (i: number, options: string[]) => options[i % options.length];
    tables.project_members.push({ project_id: "p1", user_id: "bia" }, { project_id: "p1", user_id: "caio" });
    tables.documents = ids.map((id) => document(id));
    tables.responses = ids.flatMap((id, i) => [
      response(id, pick(i, ["ana", "bia", "caio"]), pick(i, ["sim", "não"]), { id: `${pick(i, ["a", "z"])}-${id}` }),
      response(id, pick(i, ["bia", "caio", "ana"]), "sim", { id: `m-${id}` }),
      response(id, null, "não"),
    ]);
    const pendingOf = async (person: string, scope?: AutoReviewScope) => {
      const { pending } = await load({}, scope);
      return pending.filter((item) => item.human?.respondent_id === person)
        .toSorted((a, b) => (a.documentId < b.documentId ? -1 : 1));
    };
    const ana = await pendingOf("ana", { coderId: "ana" });
    expect(ana.length).toBeGreaterThan(100);
    expect(ana).toEqual(await pendingOf("ana"));
    expect((await load({}, { coderId: "ninguém" })).cells).toEqual([]);
  });

  it("documento excluído ou com exclusão pendente fica de fora", async () => {
    tables.documents = [
      document("d1", { excluded_at: "2026-12-01T00:00:00Z" }),
      document("d2", { exclusion_pending_at: "2026-12-01T00:00:00Z" }),
    ];
    tables.responses.push(response("d2", "ana", "sim"), response("d2", null, "não"));
    expect(await load()).toMatchObject({ pending: [], cells: [] });
  });

  it("campo já julgado na Comparação não entra na fila", async () => {
    tables.reviews = [comparison()];
    expect(await pendingDocuments()).toEqual([]);
  });

  it.each([
    ["\"pular\"", { verdict: "pular", chosen_response_id: null }],
    ["veredito de outra versão da pergunta", { field_hash: "h-antigo" }],
    ["veredito de outro campo", { field_name: "q2" }],
    ["veredito de outro documento", { document_id: "d9" }],
    ["veredito de outro projeto", { project_id: "p2" }],
  ])("%s na Comparação não tira o campo da fila", async (_caso, overrides) => {
    tables.reviews = [comparison(overrides)];
    expect(await pendingDocuments()).toEqual(["d1"]);
  });

  it("passa do teto de 1000 linhas do PostgREST em todas as leituras", async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => `d${String(i).padStart(4, "0")}`);
    tables.documents = ids.map((id) => document(id));
    tables.responses = ids.flatMap((id) => [response(id, "ana", "sim"), response(id, null, "não")]);
    // Só o último de cada tabela foi julgado: sem a segunda página, voltaria.
    tables.reviews = ids.map((id, i) => comparison({ id: `rv-${id}`, document_id: id, verdict: i === 1199 ? "sim" : "pular" }));
    tables.field_reviews = ids.map((id, i) =>
      decision({ id: `fr-${id}`, document_id: id, human_answer_snapshot: i === 1198 ? "sim" : "outro" }));
    const pending = await pendingDocuments();
    expect(pending).toHaveLength(1198);
    expect(pending).not.toContain("d1198");
    expect(pending).not.toContain("d1199");
  });

  it("conta os documentos com codificação enviada e sem geração do LLM", async () => {
    tables.documents.push(document("d2"), document("d3"));
    tables.responses.push(response("d2", "ana", "sim"), response("d3", "ana", "sim", { is_partial: true }));
    expect((await load()).documentsWithoutLlm).toBe(1);
  });

  it("fora do modo de auto-revisão não há fila nem documento de fora", async () => {
    tables.projects[0].automation_mode = "compare_llm";
    tables.documents.push(document("d2"));
    tables.responses.push(response("d2", "ana", "sim"));
    expect(await load()).toMatchObject({ pending: [], cells: [], documentsWithoutLlm: 0 });
  });

  it.each(["projects", "documents", "responses", "reviews", "value_equivalences", "field_reviews", "project_members"])(
    "falha em %s lança, em vez de devolver uma fila sem uma parte",
    async (table) => {
      await expect(load({ [`${table}:select`]: { message: "timeout" } })).rejects.toThrow(
        "Não foi possível carregar a fila de auto-revisão",
      );
    },
  );
});
