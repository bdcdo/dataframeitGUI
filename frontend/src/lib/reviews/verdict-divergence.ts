// A divergência entre revisores de uma célula, como o Gabarito e o export a
// contam: o veredito que vale e os que dizem outra coisa, cada um com autor,
// papel e data. Quem decide é `resolveValidCells`; aqui só entra a apresentação.
import { formatDate } from "@/lib/date-format";
import { formatVerdictDisplay } from "@/lib/reviews/verdict-format";
import type { CellDecision, OrderableReview, ReviewerRole } from "@/lib/review-validity";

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

const ROLE_LABELS: Record<ReviewerRole, string> = {
  coordenador: "coordenador",
  pesquisador: "pesquisador",
};

/** `undefined` quando ninguém diverge do veredito que vale. */
export function verdictDivergence<R extends AttributedReview>(
  { review, overruled }: CellDecision<R>,
  fieldType: string,
  reviewerNames: ReadonlyMap<string, string>,
): VerdictDivergence | undefined {
  if (overruled.length === 0) return undefined;
  const attributed = (r: R): AttributedVerdict => ({
    reviewId: r.id,
    verdict: formatVerdictDisplay(r.verdict, fieldType) || "(em branco)",
    author: authorOf(r, reviewerNames),
  });
  return { applied: attributed(review), overruled: overruled.map(attributed) };
}

// A RLS de `profiles` só mostra colegas de projeto: quem saiu dele, ou não
// preencheu o nome, não tem nome a mostrar.
function authorOf(review: AttributedReview, names: ReadonlyMap<string, string>): string {
  const name = (review.reviewer_id && names.get(review.reviewer_id)) || "revisor sem nome";
  const role = review.reviewer_role ? ROLE_LABELS[review.reviewer_role] : "papel desconhecido";
  return `${name} (${role}, ${formatDate(review.decided_at)})`;
}
