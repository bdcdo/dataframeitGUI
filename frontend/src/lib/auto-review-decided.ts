import type { SelfVerdict } from "@/lib/types";

// Vereditos que exigem justificativa do pesquisador: contesta_llm (o arbitro
// precisa do contraponto humano) e ambiguo (o porque vai para o
// project_comments de discussao). Predicado compartilhado entre a UI e a
// validacao server-side de submitAutoReview para evitar drift.
export function verdictRequiresJustification(
  verdict: SelfVerdict | null | undefined,
): boolean {
  return verdict === "contesta_llm" || verdict === "ambiguo";
}

// Um campo da auto-revisao esta "decidido" quando ja foi respondido em sessao
// anterior, ou quando o pesquisador escolheu um verdict local. Excecao:
// contesta_llm e ambiguo so contam como decididos se a justificativa
// obrigatoria estiver preenchida (espelha a validacao server-side de
// submitAutoReview).
//
// Este módulo é puro e client-safe.
export function isAutoReviewFieldDecided(
  alreadyAnswered: boolean,
  choice: SelfVerdict | null | undefined,
  justification: string | undefined,
): boolean {
  if (alreadyAnswered) return true;
  if (choice == null) return false;
  if (verdictRequiresJustification(choice)) return !!justification?.trim();
  return true;
}

/**
 * O que a escolha local julga: o campo, a pergunta e os dois valores. Se um
 * deles muda durante um refresh do RSC, a escolha anterior não migra.
 */
export function choiceKey(
  documentId: string,
  field: { fieldName: string; fieldHash: string | null; humanAnswer: unknown; llmAnswer: unknown },
): string {
  return JSON.stringify([documentId, field.fieldName, field.fieldHash, field.humanAnswer, field.llmAnswer]);
}
