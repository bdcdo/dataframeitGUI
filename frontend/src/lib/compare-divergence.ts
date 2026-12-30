import { isFieldVisible } from "@/lib/conditional";
import {
  answerGroupKeys,
  equivalenceValueKey,
  type ValueEquivalence,
  type ValueEquivalencesByField,
} from "@/lib/equivalence";
import {
  fieldExistedWhenCoded,
  type AnswerProvenance,
  type ProvenancedAnswers,
} from "@/lib/answer-staleness";
import {
  multiSelectionSet,
  multiSelectionsAgree,
} from "@/lib/compare-multi-options";
import type { PydanticField } from "@/lib/types";
import { isFieldAskedTo, isHumanField, resolveTarget } from "@/lib/pydantic-field";

// O campo confronta humano e LLM, ou seja, `target` resolvido e `all`. Regra
// unica da auto-revisao e das metricas do LLM (`isMeasurableField`). A
// Comparacao alcanca tambem o "Apenas humano" (`isHumanField`), entre os
// humanos. O default de `target` sai de `resolveTarget`, nunca de uma
// comparacao local (regra (c2) do CLAUDE.md, issue #500).
export function isAnsweredByBoth(field: Pick<PydanticField, "target">): boolean {
  return resolveTarget(field.target) === "all";
}

// Um campo só é comparável numa response quando duas coisas valem: ele já
// existia no schema contra o qual ela foi codificada, e a condição de
// visibilidade dela o mantém à mostra. Fora daí não há resposta para comparar —
// a ausência é do schema ou da condicional, nunca do respondente.
//
// Exportado porque o cálculo da auto-revisão precisa do MESMO predicado nos
// dois lados: olhar só um deles leria "campo inaplicável ao LLM" como
// concordância (`auto-review-computed.ts`).
export function isFieldApplicable(
  field: PydanticField,
  answers: Record<string, unknown> | null | undefined,
  provenance: AnswerProvenance,
): boolean {
  if (!fieldExistedWhenCoded(provenance, field.name)) return false;
  return isFieldVisible(field, answers ?? {});
}

/** Resposta com quem a deu: a pergunta "Apenas humano" não conta a do LLM. */
export type ComparedAnswers = ProvenancedAnswers & { respondent_type: string };

/** Se a resposta entra na comparação deste campo. */
export function isResponseCompared(field: PydanticField, response: ComparedAnswers): boolean {
  return (
    isFieldAskedTo(field, response.respondent_type) &&
    isFieldApplicable(field, response.answers, response.provenance)
  );
}

// Returns the names of fields whose responses diverge.
// `equivalencesByField` maps fieldName -> the project's value equivalences for
// that field (`value_equivalences`). When provided, non-multi fields use
// union-find class keys instead of raw normalized values, fusing equivalent
// answers; only the equivalences of the current question version count.
export function computeDivergentFieldNames(
  fields: PydanticField[],
  responses: ComparedAnswers[],
  equivalencesByField?: ValueEquivalencesByField,
): string[] {
  const divergent: string[] = [];

  for (const field of fields) {
    if (!isHumanField(field)) continue;

    const applicable = responses.filter((response) => isResponseCompared(field, response));
    if (applicable.length < 2) continue;

    const agree = field.type === "multi" && field.options?.length
      ? multiSelectionsAgree(
          applicable.map((response) => multiSelectionSet(response.answers?.[field.name])),
        )
      : scalarAnswersAgree(field, applicable, equivalencesByField?.get(field.name));
    if (!agree) divergent.push(field.name);
  }

  return divergent;
}

// Sem pares de equivalência, duas respostas concordam por ID ou valor
// normalizado. Com mais respostas, um ID repetido pode ligar valores distintos.
function scalarAnswersAgree(
  field: PydanticField,
  applicable: ProvenancedAnswers[],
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

  const groupKeys = answerGroupKeys(applicable, equivalences, field, field.name);
  const firstKey = groupKeys.get(first.id);
  return applicable.every((response) => groupKeys.get(response.id) === firstKey);
}
