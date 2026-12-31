"use server";

import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import {
  getProjectAccessContext,
  requireCoordinator,
  resolveActor,
} from "@/lib/auth";
import { verdictOfSide, type ArbitrationSide } from "@/lib/server/arbitration-order";
import { verdictRequiresJustification } from "@/lib/auto-review-decided";
import type { AutoReviewCell } from "@/lib/auto-review-computed";
import { loadAutoReviewQueue, type AutoReviewQueue } from "@/lib/server/auto-review-queue";
import { formatAnswerTechnical } from "@/lib/format-answer";
import { STALE_STATE_SQLSTATE } from "@/lib/pg-errors";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { propagateValueEquivalenceChange } from "@/lib/server/value-equivalence-effects";
import { caughtErrorCopy, serverErrorScope } from "@/lib/server-error";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";
import { fetchAllAfterId, fetchAllIn, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import { groupBy } from "@/lib/utils";
import type {
  SelfVerdict,
  ArbitrationVerdict,
} from "@/lib/types";

// Erro do Postgres ou PostgREST: o texto (em inglês, inclusive o das RPCs de
// veredito, que só levantam invariantes) vai para o log, e o toast recebe a
// copy pt-BR do fluxo (#502).
const AUTO_REVIEW_FAILED = "Não foi possível enviar a auto-revisão. Tente novamente.";
const AUTO_REVIEW_STALE =
  "As respostas ou a pergunta mudaram depois que a página abriu. A fila foi atualizada: confira e envie de novo.";
const ARBITRATION_FAILED = "Não foi possível registrar a arbitragem. Tente novamente.";
const RETRY_ARBITRATIONS_FAILED =
  "Não foi possível redistribuir as arbitragens pendentes. Tente novamente.";

const reviewServerError = serverErrorScope("field-reviews");

export interface SelfVerdictInput {
  fieldName: string;
  verdict: SelfVerdict;
  // Obrigatória em `contesta_llm`, para o árbitro ler, e em `ambiguo`, para a
  // discussão do projeto.
  justification?: string;
  // O que a pessoa viu ao decidir. O banco recusa o envio se algo mudou.
  fieldHash: string | null;
  humanAnswer: unknown;
  llmAnswer: unknown;
}

function validateSelfVerdictJustifications(
  verdicts: SelfVerdictInput[],
): string | undefined {
  for (const verdict of verdicts) {
    if (!verdictRequiresJustification(verdict.verdict) || verdict.justification?.trim()) {
      continue;
    }
    return verdict.verdict === "ambiguo"
      ? `Campo "${verdict.fieldName}": justificativa obrigatória quando você marca como ambíguo.`
      : `Campo "${verdict.fieldName}": justificativa obrigatória quando você contesta o LLM.`;
  }
  return undefined;
}

function buildAmbiguityComment(verdict: SelfVerdictInput): string {
  return [
    `Campo "${verdict.fieldName}" marcado como ambíguo na auto-revisão.`,
    `Humano respondeu: ${formatAnswerTechnical(verdict.humanAnswer)}`,
    `LLM respondeu: ${formatAnswerTechnical(verdict.llmAnswer)}`,
    `Justificativa do pesquisador: ${verdict.justification!.trim()}`,
    "Precisa de discussão para decidir o gabarito.",
  ].join("\n\n");
}

// O campo que a pessoa pode enviar: o que está na fila dela, ou o que ela já
// decidiu (reenvio do mesmo lote, que a RPC reconhece). Um "=" ou um veredito da
// Comparação posterior à tela tira o campo da fila, e contestá-lo daria ao
// árbitro um caso sem objeto.
function submittableCell(
  { cells, pending }: AutoReviewQueue,
  userId: string,
  fieldName: string,
): AutoReviewCell | undefined {
  const cell = cells.find((candidate) => candidate.fieldName === fieldName);
  if (cell?.decision?.self_reviewer_id === userId) return cell;
  return pending.some((item) => item.fieldName === fieldName && item.human?.respondent_id === userId) ? cell : undefined;
}

function autoReviewRpcRow(verdict: SelfVerdictInput, cell: AutoReviewCell) {
  return {
    field_name: verdict.fieldName,
    field_hash: verdict.fieldHash,
    human_answer: verdict.humanAnswer ?? null,
    llm_answer: verdict.llmAnswer ?? null,
    replaces: cell.lapsedDecisionId,
    verdict: verdict.verdict,
    justification: verdict.justification?.trim() || null,
    comment_body: verdict.verdict === "ambiguo" ? buildAmbiguityComment(verdict) : null,
  };
}

function buildNoArbitratorWarning(
  noPool: boolean | undefined,
  verdicts: SelfVerdictInput[],
): string | undefined {
  if (!noPool) return undefined;
  const contestedCount = verdicts.filter(
    (verdict) => verdict.verdict === "contesta_llm",
  ).length;
  return `Não há árbitros elegíveis para ${contestedCount} campo(s) contestado(s). Peça ao coordenador para marcar membros como elegíveis em Configuração → Equipe.`;
}

// O veredito 'equivalente' grava uma equivalência de valor, que vale no projeto
// inteiro: os outros documentos com os mesmos valores deixam de divergir nesse
// campo. Uma propagação para o envio inteiro, depois da resposta.
function scheduleEquivalencePropagation(projectId: string, verdicts: SelfVerdictInput[]): void {
  const changes = verdicts
    .filter((verdict) => verdict.verdict === "equivalente")
    .map(({ fieldName, humanAnswer, llmAnswer }) => ({ fieldName, values: [humanAnswer, llmAnswer] }));
  if (changes.length > 0) after(() => propagateValueEquivalenceChange({ projectId, changes }));
}

function revalidateAutoReviewSubmission(projectId: string): void {
  revalidatePath(`/projects/${projectId}/analyze/auto-revisao`);
  revalidatePath(`/projects/${projectId}/analyze/arbitragem`);
}

// Quem codificou decide cada campo em que divergiu do LLM:
//   - admite_erro  → o gabarito é a resposta do LLM
//   - equivalente  → as duas respostas dizem o mesmo ("=" no projeto inteiro)
//   - contesta_llm → vai para um árbitro, sorteado na mesma transação
//   - ambiguo      → abre uma nota de discussão
//
// A pendência é calculada: o servidor refaz a conta do documento, e a RPC
// confere, com as respostas travadas, que a pergunta e os dois valores ainda são
// os que a pessoa viu. Reenviar o mesmo lote não muda nada.
export async function submitAutoReview(
  projectId: string,
  documentId: string,
  verdicts: SelfVerdictInput[],
): Promise<{
  success: boolean;
  error?: string;
  warning?: string;
  arbitrated?: number;
}> {
  try {
    const actor = await resolveActor();
    if (!actor.ok) return { success: false, error: actor.error };

    const justificationError = validateSelfVerdictJustifications(verdicts);
    if (justificationError) return { success: false, error: justificationError };

    // A RPC só roda com a service key, porque grava o que a pessoa não pode
    // escrever direto (equivalência, nota, arbitragem). Ela confere que a
    // resposta é de quem envia; o acesso ao projeto se confere aqui, para uma
    // resposta antiga não valer depois de a pessoa sair dele.
    const access = await getProjectAccessContext(projectId, actor.user);
    if (access.status !== "resolved" || !access.project) {
      return { success: false, error: "Projeto não encontrado ou inacessível." };
    }

    const queue = await loadAutoReviewQueue(await createSupabaseServer(), projectId, { documentId });
    const userId = actor.user.id;
    const cells = verdicts.map((verdict) => submittableCell(queue, userId, verdict.fieldName));
    const human = [...queue.responseById.values()].find((response) => response.respondent_id === userId);
    if (!human || !cells.every((cell) => cell !== undefined)) return { success: false, error: AUTO_REVIEW_STALE };

    const { data, error } = await createSupabaseAdmin().rpc("submit_auto_review", {
      p_project_id: projectId,
      p_document_id: documentId,
      p_reviewer_id: userId,
      p_human_response_id: human.id,
      p_llm_response_id: cells[0]?.llmResponseId,
      p_rows: verdicts.map((verdict, index) => autoReviewRpcRow(verdict, cells[index])),
    });
    if (error) {
      const copy = error.code === STALE_STATE_SQLSTATE ? AUTO_REVIEW_STALE : AUTO_REVIEW_FAILED;
      return { success: false, error: reviewServerError("envio da auto-revisão", error, copy) };
    }
    const result = (data ?? {}) as { arbitrated?: number; no_pool?: boolean };

    scheduleEquivalencePropagation(projectId, verdicts);
    revalidateAutoReviewSubmission(projectId);
    return {
      success: true,
      arbitrated: result.arbitrated ?? 0,
      warning: buildNoArbitratorWarning(result.no_pool, verdicts),
    };
  } catch (e) {
    return { success: false, error: caughtErrorCopy("[field-reviews] auto-revisão falhou", e, AUTO_REVIEW_FAILED) };
  }
}

export interface ArbitrationChoice {
  fieldReviewId: string;
  fieldName: string;
  choice: ArbitrationSide;
  /** O que na pergunta causou a divergência; vale para qualquer voto. */
  questionImprovementSuggestion?: string;
  arbitratorComment?: string;
}

interface ArbitrationReviewState {
  id: string;
  field_name: string;
  human_answer_snapshot: unknown;
  llm_answer_snapshot: unknown;
  final_verdict: ArbitrationVerdict | null;
}

function buildSuggestionComment(
  review: ArbitrationReviewState,
  verdict: ArbitrationVerdict,
  suggestion: string,
  comment: string | null,
): string {
  return [
    `Discordância em "${review.field_name}".`,
    `Humano respondeu: ${formatAnswerTechnical(review.human_answer_snapshot)}`,
    `LLM respondeu: ${formatAnswerTechnical(review.llm_answer_snapshot)}`,
    `Árbitro manteve ${verdict === "llm" ? "LLM" : "humano"}.`,
    `Sugestão de melhoria: ${suggestion}`,
    comment ? `Comentário: ${comment}` : null,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function buildArbitrationRows(
  choices: readonly ArbitrationChoice[],
  reviewById: ReadonlyMap<string, ArbitrationReviewState>,
) {
  const rows = [];
  for (const { fieldReviewId, fieldName, choice, ...texts } of choices) {
    const review = reviewById.get(fieldReviewId);
    if (review?.field_name !== fieldName) {
      return { error: `Campo "${fieldName}": linha de revisão não encontrada ou sem permissão.` };
    }
    const verdict = verdictOfSide(fieldReviewId, choice);
    if (review.final_verdict !== null && review.final_verdict !== verdict) {
      return { error: `Campo "${fieldName}": a arbitragem já foi registrada com outro voto.` };
    }
    const suggestion = texts.questionImprovementSuggestion?.trim() || null;
    const comment = texts.arbitratorComment?.trim() || null;
    rows.push({
      field_review_id: fieldReviewId,
      field_name: fieldName,
      verdict,
      question_improvement_suggestion: suggestion,
      arbitrator_comment: comment,
      comment_body: suggestion ? buildSuggestionComment(review, verdict, suggestion, comment) : null,
    });
  }
  return { rows };
}

// Voto único da arbitragem: o árbitro vê as duas respostas e as duas
// justificativas como A e B e decide uma vez. O cliente envia o lado, e o
// servidor o traduz para humano/llm: quem é quem nunca vai para o navegador.
//
// Retry com o mesmo voto é idempotente; voto diferente do já gravado é erro. A
// sugestão de melhoria é opcional para os dois lados, porque exigi-la só na
// vitória do LLM revelaria quem ele é; quando vem, abre uma nota de discussão.
export async function submitArbitration(
  projectId: string,
  documentId: string,
  choices: ArbitrationChoice[],
): Promise<{ success: boolean; error?: string }> {
  try {
    const actor = await resolveActor();
    if (!actor.ok) return { success: false, error: actor.error };
    const userId = actor.user.id;

    // Lê com o cliente do usuário: a RLS e os filtros de árbitro e de ciclo são
    // o gate antes da service key.
    const supabase = await createSupabaseServer();
    const { data: rows, error: readError } = await fetchAllIn<ArbitrationReviewState>(
      choices.map((choice) => choice.fieldReviewId),
      (ids) =>
        supabase
          .from("field_reviews")
          .select("id, field_name, human_answer_snapshot, llm_answer_snapshot, final_verdict")
          .eq("project_id", projectId)
          .eq("document_id", documentId)
          .in("id", ids)
          .eq("arbitrator_id", userId)
          .is("superseded_at", null),
    );
    if (readError) return { success: false, error: reviewServerError("leitura da arbitragem", readError, ARBITRATION_FAILED) };
    const built = buildArbitrationRows(choices, new Map(rows.map((review) => [review.id, review])));
    if ("error" in built) return { success: false, error: built.error };

    const { error: submitError } = await createSupabaseAdmin().rpc("submit_final_review_verdicts", {
      p_project_id: projectId,
      p_document_id: documentId,
      p_arbitrator_id: userId,
      p_rows: built.rows,
    });
    if (submitError) return { success: false, error: reviewServerError("voto da arbitragem", submitError, ARBITRATION_FAILED) };

    revalidatePath(`/projects/${projectId}/analyze/arbitragem`);
    return { success: true };
  } catch (e) {
    return { success: false, error: caughtErrorCopy("[field-reviews] arbitragem falhou", e, ARBITRATION_FAILED) };
  }
}

// Atribui árbitro às contestações que ficaram sem um, quando o coordenador
// habilita quem possa arbitrar. O sorteio é o mesmo do envio
// (`assign_arbitrator`): um árbitro por documento e auto-revisor, para quem
// julga ver juntos os campos do documento.
export async function retryPendingArbitrations(
  projectId: string,
): Promise<{
  success: boolean;
  error?: string;
  assigned: number;
  stillNoPool: number;
}> {
  let assigned = 0;
  let stillNoPool = 0;
  try {
    const gate = await requireCoordinator(
      projectId,
      "Apenas coordenadores podem reprocessar arbitragens.",
    );
    if (!gate.ok) return { success: false, error: gate.error, assigned, stillNoPool };

    const admin = createSupabaseAdmin();
    const pending = rowsOrThrow("arbitragens sem árbitro", await fetchAllAfterId(() =>
      admin
        .from("field_reviews")
        .select("id, document_id, self_reviewer_id")
        .eq("project_id", projectId)
        .eq("self_verdict", "contesta_llm")
        .is("superseded_at", null)
        .is("arbitrator_id", null),
    ));
    const groups = groupBy(pending, (review) => `${review.document_id}|${review.self_reviewer_id}`);
    for (const reviews of groups.values()) {
      // Em sequência: cada sorteio conta as tarefas que o anterior abriu, e
      // cada um trava só o próprio documento.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const { data, error } = await admin.rpc("assign_arbitrator", {
        p_project_id: projectId,
        p_document_id: reviews[0].document_id,
        p_self_reviewer_id: reviews[0].self_reviewer_id,
        p_field_review_ids: reviews.map((review) => review.id),
      });
      if (error) throw new PostgrestWriteError(error);
      if (data > 0) assigned += data;
      else stillNoPool += reviews.length;
    }

    if (groups.size > 0) {
      revalidatePath(`/projects/${projectId}/analyze/arbitragem`);
      revalidatePath(`/projects/${projectId}/config/members`);
    }
    return { success: true, assigned, stillNoPool };
  } catch (e) {
    return {
      success: false,
      error: caughtErrorCopy("[field-reviews] redistribuição das arbitragens falhou", e, RETRY_ARBITRATIONS_FAILED),
      assigned,
      stillNoPool,
    };
  }
}
