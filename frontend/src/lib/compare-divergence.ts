import { isFieldVisible } from "@/lib/conditional";
import {
  answerGroupKeys,
  equivalenceValueKey,
  type ValueEquivalence,
  type ValueEquivalencesByField,
} from "@/lib/equivalence";
import { fieldExistedWhenCoded } from "@/lib/answer-staleness";
import {
  multiSelectionSet,
  multiSelectionsAgree,
} from "@/lib/compare-multi-options";
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";
import { resolveTarget } from "@/lib/pydantic-field";

// O campo entra na Comparacao: o LLM responde e o humano revisa, ou seja,
// `target` resolvido e `all`. Regra unica para a fila de divergencia, o
// gabarito (`comparableFields` em reviews/queries.ts) e as metricas do LLM
// (`isMeasurableField`). O default de `target` sai de `resolveTarget`, nunca de
// uma comparacao local (regra (c2) do CLAUDE.md, issue #500).
export function isComparedField(field: Pick<PydanticField, "target">): boolean {
  return resolveTarget(field.target) === "all";
}

interface ResponseLike {
  id: string;
  answers: Record<string, unknown> | null | undefined;
  // Snapshot per-campo do schema contra o qual a response foi codificada
  // (1 chave por campo existente na época). Quando presente, não-vazio e a
  // chave do campo não está nele, aquele campo não existia quando a response
  // foi codificada — comparar geraria um falso "(vazio)" divergente.
  // Ausente/null/{} = legacy: não dá para inferir, mantém comportamento antigo
  // de incluir a response.
  answerFieldHashes?: AnswerFieldHashes;
}

// Um campo só é comparável numa response quando duas coisas valem: ele já
// existia no schema contra o qual ela foi codificada, e a condição de
// visibilidade dela o mantém à mostra. Fora daí não há resposta para comparar —
// a ausência é do schema ou da condicional, nunca do respondente.
//
// Exportado porque a métrica de erro do LLM precisa do MESMO predicado: a view
// `final_answers` devolve 'consenso' para todo campo sem linha em
// `field_reviews`, e é este filtro que decide quais campos chegam a produzir
// linha. Um gate que só olhasse um dos lados leria "campo inaplicável ao LLM"
// como concordância (ver `hasComparableHumanCoding` em llm-error-metrics.ts).
export function isFieldApplicable(
  field: PydanticField,
  answers: Record<string, unknown> | null | undefined,
  answerFieldHashes: AnswerFieldHashes | undefined,
): boolean {
  if (!fieldExistedWhenCoded(answerFieldHashes, field.name)) return false;
  return isFieldVisible(field, answers ?? {});
}

// Returns the names of fields whose responses diverge.
// `equivalencesByField` maps fieldName -> the project's value equivalences for
// that field (`value_equivalences`). When provided, non-multi fields use
// union-find class keys instead of raw normalized values, fusing equivalent
// answers; only the equivalences of the current question version count.
export function computeDivergentFieldNames(
  fields: PydanticField[],
  responses: ResponseLike[],
  equivalencesByField?: ValueEquivalencesByField,
): string[] {
  const divergent: string[] = [];

  for (const field of fields) {
    if (!isComparedField(field)) continue;

    const applicable = responses.filter((r) =>
      isFieldApplicable(field, r.answers, r.answerFieldHashes),
    );
    if (applicable.length < 2) continue;

    if (field.type === "multi" && field.options?.length) {
      const responseSets = applicable.map((response) =>
        multiSelectionSet(response.answers?.[field.name]),
      );
      if (!multiSelectionsAgree(responseSets)) {
        divergent.push(field.name);
      }
      continue;
    }

    if (!scalarAnswersAgree(field, applicable, equivalencesByField?.get(field.name))) {
      divergent.push(field.name);
    }
  }

  return divergent;
}

// Non-multi path: free-text, date e single (com ou sem opções). Union-find
// sobre equivalências de valor + arestas de mesma-resposta-
// normalizada: respostas com a mesma resposta normalizada caem sempre no
// mesmo grupo, e o revisor pode fundir respostas distintas — ex.: NI ≡ N/A ≡
// "não informado" num single de opções (issue #247, ponto 5). Sem pares,
// é equivalente a agrupar por resposta normalizada (comportamento antigo do
// ramo scalar). multi tem seu próprio caminho (set de opções) acima, pois
// sua UI de revisão (MultiOptionReview) não tem cards de equivalência.
function scalarAnswersAgree(
  field: PydanticField,
  applicable: ResponseLike[],
  equivalences: readonly ValueEquivalence[] | undefined,
): boolean {
  const [first, second] = applicable;
  const firstAnswer = first.answers?.[field.name];
  if (applicable.every((response) => response.answers?.[field.name] === firstAnswer)) return true;
  if (applicable.length === 2 && !equivalences?.length) {
    return (
      first.id === second.id ||
      equivalenceValueKey(firstAnswer) === equivalenceValueKey(second.answers?.[field.name])
    );
  }

  const groupKeys = answerGroupKeys(
    applicable.map((response) => ({
      id: response.id,
      answers: response.answers,
      answer_field_hashes: response.answerFieldHashes,
    })),
    equivalences,
    field,
    field.name,
  );
  const firstKey = groupKeys.get(first.id);
  return applicable.every((response) => groupKeys.get(response.id) === firstKey);
}
