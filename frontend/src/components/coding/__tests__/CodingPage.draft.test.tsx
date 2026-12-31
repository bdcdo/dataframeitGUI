// @vitest-environment jsdom
//
// Os critérios de aceitação do #608 no nível da TELA — os que nenhum teste de
// unidade cobre porque dependem da composição container + hooks + storage:
//
//   (2) fechar a aba com alterações pendentes não perde trabalho;
//   (4) a tela diz, a qualquer momento, se há alterações não enviadas;
//       e o rascunho é OFERECIDO, nunca aplicado em silêncio.
//
// Diferente das outras suítes de `CodingPage`, o `QuestionsPanel` NÃO é
// mockado por um stub mínimo: o indicador de "não enviado" mora nele, e um stub
// tornaria vácua justamente a asserção do critério 4.
import { describe, it, expect, vi, afterEach, beforeEach, beforeAll } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { pasteInto } from "@/test-utils/paste-into";
import { render, screen, waitFor, cleanup, act, within, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps, ReactNode } from "react";
import type { PydanticField, AssignedDoc } from "@/lib/types";

const { saveResponse, getDocumentsForBrowse, getDocumentForCoding, urlParams } = vi.hoisted(() => ({
  saveResponse: vi.fn(),
  getDocumentsForBrowse: vi.fn(),
  getDocumentForCoding: vi.fn(),
  urlParams: { current: {} as Record<string, string | null> },
}));

vi.mock("@/actions/responses", () => ({ saveResponse }));
vi.mock("@/actions/documents", () => ({
  getDocumentsForBrowse,
  getDocumentForCoding,
  // O texto do doc aberto vem por aqui, não mais na fila de assignments.
  // Devolve o mesmo `texto-${id}` que os fixtures traziam, para as asserções
  // continuarem valendo — agora sobre o caminho de fetch sob demanda.
  getDocumentText: vi.fn((_projectId: string, id: string) =>
    Promise.resolve({ text: `texto-${id}`, title: `Doc ${id}` }),
  ),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/hooks/useUrlState", async () => {
  const React = await import("react");
  return {
    useUrlState: () => {
      const [, force] = React.useState(0);
      return {
        get: (k: string) => urlParams.current[k] ?? null,
        set: (updates: Record<string, string | null>) => {
          urlParams.current = { ...urlParams.current, ...updates };
          force((n) => n + 1);
        },
      };
    },
  };
});
vi.mock("@/hooks/useFieldOrder", () => ({
  useFieldOrder: () => ({ fieldOrder: [], handleReorder: vi.fn() }),
}));
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => <div />,
}));
vi.mock("@/components/shared/DocumentReader", () => ({
  DocumentReader: () => <div data-testid="doc-reader" />,
}));
vi.mock("@/components/coding/DocumentPicker", () => ({
  DocumentPicker: () => <div data-testid="picker" />,
}));
// O header é stub, mas expõe a navegação entre documentos atribuídos: é ela que
// dispara o autosave de navegação, e o efeito desse autosave sobre o rascunho
// local é o que a suíte "autosave de navegação" abaixo verifica.
vi.mock("@/components/coding/CodingHeader", () => ({
  CodingHeader: ({
    mode,
    doc,
  }: {
    mode: string;
    doc?: { index: number; onNavigate: (index: number) => void };
  }) => (
    <div>
      <div data-testid="hdr-mode">{mode}</div>
      {doc && (
        <>
          <button onClick={() => doc.onNavigate(doc.index + 1)}>ir-proximo</button>
          <button onClick={() => doc.onNavigate(doc.index - 1)}>ir-anterior</button>
        </>
      )}
    </div>
  ),
}));
vi.mock("@/components/shared/FullscreenNav", () => ({
  FullscreenNav: () => <div data-testid="fsnav" />,
}));

import { toast } from "sonner";
import { CodingPage } from "@/components/coding/CodingPage";
import { codingDraftStorageKey, parseCodingDraft } from "@/lib/coding-draft";
import { requestNavigation } from "@/lib/unsaved-work-guard";

const ROUND_FILTER = {
  currentRoundKey: "round-1",
  currentRoundLabel: "Rodada inicial",
  rounds: [],
  selected: "round-1",
};

const USER = "user-teste";
const PROJECT = "p1";
const DOC = "d1";
const KEY = codingDraftStorageKey({
  userId: USER,
  projectId: PROJECT,
  documentId: DOC,
});

const FIELDS: PydanticField[] = [
  { id: "00000000-0000-4000-8000-000000000001", name: "q1", type: "text", options: null, description: "Qual o medicamento?" },
];

function assignedDoc(id: string): AssignedDoc {
  return {
    id,
    project_id: PROJECT,
    external_id: `ext-${id}`,
    title: `Assigned ${id}`,
    metadata: null,
    created_at: "2026-01-01",
    excluded_at: null,
    excluded_reason: null,
    excluded_by: null,
    exclusion_pending_at: null,
  };
}

function renderPage(
  existingAnswers: Record<string, Record<string, unknown>> = {},
  documents: AssignedDoc[] = [assignedDoc(DOC)],
) {
  const page = (over: Partial<ComponentProps<typeof CodingPage>> = {}) => (
    <CodingPage
      roundFilter={ROUND_FILTER}
      userId={USER}
      projectId={PROJECT}
      documents={documents}
      fields={FIELDS}
      existingAnswers={existingAnswers}
      hasAssignments
      {...over}
    />
  );
  const view = render(page());
  // Só as props mudam, como num refresh do RSC: a tela continua montada.
  return {
    ...view,
    refresh: (over: Partial<ComponentProps<typeof CodingPage>>) => view.rerender(page(over)),
  };
}

function plantDraft(draftAnswers: Record<string, unknown>, base = {}) {
  window.localStorage.setItem(
    KEY,
    JSON.stringify({
      formatVersion: 1,
      writeToken: "tok-plantado",
      userId: USER,
      projectId: PROJECT,
      documentId: DOC,
      updatedAt: Date.now() - 5 * 60_000,
      base: { answers: base, notes: "" },
      draft: { answers: draftAnswers, notes: "" },
    }),
  );
}

const storedDraft = () => parseCodingDraft(window.localStorage.getItem(KEY));

// A região live da oferta (#635): a cópia da faixa que o leitor de tela lê. A
// visível é `aria-hidden`, e há outras regiões `status` na tela (o indicador
// de não enviado), daí o filtro.
const offerRegion = () =>
  screen.getAllByRole("status").find((el) => el.classList.contains("sr-only"));

// O campo de resposta não tem `label` associado no `FieldRenderer`; é o
// primeiro textbox do painel (o segundo é a caixa de notas).
const answerInput = () => screen.getAllByRole("textbox")[0];

const typeAnswer = async (user: ReturnType<typeof userEvent.setup>, text: string) => {
  await pasteInto(answerInput(), text, user);
};

// `typeAnswer` cola no fim do que já está no campo; aqui o valor é trocado.
const replaceAnswer = (value: string) =>
  fireEvent.change(answerInput(), { target: { value } });

// O primeiro teste deste arquivo pagava o carregamento a frio de React DOM,
// Testing Library, user-event e Radix e estourava os 5 s com a suíte
// disputando a CPU (src/test-utils/jsdom-warm-up.tsx).
beforeAll(() => warmUpJsdom(), 30_000);

beforeEach(() => {
  urlParams.current = {};
  window.localStorage.clear();
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom não implementa matchMedia; getScrollBehavior() depende dele. No
  // caminho do veredito do servidor a chamada acontece dentro de um `.then`, e
  // sem o stub o erro vira rejeição não tratada em vez de falha localizada.
  window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as never;
  getDocumentsForBrowse.mockResolvedValue([]);
  saveResponse.mockResolvedValue({ success: true, missingRequiredFields: [], version: "v2" });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  // `restoreAllMocks`, e não só `clearAllMocks`: o teste de quota substitui a
  // IMPLEMENTAÇÃO de `Storage.prototype.setItem` por um spy que lança, e
  // `clearAllMocks` zera as chamadas sem desfazer a substituição. Sem isto, um
  // único teste derrubava os sete seguintes com `QuotaExceededError`.
  vi.restoreAllMocks();
});

describe("critério 4 — a tela diz se há alterações não enviadas", () => {
  it("o indicador não aparece antes de editar", () => {
    renderPage();
    expect(screen.queryByText(/alterações não enviadas/i)).toBeNull();
  });

  // Mutação vermelha: derivar o indicador de qualquer coisa que não seja a
  // sujeira em memória (por exemplo, do que foi persistido no localStorage).
  it("aparece ao editar e some quando o envio é confirmado", async () => {
    const user = userEvent.setup();
    renderPage();

    await typeAnswer(user, "Zolgensma");
    expect(await screen.findByText(/alterações não enviadas/i)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /enviar/i }));
    await waitFor(() =>
      expect(screen.queryByText(/alterações não enviadas/i)).toBeNull(),
    );
  });

  it("mantém o indicador ao entrar em fullscreen", async () => {
    const user = userEvent.setup();
    renderPage();
    await typeAnswer(user, "Zolgensma");
    await user.keyboard("{Control>}{Shift>}F{/Shift}{/Control}");
    expect(screen.getByText(/alterações não enviadas/i)).toBeTruthy();
  });

  // A razão de o indicador NÃO sair do storage: aqui o localStorage está
  // quebrado e a tela ainda precisa dizer a verdade sobre o trabalho pendente.
  // Mutação vermelha: derivar `unsent` de `drafts`/`storageAvailable`.
  it("com o localStorage indisponível, ainda avisa que há trabalho pendente", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("cheio", "QuotaExceededError");
    });
    const user = userEvent.setup();
    renderPage();

    await typeAnswer(user, "Zolgensma");
    expect(await screen.findByText(/alterações não enviadas/i)).toBeTruthy();
    // E avisa, além disso, que a cópia local não pôde ser guardada.
    expect(
      await screen.findByText(/não foi possível guardar uma cópia local/i),
    ).toBeTruthy();
  });
});

describe("critério 2 — o que foi digitado sobrevive fora do servidor", () => {
  // Esta suíte roda com timers REAIS (userEvent precisa deles), então o debounce
  // de 300ms já disparou quando as asserções rodam. Consequência medida: este
  // teste continua passando mesmo sem o `pagehide` — ele prova a existência da
  // rede local, NÃO o flush de saída.
  //
  // Os três gatilhos de flush (`pagehide`, `visibilitychange:hidden`, unmount)
  // são provados em `useCodingDrafts.test.ts`, com fake timers, cada um com a
  // mutação que o derruba. Aqui, alegar o contrário seria uma asserção vácua.
  it("o que foi digitado é persistido localmente, sem ir ao servidor", async () => {
    const user = userEvent.setup();
    renderPage();

    await typeAnswer(user, "Zolgensma");

    await waitFor(() => expect(storedDraft()?.draft.answers).toEqual({ q1: "Zolgensma" }));
    // Nenhuma escrita implícita: a gravação no servidor segue sendo ação
    // explícita da pesquisadora (critério 1).
    expect(saveResponse).not.toHaveBeenCalled();
  });
});

describe("recuperação — oferecer, nunca aplicar em silêncio", () => {
  // O teste que fixa a decisão de desenho mais importante da issue. Mutação
  // vermelha: semear o reducer com o rascunho no `useState`/`useReducer` inicial
  // — o formulário abriria já preenchido, que é exatamente o comportamento
  // "grava sem pedir e sem avisar" que esta issue remove.
  it("com rascunho no slot, o formulário monta com os valores DO SERVIDOR", async () => {
    plantDraft({ q1: "do rascunho" });
    renderPage({ [DOC]: { q1: "do servidor" } });

    await waitFor(() => expect(answerInput()).toBeTruthy());
    expect(answerInput()).toHaveProperty("value", "do servidor");
    // Mas a existência do rascunho é anunciada, na região live (#635).
    await waitFor(() =>
      expect(offerRegion()?.textContent).toMatch(/alterações não enviadas neste documento/i),
    );
  });

  it("`Retomar` aplica o rascunho e acende o indicador de não enviado", async () => {
    const user = userEvent.setup();
    plantDraft({ q1: "do rascunho" });
    renderPage({ [DOC]: { q1: "do servidor" } });

    await user.click(await screen.findByRole("button", { name: /retomar rascunho/i }));

    expect(answerInput()).toHaveProperty("value", "do rascunho");
    expect(screen.getByText(/alterações não enviadas/i)).toBeTruthy();
  });

  // Mutação vermelha: `discardDraft` que só esconde a faixa sem apagar o slot —
  // a oferta voltaria na próxima abertura e a decisão da pesquisadora seria
  // silenciosamente ignorada.
  it("`Descartar` apaga o slot", async () => {
    const user = userEvent.setup();
    plantDraft({ q1: "do rascunho" });
    renderPage({ [DOC]: { q1: "do servidor" } });

    await user.click(await screen.findByRole("button", { name: /descartar/i }));

    expect(storedDraft()).toBeNull();
    expect(
      screen.queryByText(/alterações não enviadas neste documento/i),
    ).toBeNull();
  });

  it("rascunho que apenas repete o servidor não é oferecido", async () => {
    plantDraft({ q1: "igual" });
    renderPage({ [DOC]: { q1: "igual" } });

    await waitFor(() => expect(storedDraft()).toBeNull());
    expect(
      screen.queryByText(/alterações não enviadas neste documento/i),
    ).toBeNull();
  });

  it("mostra e preserva a resposta de uma pergunta removida, até descartar", async () => {
    plantDraft({ q1: "igual", removida: "trabalho" }, { q1: "igual" });
    renderPage({ [DOC]: { q1: "igual" } });
    expect((await screen.findByRole("listitem")).textContent).toBe("removida: trabalho");
    expect(storedDraft()?.draft.answers.removida).toBe("trabalho");

    fireEvent.click(screen.getByRole("button", { name: "Descartar" }));
    expect(storedDraft()).toBeNull();
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it("avisa na tela quando remove um rascunho expirado", async () => {
    const oldKey = codingDraftStorageKey({ userId: USER, projectId: PROJECT, documentId: "d-antigo" });
    window.localStorage.setItem(oldKey, JSON.stringify({
      formatVersion: 1,
      writeToken: "tok-antigo",
      userId: USER,
      projectId: PROJECT,
      documentId: "d-antigo",
      updatedAt: Date.now() - 31 * 24 * 60 * 60_000,
      base: { answers: {}, notes: "" },
      draft: { answers: { q1: "trabalho" }, notes: "" },
    }));
    renderPage();
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringContaining("1 rascunho de codificação foi apagado"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Entendi" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("avisa na tela sobre um envelope ilegível no documento aberto", async () => {
    window.localStorage.setItem(KEY, "{json inválido");
    renderPage();
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringContaining("formato que esta versão não lê"),
    );
  });

  it("anuncia o que seria sobrescrito quando o servidor andou depois do rascunho", async () => {
    plantDraft({ q1: "do rascunho" }, { q1: "antigo" });
    renderPage({ [DOC]: { q1: "servidor-novo" } });

    await waitFor(() => expect(offerRegion()?.textContent).toMatch(/foi salvo depois/i));
    // Nomeia a pergunta pelo RÓTULO, não pelo nome interno do campo (`q1`). A
    // busca é escopada ao `<strong>` da região porque o mesmo texto também é o
    // enunciado da pergunta no formulário.
    const emphasized = within(offerRegion()!).getByText(
      (_, el) => el?.tagName === "STRONG" && el.textContent === "Qual o medicamento?",
    );
    expect(emphasized).toBeTruthy();
  });
});

// A região live e a oferta permanecem disponíveis em fullscreen.
describe("região live da oferta atravessa o fullscreen", () => {
  it("entrar e sair do fullscreen não remonta a região", async () => {
    const user = userEvent.setup();
    plantDraft({ q1: "do rascunho" });
    renderPage({ [DOC]: { q1: "do servidor" } });

    await waitFor(() =>
      expect(offerRegion()?.textContent).toMatch(/alterações não enviadas/i),
    );
    const live = offerRegion();

    const announced = live?.firstElementChild;

    await user.keyboard("{Control>}{Shift>}F{/Shift}{/Control}");
    expect(screen.getByRole("button", { name: /retomar rascunho/i })).toBeTruthy();
    expect(offerRegion()).toBe(live);
    expect(live?.textContent).toMatch(/alterações não enviadas/i);

    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: /retomar rascunho/i })).toBeTruthy();
    expect(offerRegion()).toBe(live);
    // A oferta não saiu da tela: alternar não a anuncia de novo.
    expect(live?.firstElementChild).toBe(announced);
  });
});

// O refresh troca as props com a tela montada. Mutação vermelha: tirar a `key` de
// `CodingPageInner`, ou deixar de fora dela um dos donos do formulário.
describe("troca do dono do formulário com a tela aberta", () => {
  it("conta trocada em outra aba: quem entra não vê nem herda o que o outro digitou", async () => {
    const user = userEvent.setup();
    const { refresh } = renderPage();
    await typeAnswer(user, "resposta de A");

    refresh({ userId: "outro-usuario" });

    expect(answerInput()).toHaveProperty("value", "");
    expect(screen.queryByText(/alterações não enviadas/i)).toBeNull();
    // O pendente foi gravado no slot de A na desmontagem, e em nenhum outro.
    expect(Object.keys(window.localStorage)).toEqual([KEY]);
    expect(storedDraft()?.draft.answers).toEqual({ q1: "resposta de A" });
  });

  it("rodada atual trocada pelo coordenador não herda as respostas da anterior", async () => {
    const user = userEvent.setup();
    const { refresh } = renderPage();
    await typeAnswer(user, "da rodada 1");
    refresh({ roundFilter: { ...ROUND_FILTER, currentRoundKey: "round-2" } });
    expect(answerInput()).toHaveProperty("value", "");
    expect(await screen.findByRole("button", { name: /retomar rascunho/i })).toBeTruthy();
  });

  it("sair de `visualizar como` não deixa as respostas do outro no próprio formulário", () => {
    const { refresh } = renderPage();
    refresh({
      viewedUserId: "observado",
      readOnly: true,
      existingAnswers: { [DOC]: { q1: "do observado" } },
    });
    expect(answerInput()).toHaveProperty("value", "do observado");
    refresh({ existingAnswers: { [DOC]: { q1: "minha" } } });
    expect(answerInput()).toHaveProperty("value", "minha");
  });
});

// O mesmo documento salvo em outro aparelho chega pelas props do próximo refresh.
// Mutação vermelha: voltar a semear as respostas do servidor no reducer.
describe("o servidor mudou com a tela aberta", () => {
  it("documento sem edição mostra, e envia, o que o servidor tem agora", async () => {
    const user = userEvent.setup();
    const { refresh } = renderPage({ [DOC]: { q1: "antiga" } });

    refresh({
      existingAnswers: { [DOC]: { q1: "nova" } },
      existingJustifications: { [DOC]: { _notes: "nota nova" } },
    });

    expect(answerInput()).toHaveProperty("value", "nova");
    await user.click(screen.getByRole("button", { name: /enviar/i }));
    expect(saveResponse).toHaveBeenCalledWith(
      PROJECT,
      DOC,
      { q1: "nova" },
      expect.objectContaining({ notes: "nota nova" }),
    );
  });

  it("documento com edição não enviada mantém o que a pessoa digitou", async () => {
    const { refresh } = renderPage({ [DOC]: { q1: "antiga" } });
    replaceAnswer("digitada");

    refresh({ existingAnswers: { [DOC]: { q1: "nova" } } });

    expect(answerInput()).toHaveProperty("value", "digitada");
    expect(screen.getByText(/alterações não enviadas/i)).toBeTruthy();
  });

  it("depois do envio, a tela mantém o enviado até o refresh e então segue o servidor", async () => {
    // Obrigatória em aberto: é o envio que deixa o documento na tela.
    saveResponse.mockResolvedValue({ success: true, missingRequiredFields: ["outra"], version: "v2" });
    const user = userEvent.setup();
    const { refresh } = renderPage({ [DOC]: { q1: "antiga" } });
    replaceAnswer("enviada");
    await user.click(screen.getByRole("button", { name: /enviar/i }));
    await waitFor(() => expect(screen.queryByText(/alterações não enviadas/i)).toBeNull());
    expect(answerInput()).toHaveProperty("value", "enviada");

    refresh({ existingAnswers: { [DOC]: { q1: "enviada" } } });
    expect(answerInput()).toHaveProperty("value", "enviada");
    refresh({ existingAnswers: { [DOC]: { q1: "de outro aparelho" } } });
    expect(answerInput()).toHaveProperty("value", "de outro aparelho");
  });

  it("refresh anterior ao envio, que chega com ele em voo, não traz de volta a resposta antiga", async () => {
    let finish: (value: unknown) => void = () => {};
    saveResponse.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const { refresh } = renderPage({ [DOC]: { q1: "antiga" } });
    replaceAnswer("enviada");
    fireEvent.click(screen.getByRole("button", { name: /enviar/i }));
    refresh({ existingAnswers: { [DOC]: { q1: "antiga" } } });
    await act(async () => finish({ success: true, missingRequiredFields: ["outra"], version: "v2" }));
    expect(answerInput()).toHaveProperty("value", "enviada");
  });

  it("rascunho que o servidor alcançou sai do slot, e não volta a ser oferecido", async () => {
    plantDraft({ q1: "nova" }, { q1: "antiga" });
    const { refresh } = renderPage({ [DOC]: { q1: "antiga" } });
    expect(await screen.findByRole("button", { name: /retomar rascunho/i })).toBeTruthy();
    refresh({ existingAnswers: { [DOC]: { q1: "nova" } } });
    expect(storedDraft()).toBeNull();
    expect(screen.queryByRole("button", { name: /retomar rascunho/i })).toBeNull();
  });

  // O baseline do rascunho acompanha a tela. Mutação vermelha: manter o da
  // abertura — a edição que repete o valor antigo passaria por "nada a enviar".
  it("voltar ao valor antigo depois do refresh é edição, com cópia local", async () => {
    const { refresh } = renderPage({ [DOC]: { q1: "antiga" } });
    refresh({ existingAnswers: { [DOC]: { q1: "nova" } } });
    replaceAnswer("antiga");

    await waitFor(() => expect(storedDraft()?.draft.answers).toEqual({ q1: "antiga" }));
    expect(storedDraft()?.base.answers).toEqual({ q1: "nova" });
  });

  it("a oferta pendente sobrevive ao refresh e à edição de outra parte do formulário", async () => {
    const user = userEvent.setup();
    plantDraft({ q1: "do rascunho" }, { q1: "antiga" });
    const { refresh } = renderPage({ [DOC]: { q1: "antiga" } });
    refresh({ existingAnswers: { [DOC]: { q1: "nova" } } });
    await user.click(screen.getByRole("button", { name: /notas e sugestões/i }));
    await pasteInto(screen.getByPlaceholderText(/anotações, dúvidas/i), "uma nota", user);

    await waitFor(() => expect(storedDraft()?.draft.notes).toBe("uma nota"));
    expect(storedDraft()?.draft.answers).toEqual({ q1: "do rascunho" });
  });
});

// O refresh que todo envio dispara tira o documento concluído da fila, ou o reordena.
// Mutação vermelha: voltar a guardar o documento aberto pela posição na lista.
describe("a fila muda de tamanho ou de ordem depois do envio", () => {
  const A = assignedDoc(DOC);
  const B = assignedDoc("d2");
  const C = assignedDoc("d3");
  const answersByDoc = { d1: { q1: "de A" }, d2: { q1: "de B" }, d3: { q1: "de C" } };
  const submit = async () => {
    await userEvent.setup().click(screen.getByRole("button", { name: /enviar respostas/i }));
    await waitFor(() => expect(saveResponse).toHaveBeenCalled());
  };

  it("enviar A abre B, e o refresh sem A não pula para C", async () => {
    const { refresh } = renderPage(answersByDoc, [A, B, C]);
    await submit();
    await waitFor(() => expect(answerInput()).toHaveProperty("value", "de B"));
    refresh({ documents: [B, C] });
    expect(answerInput()).toHaveProperty("value", "de B");
    expect(urlParams.current.doc).toBe("d2");
  });

  it("restando só B, o refresh sem A mostra B, e não a tela vazia", async () => {
    const { refresh } = renderPage(answersByDoc, [A, B]);
    await submit();
    await waitFor(() => expect(answerInput()).toHaveProperty("value", "de B"));
    refresh({ documents: [B] });
    expect(answerInput()).toHaveProperty("value", "de B");
  });

  it("envio incompleto continua no documento quando a ordem recente o leva ao topo", async () => {
    urlParams.current = { doc: "d2" };
    saveResponse.mockResolvedValue({ success: true, missingRequiredFields: ["q1"], version: "v2" });
    const { refresh } = renderPage(answersByDoc, [A, B, C]);
    await submit();
    refresh({ codedAtByDoc: { d2: "2026-12-23T00:00:00Z" } });
    expect(answerInput()).toHaveProperty("value", "de B");
  });

  it("documento aberto que saiu da fila dá lugar ao que ficou na posição dele", () => {
    urlParams.current = { doc: "d3" };
    const { refresh } = renderPage(answersByDoc, [A, B, C]);
    refresh({ documents: [A, B] });
    expect(answerInput()).toHaveProperty("value", "de B");
  });
});

describe("envio confirmado", () => {
  // Mutação vermelha: preservar o rascunho quando ainda faltam obrigatórias. A
  // escrita aconteceu; manter o envelope deixaria o indicador aceso sobre
  // trabalho que FOI enviado, e a oferta voltaria depois.
  it("descarta o rascunho mesmo quando o documento segue pendente", async () => {
    saveResponse.mockResolvedValue({
      success: true,
      missingRequiredFields: ["outra_pergunta"], version: "v2"
    });
    const user = userEvent.setup();
    renderPage();

    await typeAnswer(user, "Zolgensma");
    await waitFor(() => expect(storedDraft()).not.toBeNull());

    await user.click(screen.getByRole("button", { name: /enviar/i }));
    await waitFor(() => expect(storedDraft()).toBeNull());
  });

  // Concluído, o documento sai da fila no refresh do próprio envio e levaria a
  // faixa junto. Mutação vermelha: só deixar de avançar, sem abrir em Explorar.
  it("enviar com a oferta pendente mantém o documento e a oferta quando ele sai da fila", async () => {
    getDocumentForCoding.mockResolvedValue({
      document: { ...assignedDoc(DOC), text: "texto", pdfUrl: null, exclusionPending: null },
      existingAnswers: { q1: "nova" },
      existingJustifications: null,
    });
    const user = userEvent.setup();
    plantDraft({ q1: "do servidor", removida: "trabalho" }, { q1: "do servidor" });
    const { refresh } = renderPage({ [DOC]: { q1: "do servidor" } }, [assignedDoc(DOC), assignedDoc("d2")]);
    await typeAnswer(user, "nova");
    await user.click(screen.getByRole("button", { name: /enviar/i }));

    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("não foi incluído")),
    );
    refresh({ documents: [assignedDoc("d2")] });
    expect((await screen.findByRole("listitem")).textContent).toBe("removida: trabalho");
    expect(urlParams.current.doc).toBe(DOC);
    expect(answerInput()).toHaveProperty("value", "nova");
  });

  it("com o envio em voo, a faixa não aceita retomar nem descartar", async () => {
    let finish: (value: unknown) => void = () => {};
    saveResponse.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    plantDraft({ q1: "do rascunho" });
    renderPage({ [DOC]: { q1: "do servidor" } });
    const restore = await screen.findByRole("button", { name: /retomar rascunho/i });

    fireEvent.click(screen.getByRole("button", { name: /enviar/i }));
    await waitFor(() => expect(restore).toHaveProperty("disabled", true));
    expect(screen.getByRole("button", { name: "Descartar" })).toHaveProperty("disabled", true);
    await act(async () => finish({ success: false, error: "falhou" }));
    expect(restore).toHaveProperty("disabled", false);
  });

  // Mutação vermelha: apagar o rascunho no `finally` em vez de no ramo de
  // sucesso. É o caso para o qual a feature inteira existe.
  it("falha no envio mantém o rascunho E a sujeira", async () => {
    saveResponse.mockResolvedValue({ success: false, error: "falhou" });
    const user = userEvent.setup();
    renderPage();

    await typeAnswer(user, "Zolgensma");
    await waitFor(() => expect(storedDraft()).not.toBeNull());

    await user.click(screen.getByRole("button", { name: /enviar/i }));

    await waitFor(() => expect(saveResponse).toHaveBeenCalled());
    expect(storedDraft()?.draft.answers).toEqual({ q1: "Zolgensma" });
    expect(screen.getByText(/alterações não enviadas/i)).toBeTruthy();
  });
});

// Critério 5 da #608 no nível da TELA. O teste de unidade de
// `useQuestionValidation` prova que, DADO um `onSubmit` que resolve com nomes, o
// painel aponta a pergunta — mas ele mocka o handler e por isso não vê a cadeia
// real `CodingPage → AssignedCodingView → QuestionsPanel`, onde o veredito era
// descartado por um `void` posto para calar o `no-floating-promises`. Typecheck e
// lint aceitavam o descarte (o tipo do handler admite `void`), então nenhum gate
// existente reclamava e a feature ficava inerte em produção.
describe("veredito do servidor chega ao painel (#608, critério 5)", () => {
  const DUAS: PydanticField[] = [
    { id: "00000000-0000-4000-8000-000000000001", name: "q1", type: "text", options: null, description: "Qual o medicamento?" },
    { id: "00000000-0000-4000-8000-000000000002", name: "q2", type: "text", options: null, description: "Houve deferimento?" },
  ];

  it("save que grava com obrigatória em aberto leva o foco até ela e a nomeia", async () => {
    // O cenário real: a régua do cliente está satisfeita (as duas respondidas na
    // tela), o envio GRAVA, e mesmo assim o servidor — que reavalia contra o
    // carimbo per-campo da própria escrita — ainda vê `q2` em aberto.
    saveResponse.mockResolvedValue({
      success: true,
      missingRequiredFields: ["q2"], version: "v2"
    });
    const user = userEvent.setup();
    render(
      <CodingPage
        roundFilter={ROUND_FILTER}
        userId={USER}
        projectId={PROJECT}
        documents={[assignedDoc(DOC)]}
        fields={DUAS}
        existingAnswers={{}}
        hasAssignments
      />,
    );

    const [inputQ1, inputQ2] = screen.getAllByRole("textbox");
    // Responde q2 ANTES de q1 de propósito: assim o foco não está em q2 quando o
    // envio começa, e o clique no botão o leva para o próprio botão. Sem isso a
    // asserção de foco passaria sozinha e não discriminaria nada.
    await pasteInto(inputQ2, "sim", user);
    await pasteInto(inputQ1, "Zolgensma", user);

    await user.click(screen.getByRole("button", { name: /enviar/i }));
    await waitFor(() => expect(saveResponse).toHaveBeenCalled());

    // O discriminador: com o `void` de volta em qualquer elo da cadeia, o foco
    // fica no botão de envio e esta asserção cai. O toast, sozinho, não
    // discrimina — ele sai do container e independe do retorno.
    await waitFor(() => expect(document.activeElement).toBe(inputQ2));
    expect(toast.warning).toHaveBeenCalledWith(
      'Salvo — falta responder "Houve deferimento?"',
    );
  });

  it("codificação completa não mexe no foco nem avisa pendência", async () => {
    // Boundary: `[]` é truthy. Se o ramo testasse a lista em vez do tamanho, todo
    // envio bem-sucedido roubaria o foco da pesquisadora.
    saveResponse.mockResolvedValue({ success: true, missingRequiredFields: [], version: "v2" });
    const user = userEvent.setup();
    render(
      <CodingPage
        roundFilter={ROUND_FILTER}
        userId={USER}
        projectId={PROJECT}
        documents={[assignedDoc(DOC)]}
        fields={DUAS}
        existingAnswers={{}}
        hasAssignments
      />,
    );

    const [inputQ1, inputQ2] = screen.getAllByRole("textbox");
    await pasteInto(inputQ1, "Zolgensma", user);
    await pasteInto(inputQ2, "sim", user);

    const enviar = screen.getByRole("button", { name: /enviar/i });
    await user.click(enviar);
    await waitFor(() => expect(saveResponse).toHaveBeenCalled());

    expect(toast.warning).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(inputQ1);
    expect(document.activeElement).not.toBe(inputQ2);
  });
});

// A ponta do aviso de saída ligada à rede local: o que a pesquisadora lê no
// diálogo tem de ser verdade sobre o navegador dela. `requestNavigation` é o
// mesmo ponto de entrada que `ProjectTabs` e o logo do `Header` usam no clique,
// então o teste exercita o caminho real, sem simular o diálogo.
describe("aviso de saída — a frase precisa ser verdadeira", () => {
  it("com a cópia local gravada, afirma que as alterações ficam no navegador", async () => {
    const user = userEvent.setup();
    renderPage();
    await typeAnswer(user, "Zolgensma");
    // A gravação é o que dá à frase o direito de existir.
    await waitFor(() => expect(storedDraft()?.draft.answers).toEqual({ q1: "Zolgensma" }));

    let allowed = true;
    act(() => {
      allowed = requestNavigation(() => {});
    });

    expect(allowed).toBe(false);
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByText(/elas ficam salvas neste navegador/i),
    ).toBeTruthy();
  });

  it("com o navegador recusando gravar, avisa que sair perde o trabalho", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("cheio", "QuotaExceededError");
    });
    const user = userEvent.setup();
    renderPage();
    await typeAnswer(user, "Zolgensma");
    expect(await screen.findByText(/alterações não enviadas/i)).toBeTruthy();

    act(() => {
      requestNavigation(() => {});
    });

    // Mutação vermelha: fixar a frase da cópia local no diálogo. A pesquisadora
    // sairia acreditando que o trabalho está guardado, e ele não está em lugar
    // nenhum — nem no servidor, nem no navegador.
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByText(/não foi possível guardar uma cópia neste navegador/i),
    ).toBeTruthy();
    expect(dialog.queryByText(/ficam salvas neste navegador/i)).toBeNull();
  });

  it("a saída retida acontece de fato quando a pesquisadora confirma", async () => {
    const user = userEvent.setup();
    renderPage();
    await typeAnswer(user, "Zolgensma");

    const proceed = vi.fn();
    act(() => {
      requestNavigation(proceed);
    });
    expect(proceed).not.toHaveBeenCalled();

    const dialog = within(await screen.findByRole("alertdialog"));
    await user.click(dialog.getByRole("button", { name: "Sair sem enviar" }));

    expect(proceed).toHaveBeenCalledTimes(1);
    // Sair não envia: o servidor segue intocado.
    expect(saveResponse).not.toHaveBeenCalled();
  });

  it("sem alterações pendentes, sair não pede confirmação nenhuma", async () => {
    renderPage();
    await screen.findByText(/qual o medicamento/i);

    let allowed = false;
    act(() => {
      allowed = requestNavigation(() => {});
    });

    expect(allowed).toBe(true);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

// Este caso isola o elo que os demais não conseguem discriminar: sair pela
// navegação SPA não dispara `beforeunload`/`pagehide`/`visibilitychange`, então
// é o próprio aviso que precisa gravar o que o debounce ainda devia — antes de
// medir se há cópia. Timers falsos e `fireEvent` (não `userEvent`) para poder
// parar DENTRO da janela do debounce de forma determinística.
describe("aviso de saída — grava o pendente antes de afirmar qualquer coisa", () => {
  it("dentro da janela do debounce, a saída grava a cópia e a frase fica verdadeira", async () => {
    vi.useFakeTimers();
    try {
      renderPage();
      fireEvent.change(answerInput(), { target: { value: "Zolgensma" } });

      // Pré-condição do teste: o debounce ainda não gravou nada.
      expect(storedDraft()).toBeNull();

      act(() => {
        requestNavigation(() => {});
      });

      // Mutação vermelha: tirar o `drafts.flushAll()` de `describeUnsentWork`.
      // Sem ele, a última coisa digitada não está no navegador no momento em que
      // a tela promete que está — e o diálogo passa a dizer o contrário.
      expect(storedDraft()?.draft.answers).toEqual({ q1: "Zolgensma" });
      const dialog = within(screen.getByRole("alertdialog"));
      expect(dialog.getByText(/elas ficam salvas neste navegador/i)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
