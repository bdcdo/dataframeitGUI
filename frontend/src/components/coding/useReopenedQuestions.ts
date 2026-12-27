import { useMemo, useState } from "react";
import { isFieldAnswered, missingRequiredHumanFields } from "@/lib/coding-completeness";
import { isFieldVisible } from "@/lib/conditional";
import { formatAnswerDisplay } from "@/lib/format-answer";
import { canConfirmAnswer } from "@/lib/reopened-questions";
import { stableStringify } from "@/lib/schema-utils";
import { isSubfieldRecord } from "@/lib/subfield-value";
import type { PydanticField } from "@/lib/types";
import type { ConfirmKeeps } from "./ReopenedNotice";

/** A codificação enviada em que perguntas alteradas voltaram a ficar em aberto. */
export interface ReopenedCoding {
  /** Por pergunta em aberto, a resposta anterior como foi gravada. */
  previousAnswers: Record<string, unknown>;
  /** O que o formulário mostrou ao abrir. */
  savedAnswers: Record<string, unknown>;
  confirmed: ReadonlySet<string>;
  onConfirm: (fieldName: string, confirmed: boolean) => void;
}

const isReopened = ({ previousAnswers }: ReopenedCoding, { name }: PydanticField) =>
  Object.hasOwn(previousAnswers, name);

const isChanged = ({ savedAnswers }: ReopenedCoding, { name }: PydanticField, answers: Record<string, unknown>) =>
  stableStringify(answers[name] ?? null) !== stableStringify(savedAnswers[name] ?? null);

function previousAnswerText({ subfields }: PydanticField, answer: unknown): string {
  if (!subfields || !isSubfieldRecord(answer)) return formatAnswerDisplay(answer);
  return subfields.map(({ key, label }) => `${label}: ${formatAnswerDisplay(answer[key])}`).join("; ");
}

/**
 * O que confirmar grava: a tela já não mostra a opção que saiu da pergunta, e
 * confirmar "a resposta anterior" a apagaria sem aviso.
 */
function whatConfirmKeeps(reopened: ReopenedCoding, field: PydanticField): ConfirmKeeps {
  if (!isChanged(reopened, field, reopened.previousAnswers)) return "all";
  return (reopened.savedAnswers[field.name] ?? null) === null ? "blank" : "part";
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
    const { savedAnswers } = reopened;
    const missing = new Set(missingRequiredHumanFields(visibleFields, savedAnswers).map((f) => f.name));
    return visibleFields.filter(
      (field) =>
        isReopened(reopened, field) ||
        missing.has(field.name) ||
        !isFieldVisible(field, savedAnswers) ||
        isChanged(reopened, field, answers),
    );
  }, [visibleFields, answers, reopened]);

  // Trocar a resposta ou confirmá-la resolve; a em branco cai na régua das
  // obrigatórias.
  const toReview = useMemo(() => {
    if (!reopened) return [];
    return visibleFields
      .filter(
        (field) =>
          isReopened(reopened, field) &&
          !isChanged(reopened, field, answers) &&
          !(reopened.confirmed.has(field.name) && canConfirmAnswer(field, answers[field.name])),
      )
      .map((field) => field.name);
  }, [visibleFields, answers, reopened]);

  /** O que muda no card da pergunta em aberto; nada nas outras. */
  const reopenedCardProps = (field: PydanticField) =>
    reopened && isReopened(reopened, field)
      ? {
          isAnswered: !toReview.includes(field.name) && isFieldAnswered(field, answers[field.name]),
          previousAnswer: previousAnswerText(field, reopened.previousAnswers[field.name]),
          isChanged: isChanged(reopened, field, answers),
          isConfirmed: reopened.confirmed.has(field.name),
          confirmKeeps:
            !readOnly && canConfirmAnswer(field, answers[field.name]) ? whatConfirmKeeps(reopened, field) : undefined,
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
    toReview,
  };
}
