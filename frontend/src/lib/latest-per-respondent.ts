// `is_latest` é por rodada: a mesma pessoa pode ter uma resposta vigente em cada
// uma, quando a troca de rodada não arquivou a anterior. A Comparação e o Gabarito usam só a
// mais recente de cada pessoa (docs/UI.md); as anteriores seguem no banco e no
// arquivo exportado.
import { respondentKey } from "@/lib/compare-types";
import { isSubmittedResponse } from "@/lib/compare-version";

interface RespondentResponse {
  id: string;
  document_id: string;
  respondent_id?: string | null;
  is_partial: boolean;
  created_at: string;
}

/**
 * De cada respondente em cada documento, a resposta que vale: a enviada mais
 * recente. O rascunho só representa quem não enviou nenhuma. Mantém a ordem.
 */
export function latestPerRespondent<R extends RespondentResponse>(responses: readonly R[]): R[] {
  const latest = new Map<string, R>();
  for (const response of responses) {
    const key = keyOf(response);
    const current = latest.get(key);
    if (!current || supersedes(response, current)) latest.set(key, response);
  }
  return responses.filter((response) => latest.get(keyOf(response)) === response);
}

const keyOf = (response: RespondentResponse) => `${response.document_id}|${respondentKey(response)}`;

function supersedes(a: RespondentResponse, b: RespondentResponse): boolean {
  if (isSubmittedResponse(a) !== isSubmittedResponse(b)) return isSubmittedResponse(a);
  // Edição não muda `created_at`: corrigir a rodada antiga não a torna a mais recente.
  const elapsed = Date.parse(a.created_at) - Date.parse(b.created_at);
  return elapsed === 0 ? a.id > b.id : elapsed > 0;
}
