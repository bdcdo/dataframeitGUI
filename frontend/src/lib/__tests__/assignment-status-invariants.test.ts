import { describe, expect, it } from "vitest";
import {
  concludedCodingWithoutResponseViolations,
  contestedArbitrationViolations,
  pendingCodingCandidates,
} from "@/lib/assignment-status-invariants";

const ACTIVE = new Set(["d1"]);

describe("concludedCodingWithoutResponseViolations", () => {
  const concluded = [{ id: "a1", document_id: "d1", user_id: "u1", round_id: "R3" }];
  const response = (round_id: string) => ({ document_id: "d1", respondent_id: "u1", round_id });

  it("response da rodada da atribuição sustenta a conclusão", () => {
    expect(concludedCodingWithoutResponseViolations({ concludedCoding: concluded, humanResponses: [response("R3")], activeDocIds: ACTIVE })).toEqual([]);
  });

  // A escrita perdida na rodada nova não pode passar só porque a response da
  // rodada anterior, rebaixada, continua no banco.
  it("response só de rodada anterior não sustenta a conclusão da corrente", () => {
    expect(concludedCodingWithoutResponseViolations({ concludedCoding: concluded, humanResponses: [response("R2")], activeDocIds: ACTIVE })).toEqual([
      { key: "a1", detail: "assignment concluído sem response (doc d1, user u1)" },
    ]);
  });

  it("doc excluído não viola", () => {
    expect(concludedCodingWithoutResponseViolations({ concludedCoding: concluded, humanResponses: [], activeDocIds: new Set() })).toEqual([]);
  });
});

describe("pendingCodingCandidates", () => {
  const response = { id: "r1", document_id: "d1", respondent_id: "u1", round_id: "R3" };

  it("assignment não concluído da rodada da response é candidato", () => {
    const assignments = [{ document_id: "d1", user_id: "u1", round_id: "R3", status: "pendente", reopened_fields: [] }];
    expect(pendingCodingCandidates({ submitted: [response], codingAssignments: assignments, activeDocIds: ACTIVE })).toEqual([
      { ...response, assignmentStatus: "pendente" },
    ]);
  });

  // Produção, 2026-12-22: a troca de rodada deixou a atribuição da rodada
  // anterior 'pendente', e a pesquisadora concluiu a da rodada corrente. Em
  // qualquer ordem de leitura, a rodada anterior não pode decidir.
  it("atribuição aberta de rodada anterior não esconde a concluída da rodada corrente", () => {
    const old = { document_id: "d1", user_id: "u1", round_id: "R2", status: "pendente", reopened_fields: [] };
    const current = { document_id: "d1", user_id: "u1", round_id: "R3", status: "concluido", reopened_fields: [] };
    expect(pendingCodingCandidates({ submitted: [response], codingAssignments: [current, old], activeDocIds: ACTIVE })).toEqual([]);
    expect(pendingCodingCandidates({ submitted: [response], codingAssignments: [old, current], activeDocIds: ACTIVE })).toEqual([]);
  });

  it("sem assignment na rodada da response, ou doc excluído, não é candidato", () => {
    const old = { document_id: "d1", user_id: "u1", round_id: "R2", status: "pendente", reopened_fields: [] };
    expect(pendingCodingCandidates({ submitted: [response], codingAssignments: [old], activeDocIds: ACTIVE })).toEqual([]);
    const current = { ...old, round_id: "R3" };
    expect(pendingCodingCandidates({ submitted: [response], codingAssignments: [current], activeDocIds: new Set() })).toEqual([]);
  });

  it("tarefa reaberta por pergunta alterada está em aberto de propósito", () => {
    const reopened = { document_id: "d1", user_id: "u1", round_id: "R3", status: "em_andamento", reopened_fields: ["q1"] };
    expect(pendingCodingCandidates({ submitted: [response], codingAssignments: [reopened], activeDocIds: ACTIVE })).toEqual([]);
  });

  it("status NULL conta como não concluído", () => {
    const assignments = [{ document_id: "d1", user_id: "u1", round_id: "R3", status: null, reopened_fields: [] }];
    expect(pendingCodingCandidates({ submitted: [response], codingAssignments: assignments, activeDocIds: ACTIVE })).toEqual([
      { ...response, assignmentStatus: null },
    ]);
  });
});

describe("contestedArbitrationViolations", () => {
  const pending = [{ id: "fr1", document_id: "d1", arbitrator_id: "a1" }];
  const check = (statuses: (string | null)[], active = ACTIVE) =>
    contestedArbitrationViolations({
      pending,
      arbitrationAssignments: statuses.map((status) => ({ document_id: "d1", user_id: "a1", status })),
      activeDocIds: active,
    });

  it("contestação com arbitragem aberta não viola", () => {
    expect(check(["pendente"])).toEqual([]);
    expect(check([null])).toEqual([]);
  });

  // Produção, 2026-12-22: a arbitragem da rodada anterior estava concluída e
  // a da rodada corrente, aberta. A fila mostra o documento pela aberta.
  it("arbitragem concluída de outra rodada não esconde a aberta, em qualquer ordem", () => {
    expect(check(["concluido", "pendente"])).toEqual([]);
    expect(check(["pendente", "concluido"])).toEqual([]);
  });

  it("só arbitragem concluída, ou nenhuma, viola e diz qual", () => {
    expect(check(["concluido"])).toEqual([
      { key: "fr1", detail: "contestação pendente com assignment 'concluido' (doc d1, árbitro a1)" },
    ]);
    expect(check([])).toEqual([
      { key: "fr1", detail: "contestação pendente com assignment INEXISTENTE (doc d1, árbitro a1)" },
    ]);
  });

  it("doc excluído não viola", () => {
    expect(check([], new Set())).toEqual([]);
  });
});
