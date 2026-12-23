import { describe, expect, it } from "vitest";
import type { ValueEquivalence } from "@/lib/equivalence";
import { verdictDivergence } from "@/lib/reviews/verdict-divergence";
import type { PydanticField } from "@/lib/types";

const field = (overrides: Partial<PydanticField>): PydanticField => ({
  id: "00000000-0000-4000-8000-000000000001", name: "t", type: "text", options: null, description: "",
  hash: "cccccccccccc", ...overrides,
});
const singleField = field({ type: "single", options: ["Sim", "Não"] });
const multiField = field({ type: "multi", options: ["A", "B"] });
const multiFree = field({ type: "multi", options: [] });
const textField = field({});
const equal: ValueEquivalence = {
  id: "e1", field_name: "t", field_hash: "cccccccccccc", value_a: "NI", value_b: "Não informado", reviewer_id: null,
};

const applied = { id: "vale", reviewer_id: "ana", reviewer_role: "coordenador" as const, decided_at: "2026-01-01T15:00:00Z" };
const other = { id: "outra", reviewer_id: "saiu", reviewer_role: null, decided_at: "2026-03-01T15:00:00Z" };
const diverge = (f: PydanticField, a: string, b: string, equivalences: ValueEquivalence[] = []) =>
  verdictDivergence(
    { field: f, review: { ...applied, verdict: a }, others: [{ ...other, verdict: b }] },
    equivalences,
    new Map([["ana", "Ana Lima"]]),
  );

describe("verdictDivergence", () => {
  it.each<[string, PydanticField, string, string, ValueEquivalence[]]>([
    ["caixa, acento e espaço", textField, "Não informado", " nao  informado", []],
    ["valores marcados como equivalentes na versão atual", textField, "NI", "não informado", [equal]],
    // O voto em card grava o texto do card, e a equivalência a resposta crua.
    ["subcampos equivalentes", textField, "nome: A", "nome: A.", [{ ...equal, value_a: { nome: "A" }, value_b: { nome: "A." } }]],
    ["data parcial equivalente", textField, "—/03/2026", "03/2026", [{ ...equal, value_a: "XX/03/2026", value_b: "03/2026" }]],
    ["data parcial votada no card e pelo teclado", textField, "—/05/2026", "XX/05/2026", []],
    ["grade com as mesmas marcadas", multiField, '{"A":true,"B":false}', '{"A":true}', []],
    ["grade e voto em card com as mesmas opções", multiField, '{"B":true,"A":true}', "A, B", []],
    ["grade vazia e em branco", multiField, '{"A":false}', "", []],
  ])("%s: não diverge", (_label, f, a, b, equivalences) => {
    expect(diverge(f, a, b, equivalences)).toBeUndefined();
  });

  it.each<[string, PydanticField, string, string, ValueEquivalence[]]>([
    ["respostas diferentes", singleField, "Sim", "Não", []],
    ["ambíguo e uma resposta", singleField, "Sim", "ambiguo", []],
    ["marcadas diferentes", multiField, '{"A":true}', '{"A":true,"B":true}', []],
    ["multi sem opções compara o texto", multiFree, "A, B", "B, A", []],
    ["equivalência de outra versão da pergunta", textField, "NI", "Não informado", [{ ...equal, field_hash: "000000000000" }]],
    ["valor fora da equivalência", textField, "NI", "2020", [equal]],
  ])("%s: diverge", (_label, f, a, b, equivalences) => {
    expect(diverge(f, a, b, equivalences)?.overruled.map((r) => r.reviewId)).toEqual(["outra"]);
  });

  it("traz autor, papel e data dos dois lados, e só quem diverge", () => {
    expect(
      verdictDivergence(
        {
          field: singleField,
          review: { ...applied, verdict: "Sim" },
          others: [{ ...other, id: "concorda", verdict: "sim" }, { ...other, verdict: "" }],
        },
        [],
        new Map([["ana", "Ana Lima"]]),
      ),
    ).toEqual({
      applied: { reviewId: "vale", verdict: "Sim", author: "Ana Lima (coordenador, 01/01/2026)" },
      overruled: [{ reviewId: "outra", verdict: "(em branco)", author: "revisor sem nome (papel desconhecido, 01/03/2026)" }],
    });
  });
});
