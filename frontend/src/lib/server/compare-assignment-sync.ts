// O status do assignment de comparação a partir do estado do banco, para a
// rodada corrente do projeto inteiro (`resyncProjectCompareAssignments`). O voto
// do revisor atualiza o dele na própria transação (compare-sync.ts).
//
// O status só era recalculado quando o revisor gravava um veredito ou uma
// equivalência. Uma mudança de schema que tira a validade de vereditos
// (`review-validity.ts`) ou muda a divergência pelo piso de versão deixava o
// assignment "concluido" com campos pendentes, até alguém votar de novo no
// documento. A ressincronização do projeto roda depois de gravar o schema e,
// uma vez, pelo script `scripts/compare-assignments/resync.ts`.
//
// Limite conhecido: resposta nova ou refeita depois da conclusão (envio do
// pesquisador, publicação do LLM) não ressincroniza. A comparação concluída fica
// assim até o próximo voto, equivalência ou save do schema. A exceção é a pergunta
// alterada que alguém responde de novo (#1128): ela ressincroniza o documento
// (reopened-answer-effects.ts). E o banco confere o
// schema e as respostas da leitura, não as equivalências: a que for gravada entre
// a leitura e a escrita de uma ressincronização pode deixar a comparação aberta
// sem nada a resolver, até a próxima.
//
// Fica fora de compare-sync.ts porque aquele módulo é `server-only`, e o
// script roda fora do Next. Nada aqui lê credencial: quem chama passa o
// client com a autoridade certa.
import type { SupabaseServerClient } from "@/lib/supabase/server";
import type { PydanticField } from "@/lib/types";
import {
  groupValueEquivalencesByField,
  type ValueEquivalencesByField,
} from "@/lib/equivalence";
import { fetchProjectValueEquivalences } from "@/lib/server/value-equivalence-query";
import { comparisonSet, type ComparisonCandidate } from "@/lib/comparison-set";
import {
  resolveCompareStatus,
  type CompareAssignmentStatus,
} from "@/lib/compare-assignment-status";
import { defaultMinVersion, type ProjectVersionRow } from "@/lib/compare-version";
import { reviewIsValid, type ValidatableReview } from "@/lib/review-validity";
import {
  fetchAllAfterId,
  fetchAllIn,
  rowsOrThrow,
} from "@/lib/supabase/fetch-all-paged";
import { STALE_STATE_SQLSTATE } from "@/lib/pg-errors";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";
import { groupBy } from "@/lib/utils";

const PG_UNIQUE_VIOLATION = "23505";

export const COMPARE_PROJECT_SELECT =
  "pydantic_fields, schema_revision, current_round_id, schema_version_major, schema_version_minor, schema_version_patch";
export const COMPARE_RESPONSE_SELECT =
  "id, document_id, respondent_type, respondent_id, is_latest, is_partial, schema_version_major, schema_version_minor, schema_version_patch, answers, answer_field_hashes, updated_at";

export type CompareProjectRow = ProjectVersionRow & {
  pydantic_fields: PydanticField[] | null;
  schema_revision: number;
  current_round_id: string | null;
};
export type CompareResponseRow = ComparisonCandidate & { document_id: string; updated_at: string };

/**
 * O `p_comparison` das funções do banco: os campos que o revisor precisa resolver
 * para concluir o documento, e a leitura de que saíram, que o banco confere.
 */
export interface ComparisonRead {
  fields_to_resolve: string[];
  schema_revision: number;
  responses: Record<string, string>;
}

export interface CompareCell {
  projectId: string;
  documentId: string;
  reviewerId: string;
}

/** A recusa do banco a mudar o status, na forma de `sync_compare_assignment`. */
export interface BlockedCompareStatus {
  assignmentId: string;
  previousStatus: string;
  intendedStatus: string;
  errorCode: string;
}

/**
 * A comparação ficou como estava, de propósito: já há outra ativa no documento
 * (#497), ou quem compara o codificou depois de concluir. Só registra.
 */
export function logBlockedCompareStatus(
  { projectId, documentId, reviewerId }: CompareCell,
  blocked: BlockedCompareStatus | null,
): void {
  if (!blocked) return;
  console.warn(`[compare-sync] ${JSON.stringify({
    event: blocked.errorCode === PG_UNIQUE_VIOLATION
      ? "regression_blocked_by_active_assignment"
      : "regression_blocked_by_own_coding",
    projectId,
    documentId,
    userId: reviewerId,
    ...blocked,
  })}`);
}

interface ReopenCandidate {
  user_id: string;
  status: string | null;
  completed_at: string | null;
}

// Ordem de reabertura: ativa primeiro, depois concluídas da mais recente para
// a mais antiga, com `user_id` como desempate para o resultado não depender da
// ordem em que o Postgres devolveu as linhas. "Ativa" usa o MESMO predicado do
// índice parcial (status IS DISTINCT FROM 'concluido'), incluindo o status
// nulo — a coluna é NULLABLE desde o 001_initial_schema.
function sortByReopenPriority<T extends ReopenCandidate>(rows: T[]): T[] {
  const isConcluded = (r: T) => (r.status === "concluido" ? 1 : 0);
  return [...rows].sort((a, b) => {
    const byActive = isConcluded(a) - isConcluded(b);
    if (byActive !== 0) return byActive;
    // Mais recente primeiro; `completed_at` nulo vai para o fim (não há como
    // afirmar que é a rodada corrente). Comparação lexicográfica basta: a
    // coluna é timestamptz serializada em ISO 8601 pelo PostgREST.
    const at = a.completed_at ?? "";
    const bt = b.completed_at ?? "";
    if (at !== bt) return at < bt ? 1 : -1;
    return a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0;
  });
}

/**
 * O que falta para fechar o parecer do documento, ou `null` quando não há o que
 * decidir (menos de 2 respostas que contam) e o status atual fica como está.
 *
 * O fecho lê a divergência a resolver do conjunto de comparação
 * (comparison-set.ts), a mesma que a fila mostra no estado default: resolver
 * tudo o que a tela mostra fecha o parecer (#217/#218). O piso é o
 * `defaultMinVersion`, o mesmo do gatilho; lentes da URL não redefinem "concluído".
 */
export function readComparisonOf(input: {
  project: CompareProjectRow;
  /** Respostas do documento. */
  responses: readonly CompareResponseRow[];
  /** Equivalências de valor do projeto, por campo. */
  equivalencesByField: ValueEquivalencesByField;
}): ComparisonRead | null {
  const set = comparisonSet({
    fields: input.project.pydantic_fields ?? [],
    responses: input.responses,
    minVersion: defaultMinVersion(input.project),
    equivalencesByField: input.equivalencesByField,
  });
  // Sem ao menos 2 respostas que contam não há par a comparar, e a divergência
  // vazia viraria "concluido" num documento que ninguém comparou na versão
  // corrente (ex.: só codificações pré-versionamento, ou rodadas abaixo do piso
  // depois de um bump estrutural). "concluido" fica para o caso de >= 2
  // respostas com toda divergência resolvida ou fundida.
  if (set.counted.length < 2) return null;
  return {
    fields_to_resolve: set.toResolve,
    schema_revision: input.project.schema_revision,
    responses: Object.fromEntries(input.responses.map((response) => [response.id, response.updated_at])),
  };
}

/**
 * O status que o assignment de comparação de um revisor deve ter num documento.
 *
 * Só veredito que ainda vale resolve a divergência: o mesmo critério do
 * Gabarito e da fila da Comparação (`review-validity.ts`). Um veredito dado
 * sobre outra versão da pergunta fecharia o parecer com uma célula que o
 * Gabarito não tem, e ninguém seria chamado a rearbitrá-la.
 *
 * Aqui serve para escolher quais tarefas recalcular, sem um pedido por tarefa, e
 * para o `dryRun`. Quem decide o que é gravado é `sync_compare_assignment`, com os
 * vereditos lidos na transação; a integração confere as duas.
 */
function compareAssignmentStatusFor(
  project: CompareProjectRow,
  comparison: ComparisonRead,
  /** Reviews do revisor no documento. */
  reviews: readonly ValidatableReview[],
): CompareAssignmentStatus {
  const fieldByName = new Map((project.pydantic_fields ?? []).map((f) => [f.name, f]));
  const reviewedFields = new Set(
    reviews.flatMap((r) => (reviewIsValid(r, fieldByName.get(r.field_name)) ? [r.field_name] : [])),
  );
  return resolveCompareStatus(comparison.fields_to_resolve, reviewedFields);
}

export interface CompareAssignmentChange {
  assignmentId: string;
  documentId: string;
  userId: string;
  from: string | null;
  to: CompareAssignmentStatus;
}

export interface CompareResyncReport {
  /** Assignments de comparação lidos. */
  checked: number;
  /**
   * Os que mudaram de status, sem os recusados. Se um voto chegou no meio, o
   * gravado é o que ele deu, e não `to`. Em `dryRun`, os que mudariam, incluindo
   * a reabertura que o banco viesse a recusar.
   */
  changes: CompareAssignmentChange[];
}

interface AssignmentRow extends ReopenCandidate {
  id: string;
  document_id: string;
}

interface ReviewRow extends ValidatableReview {
  id: string;
  document_id: string;
  reviewer_id: string | null;
}

interface ProjectCompareState {
  project: CompareProjectRow;
  assignments: AssignmentRow[];
  responses: CompareResponseRow[];
  reviews: ReviewRow[];
  equivalencesByField: ValueEquivalencesByField;
}

interface DocumentPlan {
  documentId: string;
  comparison: ComparisonRead;
  /** Na ordem de reabertura. */
  changes: CompareAssignmentChange[];
}

// Quatro leituras paginadas do projeto em vez de quatro por assignment, para
// caber no save do schema. `null`: nada a ressincronizar.
//
// Só a rodada corrente. Comparação de rodada antiga é histórico, e o veredito
// antigo que perdeu a validade é rearbitrado na rodada corrente. Reabri-la
// chamaria um segundo revisor para a célula que a rodada corrente já cobre, ou
// bateria no gatilho contra autoarbitragem quando o revisor antigo codificou o
// documento na rodada corrente, derrubando a ressincronização do projeto.
// Projeto sem `current_round_id` (a coluna aceita nulo) não tem rodada
// corrente, e todo assignment dele, com `round_id` obrigatório, é histórico.
async function loadProjectCompareState(
  supabase: SupabaseServerClient,
  projectId: string,
  onlyDocumentIds: readonly string[] | null,
): Promise<ProjectCompareState | null> {
  const { data: project, error } = await supabase
    .from("projects").select(COMPARE_PROJECT_SELECT).eq("id", projectId).single();
  if (error) throw new Error(`projects: ${error.message}`, { cause: error });
  if (!project?.current_round_id) return null;

  const onlyDocuments = onlyDocumentIds === null ? null : new Set(onlyDocumentIds);
  const assignments = rowsOrThrow("assignments", await fetchAllAfterId<AssignmentRow>(() => supabase
    .from("assignments").select("id, document_id, user_id, status, completed_at")
    .eq("project_id", projectId).eq("type", "comparacao").eq("round_id", project.current_round_id)))
    .filter((row) => onlyDocuments === null || onlyDocuments.has(row.document_id));
  if (assignments.length === 0) return null;

  // Com recorte, só os documentos que têm comparação a recalcular.
  const documentIds = onlyDocumentIds === null ? null : [...new Set(assignments.map((row) => row.document_id))];
  const reviewColumns = "id, document_id, reviewer_id, field_name, verdict, field_hash, chosen_response_id";
  const [responses, reviews, equivalences] = await Promise.all([
    documentIds === null
      ? fetchAllAfterId<CompareResponseRow>(() => supabase
          .from("responses").select(COMPARE_RESPONSE_SELECT).eq("project_id", projectId))
      : fetchAllIn<CompareResponseRow>(documentIds, (ids) => supabase
          .from("responses").select(COMPARE_RESPONSE_SELECT).eq("project_id", projectId).in("document_id", ids)),
    documentIds === null
      ? fetchAllAfterId<ReviewRow>(() => supabase
          .from("reviews").select(reviewColumns).eq("project_id", projectId))
      : fetchAllIn<ReviewRow>(documentIds, (ids) => supabase
          .from("reviews").select(reviewColumns).eq("project_id", projectId).in("document_id", ids)),
    fetchProjectValueEquivalences(supabase, projectId),
  ]);
  return {
    project: project as CompareProjectRow,
    assignments,
    responses: rowsOrThrow("responses", responses),
    reviews: rowsOrThrow("reviews", reviews),
    equivalencesByField: groupValueEquivalencesByField(rowsOrThrow("value_equivalences", equivalences)),
  };
}

function planCompareResync(state: ProjectCompareState): DocumentPlan[] {
  const responsesByDoc = groupBy(state.responses, (r) => r.document_id);
  const reviewsByDocUser = groupBy(state.reviews, (r) => `${r.document_id}:${r.reviewer_id}`);

  const plan: DocumentPlan[] = [];
  for (const [documentId, docAssignments] of groupBy(state.assignments, (a) => a.document_id)) {
    const comparison = readComparisonOf({
      project: state.project,
      responses: responsesByDoc.get(documentId) ?? [],
      equivalencesByField: state.equivalencesByField,
    });
    if (!comparison) continue;
    const changes = sortByReopenPriority(docAssignments).flatMap((row): CompareAssignmentChange[] => {
      const reviews = reviewsByDocUser.get(`${documentId}:${row.user_id}`) ?? [];
      const to = compareAssignmentStatusFor(state.project, comparison, reviews);
      return to === row.status ? [] : [{ assignmentId: row.id, documentId, userId: row.user_id, from: row.status, to }];
    });
    if (changes.length > 0) plan.push({ documentId, comparison, changes });
  }
  return plan;
}

interface AppliedDocument {
  documentId: string;
  changes: CompareAssignmentChange[];
  /** O documento mudou depois da leitura; o resto dele não foi gravado. */
  stale: boolean;
}

// Em série, na ordem de reabertura: só uma comparação pode estar ativa por
// documento, e a ordem decide qual revisor reabre. A recusa esperada do banco não
// interrompe os revisores seguintes.
async function applyDocumentPlan(
  supabase: SupabaseServerClient,
  projectId: string,
  { documentId, comparison, changes }: DocumentPlan,
): Promise<AppliedDocument> {
  const applied: CompareAssignmentChange[] = [];
  for (const change of changes) {
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const { data, error } = await supabase.rpc("sync_compare_assignment", {
      p_assignment_id: change.assignmentId,
      p_comparison: comparison,
    });
    if (error?.code === STALE_STATE_SQLSTATE) return { documentId, changes: applied, stale: true };
    if (error) throw new PostgrestWriteError(error, `assignments ${change.assignmentId}`);
    const blocked = data as BlockedCompareStatus | null;
    logBlockedCompareStatus({ projectId, documentId, reviewerId: change.userId }, blocked);
    if (!blocked) applied.push(change);
  }
  return { documentId, changes: applied, stale: false };
}

/**
 * Recalcula o status dos assignments de comparação da rodada corrente do
 * projeto, com a mesma regra do voto (compare-sync.ts), e grava os que
 * mudaram. Os de rodadas antigas não são lidos nem gravados. Idempotente:
 * rodar duas vezes seguidas não muda nada na segunda, e por isso rodar de novo
 * conserta uma execução que falhou no meio. Com `dryRun`, só lê e devolve o que
 * mudaria. Com `documentIds`, só esses documentos (a propagação de uma
 * equivalência de valor sabe quais mudaram).
 *
 * O documento que muda entre a leitura e a gravação é relido e refeito uma vez.
 */
export async function resyncProjectCompareAssignments(
  supabase: SupabaseServerClient,
  projectId: string,
  options: { dryRun?: boolean; documentIds?: readonly string[] } = {},
): Promise<CompareResyncReport> {
  const first = await resyncOnce(supabase, projectId, options);
  if (first.staleDocumentIds.length === 0) return first.report;

  console.warn(`[compare-sync] ${first.staleDocumentIds.length} documento(s) mudaram durante a ressincronização; repetindo`);
  const second = await resyncOnce(supabase, projectId, { documentIds: first.staleDocumentIds });
  if (second.staleDocumentIds.length > 0) {
    const saved = first.report.changes.length + second.report.changes.length;
    throw new Error(
      `documentos mudaram de novo durante a ressincronização: ${second.staleDocumentIds.join(", ")} (${saved} mudança(s) já gravada(s))`,
    );
  }
  return { checked: first.report.checked, changes: [...first.report.changes, ...second.report.changes] };
}

async function resyncOnce(
  supabase: SupabaseServerClient,
  projectId: string,
  { dryRun, documentIds }: { dryRun?: boolean; documentIds?: readonly string[] },
): Promise<{ report: CompareResyncReport; staleDocumentIds: string[] }> {
  const state = documentIds?.length === 0
    ? null
    : await loadProjectCompareState(supabase, projectId, documentIds ?? null);
  if (!state) return { report: { checked: 0, changes: [] }, staleDocumentIds: [] };
  const plan = planCompareResync(state);
  const checked = state.assignments.length;
  if (dryRun) return { report: { checked, changes: plan.flatMap((doc) => doc.changes) }, staleDocumentIds: [] };

  const applied = await Promise.all(plan.map((doc) => applyDocumentPlan(supabase, projectId, doc)));
  return {
    report: { checked, changes: applied.flatMap((doc) => doc.changes) },
    staleDocumentIds: applied.filter((doc) => doc.stale).map((doc) => doc.documentId),
  };
}
