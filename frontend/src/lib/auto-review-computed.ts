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
import { isCodingComplete } from "@/lib/coding-completeness";
import {
  computeDivergentFieldNames,
  isComparedField,
  isFieldApplicable,
} from "@/lib/compare-divergence";
import { multiSelectionsAgree, multiSelectionSet } from "@/lib/compare-multi-options";
import { equivalenceValueKey, type ValueEquivalencesByField } from "@/lib/equivalence";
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

/** As colunas de `field_reviews` que fazem dela uma decisão. */
export interface AutoReviewDecision {
  id: string;
  document_id: string;
  field_name: string;
  field_hash: string | null;
  self_reviewer_id: string;
  human_answer_snapshot: unknown;
  llm_answer_snapshot: unknown;
  /** `false`: o snapshot foi reconstruído depois e não prova o valor julgado. */
  snapshot_reliable: boolean;
  /** `null` é a pendência que o modelo atual grava; aqui ela não decide nada. */
  self_verdict: SelfVerdict | null;
  self_reviewed_at: string | null;
  final_verdict: ArbitrationVerdict | null;
}

export type ComputedProvenance =
  /** O LLM não respondeu esta pergunta (criada ou renomeada depois da rodada). */
  | "pergunta_alterada"
  /**
   * Não há codificação completa que se compare com o LLM neste campo. A view
   * chama isto de "consenso", e cada leitor refaz a conta para descontar.
   */
  | "sem_comparacao"
  | "consenso"
  | "aguarda_auto_revisao"
  | "auto_corrigido"
  | "equivalente"
  | "ambiguo"
  | "aguarda_arbitragem"
  | "arbitrado";

export interface AutoReviewCell<D extends AutoReviewDecision = AutoReviewDecision> {
  documentId: string;
  fieldName: string;
  provenance: ComputedProvenance;
  /** O valor do gabarito; `null` enquanto não há um. */
  answer: unknown;
  /**
   * O responsável pelo campo: quem decidiu, ou quem tem a pendência. `null`
   * quando não há nenhum dos dois, inclusive na pendência em que só diverge
   * quem já saiu do projeto: ela aparece sem dono, em vez de virar consenso.
   */
  reviewerId: string | null;
  humanResponseId: string | null;
  llmResponseId: string;
  /** A decisão que vale para os valores e a pergunta atuais. */
  decision: D | null;
}

export interface AutoReviewInput<D extends AutoReviewDecision> {
  fields: PydanticField[];
  /** Humanas correntes e enviadas. */
  humans: readonly AutoReviewResponse[];
  /** Gerações LLM correntes e completas, uma por documento. */
  llms: readonly AutoReviewResponse[];
  /**
   * Quem é membro do projeto hoje. Só membro recebe pendência; a codificação e
   * a decisão de quem saiu continuam valendo.
   */
  memberIds: ReadonlySet<string>;
  equivalencesByField: ValueEquivalencesByField;
  decisions: readonly D[];
}

/** Uma célula por (documento com geração LLM, campo do schema), como a view. */
export function computeAutoReviewCells<D extends AutoReviewDecision>(
  input: AutoReviewInput<D>,
): AutoReviewCell<D>[] {
  const humansByDoc = groupBy(input.humans, (human) => human.document_id);
  const decisionsByCell = groupBy(input.decisions, (d) => cellKey(d.document_id, d.field_name));
  return input.llms.flatMap((llm) => {
    const coders = documentCoders(humansByDoc.get(llm.document_id) ?? [], llm, input);
    return input.fields.map((field) =>
      computeCell(field, llm, coders, decisionsByCell.get(cellKey(llm.document_id, field.name)) ?? []),
    );
  });
}

/** A fila de auto-revisão: campos à espera do responsável. */
export function pendingSelfReviews<D extends AutoReviewDecision>(
  cells: readonly AutoReviewCell<D>[],
): AutoReviewCell<D>[] {
  return cells.filter((cell) => cell.provenance === "aguarda_auto_revisao");
}

function cellKey(documentId: string, fieldName: string): string {
  return `${documentId}|${fieldName}`;
}

interface Coder {
  response: AutoReviewResponse;
  respondentId: string | null;
  isMember: boolean;
  answers: ProvenancedAnswers;
  divergent: ReadonlySet<string>;
}

// Os codificadores que contam no documento, na ordem de responsabilidade: a do
// id da resposta, a mesma em que `reconcile_auto_review_cycles` os percorre. A
// edição grava na mesma linha, então a ordem não muda durante a rodada, e o id
// aleatório funciona como sorteio, sem concentrar a fila em quem codifica
// primeiro.
function documentCoders(
  humans: readonly AutoReviewResponse[],
  llm: AutoReviewResponse,
  { fields, memberIds, equivalencesByField }: Pick<
    AutoReviewInput<AutoReviewDecision>,
    "fields" | "memberIds" | "equivalencesByField"
  >,
): Coder[] {
  const llmAnswers = withProvenance(llm);
  return humans
    .flatMap((response) => {
      const respondentId = response.respondent_id;
      const answers = withProvenance(response);
      if (!isCodingComplete(fields, response.answers, answers.provenance)) return [];
      const divergent = new Set(
        computeDivergentFieldNames(fields, [answers, llmAnswers], equivalencesByField),
      );
      const isMember = respondentId !== null && memberIds.has(respondentId);
      return [{ response, respondentId, isMember, answers, divergent }];
    })
    .sort((a, b) => (a.response.id < b.response.id ? -1 : 1));
}

function computeCell<D extends AutoReviewDecision>(
  field: PydanticField,
  llm: AutoReviewResponse,
  coders: readonly Coder[],
  decisions: readonly D[],
): AutoReviewCell<D> {
  const cell: AutoReviewCell<D> = {
    documentId: llm.document_id,
    fieldName: field.name,
    provenance: "sem_comparacao",
    answer: null,
    reviewerId: null,
    humanResponseId: null,
    llmResponseId: llm.id,
    decision: null,
  };
  const llmAnswers = withProvenance(llm);
  if (!fieldExistedWhenCoded(llmAnswers.provenance, field.name)) {
    return { ...cell, provenance: "pergunta_alterada" };
  }
  if (!isComparedField(field) || !isFieldApplicable(field, llm.answers, llmAnswers.provenance)) return cell;
  const comparable = coders.filter(({ answers }) => isFieldApplicable(field, answers.answers, answers.provenance));
  if (comparable.length === 0) return cell;

  const judged = latestValidDecision(field, llm, comparable, decisions);
  if (judged) {
    const { decision, coder } = judged;
    return {
      ...cell,
      ...outcome(decision),
      reviewerId: coder.respondentId,
      humanResponseId: coder.response.id,
      decision,
    };
  }
  const divergent = comparable.filter((coder) => coder.divergent.has(field.name));
  if (divergent.length === 0) {
    return { ...cell, provenance: "consenso", answer: llm.answers[field.name] ?? null };
  }
  const responsible = divergent.find((coder) => coder.isMember);
  return {
    ...cell,
    provenance: "aguarda_auto_revisao",
    reviewerId: responsible?.respondentId ?? null,
    humanResponseId: responsible?.response.id ?? null,
  };
}

// A decisão vale enquanto a pergunta e os dois valores julgados forem os
// atuais. Sem `field_hash` ela não prova a pergunta e não vale: só o histórico
// anterior ao carimbo é assim, e boa parte das perguntas dele mudou depois. Ela
// prevalece sobre a ordem dos codificadores: campo já decidido não volta à fila
// porque outro codificador também diverge.
//
// Decisão que um "=" posterior tornou sem objeto cede ao consenso. A exceção é
// "equivalente", que declara a própria igualdade: o gabarito continua com a
// redação de quem a declarou. Ela também não depende de o "=" existir, porque
// ele não é gravado quando um dos valores é ausente e não funde `multi`; por
// isso, desfazer o "=" precisa retirar a decisão junto.
function latestValidDecision<D extends AutoReviewDecision>(
  field: PydanticField,
  llm: AutoReviewResponse,
  coders: readonly Coder[],
  decisions: readonly D[],
): { decision: D; coder: Coder } | null {
  const coderById = new Map(coders.map((coder) => [coder.respondentId, coder]));
  let latest: { decision: D; coder: Coder } | null = null;
  for (const decision of decisions) {
    if (decision.self_verdict === null || !decision.snapshot_reliable) continue;
    if (decision.field_hash === null || decision.field_hash !== field.hash) continue;
    if (!sameValue(field, decision.llm_answer_snapshot, llm.answers[field.name])) continue;
    const coder = coderById.get(decision.self_reviewer_id);
    if (!coder) continue;
    if (!coder.divergent.has(field.name) && decision.self_verdict !== "equivalente") continue;
    if (!sameValue(field, decision.human_answer_snapshot, coder.response.answers[field.name])) continue;
    if (!latest || decidedAt(decision) > decidedAt(latest.decision)) latest = { decision, coder };
  }
  return latest;
}

// A régua de "mesma resposta" da divergência, sem o "=". Ausente (SQL NULL) e
// `null` são o mesmo valor: o PostgREST devolve os dois como `null`.
function sameValue(field: PydanticField, judged: unknown, current: unknown): boolean {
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
    case null:
      return { provenance: "aguarda_auto_revisao", answer: null };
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
