"use client";

import { useCallback, useRef, useState } from "react";
import {
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
} from "@/components/ui/resizable";
import { StableDocumentReader } from "@/components/shared/StableDocumentReader";
import { QuestionsPanel, type OutOfScopeConfig } from "./QuestionsPanel";
import { useVisibleAnswers } from "./useVisibleAnswers";
import type { CodingSubmitVerdict } from "./useQuestionValidation";
import { FullscreenNav } from "@/components/shared/FullscreenNav";
import { clearHiddenConditionalAnswers } from "@/lib/conditional";
import type { CodingDocument } from "@/hooks/useDocumentForCoding";
import type { PydanticField } from "@/lib/types";

/**
 * Rascunho editável de codificação (respostas + nota), reportado pelo
 * `BrowseDocCoder` para cima e usado pelo container para o envio explícito e
 * para o rascunho local (#608).
 */
export interface CodingDraft {
  answers: Record<string, unknown>;
  notes: string;
}

// Props que o container repassa INALTERADAS ao coder. Declaradas uma vez e
// reusadas por `BrowseCodingView`, que apenas as encaminha: manter as duas
// listas à mão fazia as assinaturas divergirem a cada campo novo, e era
// duplicação real (o gate do fallow a flagrou).
export interface ForwardedCodingProps {
  fields: PydanticField[];
  submitting: boolean;
  readOnly: boolean;
  isFullscreen: boolean;
  /** Título exibido na barra de fullscreen. */
  title: string;
  responseCount: number;
  onToggleFullscreen: () => void;
  onReorder: (newOrder: string[]) => void;
  /** Dispara o envio; o container faz o `saveResponse` + coordenação. O retorno
   *  é o veredito do servidor e precisa chegar ao `QuestionsPanel` — ver
   *  `CodingSubmitVerdict`. */
  onSubmit: (draft: CodingDraft) => CodingSubmitVerdict;
  /** Reporta o rascunho atual para cima (rascunho local + dirty tracking). */
  onDraftChange: (draft: CodingDraft) => void;
  outOfScope?: OutOfScopeConfig;
}

interface BrowseDocCoderProps extends ForwardedCodingProps {
  /** Documento já carregado (texto + respostas/notas iniciais). */
  doc: CodingDocument;
}

interface TypedDraftParams extends Pick<BrowseDocCoderProps, "fields" | "submitting" | "onDraftChange"> {
  initial: CodingDraft;
}

function useTypedDraft({ initial, fields, submitting, onDraftChange }: TypedDraftParams) {
  // Tudo o que foi digitado, inclusive numa condicional que outra resposta
  // escondeu: se a opção voltar, o texto volta. O painel, o rascunho e o envio
  // recebem `clearHiddenConditionalAnswers` disto, como no modo Atribuídos.
  const [typedAnswers, setTypedAnswers] = useState<Record<string, unknown>>(
    () => initial.answers,
  );
  const answers = useVisibleAnswers(fields, typedAnswers);
  const [notes, setNotes] = useState(() => initial.notes);

  // Espelho do rascunho corrente. Lê/escreve sempre o valor atual (não a
  // closure), então edições no mesmo tick não se sobrescrevem e os callbacks
  // ficam estáveis (deps só do callback do pai). O filho é keyed por docId, então
  // o ref reinicia limpo a cada doc junto com o estado.
  const draftRef = useRef<CodingDraft>({ answers: typedAnswers, notes });
  const updateDraft = useCallback(
    (change: Partial<CodingDraft>) => {
      draftRef.current = { ...draftRef.current, ...change };
      const { answers: typed, notes } = draftRef.current;
      onDraftChange({ answers: clearHiddenConditionalAnswers(fields, typed), notes });
    },
    [fields, onDraftChange],
  );

  // Durante um save em voo (`submitting`) a edição congela: o container já tirou
  // o snapshot do rascunho que está salvando e, ao concluir, descarta o draftRef
  // e navega. Sem este guard, teclas digitadas no meio do save atualizariam o
  // draftRef tarde demais e seriam perdidas silenciosamente.
  const handleAnswer = useCallback(
    (fieldName: string, value: unknown) => {
      if (submitting) return;
      const next = { ...draftRef.current.answers, [fieldName]: value };
      setTypedAnswers(next);
      updateDraft({ answers: next });
    },
    [submitting, updateDraft],
  );

  const handleNotesChange = useCallback(
    (next: string) => {
      if (submitting) return;
      setNotes(next);
      updateDraft({ notes: next });
    },
    [submitting, updateDraft],
  );

  return { answers, notes, handleAnswer, handleNotesChange };
}

/**
 * Coder de um único documento do modo Explorar. Filho **keyed por docId** no
 * container: o estado editável é semeado via lazy `useState` a partir do `doc`
 * já carregado (sem `setState` em effect), e remonta limpo a cada doc.
 *
 * Não guarda o doc selecionado em estado no container nem usa effect de
 * deep-link — é o que mantém o `CodingPage` sem estado derivado nem `setState`
 * em effect (o débito de react-doctor que o refactor zera). O rascunho é
 * reportado para cima (`onDraftChange`) para o container registrá-lo no
 * rascunho local e marcar o documento como não enviado.
 */
export function BrowseDocCoder({
  doc,
  fields,
  submitting,
  readOnly,
  isFullscreen,
  title,
  responseCount,
  onToggleFullscreen,
  onReorder,
  onSubmit,
  onDraftChange,
  outOfScope,
}: BrowseDocCoderProps) {
  const { answers, notes, handleAnswer, handleNotesChange } = useTypedDraft({
    initial: { answers: doc.initialAnswers, notes: doc.initialNotes },
    fields,
    submitting,
    onDraftChange,
  });

  // Devolve o que o container devolveu: é este valor que faz o painel rolar até
  // a obrigatória que o servidor ainda vê em aberto (#608).
  const handleSubmit = useCallback(
    () => onSubmit({ answers, notes }),
    [onSubmit, answers, notes],
  );

  return (
    <>
      {isFullscreen && (
        <FullscreenNav
          title={title}
          responseCount={responseCount}
          onExit={onToggleFullscreen}
        />
      )}
      <ResizablePanelGroup className="flex-1">
        <ResizablePanel defaultSize="55%" minSize="25%">
          <StableDocumentReader text={doc.document.text} pdfUrl={doc.document.pdfUrl} />
        </ResizablePanel>
        <ResizableHandle withHandle />
        <ResizablePanel defaultSize="45%" minSize="25%">
          <QuestionsPanel
            fields={fields}
            answers={answers}
            onAnswer={handleAnswer}
            onSubmit={handleSubmit}
            submitting={submitting}
            notes={notes}
            onNotesChange={handleNotesChange}
            readOnly={readOnly}
            onReorder={onReorder}
            outOfScope={outOfScope}
          />
        </ResizablePanel>
      </ResizablePanelGroup>
    </>
  );
}
