// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { QuestionsPanel } from "@/components/coding/QuestionsPanel";
import type { PydanticField } from "@/lib/types";
import { hydrateFromServerHtml } from "@/test-utils/hydration";

// Dependências do OutOfScopeToggle (renderizado quando a prop `outOfScope`
// está presente) — inertes nos demais testes.
vi.mock("@/actions/project-comments", () => ({
  requestDocumentExclusion: vi.fn(),
  cancelExclusionRequest: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);

afterEach(cleanup);

const q1: PydanticField = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "q1",
  type: "single",
  options: ["sim", "não"],
  description: "Pergunta gatilho",
};
const q2Conditional: PydanticField = {
  id: "00000000-0000-4000-8000-000000000002",
  name: "q2",
  type: "single",
  options: ["a", "b"],
  description: "Pergunta condicional",
  condition: { field: "q1", equals: "sim" },
};
const q3: PydanticField = {
  id: "00000000-0000-4000-8000-000000000003",
  name: "q3",
  type: "text",
  options: null,
  description: "Pergunta final",
};

const baseFields = [q1, q2Conditional, q3];

let scrolledInto: Element[];

beforeEach(() => {
  scrolledInto = [];
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
    scrolledInto.push(this);
  });
  // jsdom não implementa matchMedia; getScrollBehavior() depende dele.
  window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as never;
});

function renderPanel(props: {
  fields?: PydanticField[];
  answers: Record<string, unknown>;
  readOnly?: boolean;
}) {
  return render(
    <QuestionsPanel
      fields={props.fields ?? baseFields}
      answers={props.answers}
      onAnswer={vi.fn()}
      onSubmit={vi.fn()}
      readOnly={props.readOnly}
    />,
  );
}

describe("QuestionsPanel — scroll automático em condicional (issue #71)", () => {
  it("não scrolla na hidratação inicial, mesmo com condicional já visível", () => {
    renderPanel({ answers: { q1: "sim" } });
    expect(scrolledInto).toHaveLength(0);
  });

  it("scrolla até a pergunta condicional quando uma resposta a libera", () => {
    const { rerender } = renderPanel({ answers: {} });
    expect(scrolledInto).toHaveLength(0);

    rerender(
      <QuestionsPanel
        fields={baseFields}
        answers={{ q1: "sim" }}
        onAnswer={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    expect(scrolledInto).toHaveLength(1);
    expect(scrolledInto[0].textContent).toContain("Pergunta condicional");
  });

  it("não scrolla ao mudar resposta de pergunta cuja condicional já estava visível", () => {
    const { rerender } = renderPanel({ answers: { q1: "sim" } });
    expect(scrolledInto).toHaveLength(0);

    // q2 continua visível (condição ainda satisfeita); só q2 ganhou resposta.
    rerender(
      <QuestionsPanel
        fields={baseFields}
        answers={{ q1: "sim", q2: "a" }}
        onAnswer={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    expect(scrolledInto).toHaveLength(0);
  });

  it("não scrolla quando a prop fields muda (mudança de schema)", () => {
    const { rerender } = renderPanel({ answers: { q1: "sim" } });
    expect(scrolledInto).toHaveLength(0);

    // Novo array de fields introduz outra condicional já satisfeita: como o
    // gatilho foi mudança de schema (não resposta do usuário), não deve rolar.
    const q4Conditional: PydanticField = {
      id: "00000000-0000-4000-8000-000000000004",
      name: "q4",
      type: "text",
      options: null,
      description: "Outra condicional",
      condition: { field: "q1", equals: "sim" },
    };
    rerender(
      <QuestionsPanel
        fields={[q1, q2Conditional, q4Conditional, q3]}
        answers={{ q1: "sim" }}
        onAnswer={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    expect(scrolledInto).toHaveLength(0);
  });

  it("scrolla para a primeira condicional quando várias aparecem de uma vez", () => {
    const q2b: PydanticField = {
      id: "00000000-0000-4000-8000-000000000005",
      name: "q2b",
      type: "text",
      options: null,
      description: "Segunda condicional",
      condition: { field: "q1", equals: "sim" },
    };
    const fields = [q1, q2Conditional, q2b, q3];
    const { rerender } = renderPanel({ fields, answers: {} });

    rerender(
      <QuestionsPanel
        fields={fields}
        answers={{ q1: "sim" }}
        onAnswer={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    expect(scrolledInto).toHaveLength(1);
    expect(scrolledInto[0].textContent).toContain("Pergunta condicional");
  });

  it("não scrolla em readOnly mesmo quando uma condicional é liberada", () => {
    const { rerender } = renderPanel({ answers: {}, readOnly: true });
    expect(scrolledInto).toHaveLength(0);

    rerender(
      <QuestionsPanel
        fields={baseFields}
        answers={{ q1: "sim" }}
        onAnswer={vi.fn()}
        onSubmit={vi.fn()}
        readOnly
      />,
    );

    expect(scrolledInto).toHaveLength(0);
  });
});

describe("QuestionsPanel — pergunta fora do escopo", () => {
  const outOfScopeBase = {
    projectId: "p1",
    documentId: "d1",
    documentTitle: "Doc Um",
  };

  it("sem a prop outOfScope não renderiza o toggle", () => {
    renderPanel({ answers: {} });
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("renderiza o toggle como primeiro elemento do painel", () => {
    render(
      <QuestionsPanel
        fields={baseFields}
        answers={{}}
        onAnswer={vi.fn()}
        onSubmit={vi.fn()}
        outOfScope={{ ...outOfScopeBase, initialState: { status: "normal" } }}
      />,
    );
    expect(screen.getByRole("switch")).toBeTruthy();
    // Formulário não bloqueado: o botão reporta as pendências do próprio
    // formulário, não o bloqueio por sinalização de fora do escopo.
    expect(screen.queryByRole("button", { name: /Aguardando revisão/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Faltam 2 obrigatórias/ })).toBeTruthy();
  });

  it("pendente: perguntas inertes e envio substituído por aviso", () => {
    const onSubmit = vi.fn();
    render(
      <QuestionsPanel
        fields={baseFields}
        answers={{ q1: "sim" }}
        onAnswer={vi.fn()}
        onSubmit={onSubmit}
        outOfScope={{
          ...outOfScopeBase,
          initialState: { status: "pending_mine", reason: "fora do tema" },
        }}
      />,
    );
    const submit = screen.getByRole("button", {
      name: /Aguardando revisão do coordenador/,
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    // Bloco de perguntas esmaecido e sem resposta a mouse.
    const blocked = document.querySelector('[aria-disabled="true"]');
    expect(blocked?.className).toContain("pointer-events-none");
    // O toggle segue interativo (fora do bloco) para permitir desfazer.
    expect((screen.getByRole("switch") as HTMLButtonElement).disabled).toBe(false);
  });

  it("pendente por outro pesquisador: toggle desabilitado e envio bloqueado", () => {
    render(
      <QuestionsPanel
        fields={baseFields}
        answers={{}}
        onAnswer={vi.fn()}
        onSubmit={vi.fn()}
        outOfScope={{
          ...outOfScopeBase,
          initialState: { status: "pending_other" },
        }}
      />,
    );
    expect((screen.getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
    expect(
      (screen.getByRole("button", {
        name: /Aguardando revisão do coordenador/,
      }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("QuestionsPanel — contagem de obrigatórias no header", () => {
  it("denominador exclui llm_only (mesma régua do servidor)", () => {
    const humano: PydanticField = {
      id: "00000000-0000-4000-8000-000000000006",
      name: "humano",
      type: "single",
      options: ["a", "b"],
      description: "Pergunta humana",
    };
    const soLlm: PydanticField = {
      id: "00000000-0000-4000-8000-000000000007",
      name: "so_llm",
      type: "single",
      options: ["a", "b"],
      description: "Só LLM",
      target: "llm_only",
    };
    render(
      <QuestionsPanel
        fields={[humano, soLlm]}
        answers={{ humano: "a" }}
        onAnswer={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );
    // 1 humana respondida de 1 obrigatória; o campo llm_only não infla o denominador.
    expect(screen.getByText(/1\/1 obrigatórias respondidas/)).toBeTruthy();
  });
});

describe("QuestionsPanel — hidratação com reordenação ligada", () => {
  // O `aria-describedby` que o @dnd-kit põe em cada pergunta arrastável sai de
  // um contador de módulo quando o `DndContext` não recebe `id`. O contador do
  // servidor e o do navegador avançam separados, e a hidratação acusava
  // `DndDescribedBy-0` contra `DndDescribedBy-1`.
  it("hidrata sem divergência e o aria-describedby aponta para as instruções", async () => {
    const { container, hydrationErrors } = await hydrateFromServerHtml(
      <QuestionsPanel
        fields={baseFields}
        answers={{}}
        onAnswer={() => {}}
        onSubmit={() => {}}
        onReorder={() => {}}
      />,
    );

    expect(hydrationErrors).toEqual([]);
    const described = [...container.querySelectorAll("[aria-describedby]")];
    expect(described.length).toBeGreaterThan(0);
    for (const element of described) {
      const target = element.getAttribute("aria-describedby")!;
      expect(container.contains(document.getElementById(target))).toBe(true);
    }
  });
});

describe("QuestionsPanel — só a pergunta alterada em aberto (#1128)", () => {
  const onSubmit = vi.fn();
  const saved = { q1: "sim", q2: "a", q3: "livre" };

  function Reopened({ previous }: { previous: Record<string, unknown> }) {
    const [answers, setAnswers] = useState<Record<string, unknown>>(saved);
    const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(new Set());
    return (
      <QuestionsPanel
        fields={baseFields}
        answers={answers}
        onAnswer={(name, value) => setAnswers((current) => ({ ...current, [name]: value }))}
        onSubmit={onSubmit}
        reopened={{
          previousAnswers: previous,
          savedAnswers: saved,
          confirmed,
          onConfirm: (name, on) => setConfirmed(new Set(on ? [name] : [])),
        }}
      />
    );
  }
  const submit = () => userEvent.click(screen.getByRole("button", { name: /Enviar|Falta/ }));

  beforeEach(() => onSubmit.mockClear());

  it("mostra só ela, com a resposta anterior, e as outras a um clique", async () => {
    render(<Reopened previous={{ q2: "a" }} />);
    expect(screen.getByText("Pergunta condicional")).toBeTruthy();
    expect(screen.getByText("Sua resposta anterior: a")).toBeTruthy();
    expect(screen.queryByText("Pergunta final")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Mostrar todas as perguntas" }));
    expect(screen.getByText("Pergunta final")).toBeTruthy();
  });

  it("não envia sem confirmar ou trocar", async () => {
    render(<Reopened previous={{ q2: "a" }} />);
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Confirmar resposta" }));
    expect(screen.getByRole("button", { name: "Resposta confirmada" }).getAttribute("aria-pressed")).toBe("true");
    await submit();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  // A opção "z" saiu da pergunta: a tela abre sem ela, e é isso que se grava.
  it.each([
    ["em branco", { type: "single" as const }, "z", {}, "Deixar em branco"],
    ["só com parte das opções", { type: "multi" as const }, ["a", "z"], { q9: ["a"] }, "Confirmar só o que está marcado"],
  ])("confirmar diz o que será gravado quando a resposta anterior abre %s", async (_label, over, previous, shown, label) => {
    const field: PydanticField = { ...q3, name: "q9", options: ["a", "b"], required: false, ...over };
    const onConfirm = vi.fn();
    render(
      <QuestionsPanel
        fields={[field]} answers={shown} onAnswer={vi.fn()} onSubmit={vi.fn()}
        reopened={{ previousAnswers: { q9: previous }, savedAnswers: shown, confirmed: new Set(), onConfirm }}
      />,
    );
    expect(screen.queryByRole("button", { name: "Confirmar resposta" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: label }));
    expect(onConfirm).toHaveBeenCalledWith("q9", true);
  });

  it("resposta de grupo aparece com os rótulos dos subcampos", () => {
    const group: PydanticField = { ...q3, subfields: [{ key: "cid", label: "CID" }, { key: "nome", label: "Doença" }] };
    render(
      <QuestionsPanel
        fields={[group]} answers={{}} onAnswer={vi.fn()} onSubmit={vi.fn()}
        reopened={{ previousAnswers: { q3: { cid: "G12" } }, savedAnswers: {}, confirmed: new Set(), onConfirm: vi.fn() }}
      />,
    );
    expect(screen.getByText("Sua resposta anterior: CID: G12; Doença: (vazio)")).toBeTruthy();
  });

  it("trocar a resposta dispensa confirmar", async () => {
    render(<Reopened previous={{ q2: "a" }} />);
    await userEvent.click(screen.getByRole("radio", { name: "b" }));
    expect(screen.getByText("Resposta trocada")).toBeTruthy();
    await submit();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
