import { describe, expect, it } from "vitest";
import {
  computeAutoReviewCells,
  pendingSelfReviews,
  type AutoReviewCell,
  type AutoReviewDecision,
  type AutoReviewInput,
  type AutoReviewResponse,
} from "@/lib/auto-review-computed";
import { groupValueEquivalencesByField, type ValueEquivalence } from "@/lib/equivalence";
import type { PydanticField } from "@/lib/types";

const DOC = "doc";
const HASH = "h1";

function field(overrides: Partial<PydanticField> = {}): PydanticField {
  return { id: "11111111-1111-4111-8111-111111111111", name: "q1", type: "text", options: null, description: "P1", hash: HASH, ...overrides };
}

function response(
  id: string,
  respondent: string | null,
  answers: Record<string, unknown>,
  hashes: Record<string, string> = { q1: HASH, q2: HASH },
): AutoReviewResponse {
  return {
    id,
    document_id: DOC,
    respondent_type: respondent === null ? "llm" : "humano",
    respondent_id: respondent,
    answers,
    answer_field_hashes: hashes,
    is_partial: false,
    created_at: "2026-01-01T00:00:00Z",
  };
}

function decision(overrides: Partial<AutoReviewDecision> = {}): AutoReviewDecision {
  return {
    id: "d1",
    document_id: DOC,
    field_name: "q1",
    field_hash: HASH,
    self_reviewer_id: "ana",
    human_response_id: "r1",
    llm_response_id: "llm",
    human_answer_snapshot: "sim",
    llm_answer_snapshot: "não",
    self_verdict: "admite_erro",
    self_reviewed_at: "2026-12-01T00:00:00Z",
    final_verdict: null,
    final_decided_at: null,
    arbitrator_comment: null,
    self_justification: null,
    ...overrides,
  };
}

function equal(a: string, b: string, hash = HASH): ValueEquivalence {
  return { id: `${a}=${b}`, field_name: "q1", field_hash: hash, value_a: a, value_b: b, reviewer_id: null };
}

interface Scenario extends Partial<Omit<AutoReviewInput, "equivalencesByField" | "responses">> {
  humans?: AutoReviewResponse[];
  llms?: AutoReviewResponse[];
  equivalences?: ValueEquivalence[];
}

// Ana respondeu "sim" e o LLM "não", salvo o que o cenário trocar.
function cells({
  equivalences,
  humans = [response("r1", "ana", { q1: "sim" })],
  llms = [response("llm", null, { q1: "não" })],
  ...overrides
}: Scenario = {}): AutoReviewCell[] {
  return computeAutoReviewCells({
    automationMode: "auto_review_llm",
    fields: [field()],
    responses: [...humans, ...llms],
    decisions: [],
    ...overrides,
    equivalencesByField: groupValueEquivalencesByField(equivalences),
  });
}

const draft = (r: AutoReviewResponse): AutoReviewResponse => ({ ...r, is_partial: true });
const only = (scenario?: Scenario) => cells(scenario)[0];

const MEMBERS = new Set(["ana", "bia"]);
/** De quem é a pendência; `undefined` quando o campo não está na fila. */
function owner(scenario?: Scenario, memberIds = MEMBERS): string | null | undefined {
  const [pending] = pendingSelfReviews(cells(scenario), memberIds);
  return pending && (pending.human?.respondent_id ?? null);
}

describe("os dois erros da lista de pendências gravada", () => {
  it("divergência sem linha gravada é pendência, e não consenso", () => {
    expect(only()).toMatchObject({ provenance: "aguarda_auto_revisao", answer: null });
    expect(owner()).toBe("ana");
  });

  it('"=" criado depois a tira da fila', () => {
    const equivalences = [equal("sim", "não")];
    expect(only({ equivalences })).toMatchObject({ provenance: "consenso", answer: "não" });
    expect(owner({ equivalences })).toBeUndefined();
  });

  it('"=" de outra versão da pergunta não tira', () => {
    expect(only({ equivalences: [equal("sim", "não", "h0")] }).provenance).toBe("aguarda_auto_revisao");
  });
});

describe("o que entra na conta", () => {
  it.each(["compare_llm", "compare_humans", "none", null])("fora da auto-revisão (%s) não há célula", (automationMode) => {
    expect(cells({ automationMode, decisions: [decision()] })).toEqual([]);
  });

  it("rascunho não abre pendência nem consenso, nem o humano nem o do LLM", () => {
    expect(only({ humans: [draft(response("r1", "ana", { q1: "sim" }))] }).provenance).toBe("sem_comparacao");
    expect(cells({ llms: [draft(response("llm", null, { q1: "não" }))] })).toEqual([]);
  });
});

describe("consenso exige comparação", () => {
  it("respostas iguais a menos de caixa e acento são consenso, com a redação do LLM", () => {
    expect(only({ humans: [response("r1", "ana", { q1: "NAO" })] })).toMatchObject({
      provenance: "consenso",
      answer: "não",
    });
  });

  it.each<[string, Scenario]>([
    ["ninguém codificou", { humans: [] }],
    ["codificação incompleta", {
      fields: [field(), field({ name: "q2" })],
      humans: [response("r1", "ana", { q1: "sim" })],
      llms: [response("llm", null, { q1: "não", q2: "x" })],
    }],
    ["campo que o humano não revisa", { fields: [field({ target: "llm_only" })] }],
    ["campo que o LLM não responde", { fields: [field({ target: "human_only" })] }],
    ["campo que o LLM não responde, criado depois da rodada dele", {
      fields: [field({ target: "human_only" })],
      llms: [response("llm", null, {}, { q2: HASH })],
    }],
    ["campo criado depois da codificação", { humans: [response("r1", "ana", {}, { q2: HASH })] }],
  ])("%s: sem comparação, sem gabarito", (_, scenario) => {
    expect(only(scenario)).toMatchObject({ provenance: "sem_comparacao", answer: null });
  });

  it("campo que a condição esconde do LLM não se compara", () => {
    const child = field({ name: "q2", condition: { field: "q1", equals: "sim" } });
    const result = cells({
      fields: [field(), child],
      humans: [response("r1", "ana", { q1: "sim", q2: "x" })],
    });
    expect(result.map((c) => c.provenance)).toEqual(["aguarda_auto_revisao", "sem_comparacao"]);
  });

  it("pergunta que a geração do LLM não respondeu espera nova rodada", () => {
    expect(only({ llms: [response("llm", null, {}, { q2: HASH })] }).provenance).toBe("pergunta_alterada");
  });
});

describe("a decisão e o que ela produz", () => {
  it.each([
    [{ self_verdict: "admite_erro" }, "auto_corrigido", "não"],
    [{ self_verdict: "equivalente" }, "equivalente", "sim"],
    [{ self_verdict: "ambiguo" }, "ambiguo", null],
    [{ self_verdict: "contesta_llm" }, "aguarda_arbitragem", null],
    [{ self_verdict: "contesta_llm", final_verdict: "humano" }, "arbitrado", "sim"],
    [{ self_verdict: "contesta_llm", final_verdict: "llm" }, "arbitrado", "não"],
  ] as const)("%o vira %s", (verdict, provenance, answer) => {
    expect(only({ decisions: [decision(verdict)] })).toMatchObject({ provenance, answer });
  });

  it.each<[string, Scenario]>([
    ["a pergunta mudou", { decisions: [decision({ field_hash: "h0" })] }],
    ["a decisão não prova a pergunta", { decisions: [decision({ field_hash: null })] }],
    ["o pesquisador trocou a resposta", { humans: [response("r1", "ana", { q1: "talvez" })], decisions: [decision()] }],
    ["o LLM trocou a resposta", { llms: [response("llm", null, { q1: "talvez" })], decisions: [decision()] }],
  ])("deixa de valer quando %s", (_, scenario) => {
    expect(only(scenario)).toMatchObject({ provenance: "aguarda_auto_revisao", decision: null });
  });

  it.each<[string, Scenario]>([
    ["a codificação é reaberta como rascunho", { humans: [draft(response("r1", "ana", { q1: "sim" }))] }],
    ["outra pergunta vira obrigatória e está em branco", {
      fields: [field(), field({ name: "q2" })],
      llms: [response("llm", null, { q1: "não", q2: "x" })],
    }],
  ])("continua valendo quando %s", (_, scenario) => {
    expect(only({ ...scenario, decisions: [decision()] })).toMatchObject({ provenance: "auto_corrigido", answer: "não" });
    const changed = decision({ human_answer_snapshot: "talvez" });
    expect(only({ ...scenario, decisions: [changed] }).provenance).toBe("sem_comparacao");
  });

  it("sobrevive a uma execução nova do LLM que repete a resposta", () => {
    expect(only({ llms: [response("llm-2", null, { q1: "Não" })], decisions: [decision()] })).toMatchObject({
      provenance: "auto_corrigido",
      llmResponseId: "llm-2",
    });
  });

  it("compara multi como conjunto, sem ligar para a ordem", () => {
    const multi = field({ type: "multi", options: ["a", "b", "c"] });
    const judged = decision({ human_answer_snapshot: ["a", "b"], llm_answer_snapshot: ["c"] });
    const scenario = { fields: [multi], llms: [response("llm", null, { q1: ["c"] })], decisions: [judged] };
    expect(only({ ...scenario, humans: [response("r1", "ana", { q1: ["b", "a"] })] }).provenance).toBe("auto_corrigido");
    expect(only({ ...scenario, humans: [response("r1", "ana", { q1: ["b"] })] }).provenance).toBe("aguarda_auto_revisao");
  });

  it("entre duas que valem, vence a mais recente", () => {
    const newer = decision({ id: "d2", self_verdict: "ambiguo", self_reviewed_at: "2026-12-02T00:00:00Z" });
    expect(only({ decisions: [newer, decision()] }).decision?.id).toBe("d2");
  });

  it('"equivalente" guarda a redação do pesquisador; outra decisão cede ao "="', () => {
    const equivalences = [equal("sim", "não")];
    expect(only({ equivalences, decisions: [decision({ self_verdict: "equivalente" })] })).toMatchObject({
      provenance: "equivalente",
      answer: "sim",
    });
    expect(only({ equivalences, decisions: [decision({ self_verdict: "contesta_llm" })] })).toMatchObject({
      provenance: "consenso",
      decision: null,
    });
  });

  it('"equivalente" vale sem o "=", que não é gravado para valor ausente nem funde multi', () => {
    const judged = decision({ self_verdict: "equivalente", human_answer_snapshot: null });
    expect(only({ humans: [response("r1", "ana", { q1: null })], fields: [field({ required: false })], decisions: [judged] }))
      .toMatchObject({ provenance: "equivalente", answer: null });
  });
});

describe("um responsável por documento e campo", () => {
  const ana = response("r2", "ana", { q1: "sim" });
  const bia = response("r1", "bia", { q1: "talvez" });

  it("é o do menor id de resposta, seja qual for a ordem de leitura", () => {
    expect(owner({ humans: [ana, bia] })).toBe("bia");
    expect(owner({ humans: [bia, ana] })).toBe("bia");
  });

  it("passa a quem ainda diverge quando o primeiro concorda com o LLM", () => {
    expect(owner({ humans: [ana, response("r1", "bia", { q1: "não" })] })).toBe("ana");
  });

  it("campo já decidido não volta à fila porque outro codificador também diverge", () => {
    const scenario = { humans: [ana, bia], decisions: [decision()] };
    expect(only(scenario).provenance).toBe("auto_corrigido");
    expect(owner(scenario)).toBeUndefined();
  });

  it('nem quando a decisão foi "equivalente" e o "=" já fundiu os valores de quem decidiu', () => {
    const judged = decision({ self_verdict: "equivalente" });
    expect(only({ humans: [ana, bia], decisions: [judged], equivalences: [equal("sim", "não")] }).provenance)
      .toBe("equivalente");
  });

  it("quem saiu do projeto não recebe pendência, e a decisão dele continua valendo", () => {
    const members = new Set(["ana"]);
    expect(owner({ humans: [ana, bia] }, members)).toBe("ana");
    expect(owner({ humans: [bia] }, members)).toBeNull();
    const judged = decision({ self_reviewer_id: "bia", human_answer_snapshot: "talvez" });
    expect(only({ humans: [bia], decisions: [judged] }).provenance).toBe("auto_corrigido");
  });
});
