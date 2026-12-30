// A fila conserva decisões para reabertura; numerador e denominador vêm de reviewedEntries.
//
// Há DUAS fontes de veredito sobre acerto/erro do LLM, e as duas contam:
//
//   Fonte A — Comparação (`reviews`): o revisor escolheu, entre as respostas
//   do documento, qual é o gabarito. O LLM acertou se a resposta dele cai na
//   mesma classe de equivalência da escolhida.
//
//   Fonte B — Auto-revisão (`field_reviews`, por `computeAutoReviewCells`): o
//   próprio codificador confronta a sua resposta com a do LLM, com
//   arbitragem quando ele contesta. A RPC desse fluxo nunca escreve em
//   `reviews`, então antes desta métrica os projetos em `auto_review_llm`
//   apareciam sem taxa nenhuma.
//
// Um projeto que trocou de `automation_mode` tem histórico nas duas tabelas
// para o mesmo (documento, campo) — não há constraint cruzada impedindo — daí
// a deduplicação em `pickWinner`.
import { normalizeForComparison } from "@/lib/utils";
import {
  answerGroupKeys,
  groupValueEquivalencesByField,
  type ValueEquivalence,
} from "@/lib/equivalence";
import { parseAnswerProvenance, withProvenance } from "@/lib/answer-staleness";
import { isAnsweredByBoth } from "@/lib/compare-divergence";
import { latestPerRespondent } from "@/lib/latest-per-respondent";
import {
  multiSelectionSet,
  multiSelectionsAgree,
} from "@/lib/compare-multi-options";
import type { AutoReviewCell, AutoReviewDecision, AutoReviewProvenance } from "@/lib/auto-review-computed";
import { formatAnswer } from "@/lib/reviews/gabarito";
import { formatCardAnswer } from "@/lib/verdict-display";
import { resolveValidCells, reviewValidity, type CellDecision, verdictSelection, type ReviewerRole, type ReviewInvalidReason } from "@/lib/review-validity";
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";
import { isBlankAnswer } from "@/lib/blank-answer";
import {
  blankAnswerFor, decisionUnderVerdict, effectiveErrorResolution, hasResolutionValue, isConditionalField,
  type EffectiveErrorResolution, type ErrorResolutionRow,
} from "@/lib/error-resolution";
import { responseVersionLabel } from "@/lib/compare-version";

/** De qual das duas fontes o veredito veio. A UI usa para decidir affordances. */
export type LlmErrorSource = "comparacao" | "auto_revisao";

export interface LlmError {
  documentId: string;
  documentTitle: string;
  fieldName: string;
  fieldDescription: string;
  llmAnswer: string;
  llmJustification: string | null;
  chosenVerdict: string;
  /**
   * A forma crua do veredito em `responses.answers`, para o seletor de
   * "Erro do LLM" quando o texto de `chosenVerdict` não casa com as opções:
   * na Comparação, a resposta que a arbitragem escolheu enquanto ela ainda
   * é o veredito (um voto em card grava `multi` como "A, C", que não se
   * reconstrói do texto); se o codificador a editou depois, ela não é mais o
   * veredito e fica ausente. Na auto-revisão, o snapshot humano. Ausente na
   * ressurreição de decisão da Comparação: ali o contexto só tem a resposta
   * de um codificador, que não é o veredito (#733).
   */
  chosenValue?: unknown;
  reviewerComment: string | null;
  resolvedAt: string | null;
  reviewedAt: string;
  schemaVersion: string | null;
  llmResponseId: string;
  chosenResponseId: string | null;
  source: LlmErrorSource;
  sourceId?: string | null;
  /**
   * Presente quando a review de origem (`sourceId`, fonte da Comparação) não
   * vale mais: só acontece na decisão ressuscitada que grava valor próprio,
   * a única que sobrevive à fonte inválida (`read_error_resolutions`).
   * "veredito_apagado" é a review que nem existe mais na leitura. O card usa
   * o motivo para rotular o veredito e para desabilitar as decisões que
   * dependem dele (`decisionDependsOnSource`).
   */
  sourceInvalidReason?: SourceInvalidReason;
  resolution?: ErrorResolutionRow;
  /**
   * O que cada pesquisador responde agora (respostas humanas `is_latest`),
   * formatado, em ordem de nome. O card o mostra ao lado do veredito
   * anterior, que pode ser de uma arbitragem antiga (#758).
   */
  currentHumanAnswers?: CurrentHumanAnswer[];
  /**
   * O valor que "Ambos corretos" grava no lugar do veredito, quando ele ficou
   * para trás (`bothCorrectCommonValue`); ausente quando o veredito continua
   * valendo. Só no caso vivo da Comparação: a decisão ressuscitada não o
   * recalcula (#758).
   */
  bothCorrectValue?: { value: unknown };
}

export interface CurrentHumanAnswer {
  /** Id da resposta: chave estável na lista (dois "Pesquisador" sem nome empatam no nome). */
  responseId: string;
  name: string;
  answer: string;
}

export type SourceInvalidReason = ReviewInvalidReason | "veredito_apagado";

// Todo (doc, campo) que o LLM respondeu e que já tem veredito humano — de
// qualquer das duas fontes — após as mesmas supressões aplicadas a `errors`.
// A UI usa como denominador, para que a taxa respeite os filtros ativos.
export interface ReviewedEntry {
  documentId: string;
  documentTitle: string;
  fieldName: string;
  schemaVersion: string | null;
  reviewedAt: string;
  isError: boolean;
  isPending?: boolean;
}

/* ── Formatos crus de entrada (colunas do banco, snake_case) ── */

export interface MetricsResponse {
  id: string;
  respondent_id?: string | null;
  respondent_name?: string | null;
  document_id: string;
  respondent_type: "humano" | "llm";
  is_latest: boolean;
  is_partial: boolean;
  answers: Record<string, unknown> | null;
  justifications: Record<string, string> | null;
  answer_field_hashes?: AnswerFieldHashes | null;
  created_at: string;
  schema_version_major: number | null;
  schema_version_minor: number | null;
  schema_version_patch: number | null;
}

export interface MetricsReview {
  id: string;
  document_id: string;
  field_name: string;
  verdict: string;
  chosen_response_id: string | null;
  comment: string | null;
  reviewer_role: ReviewerRole | null;
  decided_at: string;
  /** `reviews.field_hash`: o hash do campo quando a arbitragem foi feita. */
  field_hash: string | null;
}

/**
 * Decisão gravada que saiu da fila por ter perdido a validade: ou o contexto
 * mudou (`stale`), ou ela depende do veredito de origem e ele não vale mais.
 */
export interface LapsedDecision {
  documentId: string;
  documentTitle: string;
  fieldName: string;
  fieldDescription: string;
  decision: ErrorResolutionRow["decision"];
  resolvedAt: string;
}


export interface LlmErrorMetricsInput {
  fields: PydanticField[];
  /**
   * Só os documentos ATIVOS do projeto. As chaves, e não só os valores, são
   * consumidas: elas definem o conjunto de documentos que a métrica mede.
   */
  documentTitles: Map<string, string>;
  /** Todas as responses do projeto, de todas as rodadas e respondentes. */
  responses: MetricsResponse[];
  /**
   * Todas as reviews do projeto, de qualquer rodada e revisor. Quais valem e
   * qual vale por célula é decidido aqui, pela regra única de
   * `review-validity.ts`: a rodada não entra nela, a versão da pergunta sim.
   */
  reviews: MetricsReview[];
  /** Vazio quando o projeto não usa auto-revisão (`computeAutoReviewCells`). */
  autoReviewCells: readonly AutoReviewCell[];
  /** Equivalências de valor do projeto, COM `field_hash`. */
  equivalences: ValueEquivalence[];
  errorResolutions: Map<string, ErrorResolutionRow>;
}

// Candidato antes da deduplicação entre as duas fontes.
interface Candidate {
  documentId: string;
  fieldName: string;
  /** Quando o humano decidiu. `null` em consenso (ninguém decidiu nada). */
  decidedAt: string | null;
  isError: boolean;
  error: LlmError | null;
  entry: ReviewedEntry;
}

// Campos sobre os quais faz sentido perguntar se o LLM acertou: os que o LLM
// responde E o humano revisa. Os três excluídos saem por razões distintas —
// `none` e `llm_only` o coordenador tirou da superfície de revisão humana, e
// `human_only` o LLM sequer recebe (`llm_runner._visible_fields` o descarta).
//
// Os quatro valores de `target` deixam so `all`: e a mesma regra da auto-revisao.
export function isMeasurableField(
  field: PydanticField | undefined,
): field is PydanticField {
  return field !== undefined && isAnsweredByBoth(field);
}

// "O LLM acertou este campo?" a partir da proveniência da auto-revisão.
const AUTO_REVIEW_OUTCOME = {
  consenso: "acerto",
  // O codificador reconheceu que errou e o LLM estava certo.
  auto_corrigido: "acerto",
  // Respostas diferentes no texto, mesma coisa no conteúdo — o análogo exato do
  // "semelhantes" da Comparação, e como lá, não é erro do LLM.
  equivalente: "acerto",
  // O único caso em que a proveniência sozinha não decide: quem decide é
  // `final_verdict`.
  arbitrado: "depende_do_veredito",
  // 'ambiguo' é terminal mas não produz gabarito: fica fora do numerador E do
  // denominador, como já acontece com o veredito "ambiguo" da Comparação. Nos
  // demais não há nada a medir ainda.
  ambiguo: "pendente",
  sem_comparacao: "pendente",
  aguarda_auto_revisao: "pendente",
  aguarda_arbitragem: "pendente",
  pergunta_alterada: "pendente",
} satisfies Record<
  AutoReviewProvenance,
  "acerto" | "pendente" | "depende_do_veredito"
>;

function classifyAutoReview({ provenance, decision }: AutoReviewCell): "acerto" | "erro" | "pendente" {
  const outcome = AUTO_REVIEW_OUTCOME[provenance];
  if (outcome !== "depende_do_veredito") return outcome;
  return decision?.final_verdict === "humano" ? "erro" : "acerto";
}

// Vence a decisão mais recente. Consenso não é decisão de ninguém e perde para
// qualquer veredito explícito, de qualquer das fontes; empate mantém o
// incumbente, o que torna o resultado estável dada a ordem de inserção.
function beats(candidate: Candidate, incumbent: Candidate): boolean {
  if (candidate.decidedAt && !incumbent.decidedAt) return true;
  if (!candidate.decidedAt) return false;
  return candidate.decidedAt > incumbent.decidedAt!;
}

// Contexto derivado uma vez e compartilhado pelas duas fontes.
interface MetricsContext {
  fieldMap: Map<string, PydanticField>;
  isActiveDocument: (docId: string) => boolean;
  titleOf: (docId: string) => string;
  resolvedAtOf: (docId: string, fieldName: string) => string | null;
  responsesByDoc: Map<string, MetricsResponse[]>;
  responseById: Map<string, MetricsResponse>;
  llmLatestByDoc: Map<string, MetricsResponse>;
  /** Ids das reviews que valem como gabarito (`review-validity.ts`). */
  validReviewIds: ReadonlySet<string>;
  /** O motivo de cada review que não vale, pelo id. */
  invalidReviewReasons: ReadonlyMap<string, ReviewInvalidReason>;
  /** Classes de equivalência por (documento, campo), memoizadas. */
  groupKeysFor: (docId: string, fieldName: string) => Map<string, string>;
  /** Equivalências de valor do campo (escopo do projeto). */
  equivalencesFor: (fieldName: string) => readonly ValueEquivalence[];
}

// A validade de TODA review do projeto, e não só da escolhida por célula: a
// decisão ressuscitada rotula a review de origem pelo motivo da invalidade.
function indexReviewValidity(
  reviews: readonly MetricsReview[],
  fieldMap: ReadonlyMap<string, PydanticField>,
): Pick<MetricsContext, "validReviewIds" | "invalidReviewReasons"> {
  const validReviewIds = new Set<string>();
  const invalidReviewReasons = new Map<string, ReviewInvalidReason>();
  for (const review of reviews) {
    const validity = reviewValidity(review, fieldMap.get(review.field_name));
    if (validity.valid) validReviewIds.add(review.id);
    else invalidReviewReasons.set(review.id, validity.reason);
  }
  return { validReviewIds, invalidReviewReasons };
}

function buildContext(input: LlmErrorMetricsInput): MetricsContext {
  const { fields, documentTitles, responses, equivalences, errorResolutions } = input;
  const fieldMap = new Map(fields.map((f) => [f.name, f]));

  const responsesByDoc = new Map<string, MetricsResponse[]>();
  const responseById = new Map<string, MetricsResponse>();
  const llmLatestByDoc = new Map<string, MetricsResponse>();
  for (const response of responses) {
    const bucket = responsesByDoc.get(response.document_id);
    if (bucket) bucket.push(response);
    else responsesByDoc.set(response.document_id, [response]);
    responseById.set(response.id, response);
    if (response.respondent_type === "llm" && response.is_latest) {
      llmLatestByDoc.set(response.document_id, response);
    }
  }

  const equivalencesByField = groupValueEquivalencesByField(equivalences);
  const equivalencesFor = (fieldName: string) => equivalencesByField.get(fieldName) ?? [];
  // Memoizado: um documento com muitos campos revisados repetiria o union-find
  // por campo à toa.
  const groupKeyCache = new Map<string, Map<string, string>>();
  const groupKeysFor = (docId: string, fieldName: string) => {
    const cacheKey = `${docId}:${fieldName}`;
    const cached = groupKeyCache.get(cacheKey);
    if (cached) return cached;
    // Todas as responses do documento entram, inclusive rodadas anteriores:
    // `chosen_response_id` pode apontar para uma resposta que não é mais a
    // `is_latest`, e é justamente por essas que o fecho transitivo passa.
    const groupKeys = answerGroupKeys(
      (responsesByDoc.get(docId) ?? []).map(withProvenance),
      equivalencesFor(fieldName),
      fieldMap.get(fieldName),
      fieldName,
    );
    groupKeyCache.set(cacheKey, groupKeys);
    return groupKeys;
  };

  const { validReviewIds, invalidReviewReasons } = indexReviewValidity(input.reviews, fieldMap);

  return {
    fieldMap,
    isActiveDocument: (docId) => documentTitles.has(docId),
    titleOf: (docId) => documentTitles.get(docId) || docId,
    resolvedAtOf: (docId, fieldName) =>
      errorResolutions.get(`${docId}:${fieldName}`)?.resolved_at ?? null,
    responsesByDoc,
    responseById,
    llmLatestByDoc,
    validReviewIds,
    invalidReviewReasons,
    groupKeysFor,
    equivalencesFor,
  };
}

// A response que a arbitragem escolheu, por id e no documento da própria
// review. Desde 20260924110000 a FK de `chosen_response_id` é composta com
// `document_id`, e o banco recusa response de outro documento. A guarda fica
// como defesa barata: exibir a resposta de outro documento seria pior que não
// ter nenhuma, e ela não depende de a migration estar aplicada no banco que o
// código lê.
function chosenResponseOf(review: MetricsReview, ctx: MetricsContext): MetricsResponse | undefined {
  if (!review.chosen_response_id) return undefined;
  const response = ctx.responseById.get(review.chosen_response_id);
  return response?.document_id === review.document_id ? response : undefined;
}

type VerdictMatcher = (answer: unknown) => boolean;

// Uma resposta crua bate com o veredito quando as duas estão em branco, ou
// quando o veredito é a resposta na forma crua ou na forma que o card de
// Comparação exibe, que é o que o voto no card grava (data parcial com "—",
// subcampos unidos por ", "). A normalização é a de sempre:
// `normalizeForComparison`, que ignora caixa, acento e espaço.
function textVerdictMatcher(verdict: string): VerdictMatcher {
  const target = normalizeForComparison(verdict);
  return (answer) =>
    (isBlankAnswer(answer) && isBlankAnswer(verdict)) ||
    normalizeForComparison(answer) === target ||
    normalizeForComparison(formatCardAnswer(answer)) === target;
}

// `multi` tem semântica de CONJUNTO de opções, e é assim que
// `computeDivergentFieldNames` o compara: ["a","b"] e ["b","a"] concordam. O
// veredito votado na grade é o JSON `{opção: bool}`; o votado em card (quando
// a pergunta ainda era `single`) é o texto "A, C", lido como uma opção inteira
// ou como partes separadas por ", ".
function multiVerdictMatcher(verdict: string, options: string[]): VerdictMatcher {
  const selection = multiSelectionSet(verdictSelection(verdict, new Set(options)));
  return (answer) => multiSelectionsAgree([multiSelectionSet(answer), selection]);
}

type MatcherField = Pick<PydanticField, "type" | "options">;

function verdictMatcher(verdict: string, field: MatcherField): VerdictMatcher {
  return field.type === "multi" && !!field.options?.length
    ? multiVerdictMatcher(verdict, field.options)
    : textVerdictMatcher(verdict);
}

/** Se uma resposta crua casa com o texto do veredito, pela regra da métrica. */
export function verdictMatchesAnswer(field: MatcherField, verdict: string, answer: unknown): boolean {
  return verdictMatcher(verdict, field)(answer);
}

/**
 * Se duas respostas cruas são a mesma resposta: branco só com branco, `multi`
 * com dois arrays por conjunto de opções (como `computeDivergentFieldNames`),
 * o resto por `normalizeForComparison`. A classe de equivalência (par "=")
 * fica a cargo de quem chama.
 */
export function answersAgree(field: MatcherField, a: unknown, b: unknown): boolean {
  if (isBlankAnswer(a)) return isBlankAnswer(b);
  if (isBlankAnswer(b)) return false;
  if (field.type === "multi" && Array.isArray(a) && Array.isArray(b)) {
    return multiSelectionsAgree([multiSelectionSet(a), multiSelectionSet(b)]);
  }
  return normalizeForComparison(a) === normalizeForComparison(b);
}

interface VerdictAgainstLlm {
  field: PydanticField;
  verdict: string;
  chosenResponseId: string | null;
  llmResponse: MetricsResponse;
  documentResponses: readonly MetricsResponse[];
  groupKeys: ReadonlyMap<string, string>;
}

// O LLM errou este campo, na leitura da Comparação? Errou sse o valor dele
// difere do VALOR do veredito, e não da resposta atual de quem a arbitragem
// escolheu: o codificador pode ter editado a resposta depois da arbitragem, e
// o Gabarito e o export leem o veredito. A exceção é a equivalência "=" de
// valor da versão atual da pergunta: se ela liga (direto ou por
// transitividade, pelo union-find de `valueEquivalenceEdges`) a resposta do
// LLM a uma resposta cujo valor atual é o do veredito, o revisor declarou os
// dois valores a mesma resposta.
//
// Em `multi` a métrica se separa de `computeDivergentFieldNames` num ponto, de
// propósito: aqui o par marcado pelo revisor vale, e lá não, porque a
// Comparação não oferece par em campo `multi` e o campo segue divergente até
// ser arbitrado.
function comparisonIsError(
  review: MetricsReview,
  field: PydanticField,
  llmResponse: MetricsResponse,
  ctx: MetricsContext,
): boolean {
  return verdictDivergesFromLlm({
    field, verdict: review.verdict, chosenResponseId: review.chosen_response_id, llmResponse,
    documentResponses: ctx.responsesByDoc.get(review.document_id) ?? [],
    groupKeys: ctx.groupKeysFor(review.document_id, review.field_name),
  });
}

function verdictDivergesFromLlm(input: VerdictAgainstLlm): boolean {
  const { field, verdict, chosenResponseId, llmResponse } = input;
  // O revisor escolheu a própria resposta do LLM. Resposta de LLM não é
  // editada no lugar: rodada nova grava outra linha.
  if (chosenResponseId === llmResponse.id) return false;

  const matches = verdictMatcher(verdict, field);
  if (matches(llmResponse.answers?.[field.name])) return false;
  return !pairedWithVerdict(input, matches);
}

function pairedWithVerdict(input: VerdictAgainstLlm, matches: VerdictMatcher): boolean {
  const { field, llmResponse, documentResponses, groupKeys } = input;
  const llmKey = groupKeys.get(llmResponse.id);
  if (llmKey === undefined) return false;
  // A própria resposta do LLM entra na varredura sem efeito: quem chega aqui já
  // sabe que ela não bate com o veredito.
  return documentResponses.some(
    (response) =>
      groupKeys.get(response.id) === llmKey &&
      matches(response.answers?.[field.name]),
  );
}

export interface BothCorrectInput {
  field: PydanticField;
  /** O veredito da fonte (`reviews.verdict`), só da Comparação. */
  verdict: string;
  chosenResponseId: string | null;
  llmResponse: MetricsResponse;
  /** Todas as responses do documento, de qualquer rodada: o union-find as usa. */
  documentResponses: readonly MetricsResponse[];
  /** As respostas humanas `is_latest` da rodada corrente. */
  currentHumans: readonly MetricsResponse[];
  /** Equivalências de valor do campo (escopo do projeto). */
  equivalences: readonly ValueEquivalence[];
}

/**
 * O valor que "Ambos corretos" grava quando o veredito ficou para trás (#758),
 * ou `null`. Vale quando o veredito diverge da resposta do LLM pela regra da
 * métrica (`comparisonIsError`), todo pesquisador corrente concorda com o LLM
 * (`answersAgree` ou a mesma classe de equivalência) e o valor cabe no domínio
 * atual da pergunta. O valor é a resposta do LLM; em pergunta condicional com
 * todos em branco, o vazio canônico do tipo. Fora de condicional o branco não é
 * resposta, e não há valor.
 *
 * A fila calcula o valor e o envia com a decisão. `set_error_resolution` só
 * confere o que o contexto da decisão prova (fonte Comparação, escolhida que
 * não é o LLM, valor igual à resposta do LLM e no domínio do campo): dos
 * demais pesquisadores o contexto guarda só o hash das codificações
 * (`cell_answers_hash`), que não se lê de volta, e os pares "=" não estão nele.
 * Pelo hash, a decisão gravada fica stale quando um pesquisador muda de
 * resposta; um par "=" criado ou removido depois não a derruba.
 */
export function bothCorrectCommonValue(input: BothCorrectInput): { value: unknown } | null {
  const { field, llmResponse, currentHumans } = input;
  const llmAnswer = llmResponse.answers?.[field.name];
  let value: unknown;
  if (isBlankAnswer(llmAnswer)) {
    if (!isConditionalField(field)) return null;
    value = blankAnswerFor(field);
  } else if (hasResolutionValue(field, llmAnswer)) {
    value = llmAnswer;
  } else {
    return null;
  }

  const groupKeys = answerGroupKeys(
    input.documentResponses.map(withProvenance),
    input.equivalences,
    field,
    field.name,
  );
  if (!verdictDivergesFromLlm({ ...input, groupKeys })) return null;
  if (currentHumans.length === 0) return null;
  const llmKey = groupKeys.get(llmResponse.id);
  const agrees = (human: MetricsResponse) =>
    answersAgree(field, llmAnswer, human.answers?.[field.name]) ||
    (llmKey !== undefined && groupKeys.get(human.id) === llmKey);
  return currentHumans.every(agrees) ? { value } : null;
}

// A resposta escolhida só serve de forma crua do veredito enquanto ainda é o
// veredito; editada depois da arbitragem, pré-marcaria no seletor um valor que
// ninguém arbitrou.
function chosenValueOf(review: MetricsReview, field: PydanticField, ctx: MetricsContext): unknown {
  const chosen = chosenResponseOf(review, ctx)?.answers?.[review.field_name];
  return chosen !== undefined && verdictMatcher(review.verdict, field)(chosen) ? chosen : undefined;
}

// As respostas humanas correntes do documento, uma por pessoa, como na Comparação.
function currentHumansOf(docId: string, ctx: MetricsContext): MetricsResponse[] {
  return latestPerRespondent(
    (ctx.responsesByDoc.get(docId) ?? []).filter((response) => response.respondent_type === "humano" && response.is_latest),
  );
}

// O que cada pesquisador responde agora, para o card mostrar ao lado do
// veredito anterior.
function currentHumanAnswersOf(docId: string, fieldName: string, ctx: MetricsContext): CurrentHumanAnswer[] {
  return currentHumansOf(docId, ctx)
    .map((response) => ({ responseId: response.id, name: response.respondent_name || "Pesquisador", answer: formatAnswer(response.answers?.[fieldName]) }))
    .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
}

// A decisão explícita do revisor vence a classificação automática: "Ambos
// corretos" sem valor tira o erro do LLM mantendo o veredito; as decisões que
// aprovam valor dizem de quem foi o erro ("Ambos corretos" com o valor comum
// é `approved` sem erro do LLM).
function resolutionIsError(resolution: EffectiveErrorResolution, measured: boolean): boolean {
  if (resolution.status === "upheld") return false;
  return resolution.status === "approved" ? resolution.isLlmError : measured;
}

/* ── Fonte A: Comparação (`reviews`) ── */
// Uma review por célula, entre as que valem (`resolveValidCells`): a
// rodada não entra na regra, a versão da pergunta sim. Célula cujo veredito
// perdeu a validade sai do numerador e do denominador até ser rearbitrada.
function comparisonCandidates(
  cells: ReadonlyMap<string, CellDecision<MetricsReview>>,
  ctx: MetricsContext,
): Candidate[] {
  const candidates: Candidate[] = [];

  for (const { review } of cells.values()) {
    // Sem resposta escolhida o veredito é "ambiguo", "pular", resposta nova
    // digitada ou a grade de `multi`: nenhum deles entrava na métrica, e
    // continuam fora. A escolha por célula vem antes deste filtro, a mesma do
    // Gabarito: um "ambiguo" mais recente tira a célula da métrica em vez de
    // deixar valer um veredito que o Gabarito já não mostra.
    if (!review.chosen_response_id) continue;

    // Documento excluído (soft delete) sai da métrica inteira, não só do
    // título: medir o acerto do LLM sobre um documento que o coordenador tirou
    // do projeto é ruído em ambos os sentidos.
    if (!ctx.isActiveDocument(review.document_id)) continue;

    const llmResponse = ctx.llmLatestByDoc.get(review.document_id);
    if (!llmResponse) continue;

    const field = ctx.fieldMap.get(review.field_name);
    if (!isMeasurableField(field)) continue;

    candidates.push(buildComparisonCandidate(review, field, llmResponse, ctx));
  }

  return candidates;
}

function buildComparisonCandidate(
  review: MetricsReview,
  field: PydanticField,
  llmResponse: MetricsResponse,
  ctx: MetricsContext,
): Candidate {
  const isError = comparisonIsError(review, field, llmResponse, ctx);
  const common = isError ? bothCorrectCommonValue({
    field, verdict: review.verdict, chosenResponseId: review.chosen_response_id, llmResponse,
    documentResponses: ctx.responsesByDoc.get(review.document_id) ?? [],
    currentHumans: currentHumansOf(review.document_id, ctx),
    equivalences: ctx.equivalencesFor(review.field_name),
  }) : null;
  const shared: SharedEntryFields = {
    documentId: review.document_id,
    documentTitle: ctx.titleOf(review.document_id),
    fieldName: review.field_name,
    schemaVersion: responseVersionLabel(llmResponse),
    reviewedAt: review.decided_at,
  };

  return {
    documentId: review.document_id,
    fieldName: review.field_name,
    decidedAt: review.decided_at,
    isError,
    error: isError
      ? {
          ...shared,
          fieldDescription: field.description || review.field_name,
          llmAnswer: formatAnswer(llmResponse.answers?.[review.field_name]),
          llmJustification:
            llmResponse.justifications?.[review.field_name] || null,
          chosenVerdict: review.verdict,
          chosenValue: chosenValueOf(review, field, ctx),
          reviewerComment: review.comment,
          resolvedAt: ctx.resolvedAtOf(review.document_id, review.field_name),
          llmResponseId: llmResponse.id,
          chosenResponseId: review.chosen_response_id,
          source: "comparacao",
          sourceId: review.id,
          currentHumanAnswers: currentHumanAnswersOf(review.document_id, review.field_name, ctx),
          ...(common ? { bothCorrectValue: common } : {}),
        }
      : null,
    entry: { ...shared, isError },
  };
}

type SharedEntryFields = Omit<ReviewedEntry, "isError">;

// Os snapshots congelam os valores sobre os quais o veredito foi dado; a
// resposta atual pode já ter sido revisada desde então. `arbitratedLlm` é a
// response a que o veredito se refere (`decision.llm_response_id`), que depois de
// uma nova rodada NÃO é mais a `is_latest`: parear o snapshot da rodada 1 com a
// justificativa e a versão de schema da rodada 2 mostraria ao coordenador um
// argumento que defende outra resposta, e arquivaria o erro sob a versão errada.
function buildAutoReviewError(
  decision: AutoReviewDecision,
  field: PydanticField,
  arbitratedLlm: MetricsResponse,
  shared: SharedEntryFields,
  ctx: MetricsContext,
): LlmError {
  const { documentId, fieldName } = shared;
  return {
    ...shared,
    fieldDescription: field.description || fieldName,
    llmAnswer: formatAnswer(decision.llm_answer_snapshot ?? arbitratedLlm.answers?.[fieldName]),
    llmJustification: arbitratedLlm.justifications?.[fieldName] || null,
    chosenVerdict: formatAnswer(decision.human_answer_snapshot),
    chosenValue: decision.human_answer_snapshot,
    reviewerComment: decision.arbitrator_comment,
    resolvedAt: ctx.resolvedAtOf(documentId, fieldName),
    llmResponseId: arbitratedLlm.id,
    chosenResponseId: decision.human_response_id,
    source: "auto_revisao",
    sourceId: decision.id,
    currentHumanAnswers: currentHumanAnswersOf(documentId, fieldName, ctx),
  };
}

/* ── Fonte B: Auto-revisão ── */
function autoReviewCandidate(cell: AutoReviewCell, ctx: MetricsContext): Candidate | null {
  const { documentId, fieldName, decision } = cell;
  const outcome = classifyAutoReview(cell);
  const field = ctx.fieldMap.get(fieldName);
  const arbitratedLlm =
    (decision && ctx.responseById.get(decision.llm_response_id)) ?? ctx.responseById.get(cell.llmResponseId);
  if (outcome === "pendente" || !field || !arbitratedLlm || !ctx.isActiveDocument(documentId)) return null;

  const isError = outcome === "erro";
  const decidedAt = decision?.final_decided_at ?? decision?.self_reviewed_at ?? null;
  const shared: SharedEntryFields = {
    documentId,
    documentTitle: ctx.titleOf(documentId),
    fieldName,
    schemaVersion: responseVersionLabel(arbitratedLlm),
    // Consenso não tem instante de decisão; a data da resposta do LLM é o que
    // situa a entrada no tempo para o filtro de período.
    reviewedAt: decidedAt ?? arbitratedLlm.created_at,
  };
  return {
    documentId,
    fieldName,
    decidedAt,
    isError,
    error: isError && decision ? buildAutoReviewError(decision, field, arbitratedLlm, shared, ctx) : null,
    entry: { ...shared, isError },
  };
}

// Caso que saiu da lista de divergências (o LLM corrente concorda, a review foi
// substituída) mas tem decisão gravada: volta à fila a partir do contexto
// salvo, para a decisão continuar visível e reabrível. Só enquanto ela vale:
// contexto corrente (não `stale`) e, se ela depende do veredito de origem
// ("Ambos corretos", "Em discussão"), veredito ainda válido. Decisão que grava
// valor próprio vale mesmo com a fonte inválida (`read_error_resolutions`),
// e volta com `sourceInvalidReason`: ela pode ser redecidida entre as outras
// decisões com valor próprio, mas não virar uma que dependa da fonte.
// As que perderam a validade vão para `lapsed`, que a fila conta à parte;
// documento excluído e campo fora da métrica saem sem contar, como antes.
type RevivedOutcome = { kind: "revived"; error: LlmError } | { kind: "lapsed"; lapsed: LapsedDecision } | { kind: "ignored" };

function reviveDecision(resolution: ErrorResolutionRow, ctx: MetricsContext): RevivedOutcome {
  const saved = resolution.context;
  const field = ctx.fieldMap.get(resolution.field_name);
  if (!saved || !isMeasurableField(field) || !ctx.isActiveDocument(resolution.document_id)) return { kind: "ignored" };
  if (effectiveErrorResolution(resolution).status === "stale") {
    return { kind: "lapsed", lapsed: {
      documentId: resolution.document_id, documentTitle: ctx.titleOf(resolution.document_id),
      fieldName: resolution.field_name, fieldDescription: field.description || resolution.field_name,
      decision: resolution.decision, resolvedAt: resolution.resolved_at,
    } };
  }
  return { kind: "revived", error: revivedCase(resolution, saved, field, ctx) };
}

function revivedCase(
  resolution: ErrorResolutionRow,
  saved: NonNullable<ErrorResolutionRow["context"]>,
  field: PydanticField,
  ctx: MetricsContext,
): LlmError {
  const autoReview = saved.source.kind === "auto_revisao";
  const sourceId = typeof saved.source.id === "string" ? saved.source.id : null;
  return {
    documentId: resolution.document_id, documentTitle: ctx.titleOf(resolution.document_id),
    fieldName: resolution.field_name, fieldDescription: field.description,
    llmAnswer: formatAnswer(saved.llm_value.value),
    // Na Comparação o veredito é o da review gravada na fonte; a resposta
    // humana do contexto é a de um codificador e não vira "veredito".
    chosenVerdict: autoReview ? formatAnswer(saved.human_value.value) : String(saved.source.verdict ?? ""),
    ...(autoReview ? { chosenValue: saved.human_value.value } : {}),
    llmJustification: null, reviewerComment: null, resolvedAt: resolution.resolved_at,
    reviewedAt: resolution.resolved_at, schemaVersion: null,
    llmResponseId: saved.llm_response_id, chosenResponseId: saved.human_response_id,
    source: autoReview ? "auto_revisao" : "comparacao",
    sourceId,
    ...sourceInvalidity(autoReview, sourceId, ctx),
    currentHumanAnswers: currentHumanAnswersOf(resolution.document_id, resolution.field_name, ctx),
  };
}

// Só a fonte da Comparação é review; a da auto-revisão já é conferida por
// `llm_error_context` contra o `field_reviews` corrente.
function sourceInvalidity(
  autoReview: boolean,
  sourceId: string | null,
  ctx: MetricsContext,
): Pick<LlmError, "sourceInvalidReason"> {
  if (autoReview || !sourceId || ctx.validReviewIds.has(sourceId)) return {};
  return { sourceInvalidReason: ctx.invalidReviewReasons.get(sourceId) ?? "veredito_apagado" };
}

export function computeLlmErrorMetrics(input: LlmErrorMetricsInput): {
  errors: LlmError[];
  reviewedEntries: ReviewedEntry[];
  /** Decisões que a fila deixou de mostrar por terem perdido a validade. */
  lapsedDecisions: LapsedDecision[];
} {
  const ctx = buildContext(input);

  const cells = resolveValidCells(input.reviews, ctx.fieldMap);
  const errorResolutions = new Map(
    [...input.errorResolutions].map(([key, row]) => [key, decisionUnderVerdict(row, cells.get(key)?.review)] as const),
  );

  const candidates = [
    ...comparisonCandidates(cells, ctx),
    ...input.autoReviewCells.flatMap((cell) => autoReviewCandidate(cell, ctx) ?? []),
  ];

  /* ── Deduplicação por (documento, campo) ── */
  // Vale tanto ENTRE as fontes quanto DENTRO da Comparação: `reviews` é única
  // por (projeto, doc, campo, revisor), então um campo revisado por três
  // pessoas rendia três entradas e pesava o triplo na taxa. Uma entrada por
  // campo é a leitura certa de "quantos campos o LLM errou" — medido no
  // projeto Zolgensma, o efeito é de menos de 1 ponto percentual (961 reviews
  // colapsam em 898 campos), mas o peso deixa de depender de quantas pessoas
  // passaram pelo documento.
  const winners = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const key = `${candidate.documentId}:${candidate.fieldName}`;
    const incumbent = winners.get(key);
    if (!incumbent || beats(candidate, incumbent)) winners.set(key, candidate);
  }

  // Ordem estável por (documento, campo): a ordem de retorno do Postgres não é
  // garantida, e a UI exibe esta lista como está quando o sort é "default".
  const sorted = [...winners.values()].sort((a, b) =>
    a.documentId === b.documentId
      ? a.fieldName.localeCompare(b.fieldName)
      : a.documentId.localeCompare(b.documentId),
  );

  const cases = new Map<string, LlmError>(sorted.flatMap((c) => c.error ? [[`${c.documentId}:${c.fieldName}`, c.error] as const] : []));
  const lapsedDecisions: LapsedDecision[] = [];
  for (const [key, resolution] of errorResolutions) {
    if (cases.has(key)) continue;
    const outcome = reviveDecision(resolution, ctx);
    if (outcome.kind === "revived") cases.set(key, outcome.error);
    else if (outcome.kind === "lapsed") lapsedDecisions.push(outcome.lapsed);
  }
  return {
    lapsedDecisions,
    errors: [...cases.entries()].map(([key, error]) => ({
      ...error,
      resolution: errorResolutions.get(key),
    })),
    reviewedEntries: sorted.map((c) => {
      const resolution = effectiveErrorResolution(errorResolutions.get(`${c.documentId}:${c.fieldName}`));
      return {
        ...c.entry,
        isError: resolutionIsError(resolution, c.entry.isError),
        isPending: resolution.status === "discussion",
      };
    }),
  };
}
