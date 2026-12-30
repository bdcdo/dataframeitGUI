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
  const inSchema = new Set(options);
  return [...groupBy([...options, ...answers.flatMap(markedOptions)], multiOptionKey).values()].map(
    ([first, ...others]) => (inSchema.has(first) ? first : accentedSpelling(first, others)),
  );
}

// True quando as respostas marcam as mesmas opções. Sem respostas, concorda
// vacuamente — os chamadores é que aplicam o mínimo de respondentes.
//
// As marcas cruas vêm antes porque o caso comum é serem idênticas, e a fila e o
// export passam aqui por toda célula do projeto.
export function multiAnswersAgree(answers: readonly unknown[]): boolean {
  return (
    sameSets(answers.map((answer) => new Set(markedOptions(answer)))) ||
    sameSets(answers.map(multiSelectionSet))
  );
}

function sameSets([first, ...others]: Set<string>[]): boolean {
  return others.every((other) => other.size === first.size && [...first].every((option) => other.has(option)));
}
