// A divergência entre revisores de uma célula, como o Gabarito e o export a
// contam: o veredito que vale e os que dizem outra coisa, cada um com autor,
// papel e data. Quem escolhe o que vale é `resolveValidCells`.
import { multiSelectionSet, multiSelectionsAgree } from "@/lib/compare-multi-options";
import { formatDate } from "@/lib/date-format";
import {
  cardValueClassKeys,
  currentValueEquivalences,
  equivalenceValueKey,
  type ValueEquivalence,
} from "@/lib/equivalence";
import { verdictSelection, type CellDecision, type OrderableReview } from "@/lib/review-validity";
import { formatCardAnswer } from "@/lib/verdict-display";
import { formatVerdictDisplay } from "@/lib/reviews/verdict-format";
import type { PydanticField } from "@/lib/types";

interface AttributedVerdict {
  reviewId: string;
  verdict: string;
  /** "Ana Lima (coordenador, 22/12/2026)" */
  author: string;
}

export interface VerdictDivergence {
  applied: AttributedVerdict;
  overruled: AttributedVerdict[];
}

interface AttributedReview extends OrderableReview {
  verdict: string;
  reviewer_id?: string | null;
}

/**
 * `undefined` quando ninguém diverge do veredito que vale. `equivalences` são
 * as do projeto: dois vereditos que alguém declarou a mesma resposta não
 * divergem.
 */
export function verdictDivergence<R extends AttributedReview>(
  { field, review, others }: CellDecision<R>,
  equivalences: readonly ValueEquivalence[],
  reviewerNames: ReadonlyMap<string, string>,
): VerdictDivergence | undefined {
  const overruled = others.filter((other) => !sameVerdict(other.verdict, review.verdict, field, equivalences));
  if (overruled.length === 0) return undefined;
  const attributed = (r: R): AttributedVerdict => ({
    reviewId: r.id,
    verdict: formatVerdictDisplay(r.verdict, field.type) || "(em branco)",
    author: authorOf(r, reviewerNames),
  });
  return { applied: attributed(review), overruled: overruled.map(attributed) };
}

// Em `multi` com opções contam as marcadas, porque a grade grava também as
// desmarcadas e o voto em card grava texto; a Comparação não oferece "=" nesse
// tipo. Nos demais, a resposta normalizada ou a mesma classe de equivalência.
function sameVerdict(
  a: string,
  b: string,
  field: PydanticField,
  equivalences: readonly ValueEquivalence[],
): boolean {
  if (field.type === "multi" && field.options?.length) {
    const options = new Set(field.options.map((option) => option.trim()));
    return multiSelectionsAgree(
      [a, b].map((verdict) => multiSelectionSet(verdictSelection(verdict, options))),
    );
  }
  // Na forma do card: o voto pelo teclado já gravou a data parcial crua.
  const [keyA, keyB] = [a, b].map((verdict) => equivalenceValueKey(formatCardAnswer(verdict)));
  if (keyA === keyB) return true;
  const classes = cardValueClassKeys(currentValueEquivalences(equivalences, field));
  return classes.has(keyA) && classes.get(keyA) === classes.get(keyB);
}

// A RLS de `profiles` só mostra membros do projeto: quem saiu dele não tem nome
// a mostrar.
function authorOf(review: AttributedReview, names: ReadonlyMap<string, string>): string {
  const name = (review.reviewer_id && names.get(review.reviewer_id)) || "revisor sem nome";
  return `${name} (${review.reviewer_role ?? "papel desconhecido"}, ${formatDate(review.decided_at)})`;
}
