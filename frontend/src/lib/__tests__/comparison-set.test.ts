import { describe, it, expect } from "vitest";
import {
  comparisonSet,
  type ComparisonCandidate,
} from "@/lib/comparison-set";
import { groupValueEquivalencesByField, type ValueEquivalence } from "@/lib/equivalence";
import { defaultMinVersion } from "@/lib/compare-version";
import type { PydanticField } from "@/lib/types";

const project = {
  schema_version_major: 1,
  schema_version_minor: 0,
  schema_version_patch: 0,
};
const minVersion = defaultMinVersion(project);

const q1: PydanticField = { id: "00000000-0000-4000-8000-000000000001", name: "q1", type: "text", options: null, description: "", required: true, hash: "q1-hash" };
const q2: PydanticField = { id: "00000000-0000-4000-8000-000000000002", name: "q2", type: "text", options: null, description: "", required: true };

function human(id: string, answers: Record<string, unknown>, over: Partial<ComparisonCandidate> = {}): ComparisonCandidate {
  return {
    id: `r-${id}`,
    document_id: "doc1",
    respondent_id: id,
    respondent_type: "humano",
    is_latest: true,
    is_partial: false,
    answers,
    answer_field_hashes: null,
    schema_version_major: 1,
    schema_version_minor: 0,
    schema_version_patch: 0,
    created_at: "2026-01-01T00:00:00Z",
    ...over,
  };
}

function llm(answers: Record<string, unknown>, over: Partial<ComparisonCandidate> = {}): ComparisonCandidate {
  return { ...human("llm", answers, over), id: "r-llm", respondent_id: null, respondent_type: "llm", ...over };
}

function setOf(responses: ComparisonCandidate[], fields: PydanticField[] = [q1], equivalences?: ValueEquivalence[]) {
  return comparisonSet({
    fields,
    responses,
    minVersion,
    equivalencesByField: equivalences ? groupValueEquivalencesByField(equivalences) : undefined,
  });
}

describe("comparisonSet: respostas que contam", () => {
  it("codificação parcial fica fora; a completa no envio conta mesmo sem a obrigatória criada depois", () => {
    // Ana enviou quando só existia q1 (carimbo sem q2); Beto já respondeu q2.
    const ana = human("ana", { q1: "A" }, { answer_field_hashes: { q1: "h-q1" } });
    const beto = human("beto", { q1: "B", q2: "sim" }, { answer_field_hashes: { q1: "h-q1", q2: "h-q2" } });
    const caio = human("caio", { q1: "C" }, { is_partial: true });
    const set = setOf([ana, beto, caio], [q1, q2]);

    expect(set.counted.map((r) => r.id)).toEqual(["r-ana", "r-beto"]);
    // q2 não diverge: Ana respondeu antes de q2 existir.
    expect(set.toResolve).toEqual(["q1"]);
  });

  it("resposta abaixo do piso de versão não conta, humana ou LLM", () => {
    const antiga = { schema_version_major: 0, schema_version_minor: 9, schema_version_patch: 0 };
    const set = setOf([human("ana", { q1: "A" }), human("beto", { q1: "B" }, antiga), llm({ q1: "C" }, antiga)]);

    expect(set.counted.map((r) => r.id)).toEqual(["r-ana"]);
    expect(set.toResolve).toEqual([]);
  });

  describe("quem respondeu em mais de uma rodada", () => {
    const antes = human("ana", { q1: "A" });
    const depois = human("ana", { q1: "B" }, { id: "r-ana-2", created_at: "2026-02-01T00:00:00Z" });

    it("conta uma vez, com a resposta mais recente, e não diverge de si", () => {
      for (const responses of [[antes, depois], [depois, antes]]) {
        const set = setOf(responses);
        expect(set.counted.map((r) => r.id)).toEqual(["r-ana-2"]);
        expect(set.humanRespondentCount).toBe(1);
        expect(set.toResolve).toEqual([]);
      }
    });

    it("a resposta anterior não diverge da dos outros", () => {
      expect(setOf([antes, depois, human("beto", { q1: "B" })]).toResolve).toEqual([]);
      expect(setOf([antes, depois, human("beto", { q1: "A" })]).toResolve).toEqual(["q1"]);
    });

    it("o rascunho da rodada nova não tira a enviada", () => {
      const set = setOf([antes, { ...depois, is_partial: true }]);
      expect(set.counted.map((r) => r.id)).toEqual(["r-ana"]);
    });
  });
});

describe("comparisonSet: divergência a resolver", () => {
  it("divergência só do LLM também fica para resolver", () => {
    const set = setOf([human("ana", { q1: "A" }), human("beto", { q1: "A" }), llm({ q1: "X" })]);

    expect(set.toResolve).toEqual(["q1"]);
  });

  it("LLM parcial não conta, e uma resposta só não tem par para divergir", () => {
    const set = setOf([human("ana", { q1: "A" }), llm({ q1: "X" }, { is_partial: true })]);

    expect(set.counted.map((r) => r.id)).toEqual(["r-ana"]);
    expect(set.toResolve).toEqual([]);
  });

  it("equivalência registrada funde a divergência", () => {
    const ana = human("ana", { q1: "não informado" });
    const beto = human("beto", { q1: "NI" });
    const equivalence: ValueEquivalence = {
      id: "eq1",
      field_name: "q1",
      field_hash: "q1-hash",
      value_a: "não informado",
      value_b: "NI",
      reviewer_id: "rev",
    };

    expect(setOf([ana, beto]).toResolve).toEqual(["q1"]);
    const fundido = setOf([ana, beto], [q1], [equivalence]);
    expect(fundido.toResolve).toEqual([]);
  });
});
