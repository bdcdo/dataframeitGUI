// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { render, screen, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { useState } from "react";
import { MultiOptionReview } from "@/components/compare/MultiOptionReview";

type GridProps = Omit<React.ComponentProps<typeof MultiOptionReview>, "picks">;

// A grade com as decisões guardadas fora dela, como em `useCompareVerdictFlow`.
function Grid(props: GridProps) {
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  return (
    <MultiOptionReview
      {...props}
      picks={{
        picked,
        onPick: (option, marked) => setPicked((prev) => ({ ...prev, [option]: marked })),
        onDiscard: () => setPicked({}),
      }}
    />
  );
}

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);

afterEach(cleanup);

describe("MultiOptionReview — atalhos de teclado", () => {
  it("tecla numérica alterna a opção e Enter submete o estado fresco", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(
      <Grid
        readOnly={false}
        options={["A", "B", "C"]}
        responses={[]}
        existingVerdict={null}
        hasPendingVerdict={false}
        isSubmitting={false}
        onSubmit={onSubmit}
      />,
    );

    // Estado inicial (sem respostas): todas as opções desmarcadas.
    await user.keyboard("1"); // alterna A
    await user.keyboard("2"); // alterna B
    await user.keyboard("{Enter}"); // submete

    expect(onSubmit).toHaveBeenCalledTimes(1);
    // O handler chega fresco via ref: o Enter vê os dois toggles acumulados,
    // não um estado stale do primeiro registro do listener.
    expect(JSON.parse(onSubmit.mock.calls[0][0])).toEqual({
      A: true,
      B: true,
      C: false,
    });
  });

  it("tecla numérica fora do intervalo de opções não altera nada", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(
      <Grid
        readOnly={false}
        options={["A", "B"]}
        responses={[]}
        existingVerdict={null}
        hasPendingVerdict={false}
        isSubmitting={false}
        onSubmit={onSubmit}
      />,
    );

    await user.keyboard("9"); // não há 9ª opção → no-op
    await user.keyboard("{Enter}");

    expect(JSON.parse(onSubmit.mock.calls[0][0])).toEqual({
      A: false,
      B: false,
    });
  });

  it("bloqueia controles e atalhos enquanto a submissão está em andamento", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(
      <Grid
        readOnly={false}
        options={["A", "B"]}
        responses={[]}
        existingVerdict={null}
        hasPendingVerdict={false}
        isSubmitting
        onSubmit={onSubmit}
      />,
    );

    const confirmButton = screen.getByRole("button", { name: "Salvando..." });
    expect(confirmButton).toHaveProperty("disabled", true);
    for (const checkbox of screen.getAllByRole("checkbox")) {
      expect(checkbox).toHaveProperty("disabled", true);
    }

    await user.keyboard("1");
    await user.keyboard("{Enter}");

    expect(
      screen.getAllByRole("checkbox")[0].getAttribute("aria-checked"),
    ).toBe("false");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("modo somente leitura bloqueia clique, números e Enter sem alterar o estado exibido", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(
      <Grid
        readOnly={true}
        options={["A", "B"]}
        responses={[]}
        existingVerdict={{
          verdict: '{"A":true,"B":false}',
          chosenResponseId: null,
          comment: null,
        }}
        hasPendingVerdict={false}
        isSubmitting={false}
        onSubmit={onSubmit}
      />,
    );

    const boxes = screen.getAllByRole("checkbox");
    expect(boxes[0].getAttribute("aria-checked")).toBe("true");
    expect((boxes[0] as HTMLButtonElement).disabled).toBe(true);

    await user.click(boxes[0]);
    await user.keyboard("12{Enter}");
    await user.click(screen.getByRole("button", { name: "Somente leitura" }));

    expect(boxes[0].getAttribute("aria-checked")).toBe("true");
    expect(boxes[1].getAttribute("aria-checked")).toBe("false");
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("MultiOptionReview — reset via key (contrato do ComparisonPanel)", () => {
  it("trocar a key (novo documento/campo) remonta e re-inicializa as escolhas", async () => {
    const user = userEvent.setup();
    // O harness espelha ComparisonPanel.tsx:183: key={`${documentId}|${fieldName}`}.
    const { rerender } = render(
      <Grid
        key="doc1|campoA"
        readOnly={false}
        options={["A", "B"]}
        responses={[]}
        existingVerdict={null}
        hasPendingVerdict={false}
        isSubmitting={false}
        onSubmit={vi.fn()}
      />,
    );

    let boxes = screen.getAllByRole("checkbox");
    expect(boxes[0].getAttribute("aria-checked")).toBe("false");

    // Usuário marca a opção A no campo atual.
    await user.click(boxes[0]);
    expect(screen.getAllByRole("checkbox")[0].getAttribute("aria-checked")).toBe(
      "true",
    );

    // Navega para outro campo (key muda) com um verdict salvo diferente.
    // O remount descarta o toggle em curso e roda o inicializador de novo.
    rerender(
      <Grid
        key="doc1|campoB"
        readOnly={false}
        options={["A", "B"]}
        responses={[]}
        existingVerdict={{
          verdict: '{"A":false,"B":true}',
          chosenResponseId: null,
          comment: null,
        }}
        hasPendingVerdict={false}
        isSubmitting={false}
        onSubmit={vi.fn()}
      />,
    );

    boxes = screen.getAllByRole("checkbox");
    expect(boxes[0].getAttribute("aria-checked")).toBe("false"); // A foi resetado
    expect(boxes[1].getAttribute("aria-checked")).toBe("true"); // B vem do novo verdict
  });
});

// `choices` é inicializado UMA vez (o reset é por `key` no pai), então uma
// opção que entra em `options` sem troca de documento/campo — a união de
// opções do ComparisonPanel recalcula quando as respostas são refetchadas —
// não tem chave no mapa de escolhas. Como `isAnswerCorrect` compara conjuntos,
// gravar o mapa cru deixaria a opção exibida fora do veredito: a mesma classe
// de bug do #484, em escala menor.
describe("MultiOptionReview — veredito cobre toda opção exibida", () => {
  it("opção que entra em options depois do mount sai no veredito", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    const { rerender } = render(
      <Grid
        key="doc1|campoA"
        readOnly={false}
        options={["A"]}
        responses={[]}
        existingVerdict={null}
        hasPendingVerdict={false}
        isSubmitting={false}
        onSubmit={onSubmit}
      />,
    );

    // Mesma key: sem remount, o inicializador NÃO roda de novo e "Z" nunca
    // entra em `choices`.
    rerender(
      <Grid
        key="doc1|campoA"
        readOnly={false}
        options={["A", "Z"]}
        responses={[]}
        existingVerdict={null}
        hasPendingVerdict={false}
        isSubmitting={false}
        onSubmit={onSubmit}
      />,
    );

    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: /Confirmar/i }));

    expect(JSON.parse(onSubmit.mock.calls[0][0])).toEqual({
      A: false,
      Z: false,
    });
  });

  it("veredito salvo sem a chave de uma opção exibida é completado", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(
      <Grid
        readOnly={false}
        options={["A", "Z"]}
        responses={[]}
        // Veredito gravado antes do #484: só tem as opções do schema da época.
        existingVerdict={{
          verdict: '{"A":true}',
          chosenResponseId: null,
          comment: null,
        }}
        hasPendingVerdict={false}
        isSubmitting={false}
        onSubmit={onSubmit}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Confirmar/i }));

    expect(JSON.parse(onSubmit.mock.calls[0][0])).toEqual({
      A: true,
      Z: false,
    });
  });
});

// O pedido da revisão de comportamentos: o que está em disputa não vem decidido
// pela maioria, e a tela diz o que falta.
describe("MultiOptionReview — opção em disputa", () => {
  const answered = (name: string, answer: unknown, isApplicable = true) => ({
    id: name, respondent_type: "humano" as const, respondent_name: name, answer, is_latest: true, isFieldStale: false, isApplicable,
  });
  // A é unânime; B tem maioria a favor, e C, contra.
  const responses = [answered("Ana", ["A", "B"]), answered("Bia", ["A", "B"]), answered("Caio", ["A", "C"])];
  const setup = (over: Partial<GridProps> = {}) => {
    const onSubmit = vi.fn();
    render(
      <Grid
        readOnly={false}
        options={["A", "B", "C", "D"]}
        responses={responses}
        existingVerdict={null}
        isSubmitting={false}
        onSubmit={onSubmit}
        hasPendingVerdict={false}
        {...over}
      />,
    );
    return { onSubmit, user: userEvent.setup() };
  };
  const checked = (option: string, answer: "Sim" | "Não") =>
    within(screen.getByRole("radiogroup", { name: option })).getByRole("radio", { name: answer }).getAttribute("aria-checked") === "true";
  const confirm = () => screen.getByRole<HTMLButtonElement>("button", { name: /Confirmar/ });

  it("começa sem valor, e a unânime vem pronta", () => {
    setup();
    expect(screen.getAllByRole("radiogroup").map((g) => g.getAttribute("aria-label"))).toEqual(["B", "C"]);
    for (const option of ["B", "C"]) expect([checked(option, "Sim"), checked(option, "Não")]).toEqual([false, false]);
    expect(screen.getAllByRole("checkbox").map((c) => c.getAttribute("aria-checked"))).toEqual(["true", "false"]);
  });

  it("Enter e o botão não confirmam enquanto falta decidir, e a tela diz o que falta", async () => {
    const { user, onSubmit } = setup();
    expect(screen.getByRole("status").textContent).toBe("Falta decidir: B, C");
    await user.keyboard("{Enter}");
    expect(confirm().disabled).toBe(true);

    await user.click(within(screen.getByRole("radiogroup", { name: "B" })).getByRole("radio", { name: "Não" }));
    expect(screen.getByRole("status").textContent).toBe("Falta decidir: C");
    await user.keyboard("{Enter}");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("só com o teclado: o número dá Sim e depois Não, e o Enter confirma", async () => {
    const { user, onSubmit } = setup();
    await user.keyboard("2");
    expect(checked("B", "Sim")).toBe(true);
    await user.keyboard("33");
    expect(checked("C", "Não")).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("");
    await user.keyboard("{Enter}");
    expect(JSON.parse(onSubmit.mock.calls[0][0])).toEqual({ A: true, B: true, C: false, D: false });
  });

  it("quem viu a pergunta e não respondeu conta como não marcou; quem não a viu não conta", () => {
    setup({ options: ["A"], responses: [answered("Ana", ["A"]), answered("Bia", undefined)] });
    expect(screen.getByRole("status").textContent).toBe("Falta decidir: A");
    cleanup();
    setup({ options: ["A"], responses: [answered("Ana", ["A"]), answered("Bia", undefined, false)] });
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("com Ambíguo ou Pular à espera, o Enter não grava a grade", async () => {
    const { user, onSubmit } = setup({
      hasPendingVerdict: true,
      existingVerdict: { verdict: '{"A":true,"B":true,"C":false,"D":false}', chosenResponseId: null, comment: null },
    });
    await user.keyboard("{Enter}");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("a resposta a uma pergunta que não se aplicava não cria disputa", () => {
    setup({ options: ["A"], responses: [answered("Ana", []), answered("Bia", []), answered("Caio", ["A"], false)] });
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });

  it("com Ambíguo à espera, não diz que falta decidir opção", () => {
    setup({ hasPendingVerdict: true });
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("campo já revisado como Ambíguo só diz o que falta depois da primeira decisão", async () => {
    const { user } = setup({ existingVerdict: { verdict: "ambiguo", chosenResponseId: null, comment: null } });
    expect(screen.getByRole("status").textContent).toBe("");
    await user.keyboard("2");
    expect(screen.getByRole("status").textContent).toBe("Falta decidir: C");
  });

  it("Descartar volta a grade ao começo, e o Enter sobre ele não grava", async () => {
    const { user, onSubmit } = setup();
    expect(screen.queryByRole("button", { name: "Descartar" })).toBeNull();
    await user.keyboard("23");
    screen.getByRole("button", { name: "Descartar" }).focus();
    await user.keyboard("{Enter}");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe("Falta decidir: B, C");
  });
});
