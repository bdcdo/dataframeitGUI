// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi, beforeAll } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { EditFieldDialog } from "../EditFieldDialog";
import type { PydanticField } from "@/lib/types";

const hoisted = vi.hoisted(() => ({
  saveSchemaFromGUI: vi.fn(),
  previewSchemaImpact: vi.fn(),
  approveSchemaSuggestionWithEdits: vi.fn(),
  refresh: vi.fn(),
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock("@/actions/schema", () => ({
  saveSchemaFromGUI: hoisted.saveSchemaFromGUI,
}));
vi.mock("@/actions/schema-impact", () => ({ previewSchemaImpact: hoisted.previewSchemaImpact }));
vi.mock("@/actions/suggestions", () => ({
  approveSchemaSuggestionWithEdits: hoisted.approveSchemaSuggestionWithEdits,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: hoisted.refresh }),
}));
vi.mock("sonner", () => ({ toast: hoisted.toast }));

const fieldA: PydanticField = {
  id: "00000000-0000-4000-8000-00000000000a",
  name: "a",
  type: "text",
  options: null,
  description: "Descrição base",
  help_text: "Ajuda base",
};

beforeEach(() => {
  hoisted.saveSchemaFromGUI.mockReset();
  hoisted.previewSchemaImpact.mockReset().mockResolvedValue({ impact: { llmResponses: 0, humanResponses: 0, verdicts: 0, comparisons: 0, reopenable: {}, leavingExport: 0 } });
  hoisted.approveSchemaSuggestionWithEdits.mockReset();
  Object.values(hoisted.toast).forEach((mock) => mock.mockClear());
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function dialogAt(fields: PydanticField[], revision: number) {
  return (
    <EditFieldDialog
      projectId="project-1"
      fieldName="a"
      allFields={fields}
      open
      onOpenChange={vi.fn()}
      schemaBaseline={{ revision }}
    />
  );
}

function descriptionInput(): HTMLInputElement {
  return screen.getByPlaceholderText(
    "O que este campo representa?",
  ) as HTMLInputElement;
}

// Colar em vez de digitar: cada tecla re-renderiza o diálogo inteiro, e os 17
// caracteres de "Descrição editada" custavam uns 180 ms de CPU por teste, o
// que com a suíte disputando a CPU levava o teste para perto dos 5 s. Nenhum
// teste daqui depende dos estados intermediários da digitação; o que eles
// conferem é o merge do valor final com o remoto.
async function typeDescription(text: string) {
  const input = descriptionInput();
  await userEvent.clear(input);
  await userEvent.paste(text);
}

function savedFieldsArg(call = 0): PydanticField[] {
  return hoisted.saveSchemaFromGUI.mock.calls[call][1] as PydanticField[];
}

// O primeiro teste deste arquivo pagava o carregamento a frio de React DOM,
// Testing Library, user-event e Radix e estourava os 5 s com a suíte
// disputando a CPU (src/test-utils/jsdom-warm-up.tsx).
beforeAll(() => warmUpJsdom(), 30_000);

// O formulário congela na abertura (por design: um refresh RSC não pode apagar
// a digitação), mas o save e a exibição precisam reconciliar com o remoto que
// avançou sob o diálogo aberto — issue #501.
describe("EditFieldDialog — remoto avança com o diálogo aberto", () => {
  it("salvar não reverte edição concorrente de outra propriedade", async () => {
    hoisted.saveSchemaFromGUI.mockResolvedValue({
      status: "saved",
      snapshot: { fields: [], version: "0.1.2", revision: 3 },
    });
    const view = render(dialogAt([fieldA], 1));
    await typeDescription("Descrição editada");

    // Refresh RSC aterrissa: outro coordenador mudou o help_text.
    view.rerender(dialogAt([{ ...fieldA, help_text: "Ajuda remota" }], 2));
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(hoisted.saveSchemaFromGUI).toHaveBeenCalled());
    expect(hoisted.saveSchemaFromGUI).toHaveBeenCalledWith(
      "project-1",
      expect.anything(),
      { revision: 2 },
      [],
    );
    expect(savedFieldsArg()[0]).toMatchObject({
      description: "Descrição editada",
      help_text: "Ajuda remota",
    });
    expect(hoisted.toast.error).not.toHaveBeenCalled();
  });

  it("o aviso de descrição compara com o base do form, não com o remoto vivo", async () => {
    const view = render(dialogAt([fieldA], 1));
    expect(screen.queryByText(/Alterar a descrição/)).toBeNull();

    view.rerender(dialogAt([{ ...fieldA, description: "Descrição remota" }], 2));

    // O input ainda mostra o valor com que o form foi semeado; o usuário não
    // alterou nada, então não há aviso a dar.
    expect(descriptionInput().value).toBe("Descrição base");
    expect(screen.queryByText(/Alterar a descrição/)).toBeNull();
  });

  it("baseline stale re-mescla e reenvia uma vez em vez de descartar a edição", async () => {
    hoisted.saveSchemaFromGUI
      .mockResolvedValueOnce({
        status: "conflict",
        current: {
          fields: [{ ...fieldA, help_text: "Ajuda remota" }],
          version: "0.1.4",
          revision: 5,
        },
      })
      .mockResolvedValueOnce({
        status: "saved",
        snapshot: { fields: [], version: "0.1.5", revision: 6 },
      });
    render(dialogAt([fieldA], 1));
    await typeDescription("Descrição editada");
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() =>
      expect(hoisted.saveSchemaFromGUI).toHaveBeenCalledTimes(2),
    );
    expect(hoisted.saveSchemaFromGUI).toHaveBeenLastCalledWith(
      "project-1",
      expect.anything(),
      { revision: 5 },
      [],
    );
    expect(savedFieldsArg(1)[0]).toMatchObject({
      description: "Descrição editada",
      help_text: "Ajuda remota",
    });
    expect(hoisted.toast.success).toHaveBeenCalled();
    expect(hoisted.toast.error).not.toHaveBeenCalled();
  });

  it("erro do save mantém o diálogo aberto com a digitação", async () => {
    hoisted.saveSchemaFromGUI.mockResolvedValue({
      status: "error",
      message: "Falha remota",
    });
    render(dialogAt([fieldA], 1));
    await typeDescription("Descrição editada");
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() =>
      expect(hoisted.toast.error).toHaveBeenCalledWith("Falha remota"),
    );
    expect(hoisted.toast.success).not.toHaveBeenCalled();
    expect(descriptionInput().value).toBe("Descrição editada");
  });

  it("colisão na mesma propriedade bloqueia o save sem perder a digitação", async () => {
    const view = render(dialogAt([fieldA], 1));
    await typeDescription("Descrição editada");

    view.rerender(
      dialogAt([{ ...fieldA, description: "Descrição remota" }], 2),
    );
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(hoisted.toast.error).toHaveBeenCalled());
    expect(hoisted.saveSchemaFromGUI).not.toHaveBeenCalled();
    // O diálogo permanece aberto com o trabalho do usuário intacto.
    expect(descriptionInput().value).toBe("Descrição editada");
  });
});

// A aprovação de sugestão é a via cujo contrato mais mudou: o conflito de CAS
// deixou de sair achatado em `error` e passou a voltar tipado, com o snapshot
// atual, para que o re-merge e o reenvio sejam possíveis (#501). Ela usa uma
// Server Action distinta, então precisa do seu próprio par de testes.
describe("EditFieldDialog — aprovação de sugestão", () => {
  const SUGGESTION = {
    id: "suggestion-1",
    changes: { description: "Descrição sugerida" },
  };

  function suggestionDialogAt(fields: PydanticField[], revision: number) {
    return (
      <EditFieldDialog
        projectId="project-1"
        fieldName="a"
        allFields={fields}
        open
        onOpenChange={vi.fn()}
        schemaBaseline={{ revision }}
        pendingSuggestion={SUGGESTION}
      />
    );
  }

  it("baseline stale re-mescla sobre o snapshot devolvido e reenvia uma vez", async () => {
    hoisted.approveSchemaSuggestionWithEdits
      .mockResolvedValueOnce({
        conflict: {
          fields: [{ ...fieldA, help_text: "Ajuda remota" }],
          version: "0.1.4",
          revision: 5,
        },
      })
      .mockResolvedValueOnce({});
    render(suggestionDialogAt([fieldA], 1));

    // O form já vem semeado com a proposta; aprovar é salvar o que ela pede.
    expect(descriptionInput().value).toBe("Descrição sugerida");
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() =>
      expect(hoisted.approveSchemaSuggestionWithEdits).toHaveBeenCalledTimes(2),
    );
    const [suggestionId, projectId, fields, baseline] =
      hoisted.approveSchemaSuggestionWithEdits.mock.calls[1];
    expect([suggestionId, projectId, baseline]).toEqual([
      "suggestion-1",
      "project-1",
      { revision: 5 },
    ]);
    expect((fields as PydanticField[])[0]).toMatchObject({
      description: "Descrição sugerida",
      help_text: "Ajuda remota",
    });
    expect(hoisted.toast.success).toHaveBeenCalledWith(
      "Sugestão aprovada e campo atualizado",
    );
  });

  it("erro da action não é confundido com aprovação", async () => {
    hoisted.approveSchemaSuggestionWithEdits.mockResolvedValue({
      error: "Sugestão já resolvida por outro coordenador.",
    });
    render(suggestionDialogAt([fieldA], 1));
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() =>
      expect(hoisted.toast.error).toHaveBeenCalledWith(
        "Sugestão já resolvida por outro coordenador.",
      ),
    );
    expect(hoisted.toast.success).not.toHaveBeenCalled();
  });
});

// A mesma pergunta do SchemaEditor, pelo mesmo componente: instrução alterada
// sem outra mudança que troque o hash pede a escolha antes de gravar.
describe("EditFieldDialog: instrução alterada", () => {
  async function editHelpTextAndSave(choice: string) {
    hoisted.saveSchemaFromGUI.mockResolvedValue({
      status: "saved",
      snapshot: { fields: [], version: "0.1.2", revision: 2 },
    });
    render(dialogAt([fieldA], 1));
    const helpText = screen.getByPlaceholderText("Explicações adicionais");
    await userEvent.clear(helpText);
    await userEvent.paste("Ajuda nova");
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    const question = await screen.findByRole("alertdialog");
    expect(hoisted.saveSchemaFromGUI).not.toHaveBeenCalled();
    await userEvent.click(within(question).getByRole("button", { name: choice }));
    await userEvent.click(within(question).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(hoisted.saveSchemaFromGUI).toHaveBeenCalled());
  }

  it("\"Muda como responder\" sobe o contador do campo", async () => {
    await editHelpTextAndSave("Muda como responder");
    expect(savedFieldsArg()[0]).toMatchObject({ help_text: "Ajuda nova", question_revision: 1 });
  });

  // O contador sai do form por spread do campo base: perdê-lo no caminho
  // mandaria ao save um campo de volta ao hash anterior à revisão.
  it("campo já revisado leva o contador quando outra propriedade muda", async () => {
    hoisted.saveSchemaFromGUI.mockResolvedValue({
      status: "saved",
      snapshot: { fields: [], version: "0.1.2", revision: 2 },
    });
    render(dialogAt([{ ...fieldA, question_revision: 1 }], 1));
    await typeDescription("Descrição editada");
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(hoisted.saveSchemaFromGUI).toHaveBeenCalled());
    expect(savedFieldsArg()[0]).toMatchObject({
      description: "Descrição editada",
      question_revision: 1,
    });
  });
});

// Acrescentar uma opção escondeu 199 comparações sem que nada avisasse.
describe("EditFieldDialog: aviso do que a mudança alcança", () => {
  const impact = { llmResponses: 200, humanResponses: 1, verdicts: 14, comparisons: 199, reopenable: {}, leavingExport: 0 };

  async function saveEdited() {
    render(dialogAt([fieldA], 1));
    await typeDescription("Descrição editada");
    await userEvent.click(screen.getByRole("button", { name: "Salvar" }));
    return screen.findByRole("alertdialog");
  }

  it("mostra os números antes de gravar, e só grava depois da confirmação", async () => {
    hoisted.previewSchemaImpact.mockResolvedValue({ impact });
    hoisted.saveSchemaFromGUI.mockResolvedValue({ status: "saved", snapshot: { fields: [], version: "0.1.1", revision: 2 } });
    const dialog = await saveEdited();

    const items = within(dialog).getAllByRole("listitem").map((item) => item.textContent);
    expect(items[0]).toContain("200 respostas do LLM ficam");
    expect(items[1]).toContain("1 codificação foi feita antes da mudança");
    expect(items[2]).toContain("14 vereditos deixam de valer");
    expect(items[3]).toContain("199 comparações atribuídas usam");
    expect(hoisted.saveSchemaFromGUI).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole("button", { name: "Salvar mesmo assim" }));
    await waitFor(() => expect(hoisted.saveSchemaFromGUI).toHaveBeenCalledTimes(1));
  });

  // #1128: pedir de novo é o padrão; a coordenação pode desmarcar.
  it.each<[string, boolean, string[]]>([
    ["marcada por padrão, a pergunta é pedida de novo", false, []],
    ["desmarcada, as respostas ficam como estão", true, ["a"]],
  ])("%s", async (_label, uncheck, keepAnswers) => {
    hoisted.previewSchemaImpact.mockResolvedValue({ impact: { ...impact, reopenable: { [fieldA.name]: 3 } } });
    hoisted.saveSchemaFromGUI.mockResolvedValue({ status: "saved", snapshot: { fields: [], version: "0.1.1", revision: 2 } });
    const dialog = await saveEdited();
    const checkbox = within(dialog).getByRole("checkbox", { name: /3 codificações/ });
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    if (uncheck) await userEvent.click(checkbox);
    await userEvent.click(within(dialog).getByRole("button", { name: "Salvar mesmo assim" }));
    await waitFor(() => expect(hoisted.saveSchemaFromGUI).toHaveBeenCalledTimes(1));
    expect(hoisted.saveSchemaFromGUI.mock.calls[0][3]).toEqual(keepAnswers.map(() => fieldA.name));
  });

  it("cancelar não grava e mantém a digitação", async () => {
    hoisted.previewSchemaImpact.mockResolvedValue({ impact });
    const dialog = await saveEdited();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancelar" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(hoisted.saveSchemaFromGUI).not.toHaveBeenCalled();
    expect(descriptionInput().value).toBe("Descrição editada");
  });

  it("desistir durante a contagem não grava, nem quando ela termina sem nada a avisar", async () => {
    let finish = (_: unknown) => {};
    hoisted.previewSchemaImpact.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const dialog = await saveEdited();
    expect(within(dialog).getByRole("status").textContent).toContain("Contando");
    expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Salvar mesmo assim" }).disabled).toBe(true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancelar" }));

    await act(async () => finish({ impact: { llmResponses: 0, humanResponses: 0, verdicts: 0, comparisons: 0, reopenable: {}, leavingExport: 0 } }));
    expect(hoisted.saveSchemaFromGUI).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("contagem que falha avisa sem números, em vez de gravar calada", async () => {
    hoisted.previewSchemaImpact.mockRejectedValue(new Error("rede"));
    const dialog = await saveEdited();
    expect(within(dialog).getByText(/podem ficar desatualizados/)).toBeTruthy();
    expect(hoisted.saveSchemaFromGUI).not.toHaveBeenCalled();
  });
});
