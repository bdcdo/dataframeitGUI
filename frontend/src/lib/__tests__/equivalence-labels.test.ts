import { describe, expect, it } from "vitest";
import { equivalenceValueKey, type ValueEquivalence } from "@/lib/equivalence";
import { valueLabels, withChosenLabels, type LabeledEquivalence } from "@/lib/export/equivalence-labels";

describe("valueLabels: o valor com que a classe sai no arquivo", () => {
  const eq = (id: string, a: unknown, b: unknown, label: string | null, created_at: string): LabeledEquivalence => ({
    id, field_name: "q1", field_hash: "h1", value_a: a, value_b: b, reviewer_id: null, label, created_at,
  });
  // O rótulo de cada valor de texto das equivalências, só os que têm.
  const labelled = (rows: LabeledEquivalence[]) => {
    const labels = valueLabels(rows);
    const values = [...new Set(rows.flatMap((row) => [row.value_a, row.value_b]))].map(String).sort();
    return Object.fromEntries(values.flatMap((value) => {
      const label = labels.get(equivalenceValueKey(value));
      return label === undefined ? [] : [[value, label]];
    }));
  };

  it("sem rótulo escolhido, nenhum valor tem rótulo", () => {
    expect(labelled([eq("e1", "a", "b", null, "2026-01-01")])).toEqual({});
  });

  it("dois grupos com rótulos diferentes que se juntam ficam com a escolha mais recente", () => {
    const ab = eq("e1", "a", "b", "a", "2026-01-01");
    const cd = eq("e2", "c", "d", "d", "2026-01-02");
    const bc = eq("e3", "b", "c", "c", "2026-01-03");
    expect(labelled([ab, cd])).toEqual({ a: "a", b: "a", c: "d", d: "d" });
    expect(labelled([bc, ab, cd])).toEqual({ a: "c", b: "c", c: "c", d: "c" });
    // Desfeita a que juntou, cada grupo volta à escolha dele.
    expect(labelled([ab, cd])).toEqual({ a: "a", b: "a", c: "d", d: "d" });
  });

  it("desempata pelos microssegundos do banco", () => {
    const rows = [
      eq("e1", "a", "b", "a", "2026-01-01T00:00:00.1234+00:00"),
      eq("e2", "b", "c", "c", "2026-01-01T00:00:00.123401+00:00"),
    ];
    expect(labelled(rows).a).toBe("c");
  });

  it("o rótulo que ficou fora da classe não vale", () => {
    // Marcada quando "a" ainda era equivalente a "b".
    expect(labelled([eq("e2", "b", "c", "a", "2026-01-02")])).toEqual({});
  });

  it("subcampos e data parcial: acha o rótulo pelo texto do veredito e pelo do arquivo, e sai na forma deste", () => {
    const rows = [eq("e1", { dia: "1", mes: "2" }, "XX/XX/2020", "dia: 1, mes: 2", "2026-01-01")];
    const labels = valueLabels(rows);
    for (const text of ["dia: 1, mes: 2", "dia: 1; mes: 2", "xx/xx/2020", "—/—/2020"]) {
      expect(labels.get(equivalenceValueKey(text))).toBe("dia: 1; mes: 2");
    }
    expect([...valueLabels([{ ...rows[0], label: "—/—/2020" }]).values()]).toContain("XX/XX/2020");
  });
});

describe("withChosenLabels: o rótulo é o gabarito de quem marcou", () => {
  const marked: ValueEquivalence = {
    id: "e1", field_name: "q1", field_hash: "h1", value_a: "a", value_b: "b", reviewer_id: "u1",
    source: "comparacao", origin_document_id: "d1", created_at: "2027-01-02T00:00:00Z",
  };
  const vote = { document_id: "d1", field_name: "q1", reviewer_id: "u1", field_hash: "h1", verdict: "a" };
  const labelOf = (equivalence: Partial<ValueEquivalence>, review: Partial<typeof vote> = {}) =>
    withChosenLabels([{ ...marked, ...equivalence }], [{ ...vote, ...review }])[0].label;

  it("é o veredito dessa pessoa, naquele documento e campo", () => {
    expect(labelOf({})).toBe("a");
  });

  it("não usa o veredito de outra pessoa, documento, campo ou versão da pergunta", () => {
    for (const other of [{ reviewer_id: "u2" }, { document_id: "d2" }, { field_name: "q2" }, { field_hash: "h0" }]) {
      expect(labelOf({}, other)).toBeNull();
    }
  });

  it("fica sem rótulo o que foi marcado antes da regra ou fora da Comparação", () => {
    expect(labelOf({ created_at: "2026-12-30T23:00:00Z" })).toBeNull();
    expect(labelOf({ source: "llm_insights" })).toBeNull();
    expect(labelOf({ source: "auto_revisao" })).toBeNull();
    expect(labelOf({ origin_document_id: null })).toBeNull();
  });
});
