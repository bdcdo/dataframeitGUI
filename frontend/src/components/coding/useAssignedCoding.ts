"use client";

import { useCallback, useEffect, useMemo, useReducer, useRef, type Dispatch } from "react";
import { sortByRecent } from "@/lib/coding-sort";
import { saveCodingResponse } from "@/hooks/coding-save";
import { useConfirmedQuestions } from "./useConfirmedQuestions";
import { presentedHashes } from "@/lib/reopened-questions";
import { notifyDraftRemains, notifySaved } from "@/lib/browser/coding-save-feedback";
import { useVisibleAnswers } from "./useVisibleAnswers";
import type { CodingSnapshot } from "@/lib/coding-draft";
import { toast } from "sonner";
import type { SavedCoding, SaveResponseResult } from "@/actions/responses";
import type { SaveConflict } from "./SaveConflictNotice";
import type { CodingSortMode } from "./CodingPage";
import type { AssignedDoc, PydanticField } from "@/lib/types";

/** O que o servidor entregou para a fila, por documento. */
interface ServerCoding {
  existingAnswers: Record<string, Record<string, unknown>>;
  existingJustifications: Record<string, Record<string, unknown>>;
  /** Ver `responseVersion`. Sem a chave, não havia resposta. */
  existingVersions: Record<string, string | null>;
}

/** O conteúdo do formulário e a versão gravada de que ele partiu. */
interface OpenedCoding extends CodingSnapshot {
  version: string | null;
}

const NO_ANSWERS: Record<string, unknown> = {};

export function serverSnapshot(
  { existingAnswers, existingJustifications }: Omit<ServerCoding, "existingVersions">,
  docId: string,
): CodingSnapshot {
  const notes = existingJustifications[docId]?._notes;
  return {
    answers: existingAnswers[docId] ?? NO_ANSWERS,
    notes: typeof notes === "string" ? notes : "",
  };
}

/** O documento aberto. A posição sozinha não serve: o refresh que todo envio
 *  dispara tira o concluído da fila e reordena o resto. Ela só vale quando o
 *  próprio documento saiu da fila. */
interface OpenDoc {
  id: string | undefined;
  index: number;
}

function openAt(docs: AssignedDoc[], index: number): OpenDoc {
  return { id: docs[index]?.id, index };
}

function positionOf(docs: AssignedDoc[], open: OpenDoc): number {
  const found = docs.findIndex((d) => d.id === open.id);
  return found >= 0 ? found : Math.max(0, Math.min(open.index, docs.length - 1));
}

/** O próximo documento que ainda espera envio: primeiro os seguintes ao aberto,
 *  depois, do começo, os que foram pulados. -1 quando não falta nenhum. */
function nextWaitingIndex(
  docs: AssignedDoc[],
  from: number,
  isWaiting: (docId: string) => boolean,
): number {
  const waiting = (d: AssignedDoc, i: number) => i !== from && isWaiting(d.id);
  const ahead = docs.findIndex((d, i) => i > from && waiting(d, i));
  return ahead >= 0 ? ahead : docs.findIndex(waiting);
}

interface AssignedState {
  open: OpenDoc;
  /** Só os documentos editados nesta página. Os demais são lidos das props, que
   *  podem trazer o que foi salvo em outro aparelho. */
  edits: Record<string, OpenedCoding>;
  /** O envio recusado de cada documento, até a pessoa decidir. */
  conflicts: Record<string, SaveConflict>;
  allDone: boolean;
}

/** O que o formulário do documento mostra: a edição desta página ou o servidor. */
function shownSnapshot(
  edits: AssignedState["edits"],
  server: ServerCoding,
  docId: string,
): OpenedCoding {
  return (
    edits[docId] ?? {
      ...serverSnapshot(server, docId),
      version: server.existingVersions[docId] ?? null,
    }
  );
}

function withEdit(state: AssignedState, docId: string, edit: OpenedCoding): AssignedState {
  return { ...state, edits: { ...state.edits, [docId]: edit } };
}

function withoutConflict(state: AssignedState, docId: string): AssignedState {
  const { [docId]: _decided, ...conflicts } = state.conflicts;
  return { ...state, conflicts };
}

type AssignedAction =
  | { type: "answer"; docId: string; server: ServerCoding; field: string; value: unknown }
  | { type: "notes"; docId: string; server: ServerCoding; notes: string }
  // Chegaram respostas novas do servidor: o que já foi enviado volta a sair das props.
  | { type: "serverChanged"; isDirty: (docId: string) => boolean }
  | { type: "open"; open: OpenDoc }
  | { type: "allDone"; value: boolean }
  // Aplicação EXPLÍCITA de um rascunho local (#608), nunca em silêncio: a faixa
  // oferece, a pesquisadora decide.
  | { type: "restoreDraft"; docId: string; server: ServerCoding; draft: CodingSnapshot }
  // O formulário passa a partir desta versão: a que ele acabou de gravar, ou a que a
  // pessoa viu e decidiu substituir.
  | { type: "rebase"; docId: string; server: ServerCoding; version: string | null }
  | { type: "conflict"; docId: string; conflict: SaveConflict }
  | { type: "useSaved"; docId: string; saved: SavedCoding };

function reducer(state: AssignedState, action: AssignedAction): AssignedState {
  switch (action.type) {
    case "answer": {
      // Guarda também o que ficou numa condicional que esta resposta esconde: se a
      // opção voltar, o texto volta. A tela, o rascunho e o envio leem `docAnswers`,
      // que o tira.
      const shown = shownSnapshot(state.edits, action.server, action.docId);
      return withEdit(state, action.docId, {
        ...shown,
        answers: { ...shown.answers, [action.field]: action.value },
      });
    }
    case "notes": {
      const shown = shownSnapshot(state.edits, action.server, action.docId);
      return withEdit(state, action.docId, { ...shown, notes: action.notes });
    }
    case "serverChanged": {
      const pending = <T,>(byDoc: Record<string, T>) =>
        Object.fromEntries(Object.entries(byDoc).filter(([docId]) => action.isDirty(docId)));
      return { ...state, edits: pending(state.edits), conflicts: pending(state.conflicts) };
    }
    case "open":
      // Zerar `allDone` ao trocar de documento é intencional: navegar (◀ ▶) ou
      // trocar a ordenação a partir da tela "Parabéns!" sai dela e reabre o
      // doc para edição (no fluxo antigo o usuário ficava preso até clicar
      // "Explorar mais documentos").
      return { ...state, open: action.open, allDone: false };
    case "allDone":
      return { ...state, allDone: action.value };
    case "restoreDraft":
      // O rascunho não traz versão: ele foi oferecido contra a resposta que está na
      // tela, com a lista do que substitui, e é dela que o envio parte.
      return withEdit(state, action.docId, {
        ...action.draft,
        version: shownSnapshot(state.edits, action.server, action.docId).version,
      });
    case "rebase":
      return withEdit(withoutConflict(state, action.docId), action.docId, {
        ...shownSnapshot(state.edits, action.server, action.docId),
        version: action.version,
      });
    case "conflict":
      return { ...state, conflicts: { ...state.conflicts, [action.docId]: action.conflict } };
    case "useSaved":
      return withEdit(withoutConflict(state, action.docId), action.docId, action.saved);
  }
}

interface UseAssignedCodingParams extends ServerCoding {
  projectId: string;
  currentRoundId?: string;
  documents: AssignedDoc[];
  /** Schema completo — usado para limpar condicionais órfãs ao responder (#252). */
  fields: PydanticField[];
  sortedDocuments: AssignedDoc[];
  codedAtByDoc: Record<string, string>;
  /** Documentos que a própria pessoa sinalizou como fora do escopo: o formulário
   *  fica bloqueado até o coordenador decidir, então não há o que enviar. */
  pendingExclusionByDoc: Record<string, string>;
  initialDocIndex: number;
  setSubmitting: (value: boolean) => void;
  markDirty: (docId: string) => void;
  markClean: (docId: string) => void;
  isDirty: (docId: string | null | undefined) => boolean;
  /** Rede local do #608: registra a edição corrente para o rascunho em
   *  localStorage. O baseline é do hook de rascunho, não daqui. */
  recordDraft: (docId: string, draft: CodingSnapshot) => void;
  /** Devolve o rascunho oferecido para aplicação explícita. */
  restoreDraft: (docId: string) => CodingSnapshot | null;
  /** Chamado quando o servidor confirmou a ESCRITA, inclusive com obrigatória
   *  em aberto. Devolve se sobrou rascunho não enviado — ver `CodingDraftsApi`. */
  submitConfirmed: (docId: string, saved: CodingSnapshot) => boolean;
  /** Reabre em Explorar um documento que saiu da fila. */
  openInBrowse: (docId: string) => void;
  updateDocParam: (docId: string | null) => void;
  setParams: (
    updates: Record<string, string | null>,
    opts?: { scroll?: boolean },
  ) => void;
}

// O que o servidor entregou e o que a tela mostra do documento aberto.
function useShownCoding({
  edits,
  existingAnswers,
  existingJustifications,
  existingVersions,
  docId,
  fields,
}: ServerCoding & {
  edits: AssignedState["edits"];
  docId: string | undefined;
  fields: PydanticField[];
}) {
  const server = useMemo(
    () => ({ existingAnswers, existingJustifications, existingVersions }),
    [existingAnswers, existingJustifications, existingVersions],
  );
  const {
    answers,
    notes: docNotes,
    version: openedVersion,
  } = shownSnapshot(edits, server, docId ?? "");
  const docAnswers = useVisibleAnswers(fields, answers);
  return { server, docAnswers, docNotes, openedVersion };
}

// O rascunho local é registrado a partir do estado já reduzido, não de dentro
// dos handlers: `handleAnswer` despacha e não vê o resultado. O guard de sujeira é
// o que impede que abrir um documento limpo registre o conteúdo do servidor
// como se fosse edição.
function useRecordedDraft({
  docId,
  answers,
  notes,
  isDirty,
  recordDraft,
}: CodingSnapshot &
  Pick<UseAssignedCodingParams, "isDirty" | "recordDraft"> & { docId: string | undefined }) {
  useEffect(() => {
    // react-doctor-disable-next-line react-doctor/no-pass-data-to-parent
    if (!docId || !isDirty(docId)) return;
    // react-doctor-disable-next-line react-doctor/no-pass-data-to-parent
    recordDraft(docId, { answers, notes });
  }, [docId, answers, notes, isDirty, recordDraft]);
}

type SaveRefusal = Extract<SaveResponseResult, { success: false }>;

// O envio recusado do documento aberto e as duas saídas dele, com as confirmações que
// uma delas desfaz.
function useConflictDecision({
  fields,
  docId,
  server,
  conflicts,
  dispatch,
  markDirty,
  markClean,
  submitConfirmed,
  recordDraft,
  shown,
}: Pick<
  UseAssignedCodingParams,
  "fields" | "markDirty" | "markClean" | "submitConfirmed" | "recordDraft"
> & {
    /** O formulário como está na tela. */
    shown: CodingSnapshot;
    docId: string | undefined;
    server: ServerCoding;
    conflicts: AssignedState["conflicts"];
    dispatch: Dispatch<AssignedAction>;
  }) {
  const { confirmedFields, setConfirmed } = useConfirmedQuestions(fields, docId);
  const conflict: SaveConflict | null = conflicts[docId ?? ""] ?? null;
  const { answers: shownAnswers, notes: shownNotes } = shown;

  // Sujo mesmo sem edição: o formulário difere do que está gravado, por decisão da
  // pessoa, e um refresh não pode trocá-lo antes do envio.
  const handleKeepMine = useCallback(() => {
    if (!docId || !conflict) return;
    const { answers, notes, version } = conflict.current;
    dispatch({ type: "rebase", docId, server, version });
    markDirty(docId);
    // A cópia local passa a se medir pela gravada: voltar ao valor de quando o
    // documento abriu ainda é edição.
    submitConfirmed(docId, { answers, notes });
    recordDraft(docId, { answers: shownAnswers, notes: shownNotes });
  }, [docId, conflict, server, dispatch, markDirty, submitConfirmed, recordDraft, shownAnswers, shownNotes]);

  const handleUseSaved = useCallback(() => {
    if (!docId || !conflict) return;
    const { answers, notes } = conflict.current;
    dispatch({ type: "useSaved", docId, saved: conflict.current });
    // A confirmação era da resposta que saiu da tela.
    for (const name of confirmedFields) setConfirmed(name, false);
    markClean(docId);
    submitConfirmed(docId, { answers, notes });
  }, [docId, conflict, dispatch, confirmedFields, setConfirmed, markClean, submitConfirmed]);

  const reportRefusal = useCallback(
    (id: string, { error, current }: SaveRefusal, sent: CodingSnapshot) => {
      toast.error(error);
      if (current) dispatch({ type: "conflict", docId: id, conflict: { sent, current } });
    },
    [dispatch],
  );

  return { confirmedFields, setConfirmed, conflict, reportRefusal, handleKeepMine, handleUseSaved };
}

/**
 * Estado e handlers do modo Atribuídos. Vive no container (chamado por
 * `CodingPage`), então sobrevive à troca de modo Atribuídos↔Explorar.
 *
 * Nenhum handler daqui grava sozinho. Até o #608, navegar ou trocar a ordenação
 * autosalvava o doc sujo (#28); a gravação saiu e o que protege a edição agora é
 * o rascunho local, registrado no effect abaixo.
 */
export function useAssignedCoding({
  projectId,
  currentRoundId = "",
  documents,
  fields,
  sortedDocuments,
  codedAtByDoc,
  existingAnswers,
  existingJustifications,
  existingVersions,
  pendingExclusionByDoc,
  initialDocIndex,
  setSubmitting,
  markDirty,
  markClean,
  isDirty,
  recordDraft,
  restoreDraft,
  submitConfirmed,
  openInBrowse,
  updateDocParam,
  setParams,
}: UseAssignedCodingParams) {
  const [state, dispatch] = useReducer(reducer, undefined, (): AssignedState => ({
    open: openAt(sortedDocuments, initialDocIndex),
    edits: {},
    conflicts: {},
    allDone: false,
  }));

  const { open, edits, conflicts, allDone } = state;
  const docIndex = positionOf(sortedDocuments, open);
  const currentDoc = sortedDocuments[docIndex];
  const docId = currentDoc?.id;
  const { server, docAnswers, docNotes, openedVersion } = useShownCoding({
    edits,
    existingAnswers,
    existingJustifications,
    existingVersions,
    docId,
    fields,
  });

  const {
    confirmedFields,
    setConfirmed,
    conflict,
    reportRefusal,
    handleKeepMine,
    handleUseSaved,
  } = useConflictDecision({
    fields,
    docId,
    server,
    conflicts,
    dispatch,
    markDirty,
    markClean,
    submitConfirmed,
    recordDraft,
    shown: { answers: docAnswers, notes: docNotes },
  });

  // Guarda de reentrância dos saves: liga antes do await e desliga no `finally`.
  // Espelha o `browseSavingRef` do modo Explorar, mas serve a dois
  // propósitos com um só ref síncrono: (1) impede que um duplo-clique em "Enviar"
  // dispare save/toast duas vezes antes do re-render desabilitar o
  // botão; (2) congela a edição enquanto o save está em voo — o container já tirou
  // o snapshot das respostas que está salvando e, ao concluir, navega para o
  // próximo doc; sem o guard, teclas digitadas durante o save editariam o doc já
  // salvo com o snapshot antigo e seriam descartadas na navegação.
  const savingRef = useRef(false);

  // Concluídos que ainda estão na lista porque o refresh do envio não chegou.
  const submittedRef = useRef(new Set<string>());

  // Até aqui a tela segurou o que foi enviado, para não piscar as respostas antigas.
  // Com o envio ainda em voo o documento está sujo, e um refresh pedido antes dele
  // não o descarta.
  useEffect(() => {
    submittedRef.current.clear();
    dispatch({ type: "serverChanged", isDirty });
  }, [server, isDirty]);

  useRecordedDraft({ docId, answers: docAnswers, notes: docNotes, isDirty, recordDraft });

  const handleAnswer = useCallback(
    (fieldName: string, value: unknown) => {
      if (savingRef.current || !docId) return;
      dispatch({ type: "answer", docId, server, field: fieldName, value });
      markDirty(docId);
    },
    [docId, server, markDirty],
  );

  const handleNotesChange = useCallback(
    (notes: string) => {
      if (savingRef.current || !docId) return;
      dispatch({ type: "notes", docId, server, notes });
      markDirty(docId);
    },
    [docId, server, markDirty],
  );

  const handleConfirm = useCallback(
    (fieldName: string, confirmed: boolean) => {
      if (savingRef.current || !docId) return;
      setConfirmed(fieldName, confirmed);
      // Prende o que está na tela: a confirmação vale para esta resposta, e um refresh
      // não pode trocá-la por outra debaixo da marca.
      dispatch({ type: "notes", docId, server, notes: docNotes });
      markDirty(docId);
    },
    [docId, docNotes, server, markDirty, setConfirmed],
  );

  // Aplica o rascunho oferecido pela faixa. Marca sujo porque o conteúdo passa a
  // divergir do servidor — é justamente o que o indicador de "não enviado" e o
  // aviso de saída precisam enxergar.
  const handleRestoreDraft = useCallback(() => {
    if (!docId) return;
    const restored = restoreDraft(docId);
    if (!restored) return;
    dispatch({ type: "restoreDraft", docId, server, draft: restored });
    markDirty(docId);
  }, [docId, server, restoreDraft, markDirty]);

  const handleSubmit = useCallback(async () => {
    if (!currentDoc) return;
    // Confirmar uma opcional em branco já é um envio.
    if (Object.keys(docAnswers).length === 0 && confirmedFields.length === 0) return;
    if (!currentRoundId) {
      toast.error("O projeto não possui uma rodada atual.");
      return;
    }
    if (savingRef.current) return;
    savingRef.current = true;
    setSubmitting(true);
    try {
      const result = await saveCodingResponse(projectId, currentDoc.id, docAnswers, {
        notes: docNotes,
        openedVersion,
        expectedRoundId: currentRoundId,
        presentedHashes: presentedHashes(fields),
        confirmedFields,
      });
      if (!result.success) {
        reportRefusal(currentDoc.id, result, { answers: docAnswers, notes: docNotes });
        return;
      }
      dispatch({ type: "rebase", docId: currentDoc.id, server, version: result.version });
      markClean(currentDoc.id);
      // A escrita aconteceu: o rascunho local virou redundante e o baseline
      // passa a ser o que foi gravado. Vem ANTES do early-return abaixo de
      // propósito — um envio que deixou obrigatória em aberto também gravou.
      const draftRemains = submitConfirmed(currentDoc.id, {
        answers: docAnswers,
        notes: docNotes,
      });
      notifySaved(result.missingRequiredFields, fields, docAnswers);
      // Save com obrigatórias em aberto mantém o pesquisador NO documento:
      // avançar tiraria a tela de baixo do aviso que acabou de pedir para
      // completá-lo, e o doc reapareceria na fila depois — o sintoma que o #519
      // descreve. Só alcançável quando o schema cresceu entre o carregamento do
      // formulário e o envio; fora disso o SubmitBar já cobra a pendência antes
      // do clique, pela mesma régua.
      //
      // Devolver a lista (em vez de só sair) é o que deixa o painel rolar até a
      // pergunta: o veredito trafega pelo retorno do handler, não por um estado
      // paralelo que precisaria ser mantido em sincronia (#608).
      if (result.missingRequiredFields.length) return result.missingRequiredFields;
      submittedRef.current.add(currentDoc.id);
      // Concluído, o documento sai da fila no refresh que o próprio envio dispara, e
      // a faixa que oferece o que sobrou do rascunho iria junto (#633). Explorar é
      // onde documento fora da fila abre.
      if (draftRemains) {
        notifyDraftRemains();
        openInBrowse(currentDoc.id);
        return;
      }
      const nextIndex = nextWaitingIndex(
        sortedDocuments,
        docIndex,
        (id) => !submittedRef.current.has(id) && pendingExclusionByDoc[id] === undefined,
      );
      if (nextIndex >= 0) {
        dispatch({ type: "open", open: openAt(sortedDocuments, nextIndex) });
        // Mantem a URL em sincronia com o doc exibido — sem isso, um refresh
        // apos enviar cai no doc recem-enviado (que no modo "recent" pula para
        // o topo da lista), nao no proximo.
        updateDocParam(sortedDocuments[nextIndex]?.id ?? null);
      } else {
        dispatch({ type: "allDone", value: true });
      }
    } finally {
      // O `finally` garante que `submitting`/o ref não fiquem presos `true` se
      // qualquer efeito posterior ao save falhar. Como `submitting` é estado
      // compartilhado com o modo Explorar, isso congelaria a edição lá até um
      // reload.
      setSubmitting(false);
      savingRef.current = false;
    }
  }, [
    currentDoc,
    docAnswers,
    docNotes,
    openedVersion,
    reportRefusal,
    server,
    confirmedFields,
    fields,
    projectId,
    currentRoundId,
    docIndex,
    sortedDocuments,
    pendingExclusionByDoc,
    updateDocParam,
    markClean,
    submitConfirmed,
    openInBrowse,
    setSubmitting,
  ]);

  // Trocar de documento apenas troca. Até o #608 isto autosalvava o doc sujo —
  // uma gravação que ninguém pediu, que não promovia o assignment a `concluido`
  // e que falhava calada. Agora o conteúdo continua no reducer, o rascunho local
  // o persiste e o doc segue marcado como não enviado: nada se perde, e o que
  // vai ao servidor é só o que a pesquisadora mandou.
  const handleDocNavigate = useCallback(
    (newIndex: number) => {
      const clampedIndex = Math.max(
        0,
        Math.min(newIndex, sortedDocuments.length - 1),
      );
      dispatch({ type: "open", open: openAt(sortedDocuments, clampedIndex) });
      updateDocParam(sortedDocuments[clampedIndex]?.id ?? null);
    },
    [sortedDocuments, updateDocParam],
  );

  // Troca o criterio de ordenacao da navegacao de atribuidos. Ao mudar para
  // "recent", salta direto para o documento codificado mais recentemente — o
  // objetivo da issue #108 e achar em 1 clique o ultimo que o pesquisador
  // mexeu. Ao voltar para "default", mantem o documento atual selecionado.
  const handleSortChange = useCallback(
    (nextSort: CodingSortMode) => {
      const nextDocs =
        nextSort === "recent"
          ? sortByRecent(documents, codedAtByDoc)
          : documents;
      const targetId = nextSort === "recent" ? nextDocs[0]?.id : currentDoc?.id;
      const targetIndex = targetId
        ? nextDocs.findIndex((d) => d.id === targetId)
        : 0;
      dispatch({ type: "open", open: openAt(nextDocs, Math.max(0, targetIndex)) });

      const updates: Record<string, string | null> = {
        sort: nextSort === "default" ? "default" : null,
      };
      if (targetId) updates.doc = targetId;
      setParams(updates, { scroll: false });
    },
    [currentDoc?.id, documents, codedAtByDoc, setParams],
  );

  const resetAllDone = useCallback(
    () => dispatch({ type: "allDone", value: false }),
    [],
  );

  return {
    docIndex,
    currentDoc,
    docAnswers,
    docNotes,
    allDone,
    conflict,
    handleKeepMine,
    handleUseSaved,
    confirmedFields,
    handleAnswer,
    handleConfirm,
    handleNotesChange,
    handleSubmit,
    handleRestoreDraft,
    handleDocNavigate,
    handleSortChange,
    resetAllDone,
  };
}
