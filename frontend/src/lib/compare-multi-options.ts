// Regra das "opções comparáveis" de um campo `multi`.
//
// Só as marcas importam para a concordância, inclusive as de opções removidas
// do schema (#484). A grade exibe também as opções que ninguém marcou.

// Conjunto de seleção por resposta. Valor não-array (ou ausente) vira conjunto
// vazio: é "não marcou nada", não um erro.
export function multiSelectionSet(answer: unknown): Set<string> {
  const selection = new Set<string>();
  if (Array.isArray(answer)) {
    for (const option of answer) {
      if (typeof option === "string") selection.add(option);
    }
  }
  return selection;
}

export function multiSelectionSets(answers: unknown[]): Set<string>[] {
  return answers.map(multiSelectionSet);
}

// União das opções do schema com as efetivamente marcadas. Preserva a ordem do
// schema e acrescenta as demais na ordem em que aparecem — assim as opções
// atuais mantêm a posição (e, na UI, o atalho numérico) e as fora do schema
// entram no fim.
//
// O resultado é sem repetição mesmo quando o schema traz uma opção duplicada:
// a UI usa a opção como `key` de lista, e duas linhas com a mesma key seriam
// um erro de render por causa de um schema mal montado.
export function comparableMultiOptions(
  options: string[],
  selectionSets: Set<string>[],
): string[] {
  const result = new Set(options);
  for (const selection of selectionSets) {
    for (const option of selection) result.add(option);
  }
  return [...result];
}

// True quando toda opção comparável tem seleção uniforme entre as respostas.
// Sem respostas, concorda vacuamente — os chamadores é que aplicam o mínimo de
// respondentes.
export function multiSelectionsAgree(selectionSets: Set<string>[]): boolean {
  const first = selectionSets[0];
  for (let index = 1; index < selectionSets.length; index++) {
    const current = selectionSets[index];
    if (current.size !== first.size) return false;
    for (const option of first) {
      if (!current.has(option)) return false;
    }
  }
  return true;
}
