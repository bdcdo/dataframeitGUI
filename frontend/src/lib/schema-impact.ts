// O que salvar um formulário muda em respostas, vereditos e comparações que já
// existem, para avisar antes de gravar. Puro: a leitura fica em
// `actions/schema-impact.ts`.
import { buildFieldHashMap, fieldExistedWhenCoded, isFieldStale, parseAnswerProvenance } from "@/lib/answer-staleness";
import {
  isSubmittedResponse,
  responseVersion,
  type SchemaVersion,
  type VersionedResponse,
} from "@/lib/compare-version";
import { countOutdated, type CodingTaskState } from "@/lib/reopened-questions";
import { reviewIsValid, type ValidatableReview } from "@/lib/review-validity";
import { resolveTarget } from "@/lib/pydantic-field";
import { fieldHashOf } from "@/lib/schema-utils";
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";

export interface SchemaImpact {
  /** Respostas vigentes do LLM que passam a ser de antes da mudança. */
  llmResponses: number;
  /** Codificações vigentes, idem. */
  humanResponses: number;
  /** Vereditos que valem hoje e deixam de valer. */
  verdicts: number;
  /** Comparações da rodada corrente nos documentos dessas respostas e vereditos. */
  comparisons: number;
  /**
   * Por pergunta alterada, as codificações que ficam em aberto nela se a
   * coordenação pedir de novo, inclusive as que já estavam. Só as que têm ao menos uma.
   */
  reopenable: Record<string, number>;
  /**
   * Respostas vigentes, rascunhos inclusive, às perguntas de
   * `questionsLeavingExport`. O export só tem as colunas do formulário atual,
   * então elas saem do arquivo mesmo quando já eram de antes de outra mudança.
   */
  leavingExport: number;
}

export interface ImpactResponse extends VersionedResponse {
  document_id: string;
  answer_field_hashes: AnswerFieldHashes;
}

export interface ImpactReview extends ValidatableReview {
  document_id: string;
}

export interface SchemaState {
  /** Com `hash` calculado. */
  fields: PydanticField[];
  version: SchemaVersion;
}

/**
 * Nomes das perguntas salvas que o rascunho altera a ponto de envelhecer
 * respostas: hash novo, ou pergunta que saiu (renomear também tira). Pergunta
 * acrescentada não entra: nenhuma resposta existente era dela.
 */
export function changedQuestions(
  saved: readonly PydanticField[],
  draft: readonly PydanticField[],
): string[] {
  const draftByName = new Map(draft.map((field) => [field.name, field]));
  return saved.flatMap((field) => {
    const next = draftByName.get(field.name);
    return next && fieldHashOf(next) === fieldHashOf(field) ? [] : [field.name];
  });
}

// Quanto do arquivo exportado a pergunta alcança: nada (`none`), só com a opção
// de preencher com o LLM (`llm_only`), ou sempre.
function exportReach(field: PydanticField | undefined): number {
  const target = field ? resolveTarget(field.target) : "none";
  return target === "none" ? 0 : target === "llm_only" ? 1 : 2;
}

/**
 * As perguntas salvas cuja coluna sai do arquivo exportado com o rascunho:
 * excluídas, renomeadas, ou que deixam de ser perguntadas.
 */
export function questionsLeavingExport(
  saved: readonly PydanticField[],
  draft: readonly PydanticField[],
): string[] {
  const draftByName = new Map(draft.map((field) => [field.name, field]));
  return saved.flatMap((field) =>
    exportReach(draftByName.get(field.name)) < exportReach(field) ? [field.name] : [],
  );
}

// Se a pergunta foi feita a quem deu a resposta. O hash por campo não diz: o
// CLI grava o de todas, inclusive o das que só pesquisador responde.
function wasAsked(field: PydanticField, response: ImpactResponse): boolean {
  const target = resolveTarget(field.target);
  const asked = target === "all" || target === (response.respondent_type === "llm" ? "llm_only" : "human_only");
  return asked && fieldExistedWhenCoded(parseAnswerProvenance(response.answer_field_hashes), field.name);
}

export function computeSchemaImpact(input: {
  before: SchemaState;
  after: SchemaState;
  responses: readonly ImpactResponse[];
  reviews: readonly ImpactReview[];
  /** Uma por comparação da rodada corrente. */
  comparisonDocumentIds: readonly string[];
  codingTasks: readonly CodingTaskState[];
}): SchemaImpact {
  const { before, after } = input;
  const changed = changedQuestions(before.fields, after.fields);
  const outdated = countOutdated(after.fields, input.codingTasks);
  const staleUnder = (state: SchemaState) => {
    const currentFieldHashes = buildFieldHashMap(state.fields);
    return (response: ImpactResponse, fieldName: string) =>
      isFieldStale({
        provenance: parseAnswerProvenance(response.answer_field_hashes),
        responseVersion: responseVersion(response),
        fieldName,
        currentFieldHashes,
        projectVersion: state.version,
      });
  };
  const staleBefore = staleUnder(before);
  const staleAfter = staleUnder(after);
  const responses = input.responses.filter(
    (r) =>
      r.is_latest &&
      isSubmittedResponse(r) &&
      changed.some((name) => !staleBefore(r, name) && staleAfter(r, name)),
  );

  const fieldsBefore = new Map(before.fields.map((field) => [field.name, field]));
  const fieldsAfter = new Map(after.fields.map((field) => [field.name, field]));
  const reviews = input.reviews.filter(
    (r) =>
      reviewIsValid(r, fieldsBefore.get(r.field_name)) &&
      !reviewIsValid(r, fieldsAfter.get(r.field_name)),
  );

  const leaving = new Set(questionsLeavingExport(before.fields, after.fields));
  const leavingFields = before.fields.filter((field) => leaving.has(field.name));
  const leavingExport = input.responses.filter(
    (r) => r.is_latest && leavingFields.some((field) => wasAsked(field, r)),
  ).length;

  const documents = new Set([...responses, ...reviews].map((row) => row.document_id));
  const llmResponses = responses.filter((r) => r.respondent_type === "llm").length;
  return {
    llmResponses,
    humanResponses: responses.length - llmResponses,
    verdicts: reviews.length,
    comparisons: input.comparisonDocumentIds.filter((id) => documents.has(id)).length,
    reopenable: Object.fromEntries(
      changed.flatMap((name) => (outdated[name] ? [[name, outdated[name].codings]] : [])),
    ),
    leavingExport,
  };
}

export function hasImpact(impact: SchemaImpact): boolean {
  return (
    impact.llmResponses + impact.humanResponses + impact.verdicts + impact.leavingExport > 0 ||
    Object.keys(impact.reopenable).length > 0
  );
}
