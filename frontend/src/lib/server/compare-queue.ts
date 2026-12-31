// Carregador da fila de comparação (analyze/compare/page.tsx), #751.
//
// `loadCompareQueue` faz as buscas no Supabase e compõe, em ordem, as funções
// puras deste arquivo (extraídas do Server Component no #388) até as props de
// <ComparePage>. As funções são internas: a composição é o que tem contrato, e
// é por ela que os testes entram, para que mexer na ordem (o que alimenta o
// quê) quebre um teste. A página fica com autenticação, erro e render.

import {
  currentValueEquivalences,
  groupValueEquivalencesByField,
  type ValueEquivalence,
  type ValueEquivalencesByField,
} from "@/lib/equivalence";
import { parseAnswerProvenance } from "@/lib/answer-staleness";
import { isFieldApplicable } from "@/lib/compare-divergence";
import { comparisonSet, type ComparisonSet } from "@/lib/comparison-set";
import { readCompareTexts } from "@/lib/server/compare-document-text";
import { withProfileNames } from "@/lib/respondent-names";
import { readProfileNames } from "@/lib/server/respondent-names";
import {
  assignedCompareDocIds,
  compareDefaultsForMode,
  readCompareFilters,
  resolveShowAllQueue,
  type CompareFiltersValue,
} from "@/lib/compare-filters";
import {
  type SchemaVersion,
  formatVersion,
  compareVersions,
  isSubmittedResponse,
  latestMajorAnchor,
  projectSchemaVersion,
  resolveMinVersion,
  responseQualifiesForVersion,
  responseVersionLabel,
  storedVersion,
} from "@/lib/compare-version";
import type { resolveProjectQueueIdentity } from "@/lib/auth";
import type { ReviewsByDoc, StaleReviewsByDoc } from "@/lib/compare-reviews";
import { awaitingByDocument } from "@/lib/reopened-questions";
import { reviewValidity } from "@/lib/review-validity";
import { serverErrorScope } from "@/lib/server-error";
import { byId, fetchAllAfterId, fetchAllIn, type PagedResult } from "@/lib/supabase/fetch-all-paged";
import type { SupabaseServerClient } from "@/lib/supabase/server";
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";
import { fetchProjectValueEquivalences } from "@/lib/server/value-equivalence-query";
import type {
  CompareDocument,
  CompareResponse,
  DocCoverage,
  QueueAbsence,
  QueueAbsenceReason,
} from "@/lib/compare-types";

// A row da fila é o tipo wire (`CompareResponse`, o mesmo que <ComparePage>
// recebe na prop `responses`) mais o `document_id`, que a query traz e o
// agrupamento por documento usa. O `extends` é o que impede o drift: antes os
// dois shapes eram declarados campo a campo em módulos diferentes sob o mesmo
// nome, e já tinham divergido — o wire ficou sem `document_id` enquanto o mesmo
// objeto atravessava a fronteira RSC -> client em `compare/page.tsx`
// (`responsesMap` sai daqui e entra na prop tipada com o wire), compilando em
// silêncio porque no call site não é object literal e não há excess property
// check.
// `inapplicable_fields` só existe depois de `onlyFields`.
interface CompareQueueResponse extends Omit<CompareResponse, "inapplicable_fields"> {
  document_id: string;
}

// A cobertura que a qualificação do documento consegue medir: tudo menos o
// `reviewedCount`, que depende dos vereditos buscados depois dela (ver
// `buildReviewsAndReviewedCounts`).
type QualifiedCoverage = Omit<DocCoverage, "reviewedCount">;

// Row solta o suficiente para aceitar o resultado do select do Supabase (que
// também traz o join `documents`, cujo tipo inferido não bate 1:1 com
// CompareDocument) sem replicar seu tipo inferido — mesma pragmática
// do `as unknown as CompareQueueResponse` abaixo. Sem index signature de
// propósito: bastam os campos abaixo (structural typing ignora os demais
// campos da row), e um index signature exigiria o mesmo em qualquer valor
// passado.
interface RawResponseRow extends ResponseLabelRow {
  answers: Record<string, unknown> | null;
  answer_field_hashes?: AnswerFieldHashes;
  document_id: string;
  is_partial: boolean;
  created_at: string;
  documents?: unknown;
}

// O que `respondentNames` e `availableVersions` leem de cada resposta. Valem
// para o histórico todo (inclusive `is_latest = false`), que a qualificação
// descarta: por isso as respostas substituídas vêm só com estas colunas, e não
// com `answers`/`justifications` (ver a leitura em `loadCompareQueue`).
interface ResponseLabelRow {
  id: string;
  respondent_type: string;
  respondent_id: string | null;
  respondent_name: string | null;
  schema_version_major: number | null;
  schema_version_minor: number | null;
  schema_version_patch: number | null;
}

interface VersionLogRow {
  id: string;
  version_major: number | null;
  version_minor: number | null;
  version_patch: number | null;
}

interface AssignmentRow {
  id: string;
  document_id: string;
  user_id: string;
  type: string;
  status: string;
  round_id: string;
  reopened_fields: string[];
}

interface ReviewRow {
  id: string;
  document_id: string;
  field_name: string;
  verdict: string;
  chosen_response_id: string | null;
  comment: string | null;
  reviewer_id: string | null;
  /** `reviews.field_hash`: o hash do campo quando a arbitragem foi feita. */
  field_hash: string | null;
}

interface CommentCountRow {
  id: string;
  document_id: string | null;
  field_name: string | null;
}

interface SuggestionCountRow {
  id: string;
  field_name: string;
}

function indexResponsesByDoc(allResponses: readonly RawResponseRow[] | null): {
  responsesByDoc: Map<string, CompareQueueResponse[]>;
  docsMetaMap: Map<string, CompareDocument>;
} {
  const responsesByDoc = new Map<string, CompareQueueResponse[]>();
  const docsMetaMap = new Map<string, CompareDocument>();

  allResponses?.forEach((r) => {
    const docId = r.document_id;
    if (!responsesByDoc.has(docId)) responsesByDoc.set(docId, []);
    responsesByDoc.get(docId)!.push(r as unknown as CompareQueueResponse);
    // `documents` é 1:1 por doc (join pela FK document_id) — grava só na
    // primeira ocorrência em vez de sobrescrever a cada resposta do mesmo doc.
    if (r.documents && !docsMetaMap.has(docId)) {
      docsMetaMap.set(docId, r.documents as CompareDocument);
    }
  });

  return { responsesByDoc, docsMetaMap };
}

// Respondent names list (do conjunto todo, antes de filtrar)
function extractRespondentNames(allResponses: readonly ResponseLabelRow[] | null): string[] {
  return [
    ...new Set(
      allResponses?.flatMap((r) => (r.respondent_name ? [r.respondent_name] : [])) ?? [],
    ),
  ];
}

// Build distinct ordered version list desc — une versões do schema_change_log
// com as efetivamente gravadas em responses (cobre respostas antigas cuja versão
// foi inferida e não tem entry classificada no log).
function buildAvailableVersions(
  versionLog: readonly VersionLogRow[] | null,
  allResponses: readonly ResponseLabelRow[] | null,
): string[] {
  const versionSet = new Set<string>();
  for (const v of versionLog ?? []) {
    const version = storedVersion(v.version_major, v.version_minor, v.version_patch);
    if (version) versionSet.add(formatVersion(version));
  }
  for (const r of allResponses ?? []) {
    const label = responseVersionLabel(r);
    if (label) versionSet.add(label);
  }
  return Array.from(versionSet).toSorted((a, b) => compareVersions(b, a));
}

// Coding-type assignments map per doc (denominator for % atribuídos)
function buildCodingAssignedByDoc(
  allAssignments: readonly AssignmentRow[] | null,
): Map<string, Set<string>> {
  const codingAssignedByDoc = new Map<string, Set<string>>();
  for (const a of allAssignments ?? []) {
    if (a.type !== "codificacao") continue;
    if (!codingAssignedByDoc.has(a.document_id)) {
      codingAssignedByDoc.set(a.document_id, new Set());
    }
    codingAssignedByDoc.get(a.document_id)!.add(a.user_id);
  }
  return codingAssignedByDoc;
}

function buildAwaitingByDoc(
  fields: PydanticField[],
  allAssignments: readonly AssignmentRow[],
  responses: readonly RawResponseRow[],
  currentRoundId: string | null,
): Map<string, ReadonlySet<string>> {
  const tasks = allAssignments.filter((a) => a.type === "codificacao");
  return awaitingByDocument({ fields, tasks, currentRoundId, responses });
}

// Status per user-doc for compare assignment (used in list and panel).
// showAll (coordenador na aba "Todos") não tem um único assignment individual
// de referência — mapa vazio. Na aba "Meus" (showAll=false), vale tanto para
// coordenador quanto para não-coordenador: mesmo filtro por user_id.
function buildCompareAssignmentStatusByDoc(
  allAssignments: readonly AssignmentRow[] | null,
  showAll: boolean,
  userId: string,
): Map<string, "pendente" | "em_andamento" | "concluido"> {
  const compareAssignmentStatusByDoc = new Map<
    string,
    "pendente" | "em_andamento" | "concluido"
  >();
  if (showAll) return compareAssignmentStatusByDoc;
  for (const a of allAssignments ?? []) {
    if (a.type !== "comparacao" || a.user_id !== userId) continue;
    compareAssignmentStatusByDoc.set(
      a.document_id,
      a.status as "pendente" | "em_andamento" | "concluido",
    );
  }
  return compareAssignmentStatusByDoc;
}

// Os filtros da fila com o que se resolve deles.
interface QueueLens {
  filters: CompareFiltersValue;
  minVersion: SchemaVersion | null;
  sinceMs: number | null;
}

function queueLens(filters: CompareFiltersValue, projectVersion: SchemaVersion): QueueLens {
  return {
    filters,
    minVersion: resolveMinVersion(filters.version, projectVersion),
    sinceMs: filters.since ? new Date(filters.since).getTime() : null,
  };
}

interface QualifyDocumentsContext {
  compareAssignedDocIds: Set<string> | null;
  codingAssignedByDoc: Map<string, Set<string>>;
  compareAssignmentStatusByDoc: Map<string, "pendente" | "em_andamento" | "concluido">;
  lens: QueueLens;
  /** A fila sem nenhum filtro escolhido na tela. */
  defaultLens: QueueLens;
  fields: PydanticField[];
  equivalencesByField: ValueEquivalencesByField;
  /** Por documento, as perguntas reabertas à espera de nova resposta (#1128). */
  awaitingByDoc: ReadonlyMap<string, ReadonlySet<string>>;
}

interface QualifiedDocumentsResult {
  qualifiedDocIds: string[];
  divergentFields: Record<string, string[]>;
  responsesMap: Record<string, CompareResponse[]>;
  coverageByDoc: Record<string, QualifiedCoverage>;
  absence: QueueAbsence;
}

// Lente efêmera da URL (`since`). Aplicada antes do conjunto de comparação, que
// decide versão, completude e divergência; ver comparison-set.ts. O filtro de
// respondente escolhe documentos, e não respostas (`answeredBy`).
function applyQueueLens(docResponses: CompareQueueResponse[], { sinceMs }: QueueLens): CompareQueueResponse[] {
  if (sinceMs === null) return docResponses;
  return docResponses.filter((r) => new Date(r.created_at).getTime() >= sinceMs);
}

function answeredBy(respondent: string, counted: readonly CompareQueueResponse[]): boolean {
  return respondent === "all" || counted.some((r) => r.respondent_name === respondent);
}

interface CoverageMetrics {
  humanCount: number;
  totalCount: number;
  assignedCodingCount: number;
  humansFromAssigned: number;
  pct: number;
}

function computeCoverageMetrics(
  set: ComparisonSet<CompareQueueResponse>,
  assignedUsers: Set<string>,
): CoverageMetrics {
  const qualifiedResponses = set.counted;
  const humanCount = set.humanRespondentCount;
  const totalCount = qualifiedResponses.length;
  const assignedCodingCount = assignedUsers.size;
  const humansFromAssigned = new Set(
    qualifiedResponses
      .filter(
        (r) =>
          r.respondent_type === "humano" && r.respondent_id && assignedUsers.has(r.respondent_id),
      )
      .map((r) => r.respondent_id),
  ).size;
  const pct =
    assignedCodingCount === 0 ? 100 : Math.round((humansFromAssigned / assignedCodingCount) * 100);
  return { humanCount, totalCount, assignedCodingCount, humansFromAssigned, pct };
}

function meetsCoverageThresholds(metrics: CoverageMetrics, filters: CompareFiltersValue): boolean {
  if (metrics.humanCount < filters.minHumans) return false;
  if (metrics.totalCount < filters.minTotal) return false;
  // O gate de "% atribuídos que responderam" só faz sentido quando se espera
  // ≥ 2 humanos. Em compare_llm (piso de 1 humano + LLM) ele esconderia docs
  // de 1 codificador onde há mais de um atribuído — fora do que o gatilho de
  // comparação exige. Aplica-se só quando o piso de humanos é ≥ 2.
  if (
    filters.minHumans >= 2 &&
    metrics.assignedCodingCount > 0 &&
    metrics.pct < filters.minAssignedPct
  ) {
    return false;
  }
  return true;
}

interface QualifiedDocument {
  qualifiedResponses: CompareResponse[];
  divergent: string[];
  coverage: QualifiedCoverage;
}

// A tela só abre campos divergentes, e cada veredito recarrega a fila inteira:
// respostas e justificativas dos demais campos não vão ao navegador.
// `answer_field_hashes` vai inteiro porque vazio significa versão desconhecida
// (`parseAnswerProvenance`), e não "sem hash deste campo".
function onlyFields(response: CompareQueueResponse, divergent: PydanticField[]): CompareResponse {
  const names = divergent.map((field) => field.name);
  const provenance = parseAnswerProvenance(response.answer_field_hashes);
  const pick = <T>(byField: Record<string, T>) =>
    Object.fromEntries(Object.entries(byField).filter(([name]) => names.includes(name)));
  return {
    ...response,
    answers: pick(response.answers),
    justifications: response.justifications && pick(response.justifications),
    inapplicable_fields: divergent.flatMap((field) =>
      isFieldApplicable(field, response.answers, provenance) ? [] : [field.name]),
  };
}

type QualifyOutcome =
  | ({ status: "na_fila" } & QualifiedDocument)
  | { status: "concordam" }
  | { status: "aguardam_resposta" }
  | { status: "sem_par" };

function qualifyDocument(
  docId: string,
  docResponses: CompareQueueResponse[],
  ctx: QualifyDocumentsContext,
  lens: QueueLens,
): QualifyOutcome {
  const set = comparisonSet({
    fields: ctx.fields,
    responses: applyQueueLens(docResponses, lens),
    minVersion: lens.minVersion,
    equivalencesByField: ctx.equivalencesByField,
  });
  const assignedUsers = ctx.codingAssignedByDoc.get(docId) ?? new Set<string>();
  const metrics = computeCoverageMetrics(set, assignedUsers);

  if (!answeredBy(lens.filters.respondent, set.counted)) return { status: "sem_par" };
  if (!meetsCoverageThresholds(metrics, lens.filters)) return { status: "sem_par" };

  if (set.toResolve.length === 0) return { status: "concordam" };
  // A pergunta reaberta só volta a ser decidida depois das respostas novas.
  const awaiting = ctx.awaitingByDoc.get(docId);
  const divergent = set.toResolve.filter((name) => !awaiting?.has(name));
  if (divergent.length === 0) return { status: "aguardam_resposta" };

  const divergentFields = ctx.fields.filter((field) => divergent.includes(field.name));
  return {
    status: "na_fila",
    qualifiedResponses: set.counted.map((response) => onlyFields(response, divergentFields)),
    divergent,
    coverage: {
      docId,
      humanCount: metrics.humanCount,
      totalCount: metrics.totalCount,
      assignedCodingCount: metrics.assignedCodingCount,
      humansFromAssigned: metrics.humansFromAssigned,
      divergentCount: divergent.length,
      assignmentStatus: ctx.compareAssignmentStatusByDoc.get(docId) ?? null,
    },
  };
}

// Por que o documento não entrou. Mede de novo sem os filtros da tela, depois só
// com a versão escolhida nela (que pode alcançar mais que o padrão) e, por fim,
// sem piso de versão: o primeiro desfecho com par a comparar dá o motivo.
function absenceReason(
  docId: string,
  docResponses: CompareQueueResponse[],
  ctx: QualifyDocumentsContext,
): QueueAbsenceReason {
  const statusFrom = (minVersion: SchemaVersion | null) =>
    qualifyDocument(docId, docResponses, ctx, { ...ctx.defaultLens, minVersion }).status;
  for (const minVersion of [ctx.defaultLens.minVersion, ctx.lens.minVersion]) {
    const status = statusFrom(minVersion);
    if (status === "na_fila") return "filtro";
    if (status === "concordam" || status === "aguardam_resposta") return status;
  }
  return statusFrom(null) === "sem_par" ? "faltam_respostas" : "versao";
}

// Versões, da mais nova à mais antiga, das respostas que o piso padrão corta.
function versionsBelowFloor(responses: CompareQueueResponse[], floor: SchemaVersion | null): string[] {
  const labels = responses
    .filter((r) => isSubmittedResponse(r) && !responseQualifiesForVersion(r, floor))
    .map(responseVersionLabel)
    .filter((label) => label !== null);
  return [...new Set(labels)].toSorted((a, b) => compareVersions(b, a));
}

function buildQueueAbsence(
  scope: readonly string[],
  queued: Record<string, unknown>,
  responsesByDoc: Map<string, CompareQueueResponse[]>,
  ctx: QualifyDocumentsContext,
): QueueAbsence {
  const absent = scope
    .filter((docId) => !Object.hasOwn(queued, docId))
    .map((docId) => {
      const responses = responsesByDoc.get(docId) ?? [];
      const reason = responses.length > 0 ? absenceReason(docId, responses, ctx) : "indisponivel";
      return { reason, responses };
    });
  const reasons: QueueAbsence["reasons"] = {};
  for (const { reason } of absent) reasons[reason] = (reasons[reason] ?? 0) + 1;
  return {
    total: scope.length,
    reasons,
    olderVersions: versionsBelowFloor(
      absent.flatMap(({ reason, responses }) => (reason === "versao" ? responses : [])),
      ctx.defaultLens.minVersion,
    ),
  };
}

function qualifyDocumentsForCompare(
  responsesByDoc: Map<string, CompareQueueResponse[]>,
  docsMetaMap: Map<string, CompareDocument>,
  ctx: QualifyDocumentsContext,
): QualifiedDocumentsResult {
  const qualifiedDocIds: string[] = [];
  const divergentFields: Record<string, string[]> = {};
  const responsesMap: Record<string, CompareResponse[]> = {};
  const coverageByDoc: Record<string, QualifiedCoverage> = {};

  for (const [docId, docResponses] of responsesByDoc) {
    if (ctx.compareAssignedDocIds && !ctx.compareAssignedDocIds.has(docId)) continue;
    if (!docsMetaMap.has(docId)) continue;

    const result = qualifyDocument(docId, docResponses, ctx, ctx.lens);
    if (result.status !== "na_fila") continue;

    qualifiedDocIds.push(docId);
    divergentFields[docId] = result.divergent;
    responsesMap[docId] = result.qualifiedResponses;
    coverageByDoc[docId] = result.coverage;
  }

  const scope = [...(ctx.compareAssignedDocIds ?? responsesByDoc.keys())];
  return {
    qualifiedDocIds,
    divergentFields,
    responsesMap,
    coverageByDoc,
    absence: buildQueueAbsence(scope, coverageByDoc, responsesByDoc, ctx),
  };
}

// Vereditos da identidade efetiva e, a partir deles, a cobertura final de
// cada documento qualificado: a medida na qualificação mais o `reviewedCount`,
// quantas das divergências do documento ela já revisou.
function buildReviewsAndReviewedCounts(
  reviews: readonly ReviewRow[] | null,
  userId: string,
  qualifiedCoverageByDoc: Record<string, QualifiedCoverage>,
  divergentFields: Record<string, string[]>,
  fieldByName: ReadonlyMap<string, PydanticField>,
): {
  existingReviews: ReviewsByDoc;
  /**
   * Vereditos do revisor que perderam a validade (`review-validity.ts`): a
   * pergunta mudou depois deles, ou o valor saiu das opções. Não contam como
   * revisados, e a célula volta a pedir arbitragem; a tela os mostra só como
   * referência.
   */
  staleReviews: StaleReviewsByDoc;
  coverageByDoc: Record<string, DocCoverage>;
} {
  const existingReviews: ReviewsByDoc = {};
  const staleReviews: StaleReviewsByDoc = {};

  // A revisão da Comparação é POR REVISOR (UNIQUE inclui reviewer_id, e
  // sync_own_compare_assignment fecha o assignment contando só os reviews do
  // usuário). Por isso `existingReviews` — que semeia `localReviews` e decide
  // "campo/doc já revisado" na UI — considera SÓ a identidade efetiva, igual
  // ao reviewedCount. Semear com vereditos de terceiros (comportamento antigo)
  // marcava docs revisados por outro revisor como "Revisão concluída" na tela
  // de quem nunca os revisou: o teclado de voto era bloqueado e o assignment
  // nunca fechava — o parecer travava na fila (bug relatado em 2026-07-10).
  //
  // Veredito que perdeu a validade vai para `staleReviews` e não conta: o
  // mesmo critério do Gabarito e do fecho (`sync_own_compare_assignment`), senão o
  // campo apareceria "já revisado" aqui enquanto some do Gabarito.
  //
  // E só os documentos da fila: o cliente não usa veredito de documento que
  // não lista, e o reviewedCount só é medido nos qualificados.
  const myReviewsByDoc = new Map<string, Set<string>>();
  reviews?.forEach((r) => {
    if (r.reviewer_id !== userId) return;
    if (!Object.hasOwn(qualifiedCoverageByDoc, r.document_id)) return;
    const info = {
      verdict: r.verdict,
      chosenResponseId: r.chosen_response_id ?? null,
      comment: r.comment ?? null,
    };
    const validity = reviewValidity(r, fieldByName.get(r.field_name));
    if (!validity.valid) {
      (staleReviews[r.document_id] ??= {})[r.field_name] = { ...info, invalidReason: validity.reason };
      return;
    }
    (existingReviews[r.document_id] ??= {})[r.field_name] = info;
    let reviewedFields = myReviewsByDoc.get(r.document_id);
    if (!reviewedFields) {
      reviewedFields = new Set();
      myReviewsByDoc.set(r.document_id, reviewedFields);
    }
    reviewedFields.add(r.field_name);
  });

  const coverageByDoc: Record<string, DocCoverage> = {};
  for (const [docId, coverage] of Object.entries(qualifiedCoverageByDoc)) {
    const reviewed = myReviewsByDoc.get(docId) ?? new Set<string>();
    const divergent = divergentFields[docId] ?? [];
    coverageByDoc[docId] = {
      ...coverage,
      reviewedCount: divergent.filter((fn) => reviewed.has(fn)).length,
    };
  }

  return { existingReviews, staleReviews, coverageByDoc };
}

// Build comment+suggestion counts by (doc, field)
//
// Só os comentários dos documentos da fila: o cliente lê a contagem pelo
// documento exibido (`fieldCommentCountOf`). O filtro aqui também impede que
// uma linha inesperada entre no payload, além do recorte feito na consulta.
function buildCountsByKey(
  commentCounts: readonly CommentCountRow[] | null,
  suggestionCounts: readonly SuggestionCountRow[] | null,
  queueDocIds: ReadonlySet<string>,
): {
  commentCountsByKey: Record<string, number>;
  suggestionCountsByField: Record<string, number>;
} {
  const commentCountsByKey: Record<string, number> = {};
  for (const c of commentCounts ?? []) {
    if (c.document_id === null || !queueDocIds.has(c.document_id)) continue;
    const key = `${c.document_id}|${c.field_name ?? ""}`;
    commentCountsByKey[key] = (commentCountsByKey[key] ?? 0) + 1;
  }
  const suggestionCountsByField: Record<string, number> = {};
  for (const s of suggestionCounts ?? []) {
    suggestionCountsByField[s.field_name] = (suggestionCountsByField[s.field_name] ?? 0) + 1;
  }
  return { commentCountsByKey, suggestionCountsByField };
}

// Sort docs: most unreviewed divergences first.
function sortDocumentsByPendingDivergence(
  documents: CompareDocument[],
  coverageByDoc: Record<string, DocCoverage>,
): CompareDocument[] {
  return documents.toSorted((a, b) => {
    const ca = coverageByDoc[a.id];
    const cb = coverageByDoc[b.id];
    const pendA = ca.divergentCount - ca.reviewedCount;
    const pendB = cb.divergentCount - cb.reviewedCount;
    return pendB - pendA;
  });
}

// Serialize equivalences for the client component (Maps don't cross the RSC
// boundary). Only the current question version of each field ships: an
// equivalence of another version fuses nothing, and values can be long texts.
function serializeEquivalencesForClient(
  equivalencesByField: ValueEquivalencesByField,
  fields: readonly PydanticField[],
): Record<string, ValueEquivalence[]> {
  const serialized: Record<string, ValueEquivalence[]> = {};
  for (const field of fields) {
    const current = currentValueEquivalences(equivalencesByField.get(field.name), field);
    if (current.length > 0) serialized[field.name] = current;
  }
  return serialized;
}

// Quem vê a fila, resolvido pela página (autenticação e impersonação ficam
// lá). `queueUserId` é a identidade efetiva: a do membro impersonado, quando
// há; `ownMemberUserId` é a de quem está logado.
export type CompareQueueIdentity = ReturnType<typeof resolveProjectQueueIdentity> & {
  isCoordinator: boolean;
};

// Toda fonte da fila é estrutural: sem ela, a fila, a cobertura ou as
// contagens saem erradas sem aviso (documento sumido, veredito tido como
// pendente, badge zerado). Falha de qualquer uma vira a tela de erro, com o
// código que liga a tela à linha do log, e não uma fila parcial.
const queueReadError = serverErrorScope("compare-queue");
const QUEUE_ERROR_COPY = "Erro ao carregar a fila de comparação. Tente novamente.";

function firstReadError(
  reads: Record<string, { error: { message: string } | null }>,
): { ok: false; error: string } | null {
  for (const [table, { error }] of Object.entries(reads)) {
    if (error) return { ok: false, error: queueReadError(`leitura de ${table}`, error, QUEUE_ERROR_COPY) };
  }
  return null;
}

const CURRENT_RESPONSE_SELECT =
  "id, document_id, respondent_type, respondent_name, respondent_id, answers, justifications, is_latest, is_partial, answer_field_hashes, schema_version_major, schema_version_minor, schema_version_patch, created_at, documents!inner(id, title, external_id)";
const RESPONSE_LABEL_SELECT =
  "id, respondent_type, respondent_id, respondent_name, schema_version_major, schema_version_minor, schema_version_patch, documents!inner(id)";
const ASSIGNMENT_SELECT = "id, document_id, user_id, type, status, round_id, reopened_fields, documents!inner(id)";

// As respostas dos documentos ativos do projeto, de todas as rodadas.
// `documents!inner` + filtro excluded_at: documentos arquivados não entram na
// fila de comparação (consistente com a contagem de B4).
function activeDocumentResponsesQuery(
  supabase: Pick<SupabaseServerClient, "from">,
  projectId: string,
  columns: string,
) {
  return supabase
    .from("responses")
    .select(columns)
    .eq("project_id", projectId)
    .is("documents.excluded_at", null)
    .is("documents.exclusion_pending_at", null);
}

interface QueueSources {
  responses: PagedResult<RawResponseRow>;
  /** Nome e versão das respostas que `responses` não traz; pode repetir as que traz. */
  labels: PagedResult<ResponseLabelRow>;
  assignments: PagedResult<AssignmentRow>;
}

// As respostas inteiras e as atribuições que a fila usa. "Todos" lê o projeto.
// "Meus" lê só os documentos atribuídos: cada veredito recarrega esta fila, e o
// projeto inteiro vinha do banco para mostrar as dezenas de documentos de uma
// pessoa.
//
// `respondentNames` e `availableVersions` cobrem o projeto todo e o histórico:
// das respostas que a fila não mostra vêm só essas colunas, sem `answers` nem
// `justifications`, que cada nova rodada do LLM empilha.
async function loadQueueSources(
  supabase: Pick<SupabaseServerClient, "from">,
  projectId: string,
  assignedTo: string | null,
): Promise<QueueSources> {
  const currentQuery = () =>
    activeDocumentResponsesQuery(supabase, projectId, CURRENT_RESPONSE_SELECT).eq("is_latest", true);
  const labelsQuery = () => activeDocumentResponsesQuery(supabase, projectId, RESPONSE_LABEL_SELECT);
  // Arquivar o documento não apaga a atribuição, que deixa de valer para a fila.
  const assignmentsQuery = () =>
    supabase
      .from("assignments")
      .select(ASSIGNMENT_SELECT)
      .eq("project_id", projectId)
      .is("documents.excluded_at", null);

  if (assignedTo === null) {
    const [responses, labels, assignments] = await Promise.all([
      fetchAllAfterId<RawResponseRow>(() => currentQuery() as never),
      fetchAllAfterId<ResponseLabelRow>(() => labelsQuery().eq("is_latest", false) as never),
      fetchAllAfterId<AssignmentRow>(assignmentsQuery),
    ]);
    return { responses, labels, assignments };
  }

  const loadAssigned = async () => {
    const own = await fetchAllAfterId<AssignmentRow>(() =>
      assignmentsQuery().eq("user_id", assignedTo).eq("type", "comparacao"),
    );
    if (own.error) return { responses: { data: [], error: null }, assignments: own };
    const documentIds = own.data.map((assignment) => assignment.document_id);
    const [responses, assignments] = await Promise.all([
      fetchAllIn<RawResponseRow>(documentIds, (ids) => currentQuery().in("document_id", ids) as never),
      fetchAllIn<AssignmentRow>(documentIds, (ids) => assignmentsQuery().in("document_id", ids)),
    ]);
    // A ordem dos documentos empatados na fila é a da PK das respostas, como na
    // leitura de uma vez só, e não a dos lotes.
    return { responses: { data: responses.data.toSorted(byId), error: responses.error }, assignments };
  };
  const [assigned, labels] = await Promise.all([
    loadAssigned(),
    fetchAllAfterId<ResponseLabelRow>(() => labelsQuery() as never),
  ]);
  return { ...assigned, labels };
}

async function loadInitialDocument(
  supabase: Pick<SupabaseServerClient, "from">,
  projectId: string,
  documents: CompareDocument[],
  requestedId: string | undefined,
  assignedTo: string | null,
) {
  const selected = documents.find(({ id }) => id === requestedId) ?? documents[0];
  if (!selected) return { documents, initialText: null, error: null };

  const { texts, error } = await readCompareTexts(supabase, projectId, [selected.id], assignedTo);
  return {
    documents: texts.length ? documents : documents.filter(({ id }) => id !== selected.id),
    initialText: texts[0] ?? null,
    error,
  };
}

function pruneInactiveDocuments(
  qualifiedDocIds: readonly string[],
  activeIds: ReadonlySet<string>,
  indexes: Record<string, unknown>[],
) {
  for (const id of qualifiedDocIds) {
    if (activeIds.has(id)) continue;
    for (const index of indexes) delete index[id];
  }
}

export async function loadCompareQueue(
  supabase: Pick<SupabaseServerClient, "from">,
  projectId: string,
  // Promise para que a resolução de acesso corra em paralelo com as buscas
  // que não dependem dela. Se a página a rejeitar (identidade indisponível),
  // o carregador rejeita junto. Ela precisa entrar no primeiro Promise.all,
  // sem `await` antes: senão a rejeição fica um tempo sem handler e a
  // checagem de acesso passa a correr depois das buscas.
  identity: Promise<CompareQueueIdentity>,
  searchParams: Record<string, string | undefined>,
) {
  // Leituras do projeto inteiro paginadas com ordem total pela PK, e as
  // restritas à fila em lotes de documentos: o PostgREST corta cada leitura
  // em 1000 linhas sem erro, e uma lista longa de ids no `.in` estoura a URL
  // (ver fetch-all-paged.ts).
  const [
    projectRead,
    versionLogRead,
    equivalencesRead,
    profileNamesRead,
    {
      identity: { ownMemberUserId, queueUserId, isImpersonating, isCoordinator },
      showAllQueue,
      sources,
    },
  ] = await Promise.all([
    supabase
      .from("projects")
      .select(
        "pydantic_fields, current_round_id, min_responses_for_comparison, schema_version_major, schema_version_minor, schema_version_patch, automation_mode",
      )
      .eq("id", projectId)
      .single(),
    // As versões são ordenadas depois; a PK é a ordem total do cursor.
    fetchAllAfterId<VersionLogRow>(
      () =>
        supabase
          .from("schema_change_log")
          .select("id, version_major, version_minor, version_patch")
          .eq("project_id", projectId)
          .not("version_major", "is", null),
    ),
    // Equivalências de valor: escopo do projeto, uma linha por par de valores
    // (centenas por projeto), então não há o que recortar por documento.
    fetchProjectValueEquivalences(supabase, projectId),
    readProfileNames(supabase, projectId),
    identity.then(async (resolved) => {
      // Fail-CLOSED (ao contrario de comments/llm-insights): showAllQueue decide
      // quais documentos aparecem na fila — quem não pediu "todos" ve so os
      // atribuidos a si (compareAssignedDocIds). A policy RLS deixa qualquer
      // membro ler todas as responses, entao esse recorte e so aplicacional;
      // fail-open exporia documentos/respostas de terceiros em erro transitorio.
      //
      // Coordenador também compara documentos (não só supervisiona) — por isso o
      // padrão é a fila pessoal dele, igual pesquisador. "Todos" é uma escolha
      // explícita via aba/param `queue=all`, só alcançável por coordenador (um
      // não-coordenador nunca chega a showAllQueue=true, mesmo editando a URL).
      // resolveShowAllQueue é testada isoladamente (ver compare-filters.test.ts) —
      // é a mesma classe de expressão que já causou o bug original da página.
      const showAllQueue = resolveShowAllQueue(resolved.isCoordinator, searchParams.queue);
      const assignedTo = showAllQueue ? null : resolved.queueUserId;
      return {
        identity: resolved,
        showAllQueue,
        sources: await loadQueueSources(supabase, projectId, assignedTo),
      };
    }),
  ]);

  const readError = firstReadError({
    projects: projectRead,
    responses: sources.responses,
    "nomes e versões das respostas": sources.labels,
    schema_change_log: versionLogRead,
    assignments: sources.assignments,
    value_equivalences: equivalencesRead,
    project_members: profileNamesRead,
  });
  if (readError) return readError;
  const project = projectRead.data;
  const profileNames = profileNamesRead.data;
  // O nome vem do perfil antes de qualquer uso: é ele que o filtro por
  // respondente lista e compara, e com o nome gravado a mesma pessoa aparecia
  // duas vezes (e-mail e nome) conforme a data de cada resposta (#622).
  const currentResponses = withProfileNames(sources.responses.data, profileNames);
  // Na ordem da PK de uma leitura só, que é a dos nomes no filtro de respondente.
  // A resposta repetida não muda nada: nomes e versões saem sem repetição.
  const responseLabels = [
    ...currentResponses,
    ...withProfileNames(sources.labels.data, profileNames),
  ].toSorted(byId);
  const versionLog = versionLogRead.data;
  const allAssignments = sources.assignments.data;
  const allEquivalences = equivalencesRead.data;

  // fieldName -> equivalências de valor do projeto. Serve à divergência no
  // servidor e à fusão dos cards no cliente.
  const equivalencesByField = groupValueEquivalencesByField(allEquivalences);

  const fields = (project?.pydantic_fields || []) as PydanticField[];

  // Defaults da fila derivados do modo de automação do projeto. Em compare_llm
  // o piso de humanos cai para 1 (a 2ª resposta exigida por minTotal é o LLM) —
  // sem isso a aba ficaria vazia para documentos de 1 codificador + LLM. A
  // revisora ainda pode estreitar a lente via o filtro `min_humans` na URL.
  const compareDefaults = compareDefaultsForMode(
    project?.automation_mode,
    project?.min_responses_for_comparison ?? 2,
  );
  const filters = readCompareFilters(searchParams, compareDefaults);

  // Versão do projeto pelo helper compartilhado (compare-version.ts) — a MESMA
  // fonte e fallback {0,1,0} do fecho (compare-assignment-sync.ts). A fila resolve seu `minVersion` a partir da URL
  // (`filters.version`, que pode ser uma lente manual), não da constante; ver `queueLens`.
  const projectVersion = projectSchemaVersion(project ?? {});

  // Compare-type assignments filter (ver assignedCompareDocIds).
  const compareAssignedDocIds = assignedCompareDocIds(
    showAllQueue,
    allAssignments,
    queueUserId,
  );

  // Status per user-doc for compare assignment (used in list and panel)
  const compareAssignmentStatusByDoc = buildCompareAssignmentStatusByDoc(
    allAssignments,
    showAllQueue,
    queueUserId,
  );

  const { responsesByDoc, docsMetaMap } = indexResponsesByDoc(currentResponses);

  const { qualifiedDocIds, divergentFields, responsesMap, coverageByDoc: qualifiedCoverageByDoc, absence } =
    qualifyDocumentsForCompare(responsesByDoc, docsMetaMap, {
      compareAssignedDocIds,
      codingAssignedByDoc: buildCodingAssignedByDoc(allAssignments),
      compareAssignmentStatusByDoc,
      lens: queueLens(filters, projectVersion),
      defaultLens: queueLens(compareDefaults, projectVersion),
      fields,
      equivalencesByField,
      awaitingByDoc: buildAwaitingByDoc(
        fields, allAssignments, currentResponses, project?.current_round_id ?? null,
      ),
    });

  const [activeDocsRead, reviewsRead, commentsRead, suggestionsRead] = await Promise.all([
    fetchAllIn<{ id: string }>(qualifiedDocIds, (ids) =>
      supabase
        .from("documents")
        .select("id")
        .eq("project_id", projectId)
        .in("id", ids)
        .is("excluded_at", null)
        .is("exclusion_pending_at", null),
    ),
    // Só os reviews da identidade efetiva: a revisão é por revisor e este
    // fetch alimenta exclusivamente existingReviews/reviewedCount (ver
    // buildReviewsAndReviewedCounts). Vereditos de terceiros contaminavam o
    // estado "já revisado" da tela e travavam o fecho do parecer.
    fetchAllAfterId<ReviewRow>(
      () =>
        supabase
          .from("reviews")
          .select("id, document_id, field_name, verdict, chosen_response_id, comment, reviewer_id, field_hash")
          .eq("project_id", projectId)
          .eq("reviewer_id", queueUserId),
    ),
    fetchAllIn<CommentCountRow>(qualifiedDocIds, (ids) =>
      supabase
        .from("project_comments")
        .select("id, document_id, field_name")
        .eq("project_id", projectId)
        .in("document_id", ids)
        .is("resolved_at", null),
    ),
    fetchAllAfterId<SuggestionCountRow>(
      () =>
        supabase
          .from("schema_suggestions")
          .select("id, field_name")
          .eq("project_id", projectId)
          .eq("status", "pending"),
    ),
  ]);

  const secondReadError = firstReadError({
    documents: activeDocsRead,
    reviews: reviewsRead,
    project_comments: commentsRead,
    schema_suggestions: suggestionsRead,
  });
  if (secondReadError) return secondReadError;
  const reviews = reviewsRead.data;
  const commentCounts = commentsRead.data;
  const suggestionCounts = suggestionsRead.data;

  // Reviews da identidade efetiva — na impersonação, o progresso exibido é o
  // do dono da fila, não o do master.
  const { existingReviews, staleReviews, coverageByDoc } = buildReviewsAndReviewedCounts(
    reviews,
    queueUserId,
    qualifiedCoverageByDoc,
    divergentFields,
    new Map(fields.map((f) => [f.name, f])),
  );

  const confirmedIds = new Set(activeDocsRead.data.map(({ id }) => id));
  const sortedDocuments = sortDocumentsByPendingDivergence(
    qualifiedDocIds.filter((id) => confirmedIds.has(id)).map((id) => docsMetaMap.get(id)!),
    coverageByDoc,
  );
  const initial = await loadInitialDocument(
    supabase, projectId, sortedDocuments, searchParams.doc, showAllQueue ? null : queueUserId,
  );
  const textError = firstReadError({ documents: initial });
  if (textError) return textError;
  const { documents, initialText } = initial;
  const activeIds = new Set(documents.map(({ id }) => id));
  pruneInactiveDocuments(qualifiedDocIds, activeIds, [
    responsesMap, divergentFields, coverageByDoc, existingReviews, staleReviews,
  ]);

  const { commentCountsByKey, suggestionCountsByField } = buildCountsByKey(
    commentCounts,
    suggestionCounts,
    activeIds,
  );

  return {
    ok: true as const,
    props: {
      documents,
      initialText,
      viewAsUser: isImpersonating ? queueUserId : undefined,
      responses: responsesMap,
      divergentFields,
      fields,
      existingReviews,
      staleReviews,
      projectVersion,
      respondentNames: extractRespondentNames(responseLabels),
      defaultMinHumans: compareDefaults.minHumans,
      defaultVersion: compareDefaults.version,
      coverageByDoc: coverageByDoc,
      commentCountsByKey,
      suggestionCountsByField,
      availableVersions: buildAvailableVersions(versionLog, responseLabels),
      // Em 0.x nenhuma MAJOR foi publicada: "0.0.0" seria uma versão que não existiu.
      latestMajorLabel: projectVersion.major > 0 ? formatVersion(latestMajorAnchor(projectVersion)) : null,
      currentProjectVersion: formatVersion(projectVersion),
      // Maps don't cross the RSC boundary.
      equivalencesByField: serializeEquivalencesForClient(equivalencesByField, fields),
      currentUserId: ownMemberUserId,
      canManageAnyPair: isCoordinator,
      absence,
      isCoordinator,
      queueContext: {
        showingAll: showAllQueue,
        // Distingue "sem nada atribuído" de "tem atribuído, mas foi filtrado
        // por cobertura/divergência" — usado só pela mensagem de estado vazio
        // em ComparePage (trocar de aba não resolve o segundo caso). Só é
        // não-null quando showAllQueue=false (aba "Meus"), que é justamente
        // quando a mensagem é exibida.
        hasAssignedDocs: (compareAssignedDocIds?.size ?? 0) > 0,
        isImpersonating,
      },
    },
  };
}
