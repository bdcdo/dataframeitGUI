import type { ValueEquivalence } from "@/lib/equivalence";
import { describe, it, expect } from "vitest";
import {
  computeLlmErrorMetrics,
  type LlmErrorMetricsInput,
  type MetricsResponse,
  type MetricsReview,
} from "@/lib/llm-error-metrics";
import type { AutoReviewCell, AutoReviewDecision, AutoReviewProvenance } from "@/lib/auto-review-computed";
import type { PydanticField } from "@/lib/types";
import {
  errorDecisionSchema,
  errorQueueTab,
  type ErrorDecision,
  type ErrorResolutionContext,
  type ErrorResolutionRow,
} from "@/lib/error-resolution";
import { resolutionFixture } from "./error-resolution-fixture";

function field(overrides: Partial<PydanticField> = {}): PydanticField {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    name: "x",
    type: "text",
    options: null,
    description: "",
    target: "all",
    hash: `h-${overrides.name ?? "x"}`,
    ...overrides,
  };
}

function response(overrides: Partial<MetricsResponse> = {}): MetricsResponse {
  return {
    id: "r1",
    document_id: "doc1",
    respondent_type: "humano",
    is_latest: true,
    is_partial: false,
    answers: {},
    justifications: null,
    answer_field_hashes: null,
    created_at: "2026-01-01T00:00:00Z",
    schema_version_major: 1,
    schema_version_minor: 0,
    schema_version_patch: 0,
    ...overrides,
  };
}

function review(overrides: Partial<MetricsReview> = {}): MetricsReview {
  return {
    id: "review1",
    document_id: "doc1",
    field_name: "x",
    verdict: "sim",
    chosen_response_id: "rh",
    comment: null,
    reviewer_role: null, decided_at: "2026-02-01T00:00:00Z",
    field_hash: null,
    ...overrides,
  };
}

function decision(overrides: Partial<AutoReviewDecision> = {}): AutoReviewDecision {
  return {
    id: "fr",
    document_id: "doc1",
    field_name: "x",
    field_hash: "h-x",
    self_reviewer_id: "ana",
    human_response_id: "rh",
    llm_response_id: "rllm",
    human_answer_snapshot: "N/A",
    llm_answer_snapshot: "NI",
    self_verdict: "contesta_llm",
    self_reviewed_at: "2026-02-20T00:00:00Z",
    final_verdict: "humano",
    final_decided_at: "2026-03-01T00:00:00Z",
    arbitrator_comment: null,
    self_justification: null,
    ...overrides,
  };
}

// O que cada célula é, `computeAutoReviewCells` decide e testa; aqui só importa
// o que a métrica faz com ela.
function cell(overrides: Partial<AutoReviewCell> = {}): AutoReviewCell {
  return {
    documentId: "doc1",
    fieldName: "x",
    provenance: "consenso",
    answer: null,
    llmResponseId: overrides.documentId === "doc2" ? "rllm2" : "rllm",
    decision: null,
    lapsedDecisionId: null,
    awaiting: [],
    ...overrides,
  };
}

// Equivalência de VALOR no campo `x` (versão `h-x` da pergunta). Os ids das
// respostas que o revisor fundiu só compõem o id: a equivalência vale para
// quaisquer respostas com esses valores.
function equiv(
  a: string,
  b: string,
  valueA: unknown,
  valueB: unknown,
  overrides: Partial<ValueEquivalence> = {},
): ValueEquivalence {
  return {
    id: `eq-${a}-${b}`,
    field_name: "x",
    field_hash: "h-x",
    value_a: valueA,
    value_b: valueB,
    reviewer_id: null,
    ...overrides,
  };
}

function run(overrides: Partial<LlmErrorMetricsInput> = {}) {
  return computeLlmErrorMetrics({
    fields: [field()],
    documentTitles: new Map([["doc1", "Documento 1"]]),
    responses: [],
    reviews: [],
    autoReviewCells: [],
    equivalences: [],
    errorResolutions: new Map(),
    ...overrides,
  });
}

// Respostas divergentes no texto: o LLM disse "NI", o humano disse "N/A".
const llmResp = response({
  id: "rllm",
  respondent_type: "llm",
  answers: { x: "NI" },
});
const humanResp = response({ id: "rh", answers: { x: "N/A" } });

describe("computeLlmErrorMetrics — fonte Comparação", () => {
  // A FK de `chosen_response_id` não escopa o documento, então a busca por id
  // precisa conferi-lo: usar a resposta de outro documento como gabarito
  // silenciaria um erro real e pré-marcaria o seletor com dado alheio.
  it("resposta escolhida de outro documento não vale como gabarito", () => {
    const { errors } = run({
      responses: [
        llmResp,
        response({ id: "rh", document_id: "doc2", answers: { x: "NI" } }),
      ],
      reviews: [review({ chosen_response_id: "rh", verdict: "N/A" })],
    });

    expect(errors).toHaveLength(1);
    expect(errors[0].chosenValue).toBeUndefined();
  });

  // O mesmo ponteiro cruzado em campo `multi`, que tem caminho próprio: sem a
  // guarda, os conjuntos da response alheia coincidiriam com os do LLM e o
  // erro sumiria. O par de controle, no mesmo documento, é quem separa isso da
  // simples ausência de response escolhida.
  it.each([
    ["de outro documento não pré-marca o seletor", "doc2", undefined],
    ["do mesmo documento pré-marca o seletor", "doc1", ["a"]],
  ])("multi: resposta escolhida %s", (_nome, documentId, esperado) => {
    // Desde o #758 quem decide o erro é o veredito, e não a resposta
    // escolhida; a guarda de documento segue valendo para a forma crua que
    // pré-marca o seletor.
    const { errors } = run({
      fields: [field({ name: "x", type: "multi", options: ["a", "b"] })],
      responses: [
        response({ id: "rllm", respondent_type: "llm", answers: { x: ["b"] } }),
        response({ id: "rh", document_id: documentId, answers: { x: ["a"] } }),
      ],
      reviews: [review({ chosen_response_id: "rh", verdict: '{"a":true}' })],
    });

    expect(errors).toHaveLength(1);
    expect(errors[0].chosenValue).toEqual(esperado);
  });

  it("conta erro quando o gabarito escolhido difere da resposta do LLM", () => {
    const { errors, reviewedEntries } = run({
      responses: [llmResp, humanResp],
      reviews: [review({ verdict: "N/A" })],
    });

    expect(errors).toHaveLength(1);
    expect(errors[0].llmAnswer).toBe("NI");
    expect(errors[0].chosenVerdict).toBe("N/A");
    expect(reviewedEntries).toHaveLength(1);
    expect(reviewedEntries[0].isError).toBe(true);
  });

  it("não conta erro quando a própria resposta do LLM é o gabarito", () => {
    const { errors, reviewedEntries } = run({
      responses: [llmResp, humanResp],
      reviews: [review({ chosen_response_id: "rllm", verdict: "NI" })],
    });

    expect(errors).toHaveLength(0);
    expect(reviewedEntries).toHaveLength(1);
    expect(reviewedEntries[0].isError).toBe(false);
  });

  // A regressão que este módulo não pode quebrar: "semelhantes" é acerto.
  it("equivalência marcada suprime o erro e PERMANECE no denominador", () => {
    const { errors, reviewedEntries } = run({
      responses: [llmResp, humanResp],
      reviews: [review({ verdict: "N/A" })],
      equivalences: [equiv("rh", "rllm", "N/A", "NI")],
    });

    expect(errors).toHaveLength(0);
    expect(reviewedEntries).toHaveLength(1);
    expect(reviewedEntries[0].isError).toBe(false);
  });

  it("propaga equivalência por transitividade (A≡B, B≡C ⇒ A≡C)", () => {
    // O par marcado liga o LLM a uma resposta intermediária; o gabarito
    // escolhido é uma terceira resposta, ligada à intermediária só por texto.
    const intermediaria = response({ id: "rmid", answers: { x: "nao informado" } });
    const escolhida = response({ id: "rh2", answers: { x: "Não informado" } });

    const { errors } = run({
      responses: [llmResp, intermediaria, escolhida],
      reviews: [review({ chosen_response_id: "rh2", verdict: "Não informado" })],
      equivalences: [equiv("rllm", "rmid", "NI", "nao informado")],
    });

    expect(errors).toHaveLength(0);
  });

  it("ignora equivalência sobre outros valores", () => {
    // A resposta humana foi revisada depois da equivalência: a decisão era
    // sobre outro valor e não funde o valor novo.
    const { errors } = run({
      responses: [llmResp, humanResp],
      reviews: [review({ verdict: "N/A" })],
      equivalences: [equiv("rh", "rllm", "valor antigo", "NI")],
    });

    expect(errors).toHaveLength(1);
  });

  it("ignora equivalência de outra versão da pergunta", () => {
    const { errors } = run({
      responses: [llmResp, humanResp],
      reviews: [review({ verdict: "N/A" })],
      equivalences: [equiv("rh", "rllm", "N/A", "NI", { field_hash: "h-x-antiga" })],
    });

    expect(errors).toHaveLength(1);
  });

  // O defeito que motivou a equivalência por valor: a execução nova do LLM
  // derrubava o par marcado com a resposta antiga.
  it("equivalência sobrevive a execução nova do LLM com o mesmo valor", () => {
    const llmNovo = response({ id: "rllm-novo", respondent_type: "llm", answers: { x: "ni" } });
    const llmAntigo = { ...llmResp, is_latest: false };
    const { errors } = run({
      responses: [llmAntigo, llmNovo, humanResp],
      reviews: [review({ verdict: "N/A" })],
      equivalences: [equiv("rh", "rllm", "N/A", "NI")],
    });

    expect(errors).toHaveLength(0);
  });

  it("cai no texto do veredito quando a resposta escolhida não está no conjunto", () => {
    // `chosen_response_id` aponta para uma resposta de rodada anterior que não
    // veio na página; o texto gravado no veredito ainda prova a igualdade.
    const { errors } = run({
      responses: [llmResp],
      reviews: [review({ chosen_response_id: "sumiu", verdict: "NI" })],
    });

    expect(errors).toHaveLength(0);
  });

  it("ignora campos fora da superfície de revisão humana", () => {
    const { reviewedEntries } = run({
      fields: [
        field({ name: "a", target: "none" }),
        field({ name: "b", target: "llm_only" }),
        // O LLM não recebe `human_only`, então não há resposta dele a julgar.
        field({ name: "c", target: "human_only" }),
      ],
      responses: [
        response({
          id: "rllm",
          respondent_type: "llm",
          answers: { a: "1", b: "2", c: "3" },
        }),
      ],
      reviews: [
        review({ field_name: "a", verdict: "z" }),
        review({ field_name: "b", verdict: "z" }),
        review({ field_name: "c", verdict: "z" }),
      ],
    });

    expect(reviewedEntries).toHaveLength(0);
  });

  it("não mede documento excluído do projeto", () => {
    const { reviewedEntries } = run({
      documentTitles: new Map(),
      responses: [llmResp, humanResp],
      reviews: [review({ verdict: "N/A" })],
    });

    expect(reviewedEntries).toHaveLength(0);
  });

  // `multi` tem semântica de conjunto, e é assim que a tela de Comparação o
  // compara. Serializar o array na ordem em que veio faria de ["a","b"] vs
  // ["b","a"] um erro do LLM que a Comparação exibe como concordância.
  it("não conta erro quando o multi traz as mesmas opções em outra ordem", () => {
    const { errors, reviewedEntries } = run({
      fields: [field({ name: "x", type: "multi", options: ["a", "b"] })],
      responses: [
        response({ id: "rllm", respondent_type: "llm", answers: { x: ["a", "b"] } }),
        response({ id: "rh", answers: { x: ["b", "a"] } }),
      ],
      reviews: [review({ verdict: '{"a":true,"b":true}' })],
    });

    expect(reviewedEntries).toHaveLength(1);
    expect(errors).toHaveLength(0);
  });

  it("conta erro no multi quando as opções marcadas divergem", () => {
    const { errors } = run({
      fields: [field({ name: "x", type: "multi", options: ["a", "b"] })],
      responses: [
        response({ id: "rllm", respondent_type: "llm", answers: { x: ["a"] } }),
        response({ id: "rh", answers: { x: ["a", "b"] } }),
      ],
      reviews: [review({ verdict: '{"a":true,"b":true}' })],
    });

    expect(errors).toHaveLength(1);
    expect(errors[0].source).toBe("comparacao");
  });

  // A pergunta era `single` quando foi arbitrada e virou `multi` depois, com a
  // opção antiga fundida numa nova. Até o #758 a métrica tratava esse veredito
  // como válido e deixava o par "=" suprimir o erro; pela regra única ele está
  // fora do domínio atual da pergunta e sai da métrica, com ou sem par, até a
  // célula ser rearbitrada.
  describe("review de single em campo que virou multi", () => {
    const migrated = {
      fields: [field({ name: "x", type: "multi", options: ["Não discutido", "Há comprovação"] })],
      responses: [
        response({ id: "rllm", respondent_type: "llm", answers: { x: ["Não discutido"] } }),
        response({ id: "rh", is_latest: false, answers: { x: "Não informado se há comprovação" } }),
      ],
      reviews: [review({ verdict: "Não informado se há comprovação" })],
    };

    it.each([
      ["sem par", []],
      ["com par marcado pelo revisor", [equiv("rh", "rllm", "Não informado se há comprovação", ["Não discutido"])]],
    ])("%s, o veredito fora do domínio sai da métrica", (_label, equivalences) => {
      const { errors, reviewedEntries } = run({ ...migrated, equivalences });
      expect(errors).toEqual([]);
      expect(reviewedEntries).toEqual([]);
    });
  });
});

describe("computeLlmErrorMetrics — fonte Auto-revisão", () => {
  const llmDoc2 = response({
    id: "rllm2",
    document_id: "doc2",
    respondent_type: "llm",
    answers: { x: "NI" },
  });
  const humanDoc2 = response({ id: "rh2", document_id: "doc2", answers: { x: "N/A" } });
  const titles = new Map([
    ["doc1", "Documento 1"],
    ["doc2", "Documento 2"],
  ]);

  it("consenso conta como acerto quando houve codificação humana", () => {
    const { errors, reviewedEntries } = run({
      documentTitles: titles,
      responses: [llmDoc2, humanDoc2],
      autoReviewCells: [cell({ documentId: "doc2" })],
    });

    expect(errors).toHaveLength(0);
    expect(reviewedEntries).toHaveLength(1);
    expect(reviewedEntries[0].isError).toBe(false);
  });

  it("classifica cada proveniência no balde certo", () => {
    const cases: Array<{
      provenance: AutoReviewProvenance;
      final_verdict?: "humano" | "llm";
      esperado: "acerto" | "erro" | "fora";
    }> = [
      { provenance: "consenso", esperado: "acerto" },
      { provenance: "auto_corrigido", esperado: "acerto" },
      { provenance: "equivalente", esperado: "acerto" },
      { provenance: "arbitrado", final_verdict: "llm", esperado: "acerto" },
      { provenance: "arbitrado", final_verdict: "humano", esperado: "erro" },
      { provenance: "ambiguo", esperado: "fora" },
      { provenance: "aguarda_auto_revisao", esperado: "fora" },
      { provenance: "aguarda_arbitragem", esperado: "fora" },
      { provenance: "sem_comparacao", esperado: "fora" },
      { provenance: "pergunta_alterada", esperado: "fora" },
    ];

    for (const { provenance, final_verdict, esperado } of cases) {
      const { errors, reviewedEntries } = run({
        documentTitles: titles,
        responses: [llmDoc2, humanDoc2],
        autoReviewCells: [
          cell({
            documentId: "doc2", provenance,
            decision: decision({
              llm_response_id: "rllm2",
              final_verdict: final_verdict ?? null,
              human_answer_snapshot: "N/A",
              llm_answer_snapshot: "NI",
              final_decided_at: final_verdict ? "2026-03-01T00:00:00Z" : null,
            }),
          }),
        ],
      });

      const resumo = { provenance, final_verdict: final_verdict ?? null };
      if (esperado === "fora") {
        expect(reviewedEntries, JSON.stringify(resumo)).toHaveLength(0);
      } else {
        expect(reviewedEntries, JSON.stringify(resumo)).toHaveLength(1);
        expect(errors.length, JSON.stringify(resumo)).toBe(
          esperado === "erro" ? 1 : 0,
        );
      }
    }
  });

  it("descreve o erro arbitrado pelos snapshots do ciclo", () => {
    const { errors } = run({
      documentTitles: titles,
      responses: [llmDoc2, humanDoc2],
      autoReviewCells: [
        cell({
          documentId: "doc2", provenance: "arbitrado",
          decision: decision({
            final_verdict: "humano",
            final_decided_at: "2026-03-01T00:00:00Z",
            human_response_id: "rh2",
            llm_response_id: "rllm2",
            human_answer_snapshot: "N/A",
            llm_answer_snapshot: "NI",
          }),
        }),
      ],
    });

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      documentId: "doc2",
      documentTitle: "Documento 2",
      llmAnswer: "NI",
      chosenVerdict: "N/A",
      chosenResponseId: "rh2",
      llmResponseId: "rllm2",
      reviewedAt: "2026-03-01T00:00:00Z",
    });
  });

  // O soft delete de um documento não apaga as responses dele, então ele continua
  // produzindo células.
  it("não mede documento excluído do projeto", () => {
    const { reviewedEntries } = run({
      documentTitles: new Map([["doc1", "Documento 1"]]),
      responses: [llmDoc2, humanDoc2],
      autoReviewCells: [cell({ documentId: "doc2" })],
    });

    expect(reviewedEntries).toHaveLength(0);
  });

  // O veredito foi dado sobre a rodada 1; a rodada 2 respondeu outra coisa por
  // outro motivo, sob outra versão de schema. Parear o snapshot congelado com a
  // justificativa corrente mostraria ao coordenador um argumento que defende
  // uma resposta diferente da exibida.
  it("descreve o erro pela response ARBITRADA, não pela rodada corrente", () => {
    const rodada1 = response({
      id: "rllm-r1",
      document_id: "doc2",
      respondent_type: "llm",
      is_latest: false,
      answers: { x: "NI" },
      justifications: { x: "A petição não informa." },
      created_at: "2026-01-10T00:00:00Z",
    });
    const rodada2 = response({
      id: "rllm-r2",
      document_id: "doc2",
      respondent_type: "llm",
      is_latest: true,
      answers: { x: "sim" },
      justifications: { x: "A nota técnica diz que sim." },
      created_at: "2026-04-01T00:00:00Z",
      schema_version_major: 2,
      schema_version_minor: 1,
      schema_version_patch: 0,
    });

    const { errors } = run({
      documentTitles: titles,
      responses: [rodada1, rodada2, humanDoc2],
      autoReviewCells: [
        cell({
          documentId: "doc2", provenance: "arbitrado",
          decision: decision({
            final_verdict: "humano",
            final_decided_at: "2026-03-01T00:00:00Z",
            human_response_id: "rh2",
            llm_response_id: "rllm-r1",
            human_answer_snapshot: "N/A",
            llm_answer_snapshot: "NI",
          }),
        }),
      ],
    });

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      llmAnswer: "NI",
      llmJustification: "A petição não informa.",
      schemaVersion: "1.0.0",
      llmResponseId: "rllm-r1",
      source: "auto_revisao",
    });
  });

  it("leva o comentário do arbitrador para o card do erro", () => {
    const { errors } = run({
      documentTitles: titles,
      responses: [llmDoc2, humanDoc2],
      autoReviewCells: [
        cell({
          documentId: "doc2", provenance: "arbitrado",
          decision: decision({
            llm_response_id: "rllm2",
            final_verdict: "humano",
            final_decided_at: "2026-03-01T00:00:00Z",
            arbitrator_comment: "A nota técnica é explícita no ponto.",
          }),
        }),
      ],
    });

    expect(errors[0].reviewerComment).toBe("A nota técnica é explícita no ponto.");
  });
});

describe("computeLlmErrorMetrics — deduplicação entre as fontes", () => {
  it("conta uma vez só, vencendo a decisão mais recente", () => {
    const { errors, reviewedEntries } = run({
      responses: [llmResp, humanResp],
      // Comparação decidiu em fevereiro que o LLM errou...
      reviews: [review({ verdict: "N/A", decided_at: "2026-02-01T00:00:00Z" })],
      // ...e a arbitragem decidiu em março que o LLM estava certo.
      autoReviewCells: [
        cell({
          provenance: "arbitrado",
          decision: decision({
            final_verdict: "llm",
            final_decided_at: "2026-03-01T00:00:00Z",
            human_response_id: "rh",
            llm_response_id: "rllm",
          }),
        }),
      ],
    });

    expect(reviewedEntries).toHaveLength(1);
    expect(errors).toHaveLength(0);
  });

  it("colapsa o mesmo campo revisado por vários revisores em uma entrada", () => {
    const { errors, reviewedEntries } = run({
      responses: [llmResp, humanResp],
      reviews: [
        // Dois revisores, o mesmo (documento, campo): o mais recente decide.
        review({ verdict: "N/A", decided_at: "2026-02-01T00:00:00Z" }),
        review({
          verdict: "NI",
          chosen_response_id: "rllm",
          decided_at: "2026-02-10T00:00:00Z",
        }),
      ],
    });

    expect(reviewedEntries).toHaveLength(1);
    expect(errors).toHaveLength(0);
  });

  it("um veredito explícito vence o consenso, que não é decisão de ninguém", () => {
    const { errors, reviewedEntries } = run({
      responses: [llmResp, humanResp],
      reviews: [review({ verdict: "N/A" })],
      autoReviewCells: [cell()],
    });

    expect(reviewedEntries).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });
});

describe("computeLlmErrorMetrics — metadados para os filtros da UI", () => {
  it("preenche schemaVersion e reviewedAt nas duas fontes", () => {
    const { reviewedEntries } = run({
      documentTitles: new Map([
        ["doc1", "Documento 1"],
        ["doc2", "Documento 2"],
      ]),
      responses: [
        llmResp,
        humanResp,
        response({
          id: "rllm2",
          document_id: "doc2",
          respondent_type: "llm",
          answers: { x: "NI" },
          created_at: "2026-01-15T00:00:00Z",
          schema_version_major: 2,
          schema_version_minor: 1,
          schema_version_patch: 0,
        }),
        response({ id: "rh2", document_id: "doc2", answers: { x: "NI" } }),
      ],
      reviews: [review({ verdict: "N/A" })],
      autoReviewCells: [cell({ documentId: "doc2" })],
    });

    expect(reviewedEntries).toHaveLength(2);
    const porDoc = new Map(reviewedEntries.map((e) => [e.documentId, e]));
    expect(porDoc.get("doc1")).toMatchObject({
      schemaVersion: "1.0.0",
      reviewedAt: "2026-02-01T00:00:00Z",
    });
    // Consenso não tem instante de decisão: cai na data da resposta do LLM.
    expect(porDoc.get("doc2")).toMatchObject({
      schemaVersion: "2.1.0",
      reviewedAt: "2026-01-15T00:00:00Z",
    });
  });

  it("anexa o resolvedAt de erros já resolvidos", () => {
    const { errors } = run({
      responses: [llmResp, humanResp],
      reviews: [review({ verdict: "N/A" })],
      errorResolutions: new Map([["doc1:x", { id: "resolution", project_id: "p1", document_id: "doc1", field_name: "x", resolved_at: "2026-04-01T00:00:00Z", resolved_by: "user", note: null, decision: null, context: null, current_context: null }]]),
    });

    expect(errors[0].resolvedAt).toBe("2026-04-01T00:00:00Z");
  });
});

describe("rodada não entra na validade do veredito (#758)", () => {
  const llm = response({ id: "rllm", respondent_type: "llm", answers: { x: "LLM" } });
  const human = response({ id: "rh", respondent_type: "humano", answers: { x: "Humano" } });

  it("arbitragem de rodada anterior sobre a mesma pergunta continua na fila e no denominador", () => {
    const out = run({
      fields: [field({ hash: "aaaaaaaaaaaa" })],
      responses: [llm, human],
      reviews: [review({ verdict: "Humano", field_hash: "aaaaaaaaaaaa" })],
    });
    expect(out.errors).toHaveLength(1);
    expect(out.reviewedEntries).toHaveLength(1);
    expect(out.reviewedEntries[0].isError).toBe(true);
  });

  it("arbitragem sobre outra versão da pergunta sai da fila e do denominador", () => {
    const out = run({
      fields: [field({ hash: "aaaaaaaaaaaa" })],
      responses: [llm, human],
      reviews: [review({ verdict: "Humano", field_hash: "ffffffffffff" })],
    });
    expect(out.errors).toEqual([]);
    expect(out.reviewedEntries).toEqual([]);
  });

  it("a fila carrega a forma crua da resposta escolhida, para o seletor de Erro do LLM", () => {
    const out = run({
      fields: [field({ type: "multi", options: ["A", "B", "C"] })],
      responses: [response({ id: "rllm", respondent_type: "llm", answers: { x: ["B"] } }), response({ id: "rh", answers: { x: ["A", "C"] } })],
      reviews: [review({ verdict: "A, C", chosen_response_id: "rh" })],
    });
    expect(out.errors[0]).toMatchObject({ chosenVerdict: "A, C", chosenValue: ["A", "C"] });
  });

  it("decisão ressuscitada da Comparação mostra o veredito da fonte, não a resposta do codificador", () => {
    const row = resolutionFixture("researchers_correct");
    row.context!.source = { kind: "comparacao", id: "review1", verdict: "Veredito da arbitragem" };
    row.current_context = structuredClone(row.context);
    const out = run({ responses: [llm, human], reviews: [], errorResolutions: new Map([["doc1:x", row]]) });
    expect(out.errors[0].chosenVerdict).toBe("Veredito da arbitragem");
    expect(out.errors[0].chosenValue).toBeUndefined();
  });

  it("decisão com valor próprio sobre veredito que perdeu a validade continua na fila", () => {
    const row = resolutionFixture("researchers_correct");
    const out = run({
      fields: [field({ hash: "aaaaaaaaaaaa" })],
      responses: [llm, human],
      reviews: [review({ verdict: "Humano", field_hash: "ffffffffffff" })],
      errorResolutions: new Map([["doc1:x", row]]),
    });
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0]).toMatchObject({ documentId: "doc1", fieldName: "x", resolution: row });
  });
});

// Propriedade (#745): toda ação do card que a UI reporta como sucesso precisa
// mudar a classificação do card na carga seguinte. Os testes acima verificam a
// escrita ou a classificação, cada uma por si; o defeito do #741 estava na
// ligação entre as duas — o "=" gravava a equivalência certa, a action dizia
// "Respostas marcadas como equivalentes" e o card de um campo `multi` ficava na
// fila, porque aquele caminho desviava antes de consultar as equivalências. A
// variação por tipo de campo foi o que abriu o buraco, então a parametrização é
// por tipo. "Em discussão" é a ressalva: por desenho deixa o caso pendente em
// vez de resolvido, e o card passa dos abertos para a aba de discussão.
//
// A escrita é modelada aqui pela linha que a RPC grava; o round-trip SQL do
// contexto da decisão é das suítes de banco.
describe("ação do card com sucesso muda a classificação na carga seguinte (#745)", () => {
  type Answer = ErrorResolutionContext["llm_value"]["value"];
  interface Scenario {
    field: PydanticField;
    llm: Answer;
    human: Answer;
    /** O veredito como a Comparação o grava para a resposta humana. */
    verdict: string;
    /** Um terceiro valor do domínio, para "Todos errados". */
    third: Answer;
  }

  const scenarios: Record<string, Scenario> = {
    single: {
      field: field({ type: "single", options: ["a", "b", "c"] }),
      llm: "a", human: "b", verdict: "b", third: "c",
    },
    multi: {
      field: field({ type: "multi", options: ["a", "b", "c"] }),
      llm: ["a"], human: ["a", "b"], verdict: '{"a":true,"b":true}', third: ["c"],
    },
    text: {
      field: field({ type: "text" }),
      llm: "NI", human: "N/A", verdict: "N/A", third: "Não consta",
    },
    date: {
      field: field({ type: "date" }),
      llm: "01/02/2026", human: "XX/03/2024", verdict: "XX/03/2024", third: "15/05/2025",
    },
    "grupo de subcampos": {
      field: field({ subfields: [{ key: "anos", label: "Anos" }, { key: "meses", label: "Meses" }] }),
      llm: { anos: "5", meses: "1" }, human: { anos: "6", meses: "1" },
      verdict: "anos: 6, meses: 1", third: { anos: "7", meses: "0" },
    },
  };
  const kinds = Object.entries(scenarios);

  // O que a tela lê de um (documento, campo): a aba de status em que o card
  // aparece (a mesma regra do filtro da fila) e a entrada do denominador.
  function classify(out: ReturnType<typeof run>) {
    const card = out.errors.find((e) => e.documentId === "doc1" && e.fieldName === "x");
    const entry = out.reviewedEntries.find((e) => e.documentId === "doc1" && e.fieldName === "x");
    return {
      tab: card ? errorQueueTab(card.resolution) : null,
      measuredError: entry?.isError ?? null,
      pending: entry?.isPending ?? false,
    };
  }
  type Classification = ReturnType<typeof classify>;

  // A carga antes de qualquer ação: um erro do LLM pela Comparação, aberto.
  function load(s: Scenario, overrides: Partial<LlmErrorMetricsInput> = {}) {
    return run({
      fields: [s.field],
      responses: [
        response({ id: "rllm", respondent_type: "llm", answers: { x: s.llm } }),
        response({ id: "rh", answers: { x: s.human } }),
      ],
      reviews: [review({ verdict: s.verdict, chosen_response_id: "rh", field_hash: s.field.hash ?? null })],
      ...overrides,
    });
  }

  // A linha que `set_error_resolution` grava para a decisão, com o contexto
  // ainda corrente (a carga seguinte vem logo depois da gravação).
  function decided(s: Scenario, decision: ErrorDecision): ErrorResolutionRow {
    const row = resolutionFixture(decision);
    row.context = {
      ...row.context!, field_definition: s.field,
      llm_value: { present: true, value: s.llm }, human_value: { present: true, value: s.human },
      source: { kind: "comparacao", id: "review1", verdict: s.verdict },
    };
    row.current_context = structuredClone(row.context);
    row.approved_value = decision === "researchers_correct" ? s.human : decision === "all_wrong" ? s.third : null;
    return row;
  }

  const before: Classification = { tab: "open", measuredError: true, pending: false };

  it.each(kinds)("%s: a carga antes da ação tem o card aberto na fila", (_kind, s) => {
    const out = load(s);
    expect(classify(out)).toEqual(before);
    // O card oferece o "=" e as decisões: fonte Comparação, sem decisão, com
    // resposta escolhida e review de origem.
    expect(out.errors[0]).toMatchObject({ source: "comparacao", chosenResponseId: "rh", sourceId: "review1" });
    expect(out.errors[0].resolution).toBeUndefined();
  });

  // `markLlmEquivalent` grava o par (valor da resposta escolhida, valor do LLM)
  // em `value_equivalences`, sob o hash atual da pergunta. A ordem dos dois
  // valores na linha não importa: a equivalência é simétrica.
  it.each(kinds)("%s: \"=\" tira o card da fila e o erro da taxa", (_kind, s) => {
    const out = load(s, { equivalences: [equiv("rh", "rllm", s.human, s.llm, { field_hash: s.field.hash! })] });
    expect(classify(out)).toEqual({ tab: null, measuredError: false, pending: false });
  });

  const decisions: Array<[ErrorDecision, Classification]> = [
    ["llm_correct", { tab: "resolved", measuredError: false, pending: false }],
    ["researchers_correct", { tab: "resolved", measuredError: true, pending: false }],
    ["both_correct", { tab: "resolved", measuredError: false, pending: false }],
    ["all_wrong", { tab: "resolved", measuredError: true, pending: false }],
    // A ressalva: continua sem veredito, pendente, fora do denominador.
    ["discussion", { tab: "discussion", measuredError: true, pending: true }],
  ];

  it("a tabela cobre todas as decisões do card, e nenhuma deixa o card como estava", () => {
    expect(decisions.map(([d]) => d).toSorted()).toEqual([...errorDecisionSchema.options].toSorted());
    for (const [, expected] of decisions) expect(expected).not.toEqual(before);
  });

  describe.each(kinds)("%s", (_kind, s) => {
    it.each(decisions)("decisão %s muda a classificação do card", (decision, expected) => {
      const out = load(s, { errorResolutions: new Map([["doc1:x", decided(s, decision)]]) });
      expect(classify(out)).toEqual(expected);
    });
  });
});
