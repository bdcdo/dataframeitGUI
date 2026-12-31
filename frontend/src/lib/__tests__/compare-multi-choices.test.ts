import { describe, it, expect } from "vitest";
import { startingChoices } from "@/lib/compare-multi-choices";

// Helper para montar optionStats com os campos que `startingChoices` lê.
function stat(option: string, selectedCount: number, totalRespondents: number) {
  return { option, selectedCount, totalRespondents };
}

describe("startingChoices — valor inicial (veredito, unanimidade, disputa)", () => {
  it("verdict JSON existente tem precedência sobre as respostas", () => {
    // As respostas dariam { A: false, B: true }; o verdict salvo é o oposto.
    const stats = [stat("A", 0, 3), stat("B", 3, 3)];
    expect(startingChoices('{"A":true,"B":false}', stats)).toEqual({
      A: true,
      B: false,
    });
  });

  it("sem verdict, só a opção unânime tem valor; a em disputa espera, seja qual for a maioria", () => {
    const stats = [stat("A", 3, 3), stat("B", 0, 3), stat("C", 2, 3), stat("D", 1, 3), stat("E", 1, 2)];
    expect(startingChoices(undefined, stats)).toEqual({ A: true, B: false, C: undefined, D: undefined, E: undefined });
  });

  it("verdict sem a chave de uma opção em disputa não a decide; a grafia da chave não importa", () => {
    const stats = [stat("Outro: Saúde", 1, 2), stat("B", 1, 2)];
    expect(startingChoices('{"Outro: saude":true}', stats)).toEqual({ "Outro: Saúde": true, B: undefined });
  });

  it("verdict legado (string) ou JSON malformado é ignorado", () => {
    const stats = [stat("A", 3, 3)];
    expect(startingChoices("Deferido", stats)).toEqual({ A: true });
    expect(startingChoices("{invalido", stats)).toEqual({ A: true });
  });

  it("verdict ausente com optionStats vazio retorna objeto vazio sem lançar", () => {
    expect(startingChoices(undefined, [])).toEqual({});
  });
});
