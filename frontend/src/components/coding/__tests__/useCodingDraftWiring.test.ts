// @vitest-environment jsdom
//
// A fiação entre o rascunho local e os dois modos (#608). O que se fixa aqui é a
// regra mais perigosa da feature: um rascunho retomado só pode ser aplicado ao
// documento de onde veio. Aplicar o conteúdo de A sobre o formulário de B não é
// um bug de UI — é fabricar dado de pesquisa, porque o próximo "Enviar" gravaria
// as respostas de A no documento B, sem que nada na tela denunciasse a troca.
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useCodingDraftWiring } from "../useCodingDraftWiring";
import { useDirtyDocs } from "@/hooks/useDirtyDocs";
import type { CodingDraftsApi } from "@/hooks/useCodingDrafts";
import type { CodingDocument } from "@/hooks/useDocumentForCoding";
import type { CodingSnapshot } from "@/lib/coding-draft";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const DRAFT_DE_A: CodingSnapshot = { answers: { q1: "resposta-do-doc-A" }, notes: "nota-A" };

function browseDoc(id: string, answers: Record<string, unknown> = {}): CodingDocument {
  return {
    document: {
      id,
      external_id: `ext-${id}`,
      title: `Doc ${id}`,
      text: `texto-${id}`,
      pdfUrl: null, exclusionPending: null,
    },
    initialAnswers: answers,
    initialNotes: `nota-do-servidor-${id}`,
    version: null,
  };
}

function draftsApi(over: Partial<CodingDraftsApi> = {}): CodingDraftsApi {
  return {
    openDocument: vi.fn(),
    recordDraft: vi.fn(),
    restoreDraft: vi.fn(() => DRAFT_DE_A),
    discardDraft: vi.fn(),
    submitConfirmed: vi.fn(),
    recovery: { kind: "none" },
    storageAvailable: true,
    removedDraftCount: 0,
    ...over,
  } as CodingDraftsApi;
}

// Roda a fiação em modo Explorar, com o doc de browse podendo trocar entre
// renders — que é exatamente o que a seleção no picker faz.
function renderWiring(initialDoc: CodingDocument, over: Partial<CodingDraftsApi> = {}) {
  const drafts = draftsApi(over);
  const view = renderHook(
    ({ doc, loading = false }: { doc: CodingDocument; loading?: boolean }) => {
      const dirtyDocs = useDirtyDocs();
      return useCodingDraftWiring({
        mode: "browse",
        activeDocId: doc.document.id,
        drafts,
        dirtyDocs,
        markDirty: dirtyDocs.markDirty,
        markClean: dirtyDocs.markClean,
        restoreAssignedDraft: vi.fn(),
        browseDocId: doc.document.id,
        browseDoc: loading ? undefined : doc,
        existingAnswers: {},
        existingJustifications: {},
      });
    },
    { initialProps: { doc: initialDoc } as { doc: CodingDocument; loading?: boolean } },
  );
  return { ...view, drafts };
}

describe("useCodingDraftWiring — o rascunho retomado pertence a um documento só", () => {
  it("aplica o rascunho retomado ao documento de onde ele veio", () => {
    const { result } = renderWiring(browseDoc("A"));

    act(() => result.current.handleRestoreDraft());

    expect(result.current.browseDocForCoder?.initialAnswers).toEqual(
      DRAFT_DE_A.answers,
    );
  });

  // ESTE é o caso que fabrica dado. Cenário: retomar em A, escolher B no picker.
  // O `BrowseDocCoder` é keyed por `docId:nonce`, então remonta semeado pelo que
  // a fiação entregar — e entregava o rascunho de A, sem marcar sujeira e sem
  // nenhum sinal na tela. Um clique em "Enviar" gravaria as respostas de A no
  // documento B.
  it("NÃO vaza o rascunho de um documento para o próximo selecionado", () => {
    const docB = browseDoc("B", { q1: "resposta-do-servidor-de-B" });
    const { result, rerender } = renderWiring(browseDoc("A"));

    act(() => result.current.handleRestoreDraft());
    rerender({ doc: docB });

    expect(result.current.browseDocForCoder?.initialAnswers).toEqual({
      q1: "resposta-do-servidor-de-B",
    });
    expect(result.current.browseDocForCoder?.initialNotes).toBe(
      "nota-do-servidor-B",
    );
    // E o conteúdo de A não aparece em lugar nenhum do que B vai semear.
    expect(
      JSON.stringify(result.current.browseDocForCoder?.initialAnswers),
    ).not.toContain("resposta-do-doc-A");
  });

  // O formulário volta com o que o servidor tem, e a faixa oferece o slot, que
  // guarda também o que foi digitado DEPOIS de retomar. Semear de novo o snapshot
  // retomado mostraria uma versão sem essas edições, sem sinal nenhum.
  it("voltar ao documento de origem parte do servidor, com a oferta de volta", () => {
    const docA = browseDoc("A", { q1: "do-servidor-A" });
    const { result, rerender, drafts } = renderWiring(docA);

    act(() => result.current.handleRestoreDraft());
    rerender({ doc: browseDoc("B") });
    rerender({ doc: docA });

    expect(result.current.browseDocForCoder?.initialAnswers).toEqual({ q1: "do-servidor-A" });
    expect(drafts.openDocument).toHaveBeenLastCalledWith(
      "A",
      { answers: { q1: "do-servidor-A" }, notes: "nota-do-servidor-A" },
      false,
    );
  });

  // Enviar com obrigatória em aberto mantém o documento e o rebusca. Mutação
  // vermelha: decidir pelo id — o formulário remontaria com o rascunho retomado
  // por cima do que o servidor acabou de gravar, e o próximo envio o regravaria.
  it("documento rebuscado depois do envio não volta a mostrar o rascunho retomado", () => {
    const { result, rerender } = renderWiring(browseDoc("A"));
    act(() => result.current.handleRestoreDraft());
    rerender({ doc: browseDoc("A", { q1: "gravado-depois-de-retomar" }) });
    expect(result.current.browseDocForCoder?.initialAnswers).toEqual({
      q1: "gravado-depois-de-retomar",
    });
  });

  // Mutação vermelha: devolver `drafts.recovery` direto. A faixa de A ficaria na
  // tela durante a carga de B, com "Descartar" já agindo sobre B.
  it("a oferta de um documento não aparece enquanto o seguinte carrega", () => {
    const recovery = { kind: "orphaned" as const, unplaced: [{ name: "q9", value: "x" }] };
    const { result, rerender } = renderWiring(browseDoc("A"), { recovery });
    expect(result.current.recovery).toBe(recovery);
    rerender({ doc: browseDoc("B"), loading: true });
    expect(result.current.recovery).toEqual({ kind: "none" });
  });

  it.each([
    ["sem edição na tela, descartar apaga também o indicador", false],
    ["com edição na tela, descartar mantém o indicador", true],
  ])("%s", (_name, stillEdited) => {
    const { result } = renderWiring(browseDoc("A"), { discardDraft: vi.fn(() => stillEdited) });
    act(() => result.current.handleRestoreDraft());
    expect(result.current.activeDocUnsent).toBe(true);
    act(() => result.current.handleDiscardDraft());
    expect(result.current.activeDocUnsent).toBe(stillEdited);
  });
});
