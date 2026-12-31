// @vitest-environment jsdom
import { useState } from "react";
import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/components/shared/AddNoteButton", () => ({
  AddNoteButton: () => <button type="button">Anotar</button>,
}));
vi.mock("@/components/shared/field-editor/SuggestFieldDialog", () => ({
  SuggestFieldDialog: () => null,
}));

import { ComparisonPanel } from "@/components/compare/ComparisonPanel";
import type { PydanticField } from "@/lib/types";
import {
  panelProps,
  panelResponse as resp,
  type PanelResponse as Resp,
} from "./compare-test-helpers";

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);

afterEach(cleanup);

// Campo cujas opções mudaram depois da codificação: "z" saiu do schema, mas a
// resposta de Ana ainda a tem marcada.
const FIELD: PydanticField = {
  name: "tags",
  type: "multi",
  options: ["x", "y"],
  description: "Tags",
} as PydanticField;

function renderPanel(responses: Resp[], onVerdict = vi.fn()) {
  // As decisões da grade ficam no container; aqui, neste componente.
  function Panel() {
    const [picked, setPicked] = useState<Record<string, boolean>>({});
    const onPick = (option: string, marked: boolean) => setPicked((prev) => ({ ...prev, [option]: marked }));
    return <ComparisonPanel {...props} multiPicks={{ picked, onPick, onDiscard: () => setPicked({}) }} />;
  }
  const props = panelProps({
    fieldName: "tags",
    fieldDescription: "Tags",
    fieldType: "multi",
    fieldOptions: FIELD.options,
    fields: [FIELD],
    responses,
    onVerdict,
  });
  render(<Panel />);
  return onVerdict;
}

// `computeDivergentFieldNames` conta uma opção fora do schema atual como
// divergência (união schema + marcadas). Antes, a UI renderizava só as opções
// atuais: o revisor via tudo concordando e não tinha como resolver o campo, que
// voltava à fila para sempre — e `isAnswerCorrect`, que compara conjuntos,
// marcava a resposta que tinha a opção como incorreta em definitivo.
describe("ComparisonPanel — multi com opção fora das opções atuais (#484)", () => {
  it("renderiza a opção que saiu do schema, depois das atuais", () => {
    renderPanel([
      resp({ id: "ana", respondent_name: "Ana", answer: ["x", "z"] }),
      resp({ id: "bia", respondent_name: "Bia", answer: ["x"] }),
    ]);

    expect(screen.getByText("z")).toBeTruthy();
    // As do schema seguem presentes e na frente — o atalho numérico delas não
    // muda por causa de uma opção stale.
    expect(screen.getByText("x")).toBeTruthy();
    expect(screen.getByText("y")).toBeTruthy();
  });

  it("a opção stale em disputa espera a decisão e entra no veredito", async () => {
    const user = userEvent.setup();
    const onVerdict = renderPanel([
      resp({ id: "ana", respondent_name: "Ana", answer: ["x", "z"] }),
      resp({ id: "bia", respondent_name: "Bia", answer: ["x"] }),
    ]);

    await user.click(screen.getByRole("radio", { name: "Não" }));
    await user.click(screen.getByRole("button", { name: /Confirmar/i }));

    expect(onVerdict).toHaveBeenCalledTimes(1);
    const verdict = JSON.parse(onVerdict.mock.calls[0][0] as string);
    // "x", unânime, vem marcado. O que importa é que "z" EXISTE no veredito:
    // antes, a chave nem era oferecida e o campo ficava travado.
    expect(verdict).toHaveProperty("z");
    expect(verdict.x).toBe(true);
    expect(verdict.z).toBe(false);
  });

  // O núcleo da issue não é o pré-preenchimento e sim a AGÊNCIA do revisor:
  // sem linha na tela ele não tinha como dizer que a opção fora do schema é a
  // correta. Decidir "Sim" e ver o `true` sair no veredito é o que prova
  // que a divergência ficou resolvível.
  it("o revisor consegue marcar a opção stale e ela sai true no veredito", async () => {
    const user = userEvent.setup();
    const onVerdict = renderPanel([
      resp({ id: "ana", respondent_name: "Ana", answer: ["x", "z"] }),
      resp({ id: "bia", respondent_name: "Bia", answer: ["x"] }),
    ]);

    await user.click(screen.getByRole("radio", { name: "Sim" }));
    await user.click(screen.getByRole("button", { name: /Confirmar/i }));

    const verdict = JSON.parse(onVerdict.mock.calls[0][0] as string);
    expect(verdict.z).toBe(true);
    expect(verdict.x).toBe(true);
  });

  it("sem opção stale, o veredito tem exatamente as opções do schema", async () => {
    const user = userEvent.setup();
    const onVerdict = renderPanel([
      resp({ id: "ana", respondent_name: "Ana", answer: ["x"] }),
      resp({ id: "bia", respondent_name: "Bia", answer: ["x"] }),
    ]);
    expect(screen.queryByText("z")).toBeNull();

    await user.click(screen.getByRole("button", { name: /Confirmar/i }));

    const verdict = JSON.parse(onVerdict.mock.calls[0][0] as string);
    // Toda opção EXIBIDA tem chave no veredito, inclusive a que ninguém marcou
    // ("y"): `isAnswerCorrect` compara conjuntos, então chave faltando é a
    // mesma classe de bug em escala menor.
    expect(Object.keys(verdict).toSorted()).toEqual(["x", "y"]);
    expect(verdict.x).toBe(true);
    expect(verdict.y).toBe(false);
  });

  // Uma resposta stale (isFieldStale) segue exibida no painel, então as opções
  // que ela marcou também precisam de linha — o conjunto de entrada da união
  // aqui é deliberadamente mais amplo que o de `computeDivergentFieldNames`.
  it("opção marcada só por resposta stale também ganha linha", () => {
    renderPanel([
      resp({
        id: "ana",
        respondent_name: "Ana",
        answer: ["x", "w"],
        isFieldStale: true,
      }),
      resp({ id: "bia", respondent_name: "Bia", answer: ["x"] }),
    ]);
    expect(screen.getByText("w")).toBeTruthy();
  });
});

describe("ComparisonPanel: Enter com o foco em Próximo parecer", () => {
  const onNextDoc = vi.fn();
  const onVerdict = vi.fn();
  const renderComplete = (picked: Record<string, boolean>) =>
    render(
      <ComparisonPanel
        {...panelProps({
          fieldName: "tags", fieldType: "multi", fieldOptions: FIELD.options, fields: [FIELD],
          responses: [resp({ id: "ana", respondent_name: "Ana", answer: ["x"] })],
          docStatus: { complete: true, hasNextDoc: true, onNextDoc },
          hasUnconfirmed: Object.keys(picked).length > 0,
          multiPicks: { picked, onPick: vi.fn(), onDiscard: vi.fn() },
          onVerdict,
        })}
      />,
    );
  afterEach(() => vi.clearAllMocks());

  it("avança, sem regravar a grade", async () => {
    renderComplete({});
    await userEvent.setup().keyboard("{Enter}");
    expect(onNextDoc).toHaveBeenCalledTimes(1);
    expect(onVerdict).not.toHaveBeenCalled();
  });

  it("confirma a correção que está por confirmar", async () => {
    renderComplete({ y: true });
    await userEvent.setup().keyboard("{Enter}");
    expect(onVerdict).toHaveBeenCalledTimes(1);
    expect(onNextDoc).not.toHaveBeenCalled();
  });
});

describe("ComparisonPanel: multi respondido antes da mudança da pergunta", () => {
  it("nomeia quem respondeu antes, e só esses", () => {
    renderPanel([
      resp({ id: "llm", respondent_name: "LLM", answer: ["x"], isFieldStale: true }),
      resp({ id: "ana", respondent_name: "Ana", answer: ["x", "y"] }),
    ]);
    expect(screen.getByText(/Respondida antes da mudança da pergunta/).textContent).toBe(
      "Respondida antes da mudança da pergunta: LLM",
    );
  });
});
