import { describe, it, expect } from "vitest";
import { withProvenance } from "@/lib/answer-staleness";
import { computeDivergentFieldNames, isAnsweredByBoth } from "@/lib/compare-divergence";
import type { ValueEquivalence, ValueEquivalencesByField } from "@/lib/equivalence";
import type { PydanticField } from "@/lib/types";

// Os casos descrevem linhas do banco; a coluna crua vira proveniência aqui,
// como nos chamadores reais.
const divergentFromRows = (
  fields: PydanticField[],
  rows: (Parameters<typeof withProvenance>[0] & { respondent_type?: string })[],
  equivalencesByField?: ValueEquivalencesByField,
) =>
  computeDivergentFieldNames(
    fields,
    rows.map((row) => ({ ...withProvenance(row), respondent_type: row.respondent_type ?? "humano" })),
    equivalencesByField,
  );

let fieldIdSeq = 0;
function nextFieldId(): string {
  fieldIdSeq += 1;
  return `00000000-0000-4000-8000-0000000000${String(fieldIdSeq).padStart(2, "0")}`;
}

function field(overrides: Partial<PydanticField>): PydanticField {
  return {
    id: nextFieldId(),
    name: "x",
    type: "text",
    options: null,
    description: "",
    target: "all",
    hash: `h-${overrides.name ?? "x"}`,
    ...overrides,
  };
}

// Equivalência de valor do campo, na versão `h-<campo>` da pergunta salvo
// quando `fieldHash` diz outra.
function eq(fieldName: string, valueA: unknown, valueB: unknown, fieldHash = `h-${fieldName}`): ValueEquivalence {
  return { id: `eq-${fieldName}-${String(valueA)}-${String(valueB)}`, field_name: fieldName, field_hash: fieldHash, value_a: valueA, value_b: valueB, reviewer_id: null };
}

describe("isAnsweredByBoth (issue #500)", () => {
  it.each([
    [undefined, true],
    ["all", true],
    ["llm_only", false],
    ["human_only", false],
    ["none", false],
  ] as const)("target %s → %s (campo legado sem target é dos dois)", (target, expected) => {
    expect(isAnsweredByBoth({ target })).toBe(expected);
  });
});

describe("computeDivergentFieldNames", () => {
  it("campo só do LLM ou de ninguém não se compara", () => {
    const fields = [field({ name: "a", target: "llm_only" }), field({ name: "c", target: "none" })];
    const responses = [
      { id: "1", answers: { a: "x", c: "x" } },
      { id: "2", answers: { a: "y", c: "y" } },
    ];
    expect(divergentFromRows(fields, responses)).toEqual([]);
  });

  describe("\"Apenas humano\"", () => {
    const fields = [
      field({ name: "b", target: "human_only" }),
      field({ name: "m", target: "human_only", type: "multi", options: ["x", "y"] }),
    ];
    const llm = { id: "l", respondent_type: "llm", answers: {} };
    const ana = { id: "1", answers: { b: "x", m: ["x"] } };

    it("dois humanos que discordam divergem", () => {
      expect(divergentFromRows(fields, [ana, { id: "2", answers: { b: "y", m: ["y"] } }, llm])).toEqual(["b", "m"]);
    });

    it("o LLM não conta: nem a falta dele diverge, nem um valor que ele tenha", () => {
      const beto = { ...ana, id: "2" };
      expect(divergentFromRows(fields, [ana, beto, llm])).toEqual([]);
      expect(divergentFromRows(fields, [ana, beto, { ...llm, answers: { b: "z", m: ["y"] } }])).toEqual([]);
      expect(divergentFromRows(fields, [ana, llm])).toEqual([]);
    });
  });

  describe("em branco", () => {
    const subfields = [{ key: "valor", label: "Valor" }, { key: "moeda", label: "Moeda" }];

    it.each([
      ["texto apagado", {}, ""],
      ["nulo", {}, null],
      ["lista vazia", { type: "multi", options: null }, []],
      ["subcampos todos apagados", { subfields }, { valor: "", moeda: "" }],
    ] as const)("%s e pergunta nunca tocada concordam", (_label, over, blank) => {
      const fields = [field({ name: "a", ...over } as Partial<PydanticField>)];
      expect(divergentFromRows(fields, [{ id: "1", answers: { a: blank } }, { id: "2", answers: {} }])).toEqual([]);
      expect(divergentFromRows(fields, [{ id: "1", answers: { a: blank } }, { id: "2", answers: { a: "x" } }])).toEqual(["a"]);
    });

    it("subcampos seguem a regra do texto, e a ordem deles não conta", () => {
      const fields = [field({ name: "a", subfields })];
      const first = { id: "1", answers: { a: { valor: "Dez Mil", moeda: "Pêso" } } };
      expect(divergentFromRows(fields, [first, { id: "2", answers: { a: { moeda: "peso ", valor: "dez mil" } } }])).toEqual([]);
    });

    it("subcampo apagado concorda com o nunca tocado, e o preenchido diverge", () => {
      const fields = [field({ name: "a", subfields })];
      const first = { id: "1", answers: { a: { valor: "10", moeda: "" } } };
      expect(divergentFromRows(fields, [first, { id: "2", answers: { a: { valor: "10" } } }])).toEqual([]);
      expect(divergentFromRows(fields, [first, { id: "2", answers: { a: { valor: "10", moeda: "real" } } }])).toEqual(["a"]);
    });
  });

  it("multi: \"Outro\" que só difere em acento, maiúscula ou espaço concorda", () => {
    const fields = [field({ name: "m", type: "multi", options: ["x"], allow_other: true })];
    const responses = [
      { id: "1", answers: { m: ["x", "Outro: Ministério da Saúde"] } },
      { id: "2", answers: { m: ["Outro:  ministerio da saude ", "x"] } },
    ];
    expect(divergentFromRows(fields, responses)).toEqual([]);
    expect(divergentFromRows(fields, [responses[0], { id: "2", answers: { m: ["x", "Outro: Estado"] } }])).toEqual(["m"]);
  });

  it("does not flag a field with fewer than 2 applicable responses", () => {
    const fields = [field({ name: "a" })];
    const responses = [{ id: "1", answers: { a: "x" } }];
    expect(divergentFromRows(fields, responses)).toEqual([]);
  });

  it("free-text: answers differing only by surrounding whitespace are not divergent", () => {
    const fields = [field({ name: "a", type: "text" })];
    const responses = [
      { id: "1", answers: { a: "foo" } },
      { id: "2", answers: { a: "  foo " } },
    ];
    expect(divergentFromRows(fields, responses)).toEqual([]);
  });

  it("free-text: different answers are divergent without pairs", () => {
    const fields = [field({ name: "a", type: "text" })];
    const responses = [
      { id: "1", answers: { a: "alpha" } },
      { id: "2", answers: { a: "beta" } },
    ];
    expect(divergentFromRows(fields, responses)).toEqual(["a"]);
  });

  it("sem pares, preserva a normalização, os tipos dos valores e a identidade da resposta", () => {
    const fields = [field({ name: "a" }), field({ name: "b" }), field({ name: "c" })];
    const first = { id: "1", answers: { a: "Não se aplica", b: "1", c: null } };
    const second = { id: "2", answers: { a: " NAO  SE APLICA ", b: 1 } };
    expect(divergentFromRows(fields, [first, second])).toEqual(["b"]);
    expect(divergentFromRows(fields, [first, { ...second, id: first.id }])).toEqual([]);
  });

  it("detecta divergência só na terceira resposta aplicável e respeita equivalências", () => {
    const fields = [field({ name: "a" })];
    const responses = [
      { id: "1", answers: { a: "alpha" } },
      { id: "2", answers: { a: "alpha" } },
      { id: "3", answers: { a: "beta" } },
    ];
    expect(divergentFromRows(fields, responses)).toEqual(["a"]);
    const pairs = new Map([["a", [eq("a", "alpha", "beta")]]]);
    expect(divergentFromRows(fields, responses, pairs)).toEqual([]);
  });

  it("um ID repetido liga valores diferentes ao mesmo grupo", () => {
    const responses = [
      { id: "1", answers: { a: "alpha" } },
      { id: "1", answers: { a: "beta" } },
      { id: "2", answers: { a: "BETA" } },
    ];
    expect(divergentFromRows([field({ name: "a" })], responses)).toEqual([]);
  });

  it("free-text: pair fusing the only two distinct answers removes divergence", () => {
    const fields = [field({ name: "a", type: "text" })];
    const responses = [
      { id: "1", answers: { a: "alpha" } },
      { id: "2", answers: { a: "beta" } },
    ];
    const pairs: ValueEquivalence[] = [eq("a", "alpha", "beta")];
    const equivalencesByField = new Map<string, ValueEquivalence[]>([
      ["a", pairs],
    ]);
    expect(
      divergentFromRows(fields, responses, equivalencesByField),
    ).toEqual([]);
  });

  // A equivalência é uma decisão sobre dois valores para UMA versão da
  // pergunta: vale só a do hash atual do campo, e só funde respostas dadas a
  // essa versão.
  it("equivalência não funde resposta dada a outra versão da pergunta", () => {
    const fields = [field({ name: "a", type: "text", hash: "novo00000000" })];
    const responses = [
      { id: "1", answers: { a: "alpha" }, answer_field_hashes: { a: "novo00000000" } },
      { id: "2", answers: { a: "beta" }, answer_field_hashes: { a: "velho0000000" } },
    ];
    const equivalencesByField = new Map<string, ValueEquivalence[]>([["a", [eq("a", "alpha", "beta", "novo00000000")]]]);
    expect(divergentFromRows(fields, responses, equivalencesByField)).toEqual(["a"]);

    const current = responses.map((r) => ({ ...r, answer_field_hashes: { a: "novo00000000" } }));
    expect(divergentFromRows(fields, current, equivalencesByField)).toEqual([]);
  });

  it("equivalência de outra versão da pergunta não funde", () => {
    const fields = [field({ name: "a", type: "text", hash: "novo00000000" })];
    const responses = [
      { id: "1", answers: { a: "alpha" } },
      { id: "2", answers: { a: "beta" } },
    ];
    const equivalencesByField = new Map<string, ValueEquivalence[]>([["a", [eq("a", "alpha", "beta", "velho0000000")]]]);
    expect(divergentFromRows(fields, responses, equivalencesByField)).toEqual(["a"]);
  });

  // Vale por valor, não por resposta: a mesma equivalência funde as respostas
  // de outro documento (ou de outra execução do LLM) com os mesmos valores,
  // normalizados.
  it("equivalência vale para quaisquer respostas com os mesmos valores", () => {
    const fields = [field({ name: "a", type: "text" })];
    const responses = [
      { id: "llm-nova", answers: { a: "Não Informado " } },
      { id: "h9", answers: { a: "nao identificavel" } },
    ];
    const equivalencesByField = new Map<string, ValueEquivalence[]>([["a", [eq("a", "não informado", "Não identificável")]]]);
    expect(divergentFromRows(fields, responses, equivalencesByField)).toEqual([]);
  });

  it("transitividade: A=B e B=C fundem A e C sem resposta B", () => {
    const fields = [field({ name: "a", type: "text" })];
    const responses = [
      { id: "1", answers: { a: "A" } },
      { id: "2", answers: { a: "C" } },
    ];
    const equivalencesByField = new Map<string, ValueEquivalence[]>([["a", [eq("a", "A", "B"), eq("a", "B", "C")]]]);
    expect(divergentFromRows(fields, responses, equivalencesByField)).toEqual([]);
  });

  it("free-text: pair fusing only some divergent answers leaves divergence", () => {
    const fields = [field({ name: "a", type: "text" })];
    const responses = [
      { id: "1", answers: { a: "alpha" } },
      { id: "2", answers: { a: "beta" } },
      { id: "3", answers: { a: "gamma" } },
    ];
    const pairs: ValueEquivalence[] = [eq("a", "alpha", "beta")];
    const equivalencesByField = new Map<string, ValueEquivalence[]>([
      ["a", pairs],
    ]);
    expect(
      divergentFromRows(fields, responses, equivalencesByField),
    ).toEqual(["a"]);
  });

  it("single-com-opções: opções diferentes são divergentes sem pares", () => {
    const fields = [
      field({ name: "s", type: "single", options: ["NI", "N/A", "Sim"] }),
    ];
    const responses = [
      { id: "1", answers: { s: "NI" } },
      { id: "2", answers: { s: "N/A" } },
    ];
    expect(divergentFromRows(fields, responses)).toEqual(["s"]);
  });

  it("single-com-opções: par fundindo NI ≡ N/A remove a divergência (#247, ponto 5)", () => {
    const fields = [
      field({ name: "s", type: "single", options: ["NI", "N/A", "Sim"] }),
    ];
    const responses = [
      { id: "1", answers: { s: "NI" } },
      { id: "2", answers: { s: "N/A" } },
    ];
    const equivalencesByField = new Map<string, ValueEquivalence[]>([
      ["s", [eq("s", "NI", "N/A")]],
    ]);
    expect(
      divergentFromRows(fields, responses, equivalencesByField),
    ).toEqual([]);
  });

  it("single-com-opções: par cobrindo só parte das opções deixa divergência", () => {
    const fields = [
      field({ name: "s", type: "single", options: ["NI", "N/A", "Sim"] }),
    ];
    const responses = [
      { id: "1", answers: { s: "NI" } },
      { id: "2", answers: { s: "N/A" } },
      { id: "3", answers: { s: "Sim" } },
    ];
    const equivalencesByField = new Map<string, ValueEquivalence[]>([
      ["s", [eq("s", "NI", "N/A")]],
    ]);
    expect(
      divergentFromRows(fields, responses, equivalencesByField),
    ).toEqual(["s"]);
  });

  it("multi: differing selections are divergent", () => {
    const fields = [
      field({ name: "tags", type: "multi", options: ["x", "y", "z"] }),
    ];
    const responses = [
      { id: "1", answers: { tags: ["x", "y"] } },
      { id: "2", answers: { tags: ["x"] } },
    ];
    expect(divergentFromRows(fields, responses)).toEqual(["tags"]);
  });

  it("multi: identical selections are not divergent", () => {
    const fields = [
      field({ name: "tags", type: "multi", options: ["x", "y"] }),
    ];
    const responses = [
      { id: "1", answers: { tags: ["x", "y"] } },
      { id: "2", answers: { tags: ["y", "x"] } },
    ];
    expect(divergentFromRows(fields, responses)).toEqual([]);
  });

  // A comparação de multi considera a UNIÃO das opções do schema com as
  // efetivamente marcadas, então uma opção removida do schema depois da
  // codificação não some da comparação — sumi-la fabricaria uma concordância
  // que não existe. É a mesma primitiva que a UI usa para montar as linhas
  // (ver ComparisonPanel), para que a divergência siga resolvível (#484).
  it("multi: opção fora das opções atuais ainda diverge", () => {
    const fields = [field({ name: "tags", type: "multi", options: ["x"] })];
    const responses = [
      { id: "1", answers: { tags: ["x", "z"] } },
      { id: "2", answers: { tags: ["x"] } },
    ];
    expect(divergentFromRows(fields, responses)).toEqual(["tags"]);
  });

  it("multi: opção fora das opções atuais marcada por todos não diverge", () => {
    const fields = [field({ name: "tags", type: "multi", options: ["x"] })];
    const responses = [
      { id: "1", answers: { tags: ["x", "z"] } },
      { id: "2", answers: { tags: ["z", "x"] } },
    ];
    expect(divergentFromRows(fields, responses)).toEqual([]);
  });

  it("staleness: a field absent from a response's answer_field_hashes is excluded from comparison", () => {
    // `b` foi adicionado ao schema depois que a response 1 foi codificada:
    // o answer_field_hashes dela não tem a chave `b`. Sem a resposta 1, sobra
    // só 1 response aplicável para `b` → não pode divergir (não vira "(vazio)").
    const fields = [field({ name: "a" }), field({ name: "b" })];
    const responses = [
      {
        id: "1",
        answers: { a: "same" },
        answer_field_hashes: { a: "ha" } as Record<string, string>,
      },
      {
        id: "2",
        answers: { a: "same", b: "novo" },
        answer_field_hashes: { a: "ha", b: "hb" } as Record<string, string>,
      },
    ];
    expect(divergentFromRows(fields, responses)).toEqual([]);
  });

  it("staleness: field present in both responses' hashes still diverges normally", () => {
    const fields = [field({ name: "a" })];
    const responses = [
      { id: "1", answers: { a: "alpha" }, answer_field_hashes: { a: "ha" } },
      { id: "2", answers: { a: "beta" }, answer_field_hashes: { a: "ha" } },
    ];
    expect(divergentFromRows(fields, responses)).toEqual(["a"]);
  });

  it("staleness: null/absent answer_field_hashes (legacy) preserves old behavior", () => {
    // Sem o snapshot de hashes não dá para inferir staleness — mantém o
    // comportamento antigo de comparar tudo (undefined vs valor = divergente).
    const fields = [field({ name: "a" })];
    const responses = [
      { id: "1", answers: {}, answer_field_hashes: null },
      { id: "2", answers: { a: "valor" } },
    ];
    expect(divergentFromRows(fields, responses)).toEqual(["a"]);
  });

  it("staleness: empty answer_field_hashes {} is treated as legacy, not 'no fields'", () => {
    // Um objeto vazio (ex: PydanticFields sem `.hash` populado) não pode
    // excluir todos os campos silenciosamente — deve cair no comportamento
    // legacy de comparar tudo.
    const fields = [field({ name: "a" })];
    const responses = [
      { id: "1", answers: { a: "alpha" }, answer_field_hashes: {} },
      { id: "2", answers: { a: "beta" }, answer_field_hashes: {} },
    ];
    expect(divergentFromRows(fields, responses)).toEqual(["a"]);
  });

  it("staleness: asymmetric legacy human + modern LLM without the field — does not diverge", () => {
    // Cenário real de migração: humano codificou antes da coluna
    // `answer_field_hashes` existir (hashes=null, legacy → considera-se que
    // tinha o campo); LLM re-rodou depois com hashes modernos mas o campo
    // não está nos hashes dele (campo foi removido do schema antes do LLM
    // re-rodar). Só 1 response aplicável → não diverge.
    const fields = [field({ name: "removido" })];
    const responses = [
      { id: "1", answers: { removido: "humano" }, answer_field_hashes: null },
      {
        id: "2",
        answers: { removido: "llm" },
        answer_field_hashes: { outro: "h" } as Record<string, string>,
      },
    ];
    expect(divergentFromRows(fields, responses)).toEqual([]);
  });
});
