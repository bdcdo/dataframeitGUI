// O gabarito escolhido ao marcar respostas como equivalentes, na Comparação, é o
// rótulo com que os valores do grupo saem no arquivo. Ver docs/UI.md, "A
// equivalência '=' é de valor".
import { cardValueClassKeys, equivalenceValueKey, type ValueEquivalence } from "@/lib/equivalence";
import { formatCardAnswer } from "@/lib/verdict-display";
import { formatExportValue } from "./format";

// As marcadas antes disto exportam como sempre: aplicar o rótulo a elas mudaria
// valores que os projetos já exportaram.
const LABELS_SINCE = Date.parse("2026-12-31T18:20:00Z");

export interface LabeledEquivalence extends ValueEquivalence {
  /** O texto do gabarito que quem marcou escolheu; nulo quando não há escolha. */
  label: string | null;
}

/**
 * Cada equivalência com o rótulo escolhido nela: o veredito de quem a marcou, no
 * documento em que a marcou, gravado na mesma transação (`submit_compare_verdict`).
 * Se a pessoa muda esse veredito, o rótulo acompanha, e some se o novo for de fora
 * da classe: o grupo volta a sair como antes da regra. Só a Comparação pede a
 * escolha; em Erros LLM e na auto-revisão não há rótulo.
 */
export function withChosenLabels(
  equivalences: readonly ValueEquivalence[],
  reviews: readonly {
    document_id: string;
    field_name: string;
    reviewer_id?: string | null;
    field_hash: string | null;
    verdict: string;
  }[],
): LabeledEquivalence[] {
  const key = (...parts: (string | null | undefined)[]) => parts.join("\u0000");
  const verdicts = new Map(
    reviews.map((r) => [key(r.document_id, r.field_name, r.reviewer_id, r.field_hash), r.verdict]),
  );
  return equivalences.map((e) => {
    const chosen = e.source === "comparacao" && Date.parse(e.created_at ?? "") >= LABELS_SINCE
      ? verdicts.get(key(e.origin_document_id, e.field_name, e.reviewer_id, e.field_hash))
      : undefined;
    return { ...e, label: chosen ?? null };
  });
}

const labelCache = new WeakMap<readonly ValueEquivalence[], Map<string, string>>();

/**
 * O rótulo com que cada valor sai no arquivo, para os valores das classes que têm
 * um. A chave é a do texto do valor, no card (o do veredito) e no arquivo, que
 * diferem em subcampos e data parcial. O rótulo sai na forma do arquivo.
 *
 * Vale a escolha mais recente da classe: juntar dois grupos é escolher de novo,
 * para o grupo inteiro. Desfeita uma equivalência, o rótulo dela sai junto, e cada
 * parte fica com a escolha mais recente que sobrou nela. O rótulo que já não é
 * valor da própria classe não vale.
 */
export function valueLabels(equivalences: readonly LabeledEquivalence[]): ReadonlyMap<string, string> {
  const cached = labelCache.get(equivalences);
  if (cached) return cached;
  const classes = cardValueClassKeys(equivalences);
  const classOf = (text: string) => classes.get(equivalenceValueKey(text));
  const byClass = new Map<string, string>();
  const values = equivalences.flatMap((equivalence) => [equivalence.value_a, equivalence.value_b]);
  const inFile = new Map(values.map((value) => [formatCardAnswer(value), formatExportValue(value).trim()]));
  const newestFirst = equivalences.toSorted(
    (a, b) => compareText(b.created_at ?? "", a.created_at ?? "") || compareText(a.id, b.id),
  );
  for (const { label, value_a } of newestFirst) {
    const classKey = classOf(formatCardAnswer(value_a))!;
    if (label != null && !byClass.has(classKey) && classOf(label) === classKey) {
      byClass.set(classKey, inFile.get(label) ?? label);
    }
  }
  const labels = new Map<string, string>();
  for (const value of values) {
    const label = byClass.get(classOf(formatCardAnswer(value))!);
    if (label === undefined) continue;
    labels.set(equivalenceValueKey(formatCardAnswer(value)), label);
    labels.set(equivalenceValueKey(formatExportValue(value)), label);
  }
  labelCache.set(equivalences, labels);
  return labels;
}

// Ordem do texto cru: o instante do Postgres traz microssegundos, que `Date.parse`
// perderia.
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
