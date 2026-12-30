// Respostas que só diferem em acento, maiúscula ou espaço são a mesma
// (`normalizeText`). Aqui se escolhe qual grafia representa todas.
import { isSubfieldRecord } from "@/lib/subfield-value";
import { normalizeText } from "@/lib/utils";

const accentCount = (text: string): number => text.normalize("NFD").match(/\p{M}/gu)?.length ?? 0;

/** A grafia com mais acentos; no empate, a primeira. */
export function accentedSpelling(first: string, others: readonly string[]): string {
  return others.reduce((best, other) => (accentCount(other) > accentCount(best) ? other : best), first);
}

/**
 * `answer` com cada texto na grafia que representa as de mesmo conteúdo entre
 * `answers`: a que é opção da pergunta, senão a mais acentuada. A opção vem antes
 * porque o domínio do veredito e as condições comparam o texto exato. Em lista e
 * em subcampos, item a item. Outros tipos voltam como estão.
 */
export function withAccentedSpelling(
  answer: unknown,
  answers: readonly unknown[],
  options: readonly string[] | null | undefined,
): unknown {
  if (isSubfieldRecord(answer)) {
    const groups = answers.filter(isSubfieldRecord);
    return Object.fromEntries(
      Object.entries(answer).map(([key, value]) => [
        key,
        withAccentedSpelling(value, groups.map((group) => group[key]), null),
      ]),
    );
  }
  const texts = [...new Set(answers.flat().filter((item) => typeof item === "string"))];
  const spelled = (item: unknown): unknown => {
    if (typeof item !== "string") return item;
    if (texts.every((text) => text === item)) return item;
    const key = normalizeText(item);
    const same = [item, ...texts.filter((text) => normalizeText(text) === key)];
    return same.find((text) => options?.includes(text)) ?? accentedSpelling(item, same);
  };
  return Array.isArray(answer) ? answer.map(spelled) : spelled(answer);
}
