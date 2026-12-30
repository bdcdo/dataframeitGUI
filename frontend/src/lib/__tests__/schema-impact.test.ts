import { describe, expect, it } from "vitest";
import {
  changedQuestions,
  computeSchemaImpact,
  hasImpact,
  type ImpactResponse,
  type ImpactReview,
} from "@/lib/schema-impact";
import type { CodingTaskState } from "@/lib/reopened-questions";
import { planSchemaPersistence } from "@/lib/schema-utils";
import type { PydanticField } from "@/lib/types";

const V05 = { major: 0, minor: 5, patch: 0 };

function field(name: string, over: Partial<PydanticField> = {}): PydanticField {
  return {
    id: `00000000-0000-4000-8000-0000000000${name === "q1" ? "01" : "02"}`,
    name,
    type: "single",
    options: ["Sim", "Não"],
    description: name,
    ...over,
  };
}

const saved = planSchemaPersistence([], [field("q1"), field("q2")], V05).fieldsWithHash;
const hashes = Object.fromEntries(saved.map((f) => [f.name, f.hash!]));

function response(document_id: string, over: Partial<ImpactResponse> = {}): ImpactResponse {
  return {
    document_id,
    respondent_type: "llm",
    is_latest: true,
    is_partial: false,
    answer_field_hashes: hashes,
    schema_version_major: 0,
    schema_version_minor: 5,
    schema_version_patch: 0,
    ...over,
  };
}

function review(document_id: string, field_name: string): ImpactReview {
  return { document_id, field_name, verdict: "Sim", field_hash: hashes[field_name], chosen_response_id: null };
}

function impactOf(
  draft: PydanticField[],
  rows: { responses?: ImpactResponse[]; reviews?: ImpactReview[]; comparisons?: string[]; codingTasks?: CodingTaskState[] },
) {
  const plan = planSchemaPersistence(saved, draft, V05);
  return computeSchemaImpact({
    before: { fields: saved, version: V05 },
    after: { fields: plan.fieldsWithHash, version: plan.bumped },
    responses: rows.responses ?? [],
    reviews: rows.reviews ?? [],
    comparisonDocumentIds: rows.comparisons ?? [],
    codingTasks: rows.codingTasks ?? [],
  });
}

const newOption = [field("q1", { options: ["Sim", "Não", "Talvez"] }), field("q2")];

describe("changedQuestions", () => {
  it.each<[string, PydanticField[], string[]]>([
    ["nada mudou", [field("q1"), field("q2")], []],
    ["opção nova", newOption, ["q1"]],
    ["pergunta removida", [field("q1")], ["q2"]],
    ["pergunta acrescentada não alcança resposta nenhuma", [field("q1"), field("q2"), field("q3")], []],
    ["só a instrução", [field("q1", { help_text: "x" }), field("q2")], []],
  ])("%s", (_name, draft, expected) => {
    expect(changedQuestions(saved, draft)).toEqual(expected);
  });
});

describe("computeSchemaImpact", () => {
  it("conta respostas, vereditos da pergunta e comparações dos documentos alcançados", () => {
    const impact = impactOf(newOption, {
      responses: [response("d1"), response("d1", { respondent_type: "humano" }), response("d2")],
      reviews: [review("d1", "q1"), review("d1", "q2")],
      comparisons: ["d1", "d2", "d3"],
    });
    expect(impact).toEqual({ llmResponses: 2, humanResponses: 1, verdicts: 1, comparisons: 2, reopenable: {}, leavingExport: 0 });
    expect(hasImpact(impact)).toBe(true);
  });

  it("resposta sem hash por campo envelhece pela versão do formulário", () => {
    expect(impactOf(newOption, { responses: [response("d1", { answer_field_hashes: null })] }).llmResponses).toBe(1);
  });

  it("ignora rascunho, substituída e resposta que já era de antes de outra mudança", () => {
    const impact = impactOf(newOption, {
      responses: [
        response("d1", { is_partial: true }),
        response("d1", { is_latest: false }),
        response("d1", { answer_field_hashes: { ...hashes, q1: "hash-antigo" } }),
      ],
      comparisons: ["d1"],
    });
    expect(hasImpact(impact)).toBe(false);
    expect(impact.comparisons).toBe(0);
  });

  // O export só tem as colunas do formulário atual.
  it("pergunta excluída: conta as respostas que saem do arquivo, mesmo as já antigas e os rascunhos", () => {
    const impact = impactOf([field("q1")], {
      responses: [
        response("d1", { respondent_type: "humano", answer_field_hashes: { ...hashes, q2: "hash-antigo" } }),
        response("d2", { is_partial: true }),
        response("d3", { is_latest: false }),
        response("d4", { answer_field_hashes: { q1: hashes.q1 } }),
      ],
    });
    expect(impact.leavingExport).toBe(2);
    expect(hasImpact({ ...impact, llmResponses: 0, humanResponses: 0, verdicts: 0, reopenable: {} })).toBe(true);
  });

  it("pergunta só alterada não tira nada do arquivo", () => {
    expect(impactOf(newOption, { responses: [response("d1")] }).leavingExport).toBe(0);
  });

  it.each<[string, PydanticField["target"], PydanticField["target"] | null, number]>([
    ["só dos pesquisadores, excluída", "human_only", null, 1],
    ["só do LLM, excluída", "llm_only", null, 2],
    ["fora do formulário, excluída", "none", null, 0],
    ["de todos, deixa de ser feita", "all", "none", 3],
    ["de todos, passa a ser só do LLM", "all", "llm_only", 3],
    ["de todos, passa a ser só dos pesquisadores", "all", "human_only", 0],
  ])("conta só quem respondeu a pergunta %s", (_name, before, after, expected) => {
    const withTarget = (target: PydanticField["target"]) => saved.map((f) => (f.name === "q2" ? { ...f, target } : f));
    const impact = computeSchemaImpact({
      before: { fields: withTarget(before), version: V05 },
      after: { fields: after ? withTarget(after) : [saved[0]], version: V05 },
      responses: [response("d1"), response("d2"), response("d1", { respondent_type: "humano" })],
      reviews: [], comparisonDocumentIds: [], codingTasks: [],
    });
    expect(impact.leavingExport).toBe(expected);
  });
});
