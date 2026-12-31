// Lógica pura do valor inicial das escolhas do MultiOptionReview.
// Vive em lib/ (e não no componente) para que o arquivo de componente só
// exporte componentes — requisito do Fast Refresh — e para ser testável
// isoladamente, junto dos demais utilitários puros de comparação.

import { multiOptionKey, multiSelectionSet } from "@/lib/compare-multi-options";

/** O veredito de `multi` votado na grade, o JSON `{opção: bool}`; `null` se não é. */
export function parseExistingMultiVerdict(
  verdict: string | undefined,
): Record<string, boolean> | null {
  if (!verdict || !verdict.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(verdict);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, boolean>;
    }
  } catch {
    // legacy string verdict — ignore
  }
  return null;
}

/** O que cada respondente marcou numa opção da grade. */
export interface OptionStat {
  option: string;
  selectedCount: number;
  totalRespondents: number;
}

/** Se uns marcaram a opção e outros não. */
export function isDisputed({ selectedCount, totalRespondents }: OptionStat): boolean {
  return selectedCount > 0 && selectedCount < totalRespondents;
}

/**
 * O valor de cada opção antes de o revisor mexer: o do veredito dele, senão o das
 * respostas quando são unânimes. A opção em disputa fica sem valor (`undefined`),
 * para que a decisão seja de quem revisa, e não da maioria (docs/UI.md).
 */
export function startingChoices(
  verdict: string | undefined,
  optionStats: readonly OptionStat[],
): Record<string, boolean | undefined> {
  const saved = Object.entries(parseExistingMultiVerdict(verdict) ?? {});
  const decided = multiSelectionSet(saved.map(([option]) => option));
  const marked = multiSelectionSet(saved.flatMap(([option, value]) => (value ? [option] : [])));
  return Object.fromEntries(
    optionStats.map((stat) => {
      const key = multiOptionKey(stat.option);
      if (decided.has(key)) return [stat.option, marked.has(key)];
      return [stat.option, isDisputed(stat) ? undefined : stat.selectedCount > 0];
    }),
  );
}
