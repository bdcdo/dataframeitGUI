/**
 * Começo do `llm_error` de toda resposta do LLM com pergunta sem resposta.
 *
 * Cópia de `_COVERAGE_ERROR_PREFIX` (backend/services/llm_runner.py), amarrada
 * por teste. `is_partial` sozinho não serve: só marca a resposta abaixo do
 * limite de cobertura, que fica fora da Comparação. E `llm_error` preenchido
 * também não: resposta íntegra antiga guarda ali o "Sucesso após N retry(s)"
 * (corrigido no #881).
 */
export const COVERAGE_ERROR_PREFIX = "cobertura";

/** Se o LLM deixou sem resposta alguma pergunta que se aplicava ao documento. */
export function hasMissingAnswers(response: {
  is_partial: boolean;
  llm_error: string | null;
}): boolean {
  return (
    response.is_partial ||
    (response.llm_error?.startsWith(COVERAGE_ERROR_PREFIX) ?? false)
  );
}
