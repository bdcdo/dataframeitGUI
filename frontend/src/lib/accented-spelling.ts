// Respostas que só diferem em acento, maiúscula ou espaço são a mesma
// (`normalizeText`). Aqui se escolhe qual grafia representa todas.
import { normalizeText } from "@/lib/utils";

const accentCount = (text: string): number => text.normalize("NFD").match(/\p{M}/gu)?.length ?? 0;

/** A grafia com mais acentos; no empate, a primeira. */
export function accentedSpelling(first: string, others: readonly string[]): string {
  return others.reduce((best, other) => (accentCount(other) > accentCount(best) ? other : best), first);
}

/**
 * `answer` com cada texto na grafia mais acentuada que a mesma resposta tem entre
 * `answers`. Em lista, item a item. Outros tipos voltam como estão.
 */
export function withAccentedSpelling(answer: unknown, answers: readonly unknown[]): unknown {
  const texts = answers.flat().filter((item) => typeof item === "string");
  const accented = (item: unknown): unknown => {
    if (typeof item !== "string") return item;
    const key = normalizeText(item);
    return accentedSpelling(item, texts.filter((text) => normalizeText(text) === key));
  };
  return Array.isArray(answer) ? answer.map(accented) : accented(answer);
}
