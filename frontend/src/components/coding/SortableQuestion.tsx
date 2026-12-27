"use client";

import { memo } from "react";
import { FieldRenderer } from "@/components/shared/FieldRenderer";
import { Check, GripVertical } from "lucide-react";
import { cn } from "@/lib/utils";
import { FieldHeaderLabel } from "@/components/shared/FieldHeaderLabel";
import type { PydanticField } from "@/lib/types";
import { resolveRequired } from "@/lib/pydantic-field";
import { ReopenedNotice, type ConfirmKeeps } from "./ReopenedNotice";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

// Fora do arraste, o card muda de cor na hora ao ser respondido ou destacado. Sem
// este valor inline valeria o `transition-colors` da classe, com 150 ms de atraso.
const NO_TRANSITION = "transform 0ms linear";

interface SortableQuestionProps {
  field: PydanticField;
  index: number;
  isHighlighted: boolean;
  isAnswered: boolean;
  answerValue: unknown;
  onAnswer: (fieldName: string, value: unknown) => void;
  setRef: (index: number, el: HTMLDivElement | null) => void;
  draggable: boolean;
  /** Presente quando a pergunta mudou e voltou a ficar em aberto. */
  previousAnswer?: string;
  isChanged?: boolean;
  isConfirmed?: boolean;
  confirmKeeps?: ConfirmKeeps;
  onConfirm?: (fieldName: string, confirmed: boolean) => void;
}

/**
 * Memoizado: responder uma pergunta redesenha só o card dela. Depende de `onAnswer`,
 * `setRef` e dos contextos do dnd-kit manterem a identidade entre renders (ver
 * `sortableIds` em `QuestionsPanel` e as opções dos sensores em `useQuestionReorder`).
 */
export const SortableQuestion = memo(function SortableQuestion({
  field,
  index,
  isHighlighted,
  isAnswered,
  answerValue,
  onAnswer,
  setRef,
  draggable,
  previousAnswer,
  isChanged = false,
  isConfirmed = false,
  confirmKeeps,
  onConfirm,
}: SortableQuestionProps) {
  const sortable = useSortable({ id: field.name, disabled: !draggable });
  const style = draggable
    ? {
        transform: CSS.Transform.toString(sortable.transform),
        transition: sortable.transition ?? NO_TRANSITION,
        opacity: sortable.isDragging ? 0.5 : 1,
      }
    : undefined;

  return (
    <div
      ref={(el) => {
        setRef(index, el);
        if (draggable) sortable.setNodeRef(el);
      }}
      style={style}
      className={cn(
        "border-l-2 pl-4 py-1.5 rounded-r-md transition-colors",
        isHighlighted && !isConfirmed
          ? "border-l-destructive bg-destructive/10"
          : isAnswered
            ? "border-brand"
            : "border-muted",
      )}
    >
      <div className="flex items-start gap-1.5">
        {draggable && (
          <button
            type="button"
            className={cn(
              "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground touch-none",
              sortable.isDragging ? "cursor-grabbing" : "cursor-grab",
            )}
            aria-label="Arrastar para reordenar pergunta"
            {...sortable.attributes}
            {...sortable.listeners}
          >
            <GripVertical className="size-3.5" />
          </button>
        )}
        {/* `data-question-body` marca o corpo da resposta (label + controle),
            irmão do drag-handle. A validação de submit foca o primeiro controle
            focável DENTRO deste container, para o cursor cair na pergunta
            pendente e não no botão de reordenar (que precede o corpo no card). */}
        <div className="flex-1 min-w-0" data-question-body>
          <FieldHeaderLabel
            prefix={`${index + 1}.`}
            helpText={field.help_text}
            className="mb-1.5"
          >
            {field.description}
            {!resolveRequired(field.required) && (
              <span className="text-xs text-muted-foreground font-normal">(opcional)</span>
            )}
            {isAnswered && <Check className="size-3.5 text-brand shrink-0" />}
          </FieldHeaderLabel>
          {previousAnswer !== undefined && onConfirm && (
            <ReopenedNotice
              previousAnswer={previousAnswer}
              isChanged={isChanged}
              isConfirmed={isConfirmed}
              confirmKeeps={confirmKeeps}
              onConfirm={(confirmed) => onConfirm(field.name, confirmed)}
            />
          )}
          <FieldRenderer
            field={field}
            value={answerValue ?? null}
            onChange={(value) => onAnswer(field.name, value)}
          />
        </div>
      </div>
    </div>
  );
});
