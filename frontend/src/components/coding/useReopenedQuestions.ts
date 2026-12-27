import { useMemo, useState } from "react";
import { isFieldAnswered, missingRequiredHumanFields } from "@/lib/coding-completeness";
import { isFieldVisible } from "@/lib/conditional";
import { formatAnswerDisplay } from "@/lib/format-answer";
import { resolveRequired } from "@/lib/pydantic-field";
import { stableStringify } from "@/lib/schema-utils";
import type { PydanticField } from "@/lib/types";

/** A codificação enviada em que perguntas alteradas voltaram a ficar em aberto. */
export interface ReopenedCoding {
  /** Por pergunta em aberto, a resposta anterior como foi gravada. */
  previousAnswers: Record<string, unknown>;
  /** O que o formulário mostrou ao abrir. */
  savedAnswers: Record<string, unknown>;
  confirmed: ReadonlySet<string>;
  onConfirm: (fieldName: string, confirmed: boolean) => void;
}

const sameAnswer = (a: unknown, b: unknown) => stableStringify(a ?? null) === stableStringify(b ?? null);

function previousAnswerText({ subfields }: PydanticField, answer: unknown): string {
  if (!subfields || typeof answer !== "object" || answer === null) return formatAnswerDisplay(answer);
  const byKey = answer as Record<string, unknown>;
  return subfields.map(({ key, label }) => `${label}: ${formatAnswerDisplay(byKey[key])}`).join("; ");
}

/**
 * O recorte da tela quando só as perguntas alteradas estão em aberto: elas, as
 * que faltavam, as que a nova resposta fez aparecer e as que a pessoa mexeu. As outras ficam a um clique.
 */
export function useReopenedQuestions(
  visibleFields: PydanticField[],
  answers: Record<string, unknown>,
  reopened: ReopenedCoding | undefined,
  readOnly: boolean,
) {
  const [showsAll, setShowsAll] = useState(false);

  const openFields = useMemo(() => {
    if (!reopened) return visibleFields;
    const { previousAnswers, savedAnswers } = reopened;
    const missing = new Set(missingRequiredHumanFields(visibleFields, savedAnswers).map((f) => f.name));
    return visibleFields.filter(
      (field) =>
        Object.hasOwn(previousAnswers, field.name) ||
        missing.has(field.name) ||
        !isFieldVisible(field, savedAnswers) ||
        !sameAnswer(answers[field.name], savedAnswers[field.name]),
    );
  }, [visibleFields, answers, reopened]);

  const isChanged = (field: PydanticField) =>
    !!reopened && !sameAnswer(answers[field.name], reopened.savedAnswers[field.name]);
  const canConfirm = (field: PydanticField) =>
    !resolveRequired(field.required) || isFieldAnswered(field, answers[field.name]);

  // Trocar a resposta ou confirmá-la resolve; a em branco cai na régua das
  // obrigatórias.
  const toReview = reopened
    ? visibleFields
        .filter(
          (field) =>
            Object.hasOwn(reopened.previousAnswers, field.name) &&
            !isChanged(field) &&
            !(reopened.confirmed.has(field.name) && canConfirm(field)),
        )
        .map((field) => field.name)
    : NOTHING;
  // A lista entra em dependências de callback: a identidade sai do conteúdo.
  const toReviewKey = JSON.stringify(toReview);
  const stableToReview = useMemo(() => JSON.parse(toReviewKey) as string[], [toReviewKey]);

  /** O que muda no card da pergunta em aberto; nada nas outras. */
  const reopenedCardProps = (field: PydanticField) =>
    reopened && Object.hasOwn(reopened.previousAnswers, field.name)
      ? {
          isAnswered: !stableToReview.includes(field.name) && isFieldAnswered(field, answers[field.name]),
          previousAnswer: previousAnswerText(field, reopened.previousAnswers[field.name]),
          isChanged: isChanged(field),
          isConfirmed: reopened.confirmed.has(field.name),
          canConfirm: !readOnly && canConfirm(field),
          onConfirm: reopened.onConfirm,
        }
      : undefined;

  const shownFields = showsAll ? visibleFields : openFields;
  return {
    shownFields,
    // Arrastar num recorte da lista não diz a ordem do formulário inteiro.
    isOrderLocked: readOnly || shownFields.length !== visibleFields.length,
    hiddenCount: visibleFields.length - openFields.length,
    showsAll,
    setShowsAll,
    reopenedCardProps,
    toReview: stableToReview,
  };
}

const NOTHING: string[] = [];
