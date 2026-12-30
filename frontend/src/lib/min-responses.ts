// "Mínimo de codificações para entrar na fila de comparação"
// (`projects.min_responses_for_comparison`): em que modo ele vale, o que
// aceita e o que vale no lugar dele. Puro.

const DEFAULT_MIN_HUMANS = 2;

/** O único modo em que a coordenação escolhe o mínimo. */
export function usesMinResponses(mode: string | null | undefined): boolean {
  return mode === "compare_humans";
}

/**
 * Codificações humanas que um documento precisa ter para entrar na fila e no
 * sorteio de comparação. Fonte única dos dois: com réguas diferentes, o
 * sorteio distribuiria documento que a fila esconde. Em `compare_llm` a segunda
 * resposta é a do LLM.
 */
export function comparisonMinHumans(mode: string | null | undefined, configured: number): number {
  if (mode === "compare_llm") return 1;
  return usesMinResponses(mode) ? Math.max(1, configured) : DEFAULT_MIN_HUMANS;
}

/**
 * O piso de respostas do Gabarito exportado (`AssembleInput.minResponses`).
 * Fora de `compare_humans` a tela não mostra o mínimo, e um valor alto que
 * sobrou de lá não pode barrar consenso. O que já está abaixo de 2 continua
 * valendo, para o arquivo do projeto não mudar.
 */
export function gabaritoMinResponses(
  mode: string | null | undefined,
  configured: number | null | undefined,
): number {
  const min = configured || DEFAULT_MIN_HUMANS;
  return usesMinResponses(mode) ? min : Math.min(min, DEFAULT_MIN_HUMANS);
}

/** O maior mínimo aceito. Projeto com um membro só ainda aceita o padrão. */
export function maxMinResponses(memberCount: number): number {
  return Math.max(DEFAULT_MIN_HUMANS, memberCount);
}

/** O que há de errado com o mínimo pedido, ou `null`. Vale no formulário e na action. */
export function minResponsesError(value: number, memberCount: number): string | null {
  const max = maxMinResponses(memberCount);
  if (Number.isInteger(value) && value >= DEFAULT_MIN_HUMANS && value <= max) return null;
  return max === DEFAULT_MIN_HUMANS
    ? "O mínimo só pode ser 2 enquanto o projeto tiver até 2 membros."
    : `O mínimo deve ser um número inteiro de 2 a ${max}, o total de membros do projeto.`;
}
