"use client";

import { useMemo } from "react";
import {
  cardGroupKeys,
  currentValueEquivalences,
  type ValueEquivalence,
} from "@/lib/equivalence";
import {
  answersCurrentQuestion,
  buildFieldHashMap,
  isFieldStale,
  parseAnswerProvenance,
} from "@/lib/answer-staleness";
import { isFieldAskedTo } from "@/lib/pydantic-field";
import type { PydanticField } from "@/lib/types";
import type {
  CompareDocument,
  CompareResponse,
  FieldResponse,
} from "./compare-types";
import {
  responseVersion,
  responseVersionLabel,
  type SchemaVersion,
} from "@/lib/compare-version";

interface UseCompareFieldDataParams {
  currentDoc: CompareDocument | undefined;
  currentFieldName: string;
  currentField: PydanticField | undefined;
  responses: Record<string, CompareResponse[]>;
  fields: PydanticField[];
  projectVersion: SchemaVersion;
  /** Equivalências de valor do projeto, por campo. */
  equivalencesByField: Record<string, ValueEquivalence[]>;
}

export interface CompareFieldData {
  fieldResponses: FieldResponse[];
  answerGroups: FieldResponse[][];
  /** Equivalências do campo na versão atual da pergunta. */
  currentFieldEquivalences: ValueEquivalence[];
  allowEquivalence: boolean;
}

/**
 * Derivações das respostas do campo atual (staleness por hash, versão de
 * schema, agrupamento por equivalência). Extraído de `ComparePage` para
 * reduzir o tamanho do container (`no-giant-component`).
 */
export function useCompareFieldData({
  currentDoc,
  currentFieldName,
  currentField,
  responses,
  fields,
  projectVersion,
  equivalencesByField,
}: UseCompareFieldDataParams): CompareFieldData {
  // Em "Apenas humano" o LLM não entra: nem card, nem ausência.
  const docResponses = useMemo(
    () =>
      ((currentDoc && responses[currentDoc.id]) || []).filter(
        (r) => !currentField || isFieldAskedTo(currentField, r.respondent_type),
      ),
    [currentDoc, currentField, responses],
  );

  const currentFieldHashes = useMemo(() => buildFieldHashMap(fields), [fields]);

  // Memoizado porque a identidade deste array é dependência de memos a jusante
  // — no `ComparisonPanel`, `displayOptions` (a união de opções de um multi) e
  // `groupCount`. Sem memo aqui, o `.map()` devolvia um array novo a cada
  // render e aqueles memos nunca acertavam o cache.
  const fieldResponses: FieldResponse[] = useMemo(
    () =>
      docResponses.map((r) => {
        const provenance = parseAnswerProvenance(r.answer_field_hashes);
        const stale = isFieldStale({
          provenance,
          responseVersion: responseVersion(r),
          fieldName: currentFieldName,
          currentFieldHashes,
          projectVersion,
        });
        return {
          id: r.id,
          respondent_type: r.respondent_type,
          respondent_name: r.respondent_name,
          respondent_id: r.respondent_id,
          answer: Object.prototype.hasOwnProperty.call(
            r.answers,
            currentFieldName,
          )
            ? r.answers[currentFieldName]
            : undefined,
          justification: r.justifications?.[currentFieldName],
          is_latest: r.is_latest,
          isFieldStale: stale,
          isApplicable: !r.inapplicable_fields.includes(currentFieldName),
          answersCurrentQuestion: answersCurrentQuestion(provenance, currentField),
          schemaVersion: responseVersionLabel(r),
        };
      }),
    [docResponses, currentFieldName, currentField, currentFieldHashes, projectVersion],
  );

  // Só as da versão atual da pergunta: equivalência de outra versão não funde
  // nada e não aparece como variante desfazível.
  const currentFieldEquivalences = useMemo<ValueEquivalence[]>(
    () => currentValueEquivalences(equivalencesByField[currentFieldName], currentField),
    [equivalencesByField, currentFieldName, currentField],
  );

  // Equivalência (fundir respostas distintas como iguais) vale para qualquer
  // campo NÃO-multi: texto, data e single (com ou sem opções). Todos renderizam
  // via AgreementGroup, cujos cards são selecionáveis. multi usa MultiOptionReview
  // (checkboxes), sem cards de equivalência. Antes restringia a free-text, o que
  // deixava de fora single-com-opções (ex.: NI ≡ N/A ≡ "não informado") — #247.
  const allowEquivalence = useMemo(() => {
    return !!currentField && currentField.type !== "multi";
  }, [currentField]);

  const answerGroups = useMemo(() => {
    const present = fieldResponses.filter((r) => r.answer !== undefined);
    const groupKeys = cardGroupKeys(present, currentFieldEquivalences);
    const map = new Map<string, FieldResponse[]>();
    for (const r of present) {
      const key = groupKeys.get(r.id) ?? r.id;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(r);
    }
    return Array.from(map.values()).toSorted((a, b) => b.length - a.length);
  }, [fieldResponses, currentFieldEquivalences]);

  return {
    fieldResponses,
    answerGroups,
    currentFieldEquivalences,
    allowEquivalence,
  };
}
