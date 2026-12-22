import { describe, expect, it } from "vitest";
import {
  draftBackedComparisonViolations,
  type DraftBackedComparisonInput,
} from "@/lib/draft-backed-comparison";

// Cenário-base: o doc "rascunho" tem só um rascunho humano e uma comparação
// (violação); o doc "submetido" tem rascunho e codificação submetida (saudável).
function input(overrides: Partial<DraftBackedComparisonInput> = {}): DraftBackedComparisonInput {
  return {
    comparisons: [
      { id: "cmp-rascunho", document_id: "doc-rascunho", round_id: "R1" },
      { id: "cmp-submetido", document_id: "doc-submetido", round_id: "R1" },
    ],
    activeDocIds: new Set(["doc-rascunho", "doc-submetido"]),
    humanLatest: [
      { document_id: "doc-rascunho", round_id: "R1", is_partial: true },
      { document_id: "doc-submetido", round_id: "R1", is_partial: true },
      { document_id: "doc-submetido", round_id: "R1", is_partial: false },
    ],
    exceptions: new Map(),
    ...overrides,
  };
}

const keys = (i: DraftBackedComparisonInput) =>
  draftBackedComparisonViolations(i).map((v) => v.key);

describe("draftBackedComparisonViolations", () => {
  it("acusa comparação cujo doc ativo só tem rascunho humano", () => {
    const violations = draftBackedComparisonViolations(input());
    expect(violations).toEqual([
      {
        key: "cmp-rascunho",
        detail: expect.stringContaining("comparação apoiada só em rascunho: doc doc-rascunho tem 1"),
      },
    ]);
  });

  it("ignora doc excluído", () => {
    expect(keys(input({ activeDocIds: new Set(["doc-submetido"]) }))).toEqual([]);
  });

  it("ignora comparação órfã, sem codificação humana nenhuma", () => {
    expect(keys(input({ humanLatest: [] }))).toEqual([]);
  });

  it("conta is_partial null como submetida (linha legada)", () => {
    expect(
      keys(
        input({
          humanLatest: [
            { document_id: "doc-rascunho", round_id: "R1", is_partial: true },
            { document_id: "doc-rascunho", round_id: "R1", is_partial: null },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it("a exceção suprime a violação listada", () => {
    expect(keys(input({ exceptions: new Map([["cmp-rascunho", "NT-1-SP"]]) }))).toEqual([]);
  });

  it("violação fora da lista continua acusada", () => {
    const i = input({
      comparisons: [
        { id: "cmp-rascunho", document_id: "doc-rascunho", round_id: "R1" },
        { id: "cmp-outro", document_id: "doc-outro", round_id: "R1" },
      ],
      activeDocIds: new Set(["doc-rascunho", "doc-outro"]),
      humanLatest: [
        { document_id: "doc-rascunho", round_id: "R1", is_partial: true },
        { document_id: "doc-outro", round_id: "R1", is_partial: true },
      ],
      exceptions: new Map([["cmp-rascunho", "NT-1-SP"]]),
    });
    expect(keys(i)).toEqual(["cmp-outro"]);
  });

  // A lista isenta a atribuição, não o documento: uma comparação nova criada
  // sobre o mesmo rascunho é recaída do #678 e tem de aparecer.
  it("a exceção não cobre outra comparação do mesmo doc", () => {
    const i = input({
      comparisons: [
        { id: "cmp-listada", document_id: "doc-rascunho", round_id: "R1" },
        { id: "cmp-nova", document_id: "doc-rascunho", round_id: "R1" },
      ],
      activeDocIds: new Set(["doc-rascunho"]),
      humanLatest: [{ document_id: "doc-rascunho", round_id: "R1", is_partial: true }],
      exceptions: new Map([["cmp-listada", "NT-1-SP"]]),
    });
    expect(keys(i)).toEqual(["cmp-nova"]);
  });

  // A troca de rodada deixa as linhas da rodada anterior no lugar: a
  // comparação de uma rodada só se apoia nas codificações da mesma rodada.
  it("cruza comparação e codificação pela rodada", () => {
    const comparisons = [{ id: "cmp-r1", document_id: "doc-rascunho", round_id: "R1" }];
    // Rascunho só na rodada nova: a comparação da rodada anterior não é dele.
    expect(keys(input({ comparisons, humanLatest: [{ document_id: "doc-rascunho", round_id: "R2", is_partial: true }] }))).toEqual([]);
    // Submetida de outra rodada não sustenta a comparação apoiada em rascunho.
    expect(
      keys(input({
        comparisons,
        humanLatest: [
          { document_id: "doc-rascunho", round_id: "R1", is_partial: true },
          { document_id: "doc-rascunho", round_id: "R2", is_partial: false },
        ],
      })),
    ).toEqual(["cmp-r1"]);
  });

  describe("exceção obsoleta vira violação", () => {
    it("quando o doc ganhou codificação submetida", () => {
      const violations = draftBackedComparisonViolations(
        input({ exceptions: new Map([["cmp-submetido", "NT-2-SP"]]) }),
      );
      expect(violations.map((v) => v.key)).toEqual(["cmp-rascunho", "cmp-submetido"]);
      expect(violations[1].detail).toBe(
        "exceção obsoleta (NT-2-SP): o doc doc-submetido já tem codificação humana submetida; remover a entrada da lista de exceções",
      );
    });

    it("quando a atribuição foi apagada", () => {
      const violations = draftBackedComparisonViolations(
        input({ exceptions: new Map([["cmp-apagada", "NT-3-SP"]]) }),
      );
      expect(violations.at(-1)).toEqual({
        key: "cmp-apagada",
        detail:
          "exceção obsoleta (NT-3-SP): a atribuição de comparação não existe mais; remover a entrada da lista de exceções",
      });
    });

    it("quando o doc foi excluído", () => {
      const violations = draftBackedComparisonViolations(
        input({
          activeDocIds: new Set(["doc-submetido"]),
          exceptions: new Map([["cmp-rascunho", "NT-4-SP"]]),
        }),
      );
      expect(violations).toEqual([
        {
          key: "cmp-rascunho",
          detail:
            "exceção obsoleta (NT-4-SP): o doc doc-rascunho foi excluído; remover a entrada da lista de exceções",
        },
      ]);
    });

    it("quando o doc perdeu o rascunho sem ganhar submissão", () => {
      const violations = draftBackedComparisonViolations(
        input({ humanLatest: [], exceptions: new Map([["cmp-rascunho", "NT-5-SP"]]) }),
      );
      expect(violations).toEqual([
        {
          key: "cmp-rascunho",
          detail:
            "exceção obsoleta (NT-5-SP): o doc doc-rascunho não tem mais codificação humana em rascunho; remover a entrada da lista de exceções",
        },
      ]);
    });
  });
});
