// Gabarito e fila da auto-revisão calculados na leitura, a partir das respostas
// correntes, das equivalências "=" e das decisões gravadas. O export, o LLM
// Insights e a fila (`auto-review-queue.ts`) leem daqui.
//
// O banco guarda só a DECISÃO. A pendência é uma conta (humano ≠ LLM,
// sem "=" e sem decisão que valha), então não há linha a sincronizar: uma
// divergência sem linha não vira consenso, e um "=" criado depois tira a
// pendência.
//
// Puro e client-safe.
import {
  withProvenance,
  fieldExistedWhenCoded,
  type ProvenancedAnswers,
} from "@/lib/answer-staleness";
import { coverageKey } from "@/lib/auto-review-coverage";
import { isCodingComplete } from "@/lib/coding-completeness";
import {
  computeDivergentFieldNames,
  isComparedField,
  isFieldApplicable,
} from "@/lib/compare-divergence";
import { multiSelectionsAgree, multiSelectionSet } from "@/lib/compare-multi-options";
import { equivalenceValueKey, type ValueEquivalencesByField } from "@/lib/equivalence";
import { isSubmittedResponse } from "@/lib/compare-version";
import type { AnswerFieldHashes, ArbitrationVerdict, PydanticField, SelfVerdict } from "@/lib/types";
import { groupBy } from "@/lib/utils";

/** Resposta corrente (`is_latest`), humana ou do LLM. */
export interface AutoReviewResponse {
  id: string;
  document_id: string;
  respondent_type: string;
  respondent_id?: string | null;
  answers: Record<string, unknown> | null;
  answer_field_hashes?: AnswerFieldHashes;
  is_partial: boolean;
}

/**
 * As colunas de `field_reviews` que fazem dela uma decisão. A linha sem
 * `self_verdict`, que o modelo atual grava como pendência, não é uma: quem
 * carrega as decisões a deixa de fora.
 */
export interface AutoReviewDecision {
  id: string;
  document_id: string;
  field_name: string;
  field_hash: string | null;
  self_reviewer_id: string;
  human_response_id: string;
  llm_response_id: string;
  human_answer_snapshot: unknown;
  llm_answer_snapshot: unknown;
  self_verdict: SelfVerdict;
  self_reviewed_at: string | null;
  final_verdict: ArbitrationVerdict | null;
  final_decided_at: string | null;
  arbitrator_comment: string | null;
  self_justification: string | null;
}

export type AutoReviewProvenance =
  /** Não há codificação completa que se compare com o LLM neste campo. */
  | "sem_comparacao"
  | "consenso"
  | "auto_corrigido"
  | "equivalente"
  | "ambiguo"
  | "arbitrado"
  | "aguarda_auto_revisao"
  | "aguarda_arbitragem"
  /** A geração LLM não respondeu o campo: ele foi criado ou renomeado depois. */
  | "pergunta_alterada";

export interface AutoReviewCell {
  documentId: string;
  fieldName: string;
  provenance: AutoReviewProvenance;
  /** O valor do gabarito; `null` enquanto não há um. */
  answer: unknown;
  llmResponseId: string;
  /** A decisão que vale para os valores e a pergunta atuais. */
  decision: AutoReviewDecision | null;
  /** A decisão gravada que já não vale; uma nova a substitui. */
  lapsedDecisionId: string | null;
  /**
   * As codificações que divergem do LLM quando a célula aguarda auto-revisão, na
   * ordem de responsabilidade; vazio nos outros estados.
   */
  awaiting: readonly AutoReviewResponse[];
}

export interface AutoReviewInput {
  /** `projects.automation_mode`. */
  automationMode: string | null;
  fields: PydanticField[];
  /**
   * As correntes do projeto, inclusive as de quem já saiu dele. O rascunho só
   * sustenta decisão já tomada. Há uma geração LLM corrente por documento.
   */
  responses: readonly AutoReviewResponse[];
  equivalencesByField: ValueEquivalencesByField;
  decisions: readonly AutoReviewDecision[];
}

/** Um campo na fila de auto-revisão. */
export interface PendingSelfReview
  extends Pick<AutoReviewCell, "documentId" | "fieldName" | "llmResponseId" | "lapsedDecisionId"> {
  /**
   * A codificação do responsável. `null` quando só diverge quem já saiu do
   * projeto: a pendência aparece sem dono, em vez de virar consenso.
   */
  human: AutoReviewResponse | null;
}

/**
 * Se o projeto usa auto-revisão. Nos outros modos a divergência com o LLM é
 * julgada na Comparação, e tratá-la aqui contaria a mesma célula duas vezes.
 */
export function usesAutoReview(automationMode: string | null): boolean {
  return automationMode === "auto_review_llm";
}

/**
 * Uma célula por (documento com geração LLM, campo do schema). Vazio fora do
 * modo de auto-revisão.
 */
export function computeAutoReviewCells(input: AutoReviewInput): AutoReviewCell[] {
  if (!usesAutoReview(input.automationMode)) return [];
  const { llm: llms = [], humano: humans = [] } = Object.fromEntries(
    groupBy(input.responses, (response) => response.respondent_type),
  );
  const humansByDoc = groupBy(humans, (human) => human.document_id);
  const decisionsByCell = groupBy(input.decisions, (d) => coverageKey(d.document_id, d.field_name));
  return llms.filter(isSubmittedResponse).flatMap((response) => {
    const llm = answered(response);
    const coders = documentCoders(humansByDoc.get(response.document_id) ?? [], llm, input);
    return input.fields.map((field) =>
      computeCell(field, llm, coders, decisionsByCell.get(coverageKey(response.document_id, field.name)) ?? []),
    );
  });
}

/**
 * A fila de auto-revisão, com um responsável por campo: o primeiro que diverge e
 * é membro do projeto hoje. O gabarito não depende de quem é membro.
 */
export function pendingSelfReviews(
  cells: readonly AutoReviewCell[],
  memberIds: ReadonlySet<string>,
): PendingSelfReview[] {
  return cells
    .filter((cell) => cell.provenance === "aguarda_auto_revisao")
    .map(({ documentId, fieldName, llmResponseId, lapsedDecisionId, awaiting }) => ({
      documentId,
      fieldName,
      llmResponseId,
      lapsedDecisionId,
      human: awaiting.find((r) => r.respondent_id && memberIds.has(r.respondent_id)) ?? null,
    }));
}

interface Answered extends ProvenancedAnswers {
  response: AutoReviewResponse;
  answers: Record<string, unknown>;
}

function answered(response: AutoReviewResponse): Answered {
  return { response, ...withProvenance(response), answers: response.answers ?? {} };
}

interface Coder extends Answered {
  divergent: ReadonlySet<string>;
  /**
   * Codificação enviada e completa, a única que forma consenso ou pendência. A
   * decisão já tomada não depende disso: reabrir a codificação, ou tornar
   * obrigatória outra pergunta, não desfaz o que foi julgado neste campo.
   */
  finished: boolean;
}

// Os codificadores do documento, na ordem de responsabilidade: a do
// id da resposta, a mesma em que `reconcile_auto_review_cycles` os percorre. A
// edição grava na mesma linha, então a ordem não muda durante a rodada, e o id
// aleatório funciona como sorteio, sem concentrar a fila em quem codifica
// primeiro.
function documentCoders(
  humans: readonly AutoReviewResponse[],
  llm: Answered,
  { fields, equivalencesByField }: Pick<AutoReviewInput, "fields" | "equivalencesByField">,
): Coder[] {
  return humans
    .map((response) => {
      const human = answered(response);
      return {
        ...human,
        divergent: new Set(computeDivergentFieldNames(fields, [human, llm], equivalencesByField)),
        finished: isSubmittedResponse(response) && isCodingComplete(fields, human.answers, human.provenance),
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

function computeCell(
  field: PydanticField,
  llm: Answered,
  coders: readonly Coder[],
  decisions: readonly AutoReviewDecision[],
): AutoReviewCell {
  const cell: AutoReviewCell = {
    documentId: llm.response.document_id,
    fieldName: field.name,
    provenance: "sem_comparacao",
    answer: null,
    llmResponseId: llm.id,
    decision: null,
    lapsedDecisionId: decisions[0]?.id ?? null,
    awaiting: [],
  };
  if (!isComparedField(field)) return cell;
  if (!fieldExistedWhenCoded(llm.provenance, field.name)) return { ...cell, provenance: "pergunta_alterada" };
  if (!isFieldApplicable(field, llm.answers, llm.provenance)) return cell;
  const applicable = coders.filter((coder) => isFieldApplicable(field, coder.answers, coder.provenance));

  const llmAnswer = llm.answers[field.name];
  const decision = latestValidDecision(field, llmAnswer, applicable, decisions);
  if (decision) return { ...cell, ...outcome(decision), decision, lapsedDecisionId: null };

  const finished = applicable.filter((coder) => coder.finished);
  if (finished.length === 0) return cell;
  const divergent = finished.filter((coder) => coder.divergent.has(field.name));
  if (divergent.length === 0) return { ...cell, provenance: "consenso", answer: llmAnswer ?? null };
  return { ...cell, provenance: "aguarda_auto_revisao", awaiting: divergent.map((coder) => coder.response) };
}

// Prevalece sobre a ordem dos codificadores: campo já decidido não volta à fila
// porque outro codificador também diverge.
function latestValidDecision(
  field: PydanticField,
  llmAnswer: unknown,
  coders: readonly Coder[],
  decisions: readonly AutoReviewDecision[],
): AutoReviewDecision | null {
  const coderById = new Map(coders.map((coder) => [coder.response.respondent_id, coder]));
  return decisions
    .filter((decision) => isStillValid(decision, field, llmAnswer, coderById.get(decision.self_reviewer_id)))
    .reduce<AutoReviewDecision | null>(
      (latest, decision) => (latest && decidedAt(latest) >= decidedAt(decision) ? latest : decision),
      null,
    );
}

// A decisão vale enquanto a pergunta e os dois valores julgados forem os
// atuais. Sem `field_hash` ela não prova a pergunta e não vale: só o histórico
// anterior ao carimbo é assim, e boa parte das perguntas dele mudou depois.
//
// Decisão que um "=" posterior tornou sem objeto cede ao consenso. A exceção é
// "equivalente", que declara a própria igualdade: o gabarito continua com a
// redação de quem a declarou. Ela também não depende de o "=" existir, porque
// ele não é gravado quando um dos valores é ausente e não funde `multi`; por
// isso, desfazer o "=" precisa retirar a decisão junto.
function isStillValid(
  decision: AutoReviewDecision,
  field: PydanticField,
  llmAnswer: unknown,
  coder: Coder | undefined,
): boolean {
  if (!coder || decision.field_hash !== field.hash) return false;
  if (!coder.divergent.has(field.name) && decision.self_verdict !== "equivalente") return false;
  return (
    sameValue(field, decision.human_answer_snapshot, coder.answers[field.name]) &&
    sameValue(field, decision.llm_answer_snapshot, llmAnswer)
  );
}

// A régua de "mesma resposta" da divergência, sem o "=". Ausente (SQL NULL) e
// `null` são o mesmo valor: o PostgREST devolve os dois como `null`.
function sameValue(field: PydanticField, judged: unknown, current: unknown): boolean {
  if (judged === current) return true;
  if (field.type === "multi" && field.options?.length) {
    return multiSelectionsAgree([multiSelectionSet(judged), multiSelectionSet(current)]);
  }
  return equivalenceValueKey(judged ?? null) === equivalenceValueKey(current ?? null);
}

function decidedAt(decision: AutoReviewDecision): number {
  return decision.self_reviewed_at === null ? 0 : Date.parse(decision.self_reviewed_at);
}

// O que cada decisão produz.
function outcome(decision: AutoReviewDecision): Pick<AutoReviewCell, "provenance" | "answer"> {
  const { human_answer_snapshot: human, llm_answer_snapshot: llm } = decision;
  switch (decision.self_verdict) {
    case "admite_erro":
      return { provenance: "auto_corrigido", answer: llm };
    case "equivalente":
      return { provenance: "equivalente", answer: human };
    case "ambiguo":
      return { provenance: "ambiguo", answer: null };
    case "contesta_llm":
      if (decision.final_verdict === null) return { provenance: "aguarda_arbitragem", answer: null };
      return { provenance: "arbitrado", answer: decision.final_verdict === "humano" ? human : llm };
  }
}
