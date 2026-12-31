// Resposta íntegra gravada antes do #881 guarda em `llm_error` o "Sucesso após N
// retry(s)" do dataframeit, que não é erro.
const LEGACY_SUCCESS_PREFIX = "dataframeit: Sucesso";

/**
 * Se o LLM deixou sem resposta alguma pergunta que se aplicava ao documento.
 *
 * `is_partial` sozinho não serve: só marca a resposta abaixo do limite de
 * cobertura, que fica fora da Comparação. Acima dele, quem diz o que faltou é
 * `llm_error`, que o backend deixa nulo na resposta completa.
 */
export function hasMissingAnswers(response: {
  is_partial: boolean;
  llm_error: string | null;
}): boolean {
  if (response.is_partial) return true;
  return (
    response.llm_error !== null &&
    !response.llm_error.startsWith(LEGACY_SUCCESS_PREFIX)
  );
}

/** `hasMissingAnswers` como filtro `.or()` do PostgREST (`llm_error` nulo não casa). */
export const MISSING_ANSWERS_FILTER = `is_partial.eq.true,llm_error.not.like."${LEGACY_SUCCESS_PREFIX}*"`;
