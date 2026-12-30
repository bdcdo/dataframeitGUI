"use server";

import { createSupabaseServer } from "@/lib/supabase/server";
import { getAuthUser, requireCoordinator } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import {
  createRng,
  distributeDocs,
  filterComparisonEligible,
  filterEligibleDocs,
  shuffleWithRng,
  computeCapacity,
  resolveWeight,
  resolveCap,
  resolveResearchersPerDoc,
  LOTTERY_EMPTY_MESSAGES,
  type LotteryBalancing,
  type LotteryDocStats,
  type LotteryFilters,
  type LotteryMode,
  type LotteryParticipant,
  type LotteryEmptyReason,
} from "@/lib/lottery-utils";
import { STALE_STATE_SQLSTATE } from "@/lib/pg-errors";
import { errorMessage } from "@/lib/utils";
import { fetchAllAfterId, fetchAllIn } from "@/lib/supabase/fetch-all-paged";
import {
  resolveInitialCodingStatus,
  type InitialCodingStatus,
} from "@/lib/coding-initial-status";
import type { SupabaseServerClient } from "@/lib/supabase/server";
import type { PydanticField } from "@/lib/types";
import {
  decideSelfComparison,
  givesComparison,
  planAssignmentCycle,
  skipComparison,
  type CycleStep,
} from "@/lib/assignment-cycle";
import { refreshComparisons, readComparisonStates } from "@/lib/server/compare-assignment-sync";
import { z } from "zod";
import {
  caughtErrorCopy,
  serverErrorScope,
  UserFacingError,
  type ServerError,
} from "@/lib/server-error";
import { retryStaleWrite } from "@/lib/server/retry-stale-write";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";

// Erro do Postgres ou PostgREST: o texto vai para o log, e o toast recebe a
// copy pt-BR do fluxo (#502). As recusas dos gatilhos de autocomparação, que
// levantam copy pt-BR própria, chegam ao toast como vieram
// (`comparisonWriteResult`).
const CODING_ASSIGNMENT_FAILED = "Não foi possível alterar a atribuição. Tente novamente.";

const assignmentServerError = serverErrorScope("assignments");

// --- Status inicial do assignment de codificação (issue #521) ---

const pairKey = (documentId: string, userId: string) => `${documentId}:${userId}`;

/**
 * Falha alto em vez de degradar para 'pendente': o silêncio aqui reintroduz
 * exatamente o bug que esta feature existe para impedir, e sem sinal nenhum
 * para quem sorteou. Os dois chamadores traduzem o throw em { error } antes de
 * qualquer escrita.
 */
function requireData<T>(
  result: { data: T; error: ServerError | null },
  context: string,
): NonNullable<T> {
  if (result.error) throw new PostgrestWriteError(result.error, context);
  if (result.data == null) throw new Error(`${context}: resposta vazia`);
  return result.data as NonNullable<T>;
}

/** A tarefa de codificação a criar, e a leitura de que o status saiu. */
interface NewCodingAssignment extends LotteryAssignment, InitialCodingStatus {
  /** A resposta vigente do par na rodada; nula, se não havia. O banco confere. */
  response_id: string | null;
  response_updated_at: string | null;
}

/**
 * As tarefas de codificação dos pares, com o status inicial: se o pesquisador já
 * codificou o documento na rodada (tipicamente pelo Explorar, antes de existir
 * atribuição), a linha nasce refletindo esse trabalho, porque nada a promoveria
 * depois (#521). A régua vive em `resolveInitialCodingStatus`.
 */
async function newCodingAssignments(
  supabase: SupabaseServerClient,
  projectId: string,
  roundId: string,
  pairs: readonly LotteryAssignment[],
): Promise<NewCodingAssignment[]> {
  const userIds = [...new Set(pairs.map((pair) => pair.user_id))];
  // Primeiro sem o jsonb: o filtro traz também quem codificou um dos documentos e
  // foi sorteado para outro.
  const codings = requireData(
    await fetchAllIn(pairs.map((pair) => pair.document_id), (documentIds) =>
      supabase
        .from("responses")
        .select("id, document_id, respondent_id, updated_at, is_partial")
        .eq("project_id", projectId)
        .eq("round_id", roundId)
        .eq("respondent_type", "humano")
        .eq("is_latest", true)
        .in("respondent_id", userIds)
        .in("document_id", documentIds),
    ),
    "Erro ao ler as codificações existentes",
  );
  const codingByPair = new Map(codings.map((c) => [pairKey(c.document_id, c.respondent_id), c]));
  const codedIds = pairs.flatMap((pair) => codingByPair.get(pairKey(pair.document_id, pair.user_id))?.id ?? []);
  const { fields, answersById } = await loadCodingContent(supabase, projectId, codedIds);

  return pairs.map(({ document_id, user_id }) => {
    const coding = codingByPair.get(pairKey(document_id, user_id));
    const response = coding && { ...coding, answers: null, ...answersById.get(coding.id) };
    return {
      document_id,
      user_id,
      ...resolveInitialCodingStatus(response, fields),
      response_id: coding?.id ?? null,
      response_updated_at: coding?.updated_at ?? null,
    };
  });
}

/**
 * O schema e o conteúdo das codificações a julgar; sem nenhuma, não lê nada. A
 * resposta que mudar depois da leitura dos metadados é recusada pelo banco: o
 * `updated_at` que vai é o de lá.
 */
async function loadCodingContent(
  supabase: SupabaseServerClient,
  projectId: string,
  responseIds: string[],
) {
  if (responseIds.length === 0) return { fields: [], answersById: new Map<string, never>() };
  const [projectResult, answersResult] = await Promise.all([
    supabase.from("projects").select("pydantic_fields").eq("id", projectId).single(),
    fetchAllIn(responseIds, (ids) =>
      supabase.from("responses").select("id, answers, answer_field_hashes").in("id", ids),
    ),
  ]);
  const project = requireData(projectResult, "Erro ao ler o schema do projeto para o status inicial");
  const answers = requireData(answersResult, "Erro ao ler as codificações existentes");
  return {
    fields: (project.pydantic_fields as PydanticField[]) ?? [],
    answersById: new Map(answers.map((row) => [row.id, row])),
  };
}

async function insertCodingAssignment(
  supabase: SupabaseServerClient,
  projectId: string,
  roundId: string,
  pair: LotteryAssignment,
): Promise<void> {
  await retryStaleWrite("[assignments]", async () => {
    const [assignment] = await newCodingAssignments(supabase, projectId, roundId, [pair]);
    const { error } = await supabase.rpc("create_coding_assignment", {
      p_project_id: projectId,
      p_round_id: roundId,
      p_assignment: assignment,
    });
    if (error) throw new PostgrestWriteError(error);
  });
}

/**
 * Nenhuma linha estava mais pendente na hora da escrita: o pesquisador acabou de
 * codificar. Nada foi gravado, e o próximo clique relê a célula.
 */
function requireStillPending(changed: { id: string }[] | null): void {
  if (!changed?.length) throw new UserFacingError(CODING_ASSIGNMENT_FAILED);
}

/**
 * codificacao → comparacao por UPDATE atômico (preserva id e metadados).
 *
 * Este ciclo enxerga só o par (documento, usuário) — não sabe de comparações de
 * OUTROS usuários no mesmo documento. Quem barra é o índice
 * assignments_one_active_comparacao_per_doc (um revisor por documento); o
 * 23505 vira mensagem em português em vez de vazar o texto do Postgres para o
 * toast do coordenador. `error` é essa recusa esperada; uma falha real vem em
 * `failure`, que o chamador propaga como exceção.
 *
 * `selfComparisonApprover`: o coordenador liberou a autocomparação (o
 * pesquisador codificou o documento). O banco recusa sem a liberação
 * (enforce_comparison_assignment_actor) e carimba quem e quando a partir da
 * sessão (guard_self_comparison_approval, 20261113120000).
 *
 * Só a pendente: o status vai junto na linha, e uma codificação concluída nesse
 * meio-tempo viraria comparação concluída sem veredito nenhum.
 */
async function promoteToComparison(
  supabase: SupabaseServerClient,
  assignmentId: string,
  selfComparisonApprover: string | null,
): Promise<ComparisonWriteResult> {
  const { data, error } = await supabase
    .from("assignments")
    .update({
      type: "comparacao",
      ...selfComparisonApproval(selfComparisonApprover),
    })
    .eq("id", assignmentId)
    .eq("status", "pendente")
    .select("id");
  if (!error) requireStillPending(data);
  return comparisonWriteResult(error);
}

/**
 * Comparação da própria codificação ao lado de uma codificação concluída na
 * rodada: a única forma de o pesquisador que já entregou o documento recebê-lo
 * para comparar. Só existe com a liberação do coordenador — sem ela, o ciclo
 * sobre codificação concluída continua sem efeito.
 */
async function insertSelfComparison(
  supabase: SupabaseServerClient,
  projectId: string,
  documentId: string,
  // react-doctor-disable-next-line react-doctor/supabase-client-owned-authz-field
  userId: string,
  approver: string | null,
): Promise<ComparisonWriteResult> {
  const { error } = await supabase.from("assignments").insert({
    project_id: projectId,
    document_id: documentId,
    user_id: userId,
    type: "comparacao",
    status: "pendente",
    ...selfComparisonApproval(approver),
  });
  return comparisonWriteResult(error);
}

// Só o aprovador: o gatilho guard_self_comparison_approval carimba o horário
// (e, com sessão, substitui o aprovador pelo dono da sessão).
function selfComparisonApproval(approver: string | null) {
  return approver ? { self_comparison_approved_by: approver } : {};
}

function toCycleResult(result: ComparisonWriteResult): CycleAssignmentResult {
  if (result.selfComparisonRace) return { needsSelfComparisonConfirmation: true };
  if (result.error) return { error: result.error };
  if (result.failure) throw new PostgrestWriteError(result.failure);
  return {};
}

// Mensagem do gatilho enforce_comparison_assignment_actor. Só ela é a
// recusa de autocomparação; outro 23514 em assignments (o CHECK da forma da
// liberação, por exemplo) é falha real e segue como erro.
const SELF_COMPARISON_TRIGGER_MESSAGE = "o codificador do documento não pode receber sua comparação";

interface ComparisonWriteResult {
  /** Recusa que a tela mostra como veio (comparação já atribuída, liberação
   *  sem papel de coordenador). */
  error?: string;
  /** Falha real do PostgREST, que o `catch` de `cycleAssignment` loga. */
  failure?: ServerError;
  /** Corrida: a codificação do par apareceu entre a checagem e a escrita. */
  selfComparisonRace?: boolean;
}

// As recusas esperadas da escrita de comparação, ou null para falha real.
function comparisonRefusal(error: ServerError): ComparisonWriteResult | null {
  if (error.code === "23505") {
    return { error: "Este documento já tem um revisor de comparação atribuído." };
  }
  if (error.code === "23514" && error.message.includes(SELF_COMPARISON_TRIGGER_MESSAGE)) {
    return { selfComparisonRace: true };
  }
  // guard_self_comparison_approval (20261113120000): quem libera a
  // autocomparação perdeu o papel de coordenador entre o gate e a escrita.
  if (error.code === "42501" && error.message.includes("autocomparação")) {
    return { error: error.message };
  }
  return null;
}

function comparisonWriteResult(error: ServerError | null): ComparisonWriteResult {
  if (!error) return {};
  return comparisonRefusal(error) ?? { failure: error };
}

/**
 * O par tem codificação humana corrente no documento — o mesmo predicado de
 * enforce_comparison_assignment_actor, de qualquer rodada.
 */
async function isHumanCoder(
  supabase: SupabaseServerClient,
  projectId: string,
  documentId: string,
  userId: string,
): Promise<boolean> {
  const { count, error } = await supabase
    .from("responses")
    .select("id", { count: "exact", head: true })
    .eq("project_id", projectId)
    .eq("document_id", documentId)
    .eq("respondent_id", userId)
    .eq("respondent_type", "humano")
    .eq("is_latest", true);
  if (error) throw new PostgrestWriteError(error);
  return (count ?? 0) > 0;
}

async function getCurrentRound(
  supabase: SupabaseServerClient,
  projectId: string,
): Promise<{ id: string } | { error: string }> {
  const { data: project, error } = await supabase
    .from("projects")
    .select("current_round_id")
    .eq("id", projectId)
    .maybeSingle();
  if (error) {
    return { error: assignmentServerError("leitura da rodada atual", error, "Não foi possível ler a rodada atual do projeto. Tente novamente.") };
  }
  return project?.current_round_id
    ? { id: project.current_round_id }
    : { error: "O projeto não possui uma rodada atual." };
}

async function deleteAssignmentsOrThrow(
  supabase: SupabaseServerClient,
  assignmentIds: string[],
): Promise<RemovedAssignment[]> {
  const { data, error } = await supabase
    .from("assignments")
    .delete()
    .in("id", assignmentIds)
    .eq("status", "pendente")
    .select("id, type, round_id, batch_id, self_comparison_approved_by");
  if (error) throw new PostgrestWriteError(error);
  requireStillPending(data);
  return (data ?? []).map((row) => ({
    type: row.type,
    roundId: row.round_id,
    batchId: row.batch_id,
    selfComparison: row.self_comparison_approved_by !== null,
  }));
}

/** O que `restoreAssignments` precisa para refazer a tarefa apagada pelo ciclo. */
export interface RemovedAssignment {
  type: "codificacao" | "comparacao";
  roundId: string;
  batchId: string | null;
  /** A comparação era da própria codificação, liberada pela coordenação. */
  selfComparison: boolean;
}

export interface CycleAssignmentResult {
  error?: string;
  /** O ciclo andou, mas não como de costume: a tela mostra o motivo. */
  notice?: string;
  /**
   * O passo daria a comparação a quem codificou o documento. Nada foi
   * gravado: a tela pede a confirmação do coordenador e repete a chamada com
   * `allowSelfComparison`.
   */
  needsSelfComparisonConfirmation?: boolean;
  /** As tarefas que o passo apagou, para a tela oferecer o desfazer. */
  removed?: RemovedAssignment[];
}

async function applyCycleStep(
  supabase: SupabaseServerClient,
  projectId: string,
  roundId: string,
  documentId: string,
  userId: string,
  step: CycleStep,
  selfComparisonApprover: string | null,
): Promise<CycleAssignmentResult> {
  switch (step.kind) {
    case "none":
      return {};
    case "insertCoding":
      await insertCodingAssignment(supabase, projectId, roundId, { document_id: documentId, user_id: userId });
      return {};
    case "delete":
      return { removed: await deleteAssignmentsOrThrow(supabase, step.ids) };
    case "promote":
      return toCycleResult(await promoteToComparison(supabase, step.codingId, selfComparisonApprover));
    case "selfComparisonBesideDone":
      return toCycleResult(
        await insertSelfComparison(supabase, projectId, documentId, userId, selfComparisonApprover),
      );
  }
}

/**
 * O passo do ciclo, sem a comparação que nasceria sem nada a resolver. Documento
 * ainda sem duas respostas segue o ciclo normal: a comparação pode ser atribuída
 * antes delas, e o envio da codificação a conclui se concordarem.
 */
async function planComparableStep(
  supabase: SupabaseServerClient,
  projectId: string,
  documentId: string,
  rows: Parameters<typeof planAssignmentCycle>[0],
): Promise<{ step: CycleStep; notice?: string } | { error: string }> {
  const step = planAssignmentCycle(rows);
  if (!givesComparison(step)) return { step };
  const states = await readComparisonStates(supabase, projectId, [documentId]);
  return states.get(documentId) === "concordam" ? skipComparison(step) : { step };
}

/**
 * Cicla a atribuição de um par (documento, pesquisador) por três estados:
 *   vazio → codificacao → comparacao → vazio
 *
 * Assignments em_andamento/concluido de qualquer tipo bloqueiam o ciclo, salvo
 * a comparação da própria codificação concluída (ver `planAssignmentCycle`).
 * Só atribuições pendentes podem ser modificadas/removidas.
 *
 * Documento em que as respostas concordam pula a comparação: a codificação
 * pendente vai direto para vazio, com aviso, senão não haveria como removê-la.
 *
 * Dar a comparação a quem codificou o documento exige `allowSelfComparison`:
 * sem ela a action devolve `needsSelfComparisonConfirmation` sem gravar nada.
 */
export async function cycleAssignment(
  projectId: string,
  documentId: string,
  userId: string,
  options: { allowSelfComparison?: boolean } = {},
): Promise<CycleAssignmentResult> {
  const gate = await requireCoordinator(projectId, "Apenas coordenadores podem alterar atribuições.");
  if (!gate.ok) return { error: gate.error };
  const supabase = await createSupabaseServer();
  const currentRound = await getCurrentRound(supabase, projectId);
  if ("error" in currentRound) return currentRound;

  let result: CycleAssignmentResult;
  try {
    // Independentes: as linhas do par na rodada e a autoria do documento.
    const [{ data: existing, error: existingError }, coder] = await Promise.all([
      supabase
        .from("assignments")
        .select("id, status, type")
        .eq("document_id", documentId)
        .eq("user_id", userId)
        .eq("project_id", projectId)
        .eq("round_id", currentRound.id),
      isHumanCoder(supabase, projectId, documentId, userId),
    ]);
    if (existingError) throw new PostgrestWriteError(existingError);
    const planned = await planComparableStep(supabase, projectId, documentId, existing ?? []);
    if ("error" in planned) return planned;
    const decision = decideSelfComparison(
      planned.step,
      coder,
      options.allowSelfComparison === true,
    );
    if (decision.outcome === "confirm") return { needsSelfComparisonConfirmation: true };
    if (decision.outcome === "rejected") return { error: decision.error };
    result = await applyCycleStep(
      supabase,
      projectId,
      currentRound.id,
      documentId,
      userId,
      decision.step,
      options.allowSelfComparison ? gate.user.id : null,
    );
    if (result.error || result.needsSelfComparisonConfirmation) return result;
    if (planned.notice) result = { ...result, notice: planned.notice };
    // A comparação que nasce: o revisor pode já ter os vereditos, de outra rodada, e
    // a resposta pode ter mudado depois da leitura acima. A codificação removida: a
    // comparação do documento podia estar esperando por ela.
    await refreshComparisons(supabase, projectId, [documentId]);
  } catch (e) {
    return {
      error: caughtErrorCopy(
        "[assignments] ciclo da atribuição falhou",
        e,
        CODING_ASSIGNMENT_FAILED,
      ),
    };
  }

  revalidatePath(`/projects/${projectId}/analyze/assignments`);
  revalidatePath(`/projects/${projectId}/analyze/code`);
  revalidatePath(`/projects/${projectId}/analyze/compare`);
  return result;
}

const RESTORE_FAILED = "Não foi possível desfazer a remoção. Tente novamente.";

const removedAssignmentsSchema = z
  .array(
    z.strictObject({
      type: z.enum(["codificacao", "comparacao"]),
      roundId: z.string().min(1),
      batchId: z.string().min(1).nullable(),
      selfComparison: z.boolean(),
    }),
  )
  .min(1)
  .max(2);

async function restoreComparison(
  supabase: SupabaseServerClient,
  projectId: string,
  pair: LotteryAssignment,
  { roundId, batchId, selfComparison }: RemovedAssignment,
  approver: string,
): Promise<void> {
  const { error } = await supabase.from("assignments").insert({
    project_id: projectId,
    round_id: roundId,
    ...pair,
    type: "comparacao",
    status: "pendente",
    batch_id: batchId,
    ...selfComparisonApproval(selfComparison ? approver : null),
  });
  const result = comparisonWriteResult(error);
  if (result.failure) throw new PostgrestWriteError(result.failure);
  if (result.selfComparisonRace) {
    throw new UserFacingError("Este pesquisador codificou o documento depois da remoção. Atribua a comparação pela tabela.");
  }
  if (result.error) throw new UserFacingError(result.error);
}

async function restoreCoding(
  supabase: SupabaseServerClient,
  projectId: string,
  pair: LotteryAssignment,
  { roundId, batchId }: RemovedAssignment,
): Promise<void> {
  try {
    await insertCodingAssignment(supabase, projectId, roundId, pair);
  } catch (e) {
    if (e instanceof PostgrestWriteError && e.code === "23505") {
      throw new UserFacingError("Este pesquisador já tem a codificação deste documento.");
    }
    throw e;
  }
  if (!batchId) return;
  const { error } = await supabase
    .from("assignments")
    .update({ batch_id: batchId })
    .match({ project_id: projectId, round_id: roundId, ...pair, type: "codificacao" });
  if (error) throw new PostgrestWriteError(error);
}

/**
 * Refaz as tarefas que um clique em `cycleAssignment` apagou, no mesmo lote e na
 * mesma rodada. Passa pelas mesmas regras de criação: a codificação de quem
 * enviou a resposta nesse meio-tempo volta concluída, e a comparação é recusada se
 * o documento já foi para outro revisor. A liberação da autocomparação passa a
 * ser de quem desfez, porque o banco carimba o dono da sessão.
 */
export async function restoreAssignments(
  projectId: string,
  documentId: string,
  userId: string,
  removed: RemovedAssignment[],
): Promise<{ error?: string }> {
  const gate = await requireCoordinator(projectId, "Apenas coordenadores podem alterar atribuições.");
  if (!gate.ok) return { error: gate.error };
  const parsed = removedAssignmentsSchema.safeParse(removed);
  if (!parsed.success) return { error: RESTORE_FAILED };

  const supabase = await createSupabaseServer();
  const currentRound = await getCurrentRound(supabase, projectId);
  if ("error" in currentRound) return currentRound;
  if (parsed.data.some((task) => task.roundId !== currentRound.id)) {
    return { error: "A rodada atual mudou, e a atribuição removida era da anterior." };
  }

  const pair = { document_id: documentId, user_id: userId };
  const comparison = parsed.data.find((task) => task.type === "comparacao");
  const coding = parsed.data.find((task) => task.type === "codificacao");
  let error: string | undefined;
  try {
    // A comparação primeiro: é a que o banco pode recusar.
    if (comparison) await restoreComparison(supabase, projectId, pair, comparison, gate.user.id);
    if (coding) await restoreCoding(supabase, projectId, pair, coding);
    await refreshComparisons(supabase, projectId, [documentId]);
  } catch (e) {
    error = caughtErrorCopy("[assignments] desfazer da remoção falhou", e, RESTORE_FAILED);
  }

  // Também na falha: a comparação pode ter voltado antes de a codificação falhar.
  revalidatePath(`/projects/${projectId}/analyze/assignments`);
  revalidatePath(`/projects/${projectId}/analyze/code`);
  revalidatePath(`/projects/${projectId}/analyze/compare`);
  return error ? { error } : {};
}

export async function clearPendingAssignments(
  projectId: string,
  type: "codificacao" | "comparacao" = "codificacao"
): Promise<{ deleted?: number; error?: string }> {
  const gate = await requireCoordinator(projectId, "Apenas coordenadores podem limpar atribuições.");
  if (!gate.ok) return { error: gate.error };
  const supabase = await createSupabaseServer();
  const currentRound = await getCurrentRound(supabase, projectId);
  if ("error" in currentRound) return currentRound;

  const { count, error } = await supabase
    .from("assignments")
    .delete({ count: "exact" })
    .eq("project_id", projectId)
    .eq("status", "pendente")
    .eq("type", type)
    .eq("round_id", currentRound.id);

  if (error) {
    return { error: assignmentServerError("limpeza das pendentes", error, "Não foi possível limpar as atribuições pendentes. Tente novamente.") };
  }

  // Comparação que esperava uma das codificações removidas.
  if (type === "codificacao" && count) await refreshComparisons(supabase, projectId);

  revalidatePath(`/projects/${projectId}/analyze/assignments`);
  revalidatePath(`/projects/${projectId}/analyze/code`);
  revalidatePath(`/projects/${projectId}/analyze/compare`);
  return { deleted: count ?? 0 };
}

// --- Smart Lottery ---

interface LotteryParamsBase {
  projectId: string;
  mode: LotteryMode;
  balancing: LotteryBalancing;
  /** semente da prévia, para o sorteio repetir o resultado previsto; ausente = gerar nova */
  seed?: number;
  docsPerResearcher?: number;
  docSubsetSize?: number;
  label?: string;
  filters?: LotteryFilters;
  participantIds: string[];
  /**
   * Peso e limite por participante (spec: carga desigual). weight escala a
   * carga na distribuição (default 1); cap é o teto absoluto de docs novos do
   * participante (null/ausente = sem limite individual). Persistido em
   * project_members ao sortear para pré-preencher o próximo sorteio.
   */
  participantSettings?: Record<string, { weight?: number; cap?: number | null }>;
  target?:
    | { kind: "current"; expectedRoundId: string }
    | {
        kind: "new";
        expectedRoundId: string;
        roundLabel: string;
        confirmActiveWork: boolean;
        confirmPendingScopeWork: boolean;
      };
}

/**
 * União discriminada por `type`: "comparação com 2 revisores" deixa de ser
 * construível — o braço `comparacao` não tem o campo. A regra é um revisor de
 * comparação por documento (ver COMPARISON_REVIEWERS_PER_DOC, issue #490).
 *
 * A união também é validada em runtime na fronteira da Server Action: um
 * payload forjado de comparação com `researchersPerDoc` é recusado antes de
 * qualquer leitura ou escrita. O índice do banco segue como última barreira.
 */
export type LotteryParams =
  | (LotteryParamsBase & { type: "codificacao"; researchersPerDoc: number })
  | (LotteryParamsBase & { type: "comparacao"; researchersPerDoc?: never });

const lotteryFiltersSchema = z
  .strictObject({
    maxHumanCodings: z.number().int().nonnegative().optional(),
    assignmentFilter: z.enum(["any", "noActiveOfType", "neverAssigned"]).optional(),
    batchFilter: z
      .strictObject({
        exclude: z.array(z.string().min(1)).optional(),
        only: z.string().min(1).optional(),
      })
      .optional(),
    manualDocIds: z.array(z.string().min(1)).optional(),
  })
  .superRefine((filters, ctx) => {
    if (filters.batchFilter?.only && filters.batchFilter.exclude?.length) {
      ctx.addIssue({
        code: "custom",
        message: "Os filtros de lote são mutuamente exclusivos.",
      });
    }
  });

const lotteryTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("current"),
    expectedRoundId: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("new"),
    expectedRoundId: z.string().min(1),
    roundLabel: z.string().trim().min(1),
    confirmActiveWork: z.boolean(),
    confirmPendingScopeWork: z.boolean(),
  }),
]);

const lotteryParamsBaseSchema = z.strictObject({
  projectId: z.string().min(1),
  mode: z.enum(["append", "replace"]),
  balancing: z.enum(["round", "history"]),
  seed: z.number().int().min(0).max(2 ** 31 - 1).optional(),
  docsPerResearcher: z.number().int().positive().optional(),
  docSubsetSize: z.number().int().positive().optional(),
  label: z.string().optional(),
  filters: lotteryFiltersSchema.optional(),
  participantIds: z.array(z.string().min(1)).min(1),
  participantSettings: z
    .record(
      z.string(),
      z.strictObject({
        weight: z.number().positive().optional(),
        cap: z.number().int().positive().nullable().optional(),
      }),
    )
    .optional(),
  target: lotteryTargetSchema.optional(),
});

const lotteryParamsSchema = z.discriminatedUnion("type", [
  lotteryParamsBaseSchema.extend({
    type: z.literal("codificacao"),
    researchersPerDoc: z.number().int().positive(),
  }),
  lotteryParamsBaseSchema.extend({
    type: z.literal("comparacao"),
    researchersPerDoc: z.never().optional(),
  }),
]);

function validateLotteryParams(params: LotteryParams): LotteryParams {
  const result = lotteryParamsSchema.safeParse(params);
  if (!result.success) {
    throw new UserFacingError(
      `Configuração do sorteio inválida: ${result.error.issues[0]?.message ?? "revise os campos"}`,
    );
  }
  return result.data as LotteryParams;
}

async function validateAndAuthorizeLottery(
  params: LotteryParams,
): Promise<
  | { ok: true; params: LotteryParams }
  | { ok: false; error: string }
> {
  let validatedParams: LotteryParams;
  try {
    validatedParams = validateLotteryParams(params);
  } catch (error) {
    return {
      ok: false,
      error: caughtErrorCopy(
        "[assignments] validação do sorteio falhou",
        error,
        "Configuração do sorteio inválida.",
      ),
    };
  }

  const gate = await requireCoordinator(
    validatedParams.projectId,
    "Apenas coordenadores podem sortear atribuições.",
  );
  return gate.ok
    ? { ok: true, params: validatedParams }
    : { ok: false, error: gate.error };
}

interface LotteryAssignment {
  document_id: string;
  user_id: string;
}

type NonEmptyLotteryAssignments = [LotteryAssignment, ...LotteryAssignment[]];

export interface LotteryPreview {
  participants: { userId: string; existing: number; newDocs: number }[];
  totalNew: number;
  totalPreserved: number;
  /** nº de docs elegíveis pós-filtros (pré-subset) */
  eligibleDocs: number;
  /** docs com vaga fora do sorteio de comparação: as respostas concordam, ou não há duas que contem */
  nothingToCompare: number;
  /** vagas pedidas que não puderam ser preenchidas */
  unfilledSlots: number;
  /** presente somente quando nenhuma atribuição nova é possível */
  emptyReason?: LotteryEmptyReason;
  /** semente usada; o dialog a reenvia em smartRandomize para repetir a prévia */
  seed: number;
  targetRoundLabel?: string;
}

interface LotteryDocStatsResult {
  docs: LotteryDocStats[];
  batches: { id: string; label: string | null; createdAt: string }[];
  minResponsesForComparison: number;
  /** modo de automação do projeto — governa o gate de comparação */
  automationMode: string | null;
  currentRoundId: string | null;
  currentRoundLabel: string | null;
  activeOpenAssignmentCount: number;
  pendingScopeAssignmentCount: number;
}

interface LotteryData extends LotteryDocStatsResult {
  assignmentRows: {
    document_id: string;
    user_id: string;
    status: string;
    type: string;
    round_id: string;
  }[];
}

/**
 * Stats por documento a partir da view `lottery_doc_stats` (issue #182):
 * agrega humanCodingCount/hasLlmResponse/activeAssignments/atribuição na rodada/
 * batchIds em Postgres, bounded pelo nº de documentos ativos do projeto — sem
 * tocar responses/assignments crus.
 */
async function fetchLotteryDocStats(projectId: string): Promise<LotteryDocStatsResult> {
  const supabase = await createSupabaseServer();

  const project = requireData(
    await supabase
      .from("projects")
      .select("min_responses_for_comparison, automation_mode, current_round_id")
      .eq("id", projectId)
      .single(),
    "Erro ao ler a rodada atual do projeto",
  );
  const currentRoundId = project.current_round_id as string | null;
  if (!currentRoundId) {
    return {
      docs: [],
      batches: [],
      minResponsesForComparison: project.min_responses_for_comparison ?? 2,
      automationMode: project.automation_mode ?? null,
      currentRoundId: null,
      currentRoundLabel: null,
      activeOpenAssignmentCount: 0,
      pendingScopeAssignmentCount: 0,
    };
  }

  const [docsResult, batchesResult, roundResult, workCountsResult] = await Promise.all([
    // O cursor também fixa a ordem dos documentos, de que o sorteio com semente
    // depende para repetir a prévia.
    fetchAllAfterId(() =>
      supabase
        .from("lottery_doc_stats")
        .select(
          "id, external_id, title, human_coding_count, has_llm_response, active_codificacao, active_comparacao, has_assignment_in_current_round, batch_ids"
        )
        .eq("project_id", projectId),
    ),
    supabase
      .from("assignment_batches")
      .select("id, label, created_at")
      .eq("project_id", projectId)
      .eq("round_id", currentRoundId)
      .order("created_at", { ascending: false }),
    supabase
      .from("rounds")
      .select("id, label")
      .eq("project_id", projectId)
      .eq("id", currentRoundId)
      .single(),
    supabase
      .from("lottery_round_work_counts")
      .select("assignment_type, scope_state, open_count")
      .eq("project_id", projectId)
      .eq("round_id", currentRoundId),
  ]);
  const docs = requireData(docsResult, "Erro ao ler os documentos do sorteio");
  const batches = requireData(batchesResult, "Erro ao ler os lotes do sorteio");
  const currentRound = requireData(roundResult, "Erro ao ler a rodada atual");
  const workCounts = requireData(
    workCountsResult,
    "Erro ao contar o trabalho aberto da rodada",
  );
  const countByScope = (scopeState: "active" | "pending_scope") =>
    workCounts
      .filter((row) => row.scope_state === scopeState)
      .reduce((total, row) => total + Number(row.open_count), 0);

  return {
    docs: docs.map((d) => ({
      id: d.id,
      externalId: d.external_id,
      title: d.title,
      humanCodingCount: d.human_coding_count,
      hasLlmResponse: d.has_llm_response,
      activeAssignments: {
        codificacao: d.active_codificacao,
        comparacao: d.active_comparacao,
      },
      hasAssignmentInCurrentRound: d.has_assignment_in_current_round,
      batchIds: d.batch_ids || [],
    })),
    batches: batches.map((b) => ({
      id: b.id,
      label: b.label,
      createdAt: b.created_at,
    })),
    minResponsesForComparison: project.min_responses_for_comparison ?? 2,
    automationMode: project.automation_mode ?? null,
    currentRoundId,
    currentRoundLabel: currentRound.label ?? null,
    activeOpenAssignmentCount: countByScope("active"),
    pendingScopeAssignmentCount: countByScope("pending_scope"),
  };
}

/**
 * Stats agregadas (via fetchLotteryDocStats) + linhas brutas de assignments,
 * necessárias em computeLottery para o conjunto preservado e a matriz de
 * coocorrência entre participantes — aritmética por par documento×usuário
 * que a view não resolve. São lidas inteiras, página a página: cortadas no
 * `max_rows` do PostgREST, o sorteio repetiria pares já atribuídos.
 */
async function fetchLotteryData(projectId: string): Promise<LotteryData> {
  const supabase = await createSupabaseServer();

  const [stats, assignmentsResult] = await Promise.all([
    fetchLotteryDocStats(projectId),
    fetchAllAfterId(() =>
      supabase
        .from("assignments")
        .select("id, document_id, user_id, status, type, round_id")
        .eq("project_id", projectId),
    ),
  ]);
  const assignments = requireData(
    assignmentsResult,
    "Erro ao ler as atribuições existentes do sorteio",
  );
  return {
    ...stats,
    assignmentRows: assignments.map((a) => ({
      document_id: a.document_id,
      user_id: a.user_id,
      status: a.status,
      type: a.type,
      round_id: a.round_id ?? stats.currentRoundId ?? "",
    })),
  };
}

/**
 * Quem codificou o quê na rodada: resposta humana is_latest, o predicado do
 * trigger enforce_comparison_assignment_actor (20260716160100).
 */
async function fetchHumanCoders(supabase: SupabaseServerClient, projectId: string, roundId: string) {
  return requireData(
    await fetchAllAfterId(() =>
      supabase
        .from("responses")
        .select("id, document_id, respondent_id")
        .eq("project_id", projectId)
        .eq("round_id", roundId)
        .eq("respondent_type", "humano")
        .eq("is_latest", true)
        .not("respondent_id", "is", null),
    ),
    "Erro ao ler as codificações humanas do sorteio",
  );
}

/**
 * Stats leves por documento, carregadas uma vez na abertura do dialog.
 * O client reaplica filterEligibleDocs sobre elas para contagem ao vivo.
 */
export async function getLotteryDocStats(
  projectId: string,
): Promise<Partial<LotteryDocStatsResult> & { error?: string }> {
  const user = await getAuthUser();
  if (!user) return { error: "Não autenticado" };

  try {
    return await fetchLotteryDocStats(projectId);
  } catch (e) {
    return {
      error: caughtErrorCopy(
        "[assignments] estatísticas do sorteio falharam",
        e,
        "Não foi possível carregar as estatísticas do sorteio. Tente novamente.",
      ),
    };
  }
}

interface LotteryComputationCommon {
  preservedCount: number;
  preservedByUser: Record<string, number>;
  eligibleCount: number;
  nothingToCompare: number;
  unfilledSlots: number;
  seed: number;
  batchData: Record<string, unknown>;
  /** tipo normalizado aqui — quem grava reusa em vez de renormalizar */
  assignmentType: "codificacao" | "comparacao";
  target: NonNullable<LotteryParams["target"]>;
}

type LotteryComputation =
  | (LotteryComputationCommon & {
      kind: "ready";
      newAssignments: NonEmptyLotteryAssignments;
    })
  | (LotteryComputationCommon & {
      kind: "empty";
      newAssignments: [];
      emptyReason: LotteryEmptyReason;
    });

async function computeLottery(params: LotteryParams): Promise<LotteryComputation> {
  const supabase = await createSupabaseServer();
  // `validateLotteryParams` tornou o discriminante confiável antes de chegar
  // aqui; a normalização serve apenas para estreitar o tipo compartilhado.
  const assignmentType =
    params.type === "comparacao" ? "comparacao" : "codificacao";
  const researchersPerDoc = resolveResearchersPerDoc(
    assignmentType,
    (params as { researchersPerDoc?: number }).researchersPerDoc,
  );
  const filters = params.filters || {};

  const [membersResult, data] = await Promise.all([
    supabase
      .from("project_members")
      .select("user_id")
      .eq("project_id", params.projectId),
    fetchLotteryData(params.projectId),
  ]);
  const members = requireData(
    membersResult,
    "Erro ao ler os participantes do sorteio",
  );

  const target = params.target ?? {
    kind: "current" as const,
    expectedRoundId: data.currentRoundId ?? "",
  };
  if (!data.currentRoundId || target.expectedRoundId !== data.currentRoundId) {
    throw new UserFacingError("A rodada atual mudou. Reabra o sorteio e tente novamente.");
  }
  const startsNewRound = target.kind === "new";
  if (startsNewRound && assignmentType !== "codificacao") {
    throw new UserFacingError("Uma nova rodada só pode ser iniciada pelo sorteio de codificação.");
  }
  if (target.kind === "new" && !target.roundLabel.trim()) {
    throw new UserFacingError("Informe o nome da nova rodada.");
  }

  // Pool de participantes: deduplicado e validado contra project_members
  // (qualquer role), porque o server não confia em ids arbitrários vindos do
  // client; é defesa em profundidade além do RLS.
  const memberIds = new Set(members.map((m) => m.user_id));
  const uniqueIds = [...new Set(params.participantIds)];
  const participantIds = uniqueIds.filter((id) => memberIds.has(id));
  if (!participantIds.length || participantIds.length !== uniqueIds.length) {
    throw new UserFacingError("Necessário ter ao menos um participante válido.");
  }

  if (!data.docs.length) {
    throw new UserFacingError("Necessário ter documentos.");
  }

  // Gate de comparação derivado do modo de automação — compõe com os filtros.
  // compare_llm exige 1 humano + LLM; demais modos exigem N humanos.
  let candidateDocs = startsNewRound
    ? data.docs.map((doc) => ({
        ...doc,
        humanCodingCount: 0,
        hasLlmResponse: false,
        activeAssignments: { codificacao: 0, comparacao: 0 },
        hasAssignmentInCurrentRound: false,
        batchIds: [],
      }))
    : data.docs;
  if (assignmentType === "comparacao") {
    candidateDocs = filterComparisonEligible(
      candidateDocs,
      data.automationMode,
      data.minResponsesForComparison,
    );
    if (!candidateDocs.length) {
      throw new UserFacingError(
        data.automationMode === "compare_llm"
          ? "Nenhum documento tem resposta humana e do LLM para comparação."
          : "Nenhum documento tem respostas humanas suficientes para comparação.",
      );
    }
  }

  const filteredDocs = filterEligibleDocs(candidateDocs, assignmentType, filters);
  if (!filteredDocs.length) {
    throw new UserFacingError("Nenhum documento passa nos filtros atuais.");
  }

  // Conjunto preservado conforme o modo: append preserva
  // todas as atribuições do tipo (inclusive pendentes); replace só as que
  // o sorteio nunca toca (em_andamento/concluido)
  const preservedStatuses = new Set(
    params.mode === "append"
      ? ["pendente", "em_andamento", "concluido"]
      : ["em_andamento", "concluido"]
  );
  const activeDocIds = new Set(data.docs.map((doc) => doc.id));
  const currentRoundRows = startsNewRound
    ? []
    : data.assignmentRows.filter(
        (a) =>
          a.round_id === data.currentRoundId && activeDocIds.has(a.document_id),
      );
  const preserved = currentRoundRows.filter(
    (a) => a.type === assignmentType && preservedStatuses.has(a.status),
  );

  // Anti-duplicidade de par: continua derivando de `preserved` (dependente do
  // modo) — em replace as pendentes são deletadas na mesma transação do RPC,
  // então o par pode voltar a ser sorteado sem violar UNIQUE(doc, user, type).
  const preservedSet = new Set(preserved.map((a) => `${a.document_id}:${a.user_id}`));

  // Ocupação de vaga ≠ anti-duplicidade de par. Para comparação a vaga só é
  // ocupada por uma atribuição ATIVA: o invariante é "no máximo 1 comparação
  // ativa por documento" (o mesmo do guard do gatilho automático e do índice
  // assignments_one_active_comparacao_per_doc), não "1 comparação na história do
  // documento". Sem isto, com um revisor por doc, um documento com parecer
  // concluído jamais voltaria ao sorteio — impedindo a re-rodada por versão de
  // schema que o índice existe para permitir. Para codificação, `occupying` é o
  // próprio `preserved`: comportamento idêntico ao anterior (duas codificações
  // concluídas seguem ocupando o documento).
  const occupying =
    assignmentType === "comparacao"
      ? preserved.filter((a) => a.status !== "concluido")
      : preserved;

  const docAssignedCount: Record<string, number> = {};
  const docAssignedUsers: Record<string, Set<string>> = {};
  for (const a of occupying) {
    docAssignedCount[a.document_id] = (docAssignedCount[a.document_id] || 0) + 1;
    (docAssignedUsers[a.document_id] ??= new Set()).add(a.user_id);
  }

  // Carga acumulada segue em `preserved`: uma comparação concluída é trabalho
  // feito — conta para o equilíbrio `history` e é o "existing" da prévia, ainda
  // que não ocupe mais a vaga do documento.
  const loadRows =
    params.balancing === "history"
      ? data.assignmentRows.filter(
          (a) => a.type === assignmentType && activeDocIds.has(a.document_id),
        )
      : preserved;
  const preservedByUser: Record<string, number> = {};
  for (const a of loadRows) {
    preservedByUser[a.user_id] = (preservedByUser[a.user_id] || 0) + 1;
  }

  // Toda a aleatoriedade deriva do PRNG seedado: com a semente da prévia, o
  // sorteio recomputa sobre os dados atuais e repete o resultado previsto se
  // os dados e a configuração não mudaram desde a prévia. Se mudaram, o
  // resultado diverge de propósito: nunca se aplica uma prévia desatualizada.
  const seed = params.seed ?? Math.floor(Math.random() * 2 ** 31);
  const rng = createRng(seed);

  // Docs com vaga, considerando o conjunto preservado do modo
  let eligibleDocIds = filteredDocs
    .filter((d) => (docAssignedCount[d.id] || 0) < researchersPerDoc)
    .map((d) => d.id);
  const openDocCount = eligibleDocIds.length;
  if (assignmentType === "comparacao") {
    const [states, coders] = await Promise.all([
      readComparisonStates(supabase, params.projectId, eligibleDocIds),
      fetchHumanCoders(supabase, params.projectId, data.currentRoundId),
    ]);
    // Sem divergência a comparação nasceria pendente e nunca fecharia: o documento
    // não entra na fila, e o voto não chega.
    eligibleDocIds = eligibleDocIds.filter((id) => states.get(id) === "divergem");
    // O trigger enforce_comparison_assignment_actor (20260716160100) rejeita
    // comparação atribuída a quem tem resposta humana is_latest no documento, e
    // apply_lottery_assignments é uma transação única: um único par
    // codificador×próprio-doc abortaria o LOTE inteiro com 23514. O caminho
    // automático já exclui codificadores (loadEligibleReviewerIds); aqui o
    // mesmo invariante entra como par vetado do sorteio manual — veto de par,
    // não de vaga: o codificador continua elegível para outros documentos.
    for (const coder of coders) preservedSet.add(`${coder.document_id}:${coder.respondent_id}`);
  }
  const eligibleCount = eligibleDocIds.length;
  const nothingToCompare = openDocCount - eligibleCount;

  if (params.docSubsetSize && params.docSubsetSize < eligibleDocIds.length) {
    eligibleDocIds = shuffleWithRng(eligibleDocIds, rng).slice(0, params.docSubsetSize);
  }
  const requestedSlots = eligibleDocIds.reduce(
    (total, documentId) =>
      total + Math.max(0, researchersPerDoc - (docAssignedCount[documentId] || 0)),
    0,
  );

  // Matriz de co-ocorrência a partir do conjunto preservado
  const coOccurrence: Record<string, Record<string, number>> = {};
  for (const pId of participantIds) {
    coOccurrence[pId] = {};
    for (const pId2 of participantIds) {
      coOccurrence[pId][pId2] = 0;
    }
  }
  for (const users of Object.values(docAssignedUsers)) {
    if (users.size < 2) continue;
    const userArr = Array.from(users);
    for (let i = 0; i < userArr.length; i++) {
      for (let j = i + 1; j < userArr.length; j++) {
        if (coOccurrence[userArr[i]]) coOccurrence[userArr[i]][userArr[j]] = (coOccurrence[userArr[i]][userArr[j]] || 0) + 1;
        if (coOccurrence[userArr[j]]) coOccurrence[userArr[j]][userArr[i]] = (coOccurrence[userArr[j]][userArr[i]] || 0) + 1;
      }
    }
  }

  // Carga acumulada (conjunto preservado do modo) + capacidade + peso.
  // capacity é o teto de docs NOVOS: o limite individual (cap, teto direto de
  // novos) compõe com o global docsPerResearcher (teto total) — vence o menor
  // (ver computeCapacity). O peso escala a chave de distribuição (load/weight).
  const settings = params.participantSettings ?? {};
  const participants: LotteryParticipant[] = participantIds.map((pId) => {
    const accumulatedLoad = preservedByUser[pId] || 0;
    const cfg = settings[pId] ?? {};
    return {
      id: pId,
      accumulatedLoad,
      capacity: computeCapacity({
        accumulatedLoad,
        docsPerResearcher: params.docsPerResearcher,
        cap: cfg.cap,
      }),
      weight: resolveWeight(cfg.weight),
    };
  });

  const newAssignments: LotteryAssignment[] = distributeDocs(
    eligibleDocIds,
    participants,
    {
      researchersPerDoc,
      balancing: params.balancing,
      preservedPairs: preservedSet,
      docAssignedUsers: Object.fromEntries(
        Object.entries(docAssignedUsers).map(([docId, users]) => [
          docId,
          Array.from(users),
        ])
      ),
      coOccurrence,
      rng,
    }
  );

  const batchData = {
    project_id: params.projectId,
    // O lote registra o que aconteceu (o efetivo), não o que foi pedido.
    researchers_per_doc: researchersPerDoc,
    docs_per_researcher: params.docsPerResearcher || null,
    doc_subset_size: params.docSubsetSize || null,
    label: params.label || null,
    mode: params.mode,
    balancing: params.balancing,
    open_work_snapshot: {
      active_count: data.activeOpenAssignmentCount,
      pending_scope_count: data.pendingScopeAssignmentCount,
      confirm_active: target.kind === "new" && target.confirmActiveWork,
      confirm_pending_scope:
        target.kind === "new" && target.confirmPendingScopeWork,
    },
    filters: {
      ...filters,
      participantIds,
      participantSettings: settings,
      docSubsetSize: params.docSubsetSize ?? null,
      seed,
    },
  };

  const common: LotteryComputationCommon = {
    preservedCount: preserved.length,
    preservedByUser,
    eligibleCount,
    nothingToCompare,
    unfilledSlots: Math.max(0, requestedSlots - newAssignments.length),
    seed,
    batchData,
    assignmentType,
    target,
  };
  if (newAssignments.length > 0) {
    return {
      ...common,
      kind: "ready",
      newAssignments: newAssignments as NonEmptyLotteryAssignments,
    };
  }

  const emptyReason: LotteryEmptyReason =
    eligibleDocIds.length === 0
      ? nothingToCompare > 0 ? "nothing_to_compare" : "all_slots_filled"
      : participants.every((participant) => participant.capacity <= 0)
        ? "capacity_exhausted"
        : "no_available_pairs";
  return { ...common, kind: "empty", newAssignments: [], emptyReason };
}

export async function previewLottery(
  params: LotteryParams,
): Promise<{ preview?: LotteryPreview; error?: string }> {
  const request = await validateAndAuthorizeLottery(params);
  if (!request.ok) return { error: request.error };
  const validatedParams = request.params;

  try {
    const computation = await computeLottery(validatedParams);
    const {
      newAssignments,
      preservedCount,
      preservedByUser,
      eligibleCount,
      nothingToCompare,
      unfilledSlots,
      seed,
      target,
    } = computation;

    const newCounts: Record<string, number> = {};
    for (const a of newAssignments) {
      newCounts[a.user_id] = (newCounts[a.user_id] || 0) + 1;
    }

    return {
      preview: {
        participants: [...new Set(validatedParams.participantIds)].map((userId) => ({
          userId,
          existing: preservedByUser[userId] || 0,
          newDocs: newCounts[userId] || 0,
        })),
        totalNew: newAssignments.length,
        totalPreserved: preservedCount,
        eligibleDocs: eligibleCount,
        nothingToCompare,
        unfilledSlots,
        emptyReason:
          computation.kind === "empty" ? computation.emptyReason : undefined,
        seed,
        targetRoundLabel:
          target.kind === "new"
            ? target.roundLabel.trim()
            : "Rodada atual",
      },
    };
  } catch (e) {
    return {
      error: caughtErrorCopy(
        "[assignments] prévia do sorteio falhou",
        e,
        "Não foi possível calcular a prévia do sorteio. Tente novamente.",
      ),
    };
  }
}

const LOTTERY_STALE_MESSAGE =
  "O sorteio mudou desde que foi aberto (rodada, escopo ou trabalho em aberto). Recarregue o sorteio e tente novamente.";

// Duas recusas de `apply_lottery_assignments` têm copy que a usuária precisa ler;
// o resto passa como veio e vai para o log.
function lotteryError(e: unknown): unknown {
  if (!(e instanceof PostgrestWriteError)) return e;
  // A rodada, o escopo ou o trabalho aberto mudou desde a prévia, e a saída é
  // recarregar o sorteio.
  if (e.code === STALE_STATE_SQLSTATE) return new UserFacingError(LOTTERY_STALE_MESSAGE);
  // P0001: a nova rodada encerraria trabalho em aberto sem a confirmação.
  if (e.code === "P0001" && e.message.includes("trabalhos abertos")) {
    return new UserFacingError(
      `Não foi possível iniciar a nova rodada: ${e.message}. Reabra o sorteio e confirme o trabalho em aberto.`,
    );
  }
  return e;
}

export async function smartRandomize(
  params: LotteryParams,
): Promise<{ count?: number; preserved?: number; nothingToCompare?: number; error?: string }> {
  const request = await validateAndAuthorizeLottery(params);
  if (!request.ok) return { error: request.error };
  const validatedParams = request.params;

  const supabase = await createSupabaseServer();

  let count: number;
  let preserved: number;
  let nothingToCompare: number;

  // Operação crítica: computeLottery + registro do lote + RPC transacional. Só
  // um erro aqui (nada gravado, ou gravação abortada) deve virar { error }.
  try {
    const computation = await computeLottery(validatedParams);
    if (computation.kind === "empty") {
      return { error: LOTTERY_EMPTY_MESSAGES[computation.emptyReason] };
    }
    const { newAssignments, preservedCount, batchData, assignmentType, target } = computation;

    // Descarte das pendentes (modo substituir) + gravação das novas numa
    // transação única via RPC (issue #181): uma falha entre o delete e o insert
    // não perde mais as pendentes. SECURITY INVOKER — a RLS do coordenador vale
    // dentro da função. Dispensa o chunk de 100 (era limite de payload PostgREST).
    const writeLottery = async (assignmentRows: LotteryAssignment[]) => {
      const { data, error } = await supabase.rpc("apply_lottery_assignments", {
        p_project_id: validatedParams.projectId,
        p_type: assignmentType,
        p_expected_round_id: target.expectedRoundId,
        p_new_round_label:
          target.kind === "new" ? target.roundLabel.trim() : null,
        p_confirm_open_work:
          target.kind === "new" &&
          target.confirmActiveWork &&
          target.confirmPendingScopeWork,
        p_batch: batchData,
        p_assignments: assignmentRows,
        p_replace: validatedParams.mode === "replace",
      });
      if (error) throw new PostgrestWriteError(error);
      return data as { inserted?: number } | null;
    };

    // Status inicial por linha (#521): um documento já codificado por completo
    // pelo próprio sorteado nasce 'concluido', não 'pendente'. Em rodada nova e no
    // sorteio de comparação não há o que ler, e o default da RPC vale. A repetição
    // refaz só essa leitura: o sorteio é o mesmo, e a rodada ou o escopo que mudou
    // é recusado de novo.
    const rpcResult =
      assignmentType === "codificacao" && target.kind === "current"
        ? await retryStaleWrite("[assignments]", async () =>
            writeLottery(
              await newCodingAssignments(
                supabase,
                validatedParams.projectId,
                target.expectedRoundId,
                newAssignments,
              ),
            ),
          )
        : await writeLottery(newAssignments);

    // A RPC exige correspondência exata entre proposta e inserção. Qualquer
    // conflito concorrente reverte o lote inteiro com P0R02.
    count = rpcResult?.inserted ?? newAssignments.length;
    preserved = preservedCount;
    nothingToCompare = computation.nothingToCompare;

    // Como em `cycleAssignment`: vereditos de outra rodada, resposta que mudou depois
    // da leitura, ou codificação pendente que o modo substituir removeu. Não lança.
    if (assignmentType === "comparacao") {
      await refreshComparisons(supabase, validatedParams.projectId, newAssignments.map((a) => a.document_id));
    } else if (validatedParams.mode === "replace") {
      await refreshComparisons(supabase, validatedParams.projectId);
    }
  } catch (e) {
    return {
      error: caughtErrorCopy(
        "[assignments] sorteio falhou",
        lotteryError(e),
        "Não foi possível gravar o sorteio. Tente novamente.",
      ),
    };
  }

  // Pós-commit best-effort: as atribuições já foram gravadas pelo RPC. Uma falha
  // daqui pra baixo NÃO pode virar { error } — reportar levaria o coordenador a
  // re-sortear em modo "replace" e reescrever o que já foi gravado com sucesso.
  try {
    // Persiste o peso/limite usado por participante (decisão: editar no diálogo,
    // mas assumir continuidade no próximo sorteio). Uma falha aqui só afeta o
    // default da próxima vez.
    const settingsEntries = Object.entries(validatedParams.participantSettings ?? {});
    if (settingsEntries.length > 0) {
      const results = await Promise.all(
        settingsEntries.map(([userId, cfg]) =>
          supabase
            .from("project_members")
            .update({
              assignment_weight: resolveWeight(cfg.weight),
              assignment_cap: resolveCap(cfg.cap),
            })
            .eq("project_id", validatedParams.projectId)
            .eq("user_id", userId),
        ),
      );
      const failed = results.find((r) => r.error);
      if (failed?.error) {
        console.error(
          `[lottery] falha ao persistir peso/limite por membro: ${failed.error.message}`,
        );
      }
    }

    revalidatePath(`/projects/${validatedParams.projectId}/analyze/assignments`);
    revalidatePath(`/projects/${validatedParams.projectId}/analyze/code`);
    revalidatePath(`/projects/${validatedParams.projectId}/analyze/compare`);
  } catch (e) {
    console.error(`[lottery] falha nos efeitos pós-sorteio: ${errorMessage(e)}`);
  }

  return { count, preserved, nothingToCompare };
}
