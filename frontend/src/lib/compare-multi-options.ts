// Regra das "opções comparáveis" de um campo `multi`.
//
// Só as marcas importam para a concordância, inclusive as de opções removidas
// do schema (#484). A grade exibe também as opções que ninguém marcou.
//
// Duas marcas são a mesma opção pela regra dos outros tipos (`normalizeText`):
// "Outro: Ministério da Saúde" e "Outro: ministerio da saude" concordam.
import { accentedSpelling } from "@/lib/accented-spelling";
import { groupBy, normalizeText } from "@/lib/utils";

/** A identidade de uma opção marcada. */
export const multiOptionKey = normalizeText;

const markedOptions = (answer: unknown): string[] =>
  Array.isArray(answer) ? answer.filter((option) => typeof option === "string") : [];

// As chaves das opções marcadas. Valor não-array (ou ausente) vira conjunto
// vazio: é "não marcou nada", não um erro.
export function multiSelectionSet(answer: unknown): Set<string> {
  return new Set(markedOptions(answer).map(multiOptionKey));
}

// União das opções do schema com as efetivamente marcadas. Preserva a ordem e a
// grafia do schema e acrescenta as demais na ordem em que aparecem, na grafia
// mais acentuada. Assim as opções atuais mantêm a posição (e, na UI, o atalho
// numérico) e as fora do schema entram no fim.
//
// O resultado é sem repetição mesmo quando o schema traz uma opção duplicada:
// a UI usa a opção como `key` de lista, e duas linhas com a mesma key seriam
// um erro de render por causa de um schema mal montado.
export function comparableMultiOptions(options: string[], answers: readonly unknown[]): string[] {
  const inSchema = new Map<string, string>();
  for (const option of options) {
    if (!inSchema.has(multiOptionKey(option))) inSchema.set(multiOptionKey(option), option);
  }
  const outside = groupBy(
    answers.flatMap(markedOptions).filter((option) => !inSchema.has(multiOptionKey(option))),
    multiOptionKey,
  );
  return [
    ...inSchema.values(),
    ...[...outside.values()].map(([first, ...others]) => accentedSpelling(first, others)),
  ];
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
