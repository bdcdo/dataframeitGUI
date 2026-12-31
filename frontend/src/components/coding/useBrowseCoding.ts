"use client";

import { useCallback, useMemo, useRef, useState, type RefObject } from "react";
import { toast } from "sonner";
import { useBrowseDocuments } from "@/hooks/useBrowseDocuments";
import { useDocumentForCoding, type CodingDocument } from "@/hooks/useDocumentForCoding";
import { saveCodingResponse } from "@/hooks/coding-save";
import { notifyDraftRemains, notifySaved } from "@/lib/browser/coding-save-feedback";
import { presentedHashes } from "@/lib/reopened-questions";
import { type CodingDraft } from "./BrowseDocCoder";
import type { SaveConflict } from "./SaveConflictNotice";
import type { CodingSnapshot } from "@/lib/coding-draft";
import type { AssignedDoc, PydanticField } from "@/lib/types";

interface UseBrowseCodingParams {
  projectId: string;
  currentRoundId?: string;
  /** Docs atribuídos — usados para excluir da seleção do modo Explorar. */
  documents: AssignedDoc[];
  /** Schema carregado no formulário — resolve o enunciado da pergunta pendente. */
  fields: PydanticField[];
  mode: "assigned" | "browse";
  docParam: string | null;
  setSubmitting: (value: boolean) => void;
  markDirty: (docId: string) => void;
  markClean: (docId: string) => void;
  recordDraft: (docId: string, draft: CodingSnapshot) => void;
  submitConfirmed: (docId: string, saved: CodingSnapshot) => boolean;
  updateDocParam: (docId: string | null) => void;
}

type RefusedSave = SaveConflict & {
  /** O carregamento em que a recusa aconteceu. */
  source: CodingDocument;
  /** A pessoa decidiu substituir a gravada: o próximo envio parte dela. */
  kept?: boolean;
};

// O envio recusado porque a resposta mudou. Vale enquanto o documento está aberto:
// reaberto, o formulário recomeça do que tinha sido carregado, e a decisão tomada
// sobre o que estava digitado não vale para ele.
function useRefusedSave({
  docId,
  doc,
  markDirty,
  markClean,
  submitConfirmed,
  recordDraft,
  draftRef,
  invalidate,
}: Pick<UseBrowseCodingParams, "markDirty" | "markClean" | "submitConfirmed" | "recordDraft"> & {
  draftRef: RefObject<CodingDraft | null>;
  docId: string | null;
  doc: CodingDocument | null | undefined;
  invalidate: (docId: string) => void;
}) {
  const [refused, setRefused] = useState<RefusedSave | null>(null);
  if (refused && refused.source.document.id !== docId) setRefused(null);

  const active = refused?.source === doc ? refused : null;
  const conflict = active?.kept ? null : active;

  const handleKeepMine = useCallback(() => {
    if (!conflict) return;
    const { source, sent, current } = conflict;
    const { id } = source.document;
    setRefused({ ...conflict, kept: true });
    markDirty(id);
    // Como no modo Atribuídos: a cópia local passa a se medir pela gravada.
    submitConfirmed(id, { answers: current.answers, notes: current.notes });
    recordDraft(id, draftRef.current ?? sent);
  }, [conflict, draftRef, markDirty, submitConfirmed, recordDraft]);

  // Rebuscar o documento remonta o formulário com o que está gravado agora.
  const handleUseSaved = useCallback(() => {
    if (!conflict) return;
    const { source, current } = conflict;
    markClean(source.document.id);
    submitConfirmed(source.document.id, { answers: current.answers, notes: current.notes });
    invalidate(source.document.id);
  }, [conflict, markClean, submitConfirmed, invalidate]);

  return {
    conflict,
    openedVersion: active?.kept ? active.current.version : doc?.version,
    setRefused,
    handleKeepMine,
    handleUseSaved,
  };
}

/**
 * Estado e handlers do modo Explorar. A lista vem de `useBrowseDocuments`, a
 * seleção é derivada do `?doc=` da URL e o conteúdo do doc de
 * `useDocumentForCoding` — nada em `useState`/effect aqui, o que mantém os
 * diagnósticos de browse zerados (PR #257). O estado editável vive no filho
 * keyed `BrowseDocCoder`; este hook só guarda o rascunho num ref, que o envio
 * explícito consome.
 *
 * Cumpre os contratos da #257: `markResponded(id)` (update otimista do contador
 * pós-save), `invalidate(id)` após salvar (anti-staleness do cache de doc) e
 * exposição de `error`/`retry` da lista.
 */
export function useBrowseCoding({
  projectId,
  currentRoundId = "",
  documents,
  fields,
  mode,
  docParam,
  setSubmitting,
  markDirty,
  markClean,
  recordDraft,
  submitConfirmed,
  updateDocParam,
}: UseBrowseCodingParams) {
  const {
    documents: browseDocuments,
    loading: browseLoading,
    error: browseError,
    retry: retryBrowse,
    markResponded,
  } = useBrowseDocuments(projectId, mode === "browse");

  const browseDocId = useMemo(() => {
    if (mode !== "browse" || !docParam) return null;
    // Só docs não-atribuídos entram no modo Explorar (assigned abre em assigned).
    return documents.some((d) => d.id === docParam) ? null : docParam;
  }, [mode, docParam, documents]);

  const {
    doc: browseDoc,
    loading: browseDocLoading,
    invalidate: invalidateBrowseDoc,
  } = useDocumentForCoding(projectId, browseDocId);

  // Rascunho atual reportado pelo BrowseDocCoder. Ref (não estado) para não
  // entrar no render.
  const browseDraftRef = useRef<CodingDraft | null>(null);

  const { conflict, openedVersion, setRefused, handleKeepMine, handleUseSaved } = useRefusedSave({
    docId: browseDocId,
    doc: browseDoc,
    markDirty,
    markClean,
    submitConfirmed,
    recordDraft,
    draftRef: browseDraftRef,
    invalidate: invalidateBrowseDoc,
  });

  // Guarda de reentrância dos saves de browse: impede que um duplo-clique em
  // "Enviar"/"Voltar" dispare save/markResponded duas vezes antes do
  // setSubmitting re-renderizar e desabilitar os botões.
  const browseSavingRef = useRef(false);

  const browseDocInfo = browseDocId
    ? browseDocuments?.find((d) => d.id === browseDocId) ?? null
    : null;

  // Seleção = escrever o ?doc= (os hooks buscam a lista e o doc). Esquece o
  // rascunho EM MEMÓRIA do doc deixado; o keyed `BrowseDocCoder` desmonta e, ao
  // voltar, re-semeia do cache.
  //
  // Até o #608 isto também chamava `markClean`, e era honesto: o Explorar
  // realmente descartava a edição ao trocar de doc, então apagar o sinal dizia a
  // verdade. Com o rascunho local a edição deixou de se perder — ela está no
  // `localStorage` e a faixa a oferece de volta —, e limpar o dirty passaria a
  // afirmar "tudo enviado" sobre trabalho que ninguém enviou. Desde o #608 o
  // dirty é limpo por UM caminho só: escrita confirmada pelo servidor.
  const handleBrowseSelect = useCallback(
    (docId: string) => {
      browseDraftRef.current = null;
      updateDocParam(docId);
    },
    [updateDocParam],
  );

  // Esquece o rascunho em memória ao SAIR do modo Explorar. Pelo mesmo motivo
  // acima, não limpa o dirty: sair do modo não envia nada.
  const discardDraft = useCallback(() => {
    browseDraftRef.current = null;
  }, []);

  // Reportado pelo BrowseDocCoder a cada edição: guarda o rascunho no ref,
  // registra-o na rede local e marca o doc como não enviado.
  const handleDraftChange = useCallback(
    (draft: CodingDraft) => {
      browseDraftRef.current = draft;
      if (browseDocId) {
        markDirty(browseDocId);
        // Diferente do modo Atribuídos, aqui o conteúdo novo chega pronto no
        // callback (o estado vive no filho keyed), então o registro é direto.
        recordDraft(browseDocId, draft);
      }
    },
    [browseDocId, markDirty, recordDraft],
  );

  const handleBrowseSubmit = useCallback(
    async ({ answers, notes }: CodingDraft) => {
      if (!browseDocId || !browseDoc || Object.keys(answers).length === 0) return;
      if (!currentRoundId) {
        toast.error("O projeto não possui uma rodada atual.");
        return;
      }
      if (browseSavingRef.current) return;
      browseSavingRef.current = true;
      setSubmitting(true);
      try {
        const result = await saveCodingResponse(projectId, browseDocId, answers, {
          notes,
          openedVersion,
          expectedRoundId: currentRoundId,
          presentedHashes: presentedHashes(fields),
        });
        if (result.success) {
          markClean(browseDocId);
          const draftRemains = submitConfirmed(browseDocId, { answers, notes });
          notifySaved(result.missingRequiredFields, fields, answers);
          markResponded(browseDocId);
          browseDraftRef.current = null;
          // Save com obrigatórias em aberto mantém o doc ABERTO, pelo mesmo
          // motivo do modo Atribuídos (ver useAssignedCoding): fechá-lo tiraria a
          // tela de baixo do aviso que acabou de pedir para completá-lo. Aqui a
          // invalidação vem sem o `updateDocParam(null)` que a precede no caminho
          // normal — o refetch é desejado, porque reassenta o formulário no que
          // acabou de ser gravado em vez de num seed stale. Devolver a lista é o
          // que faz o painel rolar até a pergunta (#608).
          if (result.missingRequiredFields.length) {
            invalidateBrowseDoc(browseDocId);
            return result.missingRequiredFields;
          }
          // Mesma razão do modo Atribuídos: fechar levaria a faixa junto.
          if (draftRemains) {
            notifyDraftRemains();
            invalidateBrowseDoc(browseDocId);
            return;
          }
          // Zera o ?doc= ANTES de invalidar: com browseDocId já null o hook não
          // refetcha o doc que estamos deixando (evita refetch/flicker). A
          // invalidação garante que reabri-lo na sessão reflita o que foi salvo
          // (sem isto, o seed ficaria stale).
          updateDocParam(null);
          invalidateBrowseDoc(browseDocId);
        } else {
          toast.error(result.error);
          if (result.current) {
            setRefused({
              sent: { answers, notes },
              current: result.current,
              source: browseDoc,
            });
          }
        }
      } finally {
        // Mesmo com a rejeição de transporte normalizada pelo adapter, o
        // `finally` evita prender o formulário se um efeito posterior falhar.
        setSubmitting(false);
        browseSavingRef.current = false;
      }
    },
    [
      browseDocId,
      browseDoc,
      openedVersion,
      setRefused,
      projectId,
      currentRoundId,
      fields,
      markClean,
      submitConfirmed,
      markResponded,
      invalidateBrowseDoc,
      updateDocParam,
      setSubmitting,
    ],
  );

  // "Voltar" apenas volta. Até o #608 este caminho autosalvava o rascunho sujo
  // antes de navegar; a gravação sumia junto com o resto do autosave, e com ela
  // saíram `markResponded` e `invalidateBrowseDoc` — ambos existiam só para
  // reagir a essa escrita. Manter qualquer um dos dois aqui seria mentir sobre o
  // servidor: o doc NÃO foi respondido e o cache NÃO ficou stale, porque nada
  // foi gravado. O conteúdo continua no rascunho local e o doc segue marcado
  // como não enviado.
  //
  // A guarda de reentrância permanece: um "Voltar" durante um submit em voo
  // ainda zeraria a URL e o rascunho no meio do save.
  const handleBrowseBack = useCallback(() => {
    if (browseSavingRef.current) return;
    browseDraftRef.current = null;
    updateDocParam(null);
  }, [updateDocParam]);

  const handleBrowseRandom = useCallback(() => {
    if (!browseDocuments || browseDocuments.length === 0) return;
    const notResponded = browseDocuments.filter(
      (d) => !d.userAlreadyResponded && d.id !== browseDocId,
    );
    const pool =
      notResponded.length > 0
        ? notResponded
        : browseDocuments.filter((d) => d.id !== browseDocId);
    if (pool.length === 0) return;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    handleBrowseSelect(pick.id);
  }, [browseDocuments, browseDocId, handleBrowseSelect]);

  // Retry do doc selecionado (fetch do conteúdo falhou): re-dispara o fetch.
  const retryBrowseDoc = useCallback(() => {
    if (browseDocId) invalidateBrowseDoc(browseDocId);
  }, [browseDocId, invalidateBrowseDoc]);

  return {
    browseDocuments,
    browseLoading,
    browseError,
    retryBrowse,
    browseDoc,
    browseDocLoading,
    browseDocId,
    browseDocInfo,
    handleBrowseSelect,
    handleBrowseSubmit,
    handleBrowseBack,
    handleBrowseRandom,
    handleDraftChange,
    discardDraft,
    retryBrowseDoc,
    conflict,
    handleKeepMine,
    handleUseSaved,
  };
}
