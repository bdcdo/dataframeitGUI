// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import { saveResponse } from "@/actions/responses";
import { toast } from "sonner";
import { CODING_SAVE_TRANSPORT_ERROR } from "@/hooks/coding-save";
import { useAssignedCoding } from "../useAssignedCoding";
import type { Document, Assignment, PydanticField } from "@/lib/types";

vi.mock("@/actions/responses", () => ({ saveResponse: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
// sortByRecent é testado em outro lugar; aqui usamos a ordem como vem.
vi.mock("@/lib/coding-sort", () => ({
  sortByRecent: (docs: unknown[]) => docs,
}));

const mockSave = vi.mocked(saveResponse);

type AssignedDoc = Document & { assignment?: Pick<Assignment, "id" | "status"> };

function doc(id: string): AssignedDoc {
  return {
    id,
    external_id: `ext-${id}`,
    title: `Doc ${id}`,
    text: `texto ${id}`,
  } as AssignedDoc;
}

const DOCS = [doc("d1"), doc("d2"), doc("d3")];

function setup(overrides?: {
  existingAnswers?: Record<string, Record<string, unknown>>;
  existingJustifications?: Record<string, Record<string, unknown>>;
  existingVersions?: Record<string, string | null>;
  dirty?: Set<string>;
  fields?: PydanticField[];
  documents?: AssignedDoc[];
  pendingExclusionByDoc?: Record<string, string>;
}) {
  const dirty = overrides?.dirty ?? new Set<string>();
  const documents = overrides?.documents ?? DOCS;
  const params = {
    projectId: "p1",
    currentRoundId: "round-1",
    documents,
    fields: overrides?.fields ?? [],
    sortedDocuments: documents,
    codedAtByDoc: {},
    existingAnswers: overrides?.existingAnswers ?? {},
    existingJustifications: overrides?.existingJustifications ?? {},
    existingVersions: overrides?.existingVersions ?? {},
    pendingExclusionByDoc: overrides?.pendingExclusionByDoc ?? {},
    initialDocIndex: 0,
    setSubmitting: vi.fn(),
    markDirty: vi.fn((id: string) => dirty.add(id)),
    markClean: vi.fn((id: string) => dirty.delete(id)),
    isDirty: (id: string | null | undefined) => !!id && dirty.has(id),
    recordDraft: vi.fn(),
    restoreDraft: vi.fn(() => null),
    submitConfirmed: vi.fn(),
    openInBrowse: vi.fn(),
    updateDocParam: vi.fn(),
    setParams: vi.fn(),
  };
  const view = renderHook(() => useAssignedCoding(params));
  return { view, params, dirty };
}

async function submitAt(view: ReturnType<typeof setup>["view"], index: number) {
  act(() => view.result.current.handleDocNavigate(index));
  act(() => view.result.current.handleAnswer("q1", "sim"));
  await act(async () => {
    await view.result.current.handleSubmit();
  });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
beforeEach(() => {
  mockSave.mockResolvedValue({ success: true, missingRequiredFields: [], version: "v2" });
});

describe("useAssignedCoding", () => {
  it("lê respostas e notas das props", () => {
    const { view } = setup({
      existingAnswers: { d1: { q: "a" } },
      existingJustifications: { d1: { _notes: "nota d1" } },
    });
    expect(view.result.current.currentDoc?.id).toBe("d1");
    expect(view.result.current.docAnswers).toEqual({ q: "a" });
    expect(view.result.current.docNotes).toBe("nota d1");
  });

  it("handleAnswer atualiza a resposta e marca sujo", () => {
    const { view, params } = setup();
    act(() => view.result.current.handleAnswer("q1", "sim"));
    expect(view.result.current.docAnswers).toEqual({ q1: "sim" });
    expect(params.markDirty).toHaveBeenCalledWith("d1");
  });

  it("handleSubmit avança o índice ao salvar com sucesso", async () => {
    const { view, params } = setup();
    act(() => view.result.current.handleAnswer("q1", "sim"));
    await act(async () => {
      await view.result.current.handleSubmit();
    });
    expect(mockSave).toHaveBeenCalledWith("p1", "d1", { q1: "sim" }, {
      notes: "",
      openedVersion: null,
      expectedRoundId: "round-1",
      presentedHashes: {},
      confirmedFields: [],
    });
    expect(params.markClean).toHaveBeenCalledWith("d1");
    expect(view.result.current.currentDoc?.id).toBe("d2");
    expect(params.updateDocParam).toHaveBeenCalledWith("d2");
  });

  // #1128: a confirmação vale para a pergunta que a pessoa via.
  it("confirmar vai no envio, e cai se a pergunta mudar de novo", async () => {
    const question = (hash: string) => [{ name: "q1", type: "text", options: null, description: "", hash }] as never;
    const { view, params } = setup({ fields: question("h1"), existingAnswers: { d1: { q1: "a" } } });
    act(() => view.result.current.handleConfirm("q1", true));
    expect(view.result.current.confirmedFields).toEqual(["q1"]);
    expect(params.markDirty).toHaveBeenCalledWith("d1");
    await act(async () => {
      await view.result.current.handleSubmit();
    });
    expect(mockSave).toHaveBeenCalledWith("p1", "d1", { q1: "a" }, expect.objectContaining({
      presentedHashes: { q1: "h1" }, confirmedFields: ["q1"],
    }));
    act(() => view.result.current.handleDocNavigate(0));
    params.fields = question("h2");
    view.rerender();
    expect(view.result.current.confirmedFields).toEqual([]);
  });

  it("confirmar uma opcional em branco envia, mesmo sem nenhuma resposta", async () => {
    const { view } = setup({ fields: [{ name: "q1", type: "text", options: null, description: "", hash: "h1" }] as never });
    await act(async () => {
      await view.result.current.handleSubmit();
    });
    expect(mockSave).not.toHaveBeenCalled();
    act(() => view.result.current.handleConfirm("q1", true));
    await act(async () => {
      await view.result.current.handleSubmit();
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
  });

  it("save com obrigatórias em aberto NÃO avança de documento", async () => {
    // Avançar tiraria a tela de baixo do aviso que acabou de pedir para
    // completar o documento — e ele reapareceria na fila depois, o sintoma
    // relatado como "minha codificação não salvou" (#519). O save em si teve
    // sucesso: markClean roda, só a navegação é que fica retida.
    mockSave.mockResolvedValue({ success: true, missingRequiredFields: ["q1", "q2"], version: "v2" });
    const { view, params } = setup();
    act(() => view.result.current.handleAnswer("q1", "sim"));
    await act(async () => {
      await view.result.current.handleSubmit();
    });
    expect(params.markClean).toHaveBeenCalledWith("d1");
    expect(view.result.current.currentDoc?.id).toBe("d1");
    expect(params.updateDocParam).not.toHaveBeenCalled();
    expect(view.result.current.allDone).toBe(false);
  });

  it("save sem pendência (lista vazia) avança normalmente", async () => {
    // Boundary com o teste acima: é o TAMANHO da lista — não a presença da
    // chave — que libera a navegação. `[]` é truthy em JS, então testar a lista
    // crua prenderia no documento quem completou a codificação.
    mockSave.mockResolvedValue({ success: true, missingRequiredFields: [], version: "v2" });
    const { view, params } = setup();
    act(() => view.result.current.handleAnswer("q1", "sim"));
    await act(async () => {
      await view.result.current.handleSubmit();
    });
    expect(view.result.current.currentDoc?.id).toBe("d2");
    expect(params.updateDocParam).toHaveBeenCalledWith("d2");
  });

  it("pendência no último documento não marca allDone", async () => {
    mockSave.mockResolvedValue({ success: true, missingRequiredFields: ["q1"], version: "v2" });
    const { view } = setup();
    act(() => view.result.current.handleDocNavigate(2)); // vai para d3 (último)
    act(() => view.result.current.handleAnswer("q1", "sim"));
    await act(async () => {
      await view.result.current.handleSubmit();
    });
    expect(view.result.current.allDone).toBe(false);
    expect(view.result.current.currentDoc?.id).toBe("d3");
  });

  it("mantém respostas e documento atual, e permite retry após rejeição de transporte", async () => {
    mockSave.mockRejectedValue(new TypeError("Failed to fetch"));
    const { view, params } = setup();
    act(() => view.result.current.handleAnswer("q1", "sim"));

    await act(async () => {
      await view.result.current.handleSubmit();
    });

    expect(view.result.current.docAnswers).toEqual({ q1: "sim" });
    expect(view.result.current.currentDoc?.id).toBe("d1");
    expect(params.updateDocParam).not.toHaveBeenCalled();
    expect(params.setSubmitting).toHaveBeenLastCalledWith(false);
    expect(toast.error).toHaveBeenCalledWith(CODING_SAVE_TRANSPORT_ERROR);

    mockSave.mockResolvedValue({ success: true, missingRequiredFields: [], version: "v2" });
    await act(async () => {
      await view.result.current.handleSubmit();
    });
    expect(mockSave).toHaveBeenCalledTimes(2);
    expect(view.result.current.currentDoc?.id).toBe("d2");
  });

  it("handleSubmit marca allDone no último documento", async () => {
    const { view } = setup();
    await submitAt(view, 0);
    await submitAt(view, 1);
    await submitAt(view, 2);
    expect(view.result.current.allDone).toBe(true);
  });

  it("enviar o último com documento pulado abre o pulado, e só depois conclui", async () => {
    const { view, params } = setup();
    await submitAt(view, 0);
    await submitAt(view, 2); // d2 ficou para trás
    expect(view.result.current.allDone).toBe(false);
    expect(view.result.current.currentDoc?.id).toBe("d2");
    expect(params.updateDocParam).toHaveBeenLastCalledWith("d2");

    // d1 e d3 seguem na lista até o refresh, mas já foram enviados.
    await submitAt(view, 1);
    expect(view.result.current.allDone).toBe(true);
  });

  it("documento enviado com obrigatória em aberto conta como pulado", async () => {
    const { view } = setup({ documents: [doc("d1"), doc("d2")] });
    mockSave.mockResolvedValueOnce({ success: true, missingRequiredFields: ["q2"], version: "v2" });
    await submitAt(view, 0);
    await submitAt(view, 1);
    expect(view.result.current.allDone).toBe(false);
    expect(view.result.current.currentDoc?.id).toBe("d1");
  });

  // O formulário dele está bloqueado: abri-lo prenderia a pessoa num documento
  // que ela não tem como enviar.
  it("documento sinalizado como fora do escopo não impede a conclusão", async () => {
    const { view } = setup({ pendingExclusionByDoc: { d2: "não é decisão" } });
    await submitAt(view, 0);
    expect(view.result.current.currentDoc?.id).toBe("d3");
    await submitAt(view, 2);
    expect(view.result.current.allDone).toBe(true);
  });

  // Invertido no #608, não apagado: era "handleDocNavigate autosalva o doc sujo
  // antes de trocar (#28)". A asserção continua guardando o mesmo ponto do
  // código — só que agora provando a ausência da escrita. Apagá-la deixaria o
  // critério "nenhuma gravação automática" sem guarda, e reintroduzir o autosave
  // não deixaria nada vermelho.
  it("navegar com o doc sujo NÃO grava no servidor; o conteúdo fica no rascunho", async () => {
    const { view, params } = setup();
    act(() => view.result.current.handleAnswer("q1", "sim")); // d1 fica sujo
    await act(async () => {
      view.result.current.handleDocNavigate(1);
    });
    expect(mockSave).not.toHaveBeenCalled();
    // O doc deixado segue marcado como não enviado: é o que mantém o indicador
    // aceso e o aviso de saída armado. Limpar aqui afirmaria "enviado" sobre
    // trabalho que ninguém enviou.
    expect(params.markClean).not.toHaveBeenCalled();
    // O registro no rascunho local é o que substitui a gravação: o conteúdo de
    // d1 continua recuperável depois da troca.
    expect(params.recordDraft).toHaveBeenCalledWith("d1", {
      answers: { q1: "sim" },
      notes: "",
    });
    expect(view.result.current.currentDoc?.id).toBe("d2");
    expect(params.updateDocParam).toHaveBeenCalledWith("d2");
  });

  it("navegar com o doc limpo também não grava", () => {
    const { view } = setup();
    act(() => view.result.current.handleDocNavigate(1));
    expect(mockSave).not.toHaveBeenCalled();
    expect(view.result.current.currentDoc?.id).toBe("d2");
  });

  it("trocar a ordenação com o doc sujo NÃO grava no servidor", () => {
    const { view, params } = setup();
    act(() => view.result.current.handleAnswer("q1", "sim"));
    act(() => view.result.current.handleSortChange("default"));
    expect(mockSave).not.toHaveBeenCalled();
    expect(params.markClean).not.toHaveBeenCalled();
  });

  // Regressão da mudança de comportamento intencional: sair da tela "Parabéns!"
  // ao navegar ou trocar a ordenação (o `case "open"` do reducer zera allDone).
  it("handleDocNavigate zera allDone (sai da tela Parabéns ao navegar)", async () => {
    const { view } = setup();
    await submitAt(view, 0);
    await submitAt(view, 1);
    await submitAt(view, 2);
    expect(view.result.current.allDone).toBe(true);

    act(() => view.result.current.handleDocNavigate(0)); // ◀ reabre o doc
    expect(view.result.current.allDone).toBe(false);
    expect(view.result.current.currentDoc?.id).toBe("d1");
  });

  it("handleSortChange zera allDone (sai da tela Parabéns ao reordenar)", async () => {
    const { view } = setup();
    await submitAt(view, 0);
    await submitAt(view, 1);
    await submitAt(view, 2);
    expect(view.result.current.allDone).toBe(true);

    act(() => view.result.current.handleSortChange("recent"));
    expect(view.result.current.allDone).toBe(false);
  });

  // Reconciliação com #252/#288: a limpeza de condicionais órfãs (antes no
  // CodingPage.handleAnswer) é reaplicada no reducer do modo Atribuídos.
  it("handleAnswer limpa a resposta de condicional órfã ao ocultar o pai (#252)", () => {
    const fields: PydanticField[] = [
      {
        id: "00000000-0000-4000-8000-000000000001",
        name: "q1",
        type: "single",
        options: ["sim", "não"],
        description: "",
      },
      {
        id: "00000000-0000-4000-8000-000000000002",
        name: "q2",
        type: "text",
        options: null,
        description: "",
        condition: { field: "q1", equals: "sim" },
      },
    ];
    const { view } = setup({ fields });
    // q1 = "sim" torna q2 visível; responde q2.
    act(() => view.result.current.handleAnswer("q1", "sim"));
    act(() => view.result.current.handleAnswer("q2", "detalhe"));
    expect(view.result.current.docAnswers).toEqual({ q1: "sim", q2: "detalhe" });
    // q1 = "não" oculta q2 → a resposta órfã de q2 é zerada para null.
    act(() => view.result.current.handleAnswer("q1", "não"));
    expect(view.result.current.docAnswers).toEqual({ q1: "não", q2: null });
    // Voltar a opção traz o texto: ele só se perde no envio.
    act(() => view.result.current.handleAnswer("q1", "sim"));
    expect(view.result.current.docAnswers).toEqual({ q1: "sim", q2: "detalhe" });
  });

  it("duplo-clique em Enviar não duplica saveResponse (guarda de reentrância)", async () => {
    let resolveSave: (v: { success: true, missingRequiredFields: [], version: "v2" }) => void = () => {};
    mockSave.mockReturnValue(
      new Promise<{ success: true, missingRequiredFields: [], version: "v2" }>((r) => {
        resolveSave = r;
      }),
    );
    const { view } = setup({ existingAnswers: { d1: { q1: "sim" } } });

    // Dois envios antes do primeiro save em voo resolver: o segundo é barrado
    // pela guarda de reentrância, então saveResponse roda só uma vez.
    const p1 = view.result.current.handleSubmit();
    const p2 = view.result.current.handleSubmit();
    expect(mockSave).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSave({ success: true, missingRequiredFields: [], version: "v2" });
      await Promise.all([p1, p2]);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
  });

  it("congela a edição enquanto submitting (não perde teclas no save em voo)", async () => {
    let resolveSave: (v: { success: true, missingRequiredFields: [], version: "v2" }) => void = () => {};
    mockSave.mockReturnValue(
      new Promise<{ success: true, missingRequiredFields: [], version: "v2" }>((r) => {
        resolveSave = r;
      }),
    );
    const { view, params } = setup({ existingAnswers: { d1: { q1: "sim" } } });

    // Save em voo → savingRef.current === true.
    const p = view.result.current.handleSubmit();
    expect(mockSave).toHaveBeenCalledTimes(1);

    // Edições durante o save são ignoradas: nada muda e markDirty não é chamado.
    act(() => view.result.current.handleAnswer("q2", "tarde demais"));
    act(() => view.result.current.handleNotesChange("nota tardia"));
    expect(view.result.current.docAnswers).toEqual({ q1: "sim" });
    expect(view.result.current.docNotes).toBe("");
    expect(params.markDirty).not.toHaveBeenCalled();

    await act(async () => {
      resolveSave({ success: true, missingRequiredFields: [], version: "v2" });
      await p;
    });
  });
});

describe("useAssignedCoding — a resposta mudou em outra aba", () => {
  const CURRENT = { answers: { q1: "outra aba" }, notes: "nota de lá", version: "v2" };
  const refuse = () =>
    mockSave.mockResolvedValueOnce({ success: false, error: "mudou", current: CURRENT });
  const sentVersions = () => mockSave.mock.calls.map(([, , , opts]) => opts.openedVersion);
  const open = () =>
    setup({ existingAnswers: { d1: { q1: "a" } }, existingVersions: { d1: "v1" } });
  const submit = (view: ReturnType<typeof setup>["view"]) =>
    act(async () => {
      await view.result.current.handleSubmit();
    });

  it("a recusa mostra as duas respostas e não perde o que foi digitado", async () => {
    const { view, params } = open();
    refuse();
    act(() => view.result.current.handleAnswer("q1", "minha"));
    await submit(view);
    expect(view.result.current.conflict).toEqual({ sent: { answers: { q1: "minha" }, notes: "" }, current: CURRENT });
    expect(view.result.current.docAnswers).toEqual({ q1: "minha" });
    expect(view.result.current.currentDoc?.id).toBe("d1");
    expect(params.markClean).not.toHaveBeenCalled();
    expect(params.submitConfirmed).not.toHaveBeenCalled();
  });

  it("sem decidir, enviar de novo parte da mesma versão e é recusado de novo", async () => {
    const { view } = open();
    refuse();
    refuse();
    await submit(view);
    await submit(view);
    expect(sentVersions()).toEqual(["v1", "v1"]);
    expect(view.result.current.conflict).not.toBeNull();
  });

  it("manter as minhas: o próximo envio parte da versão que a pessoa viu", async () => {
    const { view, dirty, params } = open();
    refuse();
    act(() => view.result.current.handleAnswer("q1", "minha"));
    await submit(view);
    act(() => view.result.current.handleKeepMine());
    expect(view.result.current.conflict).toBeNull();
    expect(view.result.current.docAnswers).toEqual({ q1: "minha" });
    expect(dirty.has("d1")).toBe(true);
    expect(mockSave).toHaveBeenCalledTimes(1);
    // A cópia local passa a partir da gravada, com o que está na tela.
    expect(params.submitConfirmed).toHaveBeenCalledWith("d1", { answers: { q1: "outra aba" }, notes: "nota de lá" });
    expect(params.recordDraft).toHaveBeenLastCalledWith("d1", { answers: { q1: "minha" }, notes: "" });
    mockSave.mockResolvedValueOnce({ success: true, missingRequiredFields: ["q2"], version: "v3" });
    await submit(view);
    expect(sentVersions()).toEqual(["v1", "v2"]);
    // Gravou: o aviso da recusa não volta.
    expect(view.result.current.conflict).toBeNull();
  });

  it("usar as gravadas: o formulário mostra a outra e o rascunho local sai", async () => {
    const { view, params, dirty } = open();
    refuse();
    act(() => view.result.current.handleAnswer("q1", "minha"));
    await submit(view);
    act(() => view.result.current.handleUseSaved());
    expect(view.result.current.conflict).toBeNull();
    expect(view.result.current.docAnswers).toEqual({ q1: "outra aba" });
    expect(view.result.current.docNotes).toBe("nota de lá");
    expect(dirty.has("d1")).toBe(false);
    expect(params.submitConfirmed).toHaveBeenCalledWith("d1", { answers: { q1: "outra aba" }, notes: "nota de lá" });
  });

  it("confirmar uma pergunta prende a resposta mostrada, e o refresh não a troca", async () => {
    const { view, params } = open();
    act(() => view.result.current.handleConfirm("q1", true));
    params.existingAnswers = { d1: { q1: "outra aba" } };
    params.existingVersions = { d1: "v2" };
    view.rerender();
    expect(view.result.current.docAnswers).toEqual({ q1: "a" });
    await submit(view);
    expect(sentVersions()).toEqual(["v1"]);
  });

  it("reenviar na mesma aba parte da versão que ela acabou de gravar", async () => {
    const { view } = open();
    mockSave.mockResolvedValueOnce({ success: true, missingRequiredFields: ["q2"], version: "v5" });
    act(() => view.result.current.handleAnswer("q1", "b"));
    await submit(view);
    act(() => view.result.current.handleAnswer("q1", "c"));
    await submit(view);
    expect(sentVersions()).toEqual(["v1", "v5"]);
  });

  it("rascunho antigo retomado parte da versão que está na tela, e a recusa vale para ele", async () => {
    const { view, params } = open();
    params.restoreDraft.mockReturnValueOnce({ answers: { q1: "do rascunho" }, notes: "" } as never);
    act(() => view.result.current.handleRestoreDraft());
    refuse();
    await submit(view);
    expect(sentVersions()).toEqual(["v1"]);
    expect(view.result.current.docAnswers).toEqual({ q1: "do rascunho" });
    expect(view.result.current.conflict?.sent.answers).toEqual({ q1: "do rascunho" });
  });
});
