// Gabarito e fila da auto-revisão calculados na leitura, a partir das respostas
// correntes, das equivalências "=" e das decisões gravadas. Nenhum leitor usa
// este módulo ainda: ele roda ao lado da view `final_answers` e da fila de
// `field_reviews` para medir as diferenças (scripts/auto-review-parallel).
//
// O banco passa a guardar só a DECISÃO. A pendência é uma conta (humano ≠ LLM,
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
import type { AutoReviewProvenance } from "@/lib/llm-error-metrics";
import type { AnswerFieldHashes, ArbitrationVerdict, PydanticField, SelfVerdict } from "@/lib/types";
import { groupBy } from "@/lib/utils";

/** Resposta corrente e enviada (`is_latest`, sem `is_partial`). */
export interface AutoReviewResponse {
  id: string;
  document_id: string;
  respondent_id: string | null;
  answers: Record<string, unknown>;
  answer_field_hashes: AnswerFieldHashes;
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
  human_answer_snapshot: unknown;
  llm_answer_snapshot: unknown;
  self_verdict: SelfVerdict;
  self_reviewed_at: string | null;
  final_verdict: ArbitrationVerdict | null;
}

/**
 * Os estados da view, menos a espera pelo reconciliador, que aqui não existe, e
 * mais `sem_comparacao`: não há codificação completa que se compare com o LLM
 * neste campo. A view chama isto de "consenso", e cada leitor refaz a conta para
 * descontar.
 */
export type ComputedProvenance = Exclude<AutoReviewProvenance, "aguarda_reconciliacao"> | "sem_comparacao";

export interface AutoReviewCell {
  documentId: string;
  fieldName: string;
  provenance: ComputedProvenance;
  /** O valor do gabarito; `null` enquanto não há um. */
  answer: unknown;
  llmResponseId: string;
  /** A decisão que vale para os valores e a pergunta atuais. */
  decision: AutoReviewDecision | null;
  /**
   * As codificações que divergem do LLM quando a célula aguarda auto-revisão, na
   * ordem de responsabilidade; vazio nos outros estados.
   */
  awaiting: readonly AutoReviewResponse[];
}

export interface AutoReviewInput {
  fields: PydanticField[];
  /** Humanas correntes e enviadas, inclusive as de quem já saiu do projeto. */
  humans: readonly AutoReviewResponse[];
  /** Gerações LLM correntes e completas, uma por documento. */
  llms: readonly AutoReviewResponse[];
  equivalencesByField: ValueEquivalencesByField;
  decisions: readonly AutoReviewDecision[];
}

/** Um campo na fila de auto-revisão. */
export interface PendingSelfReview {
  documentId: string;
  fieldName: string;
  llmResponseId: string;
  /**
   * A codificação do responsável. `null` quando só diverge quem já saiu do
   * projeto: a pendência aparece sem dono, em vez de virar consenso.
   */
  human: AutoReviewResponse | null;
}

/** Uma célula por (documento com geração LLM, campo do schema), como a view. */
export function computeAutoReviewCells(input: AutoReviewInput): AutoReviewCell[] {
  const humansByDoc = groupBy(input.humans, (human) => human.document_id);
  const decisionsByCell = groupBy(input.decisions, (d) => coverageKey(d.document_id, d.field_name));
  return input.llms.flatMap((response) => {
    const llm = { response, ...withProvenance(response) };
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
    .map(({ documentId, fieldName, llmResponseId, awaiting }) => ({
      documentId,
      fieldName,
      llmResponseId,
      human: awaiting.find((r) => r.respondent_id !== null && memberIds.has(r.respondent_id)) ?? null,
    }));
}

interface Answered extends ProvenancedAnswers {
  response: AutoReviewResponse;
}

interface Coder extends Answered {
  divergent: ReadonlySet<string>;
}

// Os codificadores que contam no documento, na ordem de responsabilidade: a do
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
    .flatMap((response) => {
      const human = { response, ...withProvenance(response) };
      if (!isCodingComplete(fields, response.answers, human.provenance)) return [];
      const divergent = new Set(computeDivergentFieldNames(fields, [human, llm], equivalencesByField));
      return [{ ...human, divergent }];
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
    awaiting: [],
  };
  if (!fieldExistedWhenCoded(llm.provenance, field.name)) return { ...cell, provenance: "pergunta_alterada" };
  if (!isComparedField(field) || !isFieldApplicable(field, llm.answers, llm.provenance)) return cell;
  const comparable = coders.filter((coder) => isFieldApplicable(field, coder.answers, coder.provenance));
  if (comparable.length === 0) return cell;

  const llmAnswer = llm.response.answers[field.name];
  const decision = latestValidDecision(field, llmAnswer, comparable, decisions);
  if (decision) return { ...cell, ...outcome(decision), decision };

  const divergent = comparable.filter((coder) => coder.divergent.has(field.name));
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
    sameValue(field, decision.human_answer_snapshot, coder.response.answers[field.name]) &&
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

// O que cada decisão produz, como no `CASE` de `final_answers`.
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
