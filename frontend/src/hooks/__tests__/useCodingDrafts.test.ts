// @vitest-environment jsdom
//
// I/O e política do rascunho local de respostas (#608). O que se fixa aqui é
// aquilo de que a promessa "fechar a aba não perde trabalho" depende: o debounce
// e seus flushes, o compare-and-swap entre abas, o GC que impede a quota de
// degradar em silêncio, e o descarte no envio confirmado. A classificação pura
// é coberta por `lib/__tests__/coding-draft.test.ts`.
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCodingDrafts, type UseCodingDraftsParams } from "../useCodingDrafts";
import { MAX_DRAFTS_PER_USER } from "@/lib/browser/coding-draft-storage";
import {
  CODING_DRAFT_FORMAT_VERSION,
  codingDraftStorageKey,
  parseCodingDraft,
  type CodingSnapshot,
} from "@/lib/coding-draft";
import type { PydanticField } from "@/lib/types";

const FIELDS: PydanticField[] = [
  { id: "00000000-0000-4000-8000-000000000001", name: "q1", type: "text", options: null, description: "" },
  { id: "00000000-0000-4000-8000-000000000002", name: "q2", type: "text", options: null, description: "" },
];

const USER = "user-1";
const PROJECT = "project-1";
const DOC = "doc-1";
const KEY = codingDraftStorageKey({ userId: USER, projectId: PROJECT, documentId: DOC });

const Q1_COM_OPCOES: PydanticField[] = [
  { ...FIELDS[0], type: "single", options: ["atual"] },
  FIELDS[1],
];

const EMPTY: CodingSnapshot = { answers: {}, notes: "" };
const snap = (answers: Record<string, unknown>, notes = ""): CodingSnapshot => ({
  answers,
  notes,
});

beforeEach(() => {
  window.localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// `openDocument` é o que estabelece o baseline e classifica o slot; no app ele é
// chamado de um effect do `CodingPage`, aqui é chamado explicitamente.
function render(
  over: Partial<UseCodingDraftsParams> & {
    openDocId?: string | null;
    remote?: CodingSnapshot | null;
  } = {},
) {
  const { openDocId = DOC, remote = EMPTY, ...rest } = over;
  const params: UseCodingDraftsParams = {
    projectId: PROJECT,
    userId: USER,
    enabled: true,
    fields: FIELDS,
    ...rest,
  };
  const view = renderHook((p: UseCodingDraftsParams) => useCodingDrafts(p), {
    initialProps: params,
  });
  act(() => {
    view.result.current.openDocument(openDocId, remote, false);
  });
  return view;
}

const flushDebounce = () => {
  act(() => {
    vi.advanceTimersByTime(300);
  });
};

const stored = (key = KEY) => parseCodingDraft(window.localStorage.getItem(key));

// Planta um envelope no localStorage. Os defaults vivem na desestruturação, e
// não em `??` por campo: além de mais curto, é o que mantém o helper abaixo do
// limiar de complexidade do gate.
function plant(
  over: Partial<{
    key: string;
    userId: string;
    projectId: string;
    documentId: string;
    writeToken: string;
    updatedAt: number;
    base: CodingSnapshot;
    draft: CodingSnapshot;
    formatVersion: number;
  }> = {},
) {
  const {
    userId = USER,
    projectId = PROJECT,
    documentId = DOC,
    writeToken = "tok-plantado",
    updatedAt = Date.now(),
    base = EMPTY,
    draft = snap({ q1: "do rascunho" }),
    formatVersion = CODING_DRAFT_FORMAT_VERSION,
    key = codingDraftStorageKey({ userId, projectId, documentId }),
  } = over;

  window.localStorage.setItem(
    key,
    JSON.stringify({
      formatVersion,
      writeToken,
      userId,
      projectId,
      documentId,
      updatedAt,
      base,
      draft,
    }),
  );
  return key;
}

describe("gravação e debounce", () => {
  it("não grava antes do debounce e grava depois", () => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    expect(stored()).toBeNull();
    flushDebounce();
    expect(stored()?.draft.answers).toEqual({ q1: "a" });
  });

  // Mutação vermelha: escrever a cada chamada em vez de reagendar. O debounce é
  // indexado pelo token justamente para que um timer atrasado não grave conteúdo
  // velho por cima do novo.
  it("edições sucessivas deixam um único envelope, com o conteúdo mais recente", () => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    act(() => result.current.recordDraft(DOC, snap({ q1: "ab" })));
    flushDebounce();
    expect(stored()?.draft.answers).toEqual({ q1: "ab" });
    expect(window.localStorage.length).toBe(1);
  });

  it("grava as notas junto das respostas", () => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({}, "minha nota")));
    flushDebounce();
    expect(stored()?.draft.notes).toBe("minha nota");
  });

  // Voltar ao baseline é ausência de rascunho, não rascunho vazio. Mutação
  // vermelha: gravar sempre — a faixa passaria a oferecer, na abertura seguinte,
  // um rascunho idêntico ao que o servidor já tem.
  it("desfazer até o baseline apaga o slot", () => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    flushDebounce();
    expect(stored()).not.toBeNull();
    act(() => result.current.recordDraft(DOC, EMPTY));
    flushDebounce();
    expect(stored()).toBeNull();
  });

  it("o envelope carrega a identidade do escopo", () => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    flushDebounce();
    expect(stored()).toMatchObject({ userId: USER, projectId: PROJECT, documentId: DOC });
  });

  // O baseline é estabelecido ao abrir o documento, e o hook é seu dono único.
  // Mutação vermelha: cair para um baseline vazio quando não há registro — o
  // formulário inteiro seria gravado como se fosse edição da pesquisadora.
  it("não grava rascunho de documento que nunca foi aberto", () => {
    const { result } = render();
    act(() => result.current.recordDraft("doc-nunca-aberto", snap({ q1: "a" })));
    flushDebounce();
    expect(window.localStorage.length).toBe(0);
  });

  // Sob impersonação a tela é read-only; gravar ali depositaria trabalho num
  // slot que ninguém vai enviar. Mutação vermelha: ignorar `enabled`.
  it("com `enabled: false` não escreve nada", () => {
    const { result } = render({ enabled: false });
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    flushDebounce();
    expect(window.localStorage.length).toBe(0);
  });
});

describe("flush — os gatilhos de que depende 'fechar a aba não perde trabalho'", () => {
  // `pagehide` dispara em TODO descarregamento da página, inclusive nos que um
  // `beforeunload` pegaria — por isso este hook não registra o segundo: ele não
  // acrescentaria cobertura e tiraria a página do back/forward cache no Firefox
  // e no Safari. O `beforeunload` de `useUnsavedWorkGuard` é outro caso: lá ele
  // serve ao aviso nativo do navegador, que só existe por meio dele.
  it("pagehide persiste antes do debounce", () => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    expect(stored()).toBeNull();
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(stored()?.draft.answers).toEqual({ q1: "a" });
  });

  it("visibilitychange com a aba oculta persiste; visível não", () => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(stored()).toBeNull();

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(stored()?.draft.answers).toEqual({ q1: "a" });
  });

  it("unmount antes do debounce persiste", () => {
    const { result, unmount } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    act(() => {
      unmount();
    });
    expect(stored()?.draft.answers).toEqual({ q1: "a" });
  });
});

describe("recuperação — oferecer, nunca aplicar em silêncio", () => {
  it("oferece o rascunho plantado ao abrir o documento", () => {
    plant({ draft: snap({ q1: "do rascunho" }) });
    const { result } = render();
    expect(result.current.recovery).toMatchObject({
      kind: "resumable",
      changedFields: ["q1"],
    });
  });

  // A faixa mede a idade do rascunho a partir daqui: o mount da página pode ter
  // sido horas antes de o documento com rascunho ser aberto.
  it("marca o instante em que a oferta chega, e não o do mount", () => {
    const mountedAt = Date.now();
    const view = render({ openDocId: null });
    expect(view.result.current.recovery.kind).toBe("none");

    vi.setSystemTime(mountedAt + 3 * 60 * 60_000);
    plant({ updatedAt: mountedAt + 2 * 60 * 60_000 });
    act(() => {
      view.result.current.openDocument(DOC, EMPTY, false);
    });

    expect(view.result.current.recovery.kind).toBe("resumable");
    expect(view.result.current.recoveryAt).toBe(mountedAt + 3 * 60 * 60_000);
  });

  // Mutação vermelha: aplicar o conteúdo no `recovery` sem passar por
  // `restoreDraft`. Oferecer e aplicar são coisas diferentes — é o requisito
  // central da issue.
  it("`restoreDraft` é o que devolve o conteúdo, e ele sobrevive no slot", () => {
    plant({ draft: snap({ q1: "do rascunho" }) });
    const { result } = render();
    let applied: CodingSnapshot | null = null;
    act(() => {
      applied = result.current.restoreDraft(DOC);
    });
    expect(applied).toEqual(snap({ q1: "do rascunho" }));
    // Retomar não é enviar: o trabalho segue não-enviado e o envelope fica.
    expect(stored()).not.toBeNull();
    expect(result.current.recovery.kind).toBe("none");
  });

  // Mutação vermelha: devolver o envelope cru. A opção que saiu do schema entraria
  // no formulário e o próximo "Enviar" a gravaria.
  it("retomar não traz opção nem pergunta que saiu do schema, e diz o que ficou de fora", () => {
    plant({ draft: snap({ q1: "antiga", q2: "vale", removida: "dado" }) });
    const { result } = render({ fields: Q1_COM_OPCOES });
    const unplaced = [
      { name: "q1", value: "antiga" },
      { name: "removida", value: "dado" },
    ];
    // Avisa já na oferta, antes de a pesquisadora decidir.
    expect(result.current.recovery).toMatchObject({ kind: "resumable", unplaced });

    let applied: CodingSnapshot | null = null;
    act(() => { applied = result.current.restoreDraft(DOC); });
    expect(applied).toEqual(snap({ q2: "vale" }));
    expect(result.current.recovery).toEqual({ kind: "orphaned", unplaced });
  });

  // Mutação vermelha: aplicar o rascunho saneado sem olhar o servidor. A pergunta
  // ficaria em branco, e o envio apagaria do banco a resposta que estava lá.
  it("onde a resposta do rascunho não cabe, retomar mantém a do servidor", () => {
    const remote = snap({ q1: "atual" });
    plant({ base: remote, draft: snap({ q1: "antiga", q2: "vale" }) });
    const { result } = render({ fields: Q1_COM_OPCOES, remote });
    expect(result.current.recovery).toMatchObject({ kind: "resumable", changedFields: ["q2"] });
    let applied: CodingSnapshot | null = null;
    act(() => { applied = result.current.restoreDraft(DOC); });
    expect(applied).toEqual(snap({ q1: "atual", q2: "vale" }));
    flushDebounce();
    expect(stored()?.draft.answers).toEqual({ q1: "antiga", q2: "vale" });
  });

  it("schema que muda com a faixa na tela não deixa botão sem efeito", () => {
    plant({ draft: snap({ q1: "antiga" }) });
    const view = render();
    expect(view.result.current.recovery.kind).toBe("resumable");
    view.rerender({ projectId: PROJECT, userId: USER, enabled: true, fields: Q1_COM_OPCOES });
    act(() => { expect(view.result.current.restoreDraft(DOC)).toBeNull(); });
    expect(view.result.current.recovery.kind).toBe("orphaned");
  });

  it("o que não coube sobrevive à edição e ao envio, até ser respondido ou descartado", () => {
    plant({ draft: snap({ q1: "antiga", removida: "trabalho" }) });
    const { result } = render({ fields: Q1_COM_OPCOES });
    expect(result.current.recovery.kind).toBe("orphaned");

    act(() => result.current.recordDraft(DOC, snap({ q2: "nova" })));
    flushDebounce();
    expect(stored()?.draft.answers).toEqual({ q1: "antiga", q2: "nova", removida: "trabalho" });

    // Responder q1 com uma opção atual resolve a pendência dela; a outra fica.
    const saved = snap({ q1: "atual", q2: "nova" });
    act(() => result.current.recordDraft(DOC, saved));
    act(() => { result.current.submitConfirmed(DOC, saved); });
    expect(result.current.recovery).toEqual({
      kind: "orphaned",
      unplaced: [{ name: "removida", value: "trabalho" }],
    });
    expect(stored()?.draft.answers.removida).toBe("trabalho");

    act(() => { result.current.discardDraft(DOC); });
    expect(stored()).toBeNull();
    expect(result.current.recovery.kind).toBe("none");
  });

  it("múltipla escolha com uma opção que saiu mantém as demais e avisa", () => {
    const fields: PydanticField[] = [{ ...FIELDS[0], type: "multi", options: ["a", "b"] }];
    plant({ draft: snap({ q1: ["a", "velha"] }) });
    const { result } = render({ fields });
    act(() => { result.current.restoreDraft(DOC); });
    act(() => result.current.recordDraft(DOC, snap({ q1: ["a"] }, "nota")));
    flushDebounce();
    expect(result.current.recovery).toMatchObject({ kind: "orphaned" });
    expect(stored()?.draft).toEqual(snap({ q1: ["a", "velha"] }, "nota"));
  });

  // O slot ilegível do documento aberto sai como o GC já faz com os dos outros.
  it("avisa uma vez, e pode ser dispensado, quando o slot do documento aberto é ilegível", () => {
    window.localStorage.setItem(KEY, "{json inválido");
    const { result } = render();
    expect(result.current.removedDraftCount).toBe(1);
    act(() => result.current.openDocument("outro-doc", EMPTY, false));
    act(() => result.current.openDocument(DOC, EMPTY, false));
    expect(result.current.removedDraftCount).toBe(1);
    act(() => result.current.dismissRemovedDrafts());
    expect(result.current.removedDraftCount).toBe(0);
  });

  it("não toma o órfão nem a edição de outra aba ao confirmar envio", () => {
    plant({ writeToken: "tok-aba-a", draft: snap({ removida: "órfão" }) });
    const view = render();
    plant({ writeToken: "tok-aba-b", draft: snap({ q1: "UNSENT OTHER TAB", removida: "órfão" }) });
    act(() => { view.result.current.submitConfirmed(DOC, snap({ q1: "enviado por A" })); });
    expect(stored()?.writeToken).toBe("tok-aba-b");
    expect(stored()?.draft.answers).toEqual({ q1: "UNSENT OTHER TAB", removida: "órfão" });
    view.unmount();
    const reopened = render({ remote: snap({ q1: "enviado por A" }) });
    expect(reopened.result.current.recovery.kind).toBe("diverged");
  });

  // Não há conteúdo a perder: a pergunta não existe mais, e o que o rascunho
  // guarda é só o pedido de apagar a resposta dela.
  it("resposta apagada de uma pergunta que saiu do schema não vira aviso", () => {
    plant({ base: snap({ removida: "valor anterior" }), draft: snap({}) });
    const { result } = render();
    expect(result.current.recovery.kind).toBe("none");
    expect(stored()).toBeNull();
  });

  it("`discardDraft` apaga o slot e a oferta não volta", () => {
    plant();
    const { result } = render();
    expect(result.current.recovery.kind).toBe("resumable");
    act(() => { result.current.discardDraft(DOC); });
    expect(stored()).toBeNull();
    expect(result.current.recovery.kind).toBe("none");
  });

  it("rascunho que repete o servidor não é oferecido e é limpo do slot", () => {
    plant({ draft: snap({ q1: "igual" }) });
    const { result } = render({ remote: snap({ q1: "igual" }) });
    expect(result.current.recovery.kind).toBe("none");
    expect(stored()).toBeNull();
    // E a limpeza não pode desligar a rede local: guardar o token do slot apagado
    // fazia toda escrita seguinte falhar o compare-and-swap contra um slot vazio.
    act(() => result.current.recordDraft(DOC, snap({ q1: "igual, e mais" })));
    flushDebounce();
    expect(stored()?.draft.answers).toEqual({ q1: "igual, e mais" });
    expect(result.current.storageAvailable).toBe(true);
  });

  it("servidor que andou desde o rascunho é oferecido como `diverged`", () => {
    plant({ base: snap({ q1: "antigo" }), draft: snap({ q1: "rascunho" }) });
    const { result } = render({ remote: snap({ q1: "servidor-novo" }) });
    expect(result.current.recovery).toMatchObject({
      kind: "diverged",
      overwrittenFields: ["q1"],
    });
  });

  // Retomar repõe só o que a pesquisadora mudou. Mutação vermelha: classificar o
  // envelope cru — a faixa diria que retomar substitui q2, e retomar não a toca.
  it("o que o servidor gravou em outra pergunta não é anunciado como sobrescrito", () => {
    plant({ draft: snap({ q1: "X" }) });
    const { result } = render({ remote: snap({ q2: "do servidor" }) });
    expect(result.current.recovery).toMatchObject({ kind: "resumable", changedFields: ["q1"] });
    let applied: CodingSnapshot | null = null;
    act(() => { applied = result.current.restoreDraft(DOC); });
    expect(applied).toEqual(snap({ q1: "X", q2: "do servidor" }));
  });

  it("rascunho já enviado de outro computador não é oferecido", () => {
    plant({ draft: snap({ q1: "X" }) });
    const { result } = render({ remote: snap({ q1: "X", q2: "do servidor" }) });
    expect(result.current.recovery.kind).toBe("none");
    expect(stored()).toBeNull();
  });

  // Mutação vermelha: retomar com o baseline de quando o rascunho nasceu.
  it("depois de retomar, voltar ao valor antigo ainda é edição sobre o que o servidor tem", () => {
    plant({ base: snap({ q1: "antigo" }), draft: snap({ q1: "rascunho" }) });
    const { result } = render({ remote: snap({ q1: "servidor-novo" }) });
    act(() => { result.current.restoreDraft(DOC); });
    act(() => result.current.recordDraft(DOC, snap({ q1: "antigo" })));
    flushDebounce();
    expect(stored()?.draft.answers).toEqual({ q1: "antigo" });
  });

  // Mutação vermelha: remover a checagem de escopo em `readSlot`. Aplicar as
  // respostas de um documento em outro é dado de pesquisa fabricado em silêncio.
  it("envelope cuja identidade discorda da chave não é oferecido", () => {
    plant({ key: KEY, documentId: "outro-doc" });
    const { result } = render();
    expect(result.current.recovery.kind).toBe("none");
  });

  it("sem documento aberto não há oferta", () => {
    plant();
    const { result } = render({ openDocId: null });
    expect(result.current.recovery.kind).toBe("none");
  });
});

describe("envio confirmado", () => {
  // O teste que fixa a decisão de desenho: `success: true` significa que a
  // escrita aconteceu, mesmo com obrigatória em aberto. Mutação vermelha:
  // preservar o rascunho quando o documento segue pendente — o indicador de
  // "não enviado" ficaria aceso sobre trabalho que FOI enviado.
  it("descarta o rascunho mesmo quando o documento segue pendente", () => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    flushDebounce();
    expect(stored()).not.toBeNull();

    act(() => { result.current.submitConfirmed(DOC, snap({ q1: "a" })); });
    expect(stored()).toBeNull();
  });

  // Mutação vermelha: não rebasear (`dropSlot(docId)` sem o snapshot salvo).
  // Sem o rebase, a próxima tecla nasce com o `base` do seed stale do RSC e
  // reabrir o documento acusaria "o documento foi salvo depois" contra uma
  // escrita nossa.
  it("rebaseia o baseline no que foi gravado", () => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    flushDebounce();
    act(() => { result.current.submitConfirmed(DOC, snap({ q1: "a" })); });

    // Continuar digitando depois do envio: o novo rascunho parte do que foi
    // gravado, então voltar ao valor enviado limpa o slot em vez de virar diff.
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    flushDebounce();
    expect(stored()).toBeNull();

    act(() => result.current.recordDraft(DOC, snap({ q1: "ab" })));
    flushDebounce();
    expect(stored()?.base.answers).toEqual({ q1: "a" });
  });
});

describe("compare-and-swap entre abas", () => {
  // A decisão da chave por documento, provada. Mutação vermelha: uma chave por
  // projeto — a segunda aba ficaria `blocked` permanentemente contra a primeira,
  // perdendo a rede de proteção inteira num fluxo corriqueiro.
  it("duas abas em documentos diferentes não se bloqueiam", () => {
    const a = render({ openDocId: "doc-a", remote: EMPTY });
    const b = render({ openDocId: "doc-b", remote: EMPTY });

    act(() => a.result.current.recordDraft("doc-a", snap({ q1: "de A" })));
    act(() => b.result.current.recordDraft("doc-b", snap({ q1: "de B" })));
    flushDebounce();

    const keyA = codingDraftStorageKey({ userId: USER, projectId: PROJECT, documentId: "doc-a" });
    const keyB = codingDraftStorageKey({ userId: USER, projectId: PROJECT, documentId: "doc-b" });
    expect(stored(keyA)?.draft.answers).toEqual({ q1: "de A" });
    expect(stored(keyB)?.draft.answers).toEqual({ q1: "de B" });
  });

  // Mutação vermelha: remover o compare-and-swap. Duas abas no MESMO documento
  // são conflito de verdade, e a segunda não pode apagar o envelope da primeira.
  it("envelope de formato maior não é sobrescrito", () => {
    plant({ formatVersion: CODING_DRAFT_FORMAT_VERSION + 1 });
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "meu" })));
    flushDebounce();
    const rawStored = JSON.parse(window.localStorage.getItem(KEY) ?? "{}");
    expect(rawStored.formatVersion).toBe(CODING_DRAFT_FORMAT_VERSION + 1);
  });

  it("slot tomado por outro token não é sobrescrito", () => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "meu" })));
    flushDebounce();
    // Outra aba assume o slot entre duas escritas nossas.
    plant({ writeToken: "de-outra-aba", draft: snap({ q1: "da outra aba" }) });
    act(() => result.current.recordDraft(DOC, snap({ q1: "meu 2" })));
    flushDebounce();
    expect(stored()?.draft.answers).toEqual({ q1: "da outra aba" });
  });

  // Mutação vermelha: reportar `storageAvailable: false` só no caso
  // `unavailable`, deixando o `blocked` calado. Esta aba não está mantendo cópia
  // local nenhuma — não avisar é a mesma mentira que o indicador de "não
  // enviado" existe para eliminar, só que sobre a outra metade da promessa.
  it("slot tomado por outra aba avisa que a cópia local não está funcionando", () => {
    const { result } = render();
    expect(result.current.storageAvailable).toBe(true);

    plant({ writeToken: "de-outra-aba", draft: snap({ q1: "da outra aba" }) });
    act(() => result.current.recordDraft(DOC, snap({ q1: "meu" })));
    act(() => flushDebounce());

    expect(result.current.storageAvailable).toBe(false);
  });

  // Mutação vermelha: exigir que o slot vazio tenha o token esperado. A outra aba
  // já enviou ou descartou; não há trabalho dela a proteger, só o nosso a guardar.
  it("slot esvaziado por outra aba volta a aceitar o que se digita nesta", () => {
    plant({ draft: snap({ q1: "ofertado nas duas" }) });
    const { result } = render();
    window.localStorage.removeItem(KEY);
    act(() => result.current.recordDraft(DOC, snap({ q2: "desta aba" })));
    flushDebounce();
    expect(stored()?.draft.answers).toMatchObject({ q2: "desta aba" });
    expect(result.current.storageAvailable).toBe(true);
  });

  // Mutação vermelha: na falta de token próprio, apagar pelo token lido do slot.
  it("enviar não apaga o rascunho que outra aba gravou no mesmo documento", () => {
    const { result } = render();
    plant({ writeToken: "de-outra-aba", draft: snap({ q2: "da outra aba" }) });
    act(() => { result.current.submitConfirmed(DOC, snap({ q1: "enviado" })); });
    expect(stored()?.draft.answers).toEqual({ q2: "da outra aba" });
  });
});

describe("GC — a peça que impede a quota de degradar em silêncio", () => {
  const otherDocKey = (docId: string, userId = USER) =>
    codingDraftStorageKey({ userId, projectId: PROJECT, documentId: docId });

  it("apaga rascunho além do TTL", () => {
    const velho = otherDocKey("doc-velho");
    plant({ documentId: "doc-velho", updatedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 });
    const { result } = render();
    expect(window.localStorage.getItem(velho)).toBeNull();
    expect(result.current.removedDraftCount).toBe(1);
  });

  it("preserva rascunho dentro do TTL", () => {
    plant({ documentId: "doc-recente", updatedAt: Date.now() - 1000 });
    render();
    expect(window.localStorage.getItem(otherDocKey("doc-recente"))).not.toBeNull();
  });

  // Mutação vermelha: varrer sem o prefixo do usuário. Numa máquina
  // compartilhada isso apaga o trabalho de um colega.
  it("nunca toca no slot de outro usuário, mesmo expirado", () => {
    plant({
      userId: "outro-user",
      documentId: "doc-x",
      updatedAt: Date.now() - 99 * 24 * 60 * 60 * 1000,
    });
    render();
    expect(window.localStorage.getItem(otherDocKey("doc-x", "outro-user"))).not.toBeNull();
  });

  // Mutação vermelha: tratar `newer-format` como lixo. É de uma aba que sabe
  // mais — apagá-lo destrói trabalho que não temos como recuperar.
  it("nunca apaga envelope de formato maior", () => {
    plant({
      documentId: "doc-novo",
      formatVersion: CODING_DRAFT_FORMAT_VERSION + 1,
      updatedAt: Date.now() - 99 * 24 * 60 * 60 * 1000,
    });
    render();
    expect(window.localStorage.getItem(otherDocKey("doc-novo"))).not.toBeNull();
  });

  // Mutação vermelha: não excluir `keepKey` da varredura — o GC apagaria o
  // rascunho do documento que está aberto na tela.
  it("nunca evicta o documento aberto, mesmo expirado", () => {
    plant({ documentId: DOC, updatedAt: Date.now() - 99 * 24 * 60 * 60 * 1000 });
    render();
    expect(window.localStorage.getItem(KEY)).not.toBeNull();
  });

  // Formato antigo não é recuperável por este build: ocupa quota e não pode ser
  // aplicado. Sai como qualquer outro lixo — o que NÃO pode sair é o de formato
  // MAIOR, coberto pelo caso acima.
  it("apaga envelope de formato antigo", () => {
    window.localStorage.setItem(otherDocKey("doc-lixo"), JSON.stringify({ formatVersion: 0 }));
    render();
    expect(window.localStorage.getItem(otherDocKey("doc-lixo"))).toBeNull();
  });

  it("apaga envelope cuja identidade embutida discorda da chave", () => {
    const key = otherDocKey("doc-mentiroso");
    plant({ key, documentId: "outro-completamente" });
    render();
    expect(window.localStorage.getItem(key)).toBeNull();
  });

  // Planta `count` rascunhos válidos de OUTROS documentos, do mais antigo para o
  // mais novo. Devolve as chaves na mesma ordem, então `keys[0]` é sempre o
  // primeiro candidato à eviction — é o que os testes de teto observam.
  const plantOthers = (count: number) =>
    Array.from({ length: count }, (_, i) => {
      const documentId = `doc-teto-${i}`;
      plant({ documentId, updatedAt: Date.now() - (count - i) * 1000 });
      return otherDocKey(documentId);
    });

  // Mutação vermelha: voltar `openSlotTaken` para `keepKey ? 1 : 0`. O teto
  // passa a contar um slot que não existe e evicta o mais antigo dos válidos —
  // e é o caminho corriqueiro, porque o GC roda na PRIMEIRA abertura, antes de
  // qualquer tecla, quando o documento na tela ainda não tem envelope.
  it("no teto, documento aberto SEM rascunho gravado não evicta ninguém", () => {
    const keys = plantOthers(MAX_DRAFTS_PER_USER);
    render();
    expect(window.localStorage.getItem(KEY)).toBeNull();
    expect(keys.filter((k) => window.localStorage.getItem(k) === null)).toEqual([]);
  });

  // O outro lado da mesma régua: quando o slot do documento aberto EXISTE, ele
  // ocupa lugar e o mais antigo dos outros precisa sair. Sem este caso, zerar o
  // termo (`+ 0` sempre) passaria despercebido.
  it("no teto, documento aberto COM rascunho gravado evicta o mais antigo dos outros", () => {
    const keys = plantOthers(MAX_DRAFTS_PER_USER);
    plant({ documentId: DOC });
    const { result } = render();
    expect(window.localStorage.getItem(KEY)).not.toBeNull();
    expect(keys.filter((k) => window.localStorage.getItem(k) === null)).toEqual([keys[0]]);
    expect(result.current.removedDraftCount).toBe(1);
  });

  // Mutação vermelha: fazer `keep-foreign` entrar em `survivors`. Um envelope de
  // aba mais nova passaria a empurrar rascunho NOSSO para fora do teto — o GC
  // apagaria trabalho recuperável para proteger espaço de trabalho que ele nem
  // sabe ler.
  it("envelope de formato maior não empurra o teto", () => {
    const keys = plantOthers(MAX_DRAFTS_PER_USER - 1);
    plant({ documentId: DOC });
    plant({
      documentId: "doc-de-aba-mais-nova",
      formatVersion: CODING_DRAFT_FORMAT_VERSION + 1,
    });
    render();
    expect(keys.filter((k) => window.localStorage.getItem(k) === null)).toEqual([]);
    expect(window.localStorage.getItem(otherDocKey("doc-de-aba-mais-nova"))).not.toBeNull();
  });
});

describe("indisponibilidade do storage", () => {
  // Mutação vermelha: engolir a exceção e continuar reportando disponível. A
  // tela precisa poder avisar que a cópia local caiu — o indicador de "não
  // enviado" vem da sujeira em memória, não daqui, e os dois sinais são
  // distintos de propósito.
  it("quota estourada não lança e reporta `storageAvailable: false`", () => {
    const { result } = render();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("cheio", "QuotaExceededError");
    });
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    flushDebounce();
    expect(result.current.storageAvailable).toBe(false);
  });

  // Em Explorar o formulário é desmontado ao sair do documento: o que o navegador
  // recusou só existe na memória da sessão. Mutação vermelha: reabrir pelo slot.
  it("o que não pôde ser gravado é oferecido de volta ao reabrir o documento", () => {
    const { result } = render();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("cheio", "QuotaExceededError");
    });
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    // Duas voltas: na segunda não houve edição nova, e o conteúdo segue só na memória.
    for (let visit = 1; visit <= 2; visit += 1) {
      act(() => result.current.openDocument(null, null, false));
      act(() => result.current.openDocument(DOC, EMPTY, false));
      expect(result.current.recovery).toMatchObject({ kind: "resumable", changedFields: ["q1"] });
      expect(result.current.storageAvailable).toBe(false);
    }
  });

  // Mutação vermelha: avançar `persistedToken` mesmo em falha. A aba passaria a
  // colidir com o próprio lixo e nunca mais gravaria na sessão.
  it("depois de uma falha transitória, a próxima edição volta a gravar", () => {
    const { result } = render();
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("cheio", "QuotaExceededError");
    });
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    flushDebounce();
    expect(stored()).toBeNull();

    setItem.mockRestore();
    act(() => result.current.recordDraft(DOC, snap({ q1: "ab" })));
    flushDebounce();
    expect(stored()?.draft.answers).toEqual({ q1: "ab" });
    expect(result.current.storageAvailable).toBe(true);
  });
});

// A faixa OFERECE o rascunho; ela não bloqueia o formulário. Continuar digitando
// sem decidir nada sobre a oferta é fluxo corriqueiro — e era o fluxo em que a
// cópia local deixava de ser mantida: a abertura não assumia a posse do slot que
// acabara de ler, então a primeira tecla falhava o compare-and-swap contra o
// próprio envelope ofertado. Sem o salvamento automático, é trabalho perdido.
describe("oferta pendente — ignorar a faixa não pode desligar a rede local", () => {
  it("editar sem responder à oferta continua gravando a cópia local", () => {
    plant({ writeToken: "tok-de-ontem", draft: snap({ q1: "de ontem" }) });
    const { result } = render();
    // Pré-condição: a oferta está de pé, ninguém retomou nem descartou.
    expect(result.current.recovery.kind).not.toBe("none");

    act(() => result.current.recordDraft(DOC, snap({ q1: "digitado agora" })));
    flushDebounce();

    expect(stored()?.draft.answers).toEqual({ q1: "digitado agora" });
    expect(result.current.storageAvailable).toBe(true);
  });

  // Mutação vermelha: gravar só o que está na tela. O rascunho oferecido sumia do
  // slot 300 ms depois da primeira tecla, com a faixa ainda o oferecendo.
  it("editar outra pergunta não apaga o rascunho oferecido, e retomar junta os dois", () => {
    plant({ draft: snap({ q1: "de ontem" }, "nota de ontem") });
    const { result } = render();

    act(() => result.current.recordDraft(DOC, snap({ q2: "de agora" })));
    flushDebounce();
    const both = snap({ q1: "de ontem", q2: "de agora" }, "nota de ontem");
    expect(stored()?.draft).toEqual(both);

    let applied: CodingSnapshot | null = null;
    act(() => { applied = result.current.restoreDraft(DOC); });
    expect(applied).toEqual(both);
  });

  it("retomar dentro da janela do debounce não perde a última tecla", () => {
    plant({ draft: snap({ q1: "de ontem" }) });
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q2: "de agora" })));
    let applied: CodingSnapshot | null = null;
    act(() => { applied = result.current.restoreDraft(DOC); });
    expect(applied).toEqual(snap({ q1: "de ontem", q2: "de agora" }));
  });

  it("marcar e desmarcar uma pergunta em branco não substitui a resposta oferecida", () => {
    plant({ draft: snap({ q1: "de ontem" }) });
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "x" })));
    act(() => result.current.recordDraft(DOC, snap({ q1: "" })));
    flushDebounce();
    expect(stored()?.draft.answers.q1).toBe("de ontem");
  });

  it("enviar sem decidir mantém a oferta, com a idade que ela tinha", () => {
    const updatedAt = Date.now() - 60 * 60_000;
    plant({ updatedAt, draft: snap({ q1: "de ontem" }) });
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q2: "de agora" })));
    let draftRemains = false;
    act(() => { draftRemains = result.current.submitConfirmed(DOC, snap({ q2: "de agora" })); });
    expect(draftRemains).toBe(true);
    expect(result.current.recovery).toMatchObject({
      kind: "resumable",
      changedFields: ["q1"],
      updatedAt,
    });
    expect(stored()).toMatchObject({ updatedAt, draft: snap({ q1: "de ontem", q2: "de agora" }) });
  });

  it("depois de retomar, enviar encerra o rascunho", () => {
    plant({ draft: snap({ q1: "de ontem" }, "nota") });
    const { result } = render();
    act(() => { result.current.restoreDraft(DOC); });
    let draftRemains = true;
    act(() => {
      draftRemains = result.current.submitConfirmed(DOC, snap({ q1: "de ontem" }, "nota"));
    });
    expect(draftRemains).toBe(false);
    expect(stored()).toBeNull();
    expect(result.current.recovery.kind).toBe("none");
  });

  it("descartar a oferta conserva o que foi digitado depois dela", () => {
    plant({ draft: snap({ q1: "de ontem" }) });
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q2: "de agora" })));
    act(() => { result.current.discardDraft(DOC); });
    flushDebounce();
    expect(result.current.recovery.kind).toBe("none");
    expect(stored()?.draft.answers).toEqual({ q2: "de agora" });
  });

  it("envio que termina depois de navegar não troca a oferta do documento aberto", () => {
    plant({ documentId: "doc-2", draft: snap({ q1: "do doc 2" }) });
    const { result } = render();
    act(() => result.current.openDocument("doc-2", EMPTY, true));
    act(() => { result.current.submitConfirmed(DOC, snap({ q1: "enviado" })); });
    expect(result.current.recovery).toMatchObject({ kind: "resumable", changedFields: ["q1"] });
  });

  // Em Atribuídos o reducer guarda as edições; em Explorar o formulário volta com
  // o que veio do servidor, e o que foi digitado só está no slot.
  it.each([
    { modo: "Atribuídos", formKeepsEdits: true, kind: "none" },
    { modo: "Explorar", formKeepsEdits: false, kind: "resumable" },
  ])("ir a outro documento e voltar em $modo oferece `$kind`", ({ formKeepsEdits, kind }) => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "digitado" })));
    act(() => result.current.openDocument("doc-2", EMPTY, formKeepsEdits));
    act(() => result.current.openDocument(DOC, EMPTY, formKeepsEdits));
    expect(result.current.recovery.kind).toBe(kind);
    expect(stored()?.draft.answers).toEqual({ q1: "digitado" });
  });

  it("a posse assumida é a do envelope observado, não licença para sobrescrever", () => {
    plant({ writeToken: "tok-de-ontem", draft: snap({ q1: "de ontem" }) });
    const { result } = render();
    // Outra aba toma o slot DEPOIS da nossa leitura: o token observado não vale
    // mais, e o CAS tem de barrar a escrita como antes.
    plant({ writeToken: "de-outra-aba", draft: snap({ q1: "da outra aba" }) });

    act(() => result.current.recordDraft(DOC, snap({ q1: "meu" })));
    flushDebounce();

    expect(stored()?.draft.answers).toEqual({ q1: "da outra aba" });
    expect(result.current.storageAvailable).toBe(false);
  });
});

// Envelope que este build não sabe usar não é trabalho de outra aba: é lixo
// nosso. Tratá-lo como slot tomado o fazia barrar toda escrita seguinte daquele
// documento — o envelope inútil ficava, e o trabalho novo não entrava.
describe("slot inutilizável — lixo nosso não pode barrar trabalho novo", () => {
  it("envelope com identidade discordante é sobrescrito pela edição nova", () => {
    // Gravado NA chave deste documento, mas dizendo pertencer a outro. O `key`
    // explícito importa: sem ele `plant` derivaria a chave do `documentId`
    // divergente e plantaria longe do slot sob teste.
    plant({ key: KEY, documentId: "outro-doc", writeToken: "tok-discordante" });
    const { result } = render();

    act(() => result.current.recordDraft(DOC, snap({ q1: "novo" })));
    flushDebounce();

    expect(stored()?.draft.answers).toEqual({ q1: "novo" });
    expect(stored()?.documentId).toBe(DOC);
  });

  it("envelope de formato MAIOR continua intocado: é de uma aba que sabe mais", () => {
    plant({ formatVersion: CODING_DRAFT_FORMAT_VERSION + 1 });
    const { result } = render();

    act(() => result.current.recordDraft(DOC, snap({ q1: "meu" })));
    flushDebounce();

    const raw = JSON.parse(window.localStorage.getItem(KEY) ?? "{}");
    expect(raw.formatVersion).toBe(CODING_DRAFT_FORMAT_VERSION + 1);
    // E a pesquisadora é avisada de que esta aba não está guardando cópia.
    expect(result.current.storageAvailable).toBe(false);
  });
});

// `hasStoredDraft` responde por uma afirmação que a tela faz à pesquisadora no
// aviso de saída — "elas ficam salvas neste navegador". Por isso a pergunta é
// feita ao STORAGE, e não ao estado em memória: existem três situações em que a
// memória diria "sim" e o navegador não teria nada.
describe("hasStoredDraft — o que sustenta a frase do aviso de saída", () => {
  it("é falso enquanto o debounce não gravou, e verdadeiro depois do flush", () => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));

    // Janela do debounce: há edição em memória e nada no navegador.
    expect(result.current.hasStoredDraft(DOC)).toBe(false);

    act(() => result.current.flushAll());
    expect(result.current.hasStoredDraft(DOC)).toBe(true);
  });

  it("é falso depois de a faixa descartar o rascunho", () => {
    plant();
    const { result } = render();
    expect(result.current.hasStoredDraft(DOC)).toBe(true);
    act(() => { result.current.discardDraft(DOC); });
    expect(result.current.hasStoredDraft(DOC)).toBe(false);
  });

  // O slot existe, mas com a oferta antiga: a edição de agora não está nele.
  it("é falso quando o slot só tem a oferta e a edição nova não pôde ser gravada", () => {
    plant();
    const { result } = render();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("cheio", "QuotaExceededError");
    });
    act(() => result.current.recordDraft(DOC, snap({ q2: "nova" })));
    act(() => result.current.flushAll());
    expect(result.current.hasStoredDraft(DOC)).toBe(false);
  });

  it("é falso quando o navegador não deixa gravar", () => {
    const { result } = render();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("bloqueado", "QuotaExceededError");
    });

    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    flushDebounce();

    expect(result.current.hasStoredDraft(DOC)).toBe(false);
  });

  it("é falso para documento que ninguém editou", () => {
    const { result } = render();
    expect(result.current.hasStoredDraft("doc-nunca-tocado")).toBe(false);
  });

  it("é falso depois do envio confirmado", () => {
    const { result } = render();
    act(() => result.current.recordDraft(DOC, snap({ q1: "a" })));
    flushDebounce();

    act(() => { result.current.submitConfirmed(DOC, snap({ q1: "a" })); });

    // Enviado não é pendente: o aviso nem deve chegar a perguntar por este doc.
    expect(result.current.hasStoredDraft(DOC)).toBe(false);
  });
});
