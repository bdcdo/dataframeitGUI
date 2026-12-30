import { describe, it, expect } from "vitest";
import {
  comparableMultiOptions,
  multiSelectionSet,
  multiAnswersAgree,
} from "@/lib/compare-multi-options";

const multiSelectionSets = (answers: unknown[]) => answers.map(multiSelectionSet);

describe("multiSelectionSet", () => {
  it("converte arrays em conjuntos e ignora não-strings", () => {
    const [a, b] = multiSelectionSets([["x", 1, "y"], ["x"]]);
    expect([...a]).toEqual(["x", "y"]);
    expect([...b]).toEqual(["x"]);
  });

  it("valor ausente ou não-array vira conjunto vazio (não marcou nada)", () => {
    const sets = multiSelectionSets([undefined, null, "x"]);
    expect(sets.every((s) => s.size === 0)).toBe(true);
  });
});

describe("comparableMultiOptions", () => {
  it("mantém a ordem do schema e acrescenta as fora do schema no fim", () => {
    // A ordem importa: as opções do schema conservam a posição, e portanto o
    // atalho numérico da UI não muda quando surge uma opção stale.
    expect(
      comparableMultiOptions(["x", "y"], [["z", "x"], ["w", "z"]]),
    ).toEqual(["x", "y", "z", "w"]);
  });

  it("não duplica opção já presente no schema", () => {
    expect(comparableMultiOptions(["x"], [["x"], ["x"]])).toEqual(["x"]);
  });

  it("fora do schema, junta as grafias da mesma opção e mostra a acentuada", () => {
    expect(comparableMultiOptions(["x"], [["Outro: saude"], ["Outro: Saúde", "X"]])).toEqual(["x", "Outro: Saúde"]);
  });

  it("sem respostas, são as opções do schema", () => {
    expect(comparableMultiOptions(["x", "y"], [])).toEqual(["x", "y"]);
  });

  // A UI usa a opção como `key` de lista: schema com opção repetida geraria
  // duas linhas com a mesma key.
  it("dedupa opção repetida no próprio schema, mantendo a 1ª posição", () => {
    expect(comparableMultiOptions(["x", "y", "x"], [])).toEqual(["x", "y"]);
  });
});

describe("multiAnswersAgree", () => {
  it("mesmo conjunto em ordem diferente concorda", () => {
    expect(multiAnswersAgree([["x", "y"], ["y", "x"]])).toBe(true);
  });

  it("seleções diferentes divergem", () => {
    expect(multiAnswersAgree([["x", "y"], ["x"]])).toBe(false);
  });

  it("uma marca não é equivalente a uma seleção vazia ou ausente", () => {
    expect(multiAnswersAgree([[], ["x"]])).toBe(false);
    expect(multiAnswersAgree([["x"], null])).toBe(false);
  });

  it("detecta uma terceira seleção de mesmo tamanho mas com outra opção", () => {
    const selections = [["x", "z"], ["z", "x"], ["x", "w"]];
    expect(multiAnswersAgree(selections)).toBe(false);
  });

  it("ignora duplicatas e aceita uma única resposta", () => {
    expect(multiAnswersAgree([["x"], ["x", "x"]])).toBe(true);
    expect(multiAnswersAgree([["x"]])).toBe(true);
  });

  it("sem respostas, concorda vacuamente — o mínimo é dos chamadores", () => {
    expect(multiAnswersAgree([])).toBe(true);
  });
});
