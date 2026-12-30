import { describe, expect, it } from "vitest";
import { withAccentedSpelling } from "@/lib/accented-spelling";

describe("withAccentedSpelling", () => {
  it.each([
    ["texto livre: a mais acentuada", "saude publica", ["Saúde Pública"], null, "Saúde Pública"],
    ["empate: a da própria resposta", "SAUDE", ["saude"], null, "SAUDE"],
    ["opção atual vence a grafia antiga acentuada", "Nao", ["Não", "Nao"], ["Nao", "Sim"], "Nao"],
    ["opção atual presente no grupo vence a que a pergunta não tem", "Não", ["Nao"], ["Nao"], "Nao"],
    ["lista, item a item", ["x", "Outro: saude"], [["Outro: Saúde", "x"]], ["x"], ["x", "Outro: Saúde"]],
    ["subcampos, item a item", { orgao: "saude", n: 1 }, [{ orgao: "Saúde", n: 1 }], null, { orgao: "Saúde", n: 1 }],
    ["texto diferente não empresta grafia", "saude", ["Saúde mental"], null, "saude"],
    ["número volta como está", 3, ["3"], null, 3],
  ])("%s", (_label, answer, others, options, expected) => {
    expect(withAccentedSpelling(answer, [answer, ...others], options)).toEqual(expected);
  });
});
