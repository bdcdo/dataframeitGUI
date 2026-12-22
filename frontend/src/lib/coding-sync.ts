import "server-only";

import type { SupabaseServerClient } from "@/lib/supabase/server";
import { isCodingComplete } from "@/lib/coding-completeness";
import { createAutoComparisonIfDiverges } from "@/lib/auto-comparison";
import type { PydanticField } from "@/lib/types";
import { serverErrorScope, type ServerError } from "@/lib/server-error";

// A resposta já está gravada quando o sync roda: o toast diz isso, e o texto
// do PostgREST vai só ao log, com o código que liga os dois (#502).
const SYNC_FAILED =
  "Resposta salva, mas o status da codificação não pôde ser atualizado. Tente salvar novamente.";
const codingSyncError = serverErrorScope("coding-sync");
const syncError = (step: string, error: ServerError) =>
  codingSyncError(step, error, SYNC_FAILED);

async function runCodingAutomation(
  mode: string | null | undefined,
  projectId: string,
  documentId: string,
  // Falso positivo: `userId` só restringe SELECT/UPDATE pelas policies RLS;
  // a automação chamada abaixo já audita as escritas via admin client.
  // react-doctor-disable-next-line react-doctor/supabase-client-owned-authz-field
  userId: string,
): Promise<void> {
  // Dispara a automacao do projeto ao submeter, conforme automation_mode.
  // Falhas nao bloqueiam o submit do pesquisador — o coordenador pode
  // redistribuir as comparacoes (retryPendingComparisons). A auto-revisao e
  // calculada na leitura e nao tem o que disparar, como "none".
  try {
    if (mode === "compare_humans") {
      await createAutoComparisonIfDiverges(projectId, documentId, "compare_humans");
    } else if (mode === "compare_llm") {
      await createAutoComparisonIfDiverges(projectId, documentId, "compare_llm");
    }
  } catch (err) {
    console.error(
      `[auto-compare] ${JSON.stringify({
        event: "inline_call_failed",
        mode,
        projectId,
        documentId,
        userId,
        error: err instanceof Error ? err.message : String(err),
      })}`,
    );
  }
}

export interface SyncCodingAssignmentParams {
  projectId: string;
  documentId: string;
  userId: string;
  fields: PydanticField[];
  sanitizedAnswers: Record<string, unknown>;
  automationMode: string | null | undefined;
  hadCompletedResponse: boolean;
  roundId: string;
}

async function completeCodingAssignment(
  supabase: SupabaseServerClient,
  params: SyncCodingAssignmentParams,
): Promise<{ error?: string }> {
  // O primeiro envio pode ter gravado a response e falhado neste UPDATE. No
  // retry, is_partial já é false, mas o assignment ainda não foi concluído:
  // usar só hadCompletedResponse pularia a automação para sempre.
  let alreadyCompleted = params.hadCompletedResponse;
  if (params.hadCompletedResponse) {
    const { data: assignment, error: readError } = await supabase
      .from("assignments")
      .select("status")
      .eq("project_id", params.projectId)
      .eq("document_id", params.documentId)
      .eq("user_id", params.userId)
      .eq("type", "codificacao")
      .eq("round_id", params.roundId)
      .maybeSingle();
    if (readError) return { error: syncError("leitura do assignment", readError) };
    alreadyCompleted = assignment?.status === "concluido";
  }
  const { error } = await supabase
    .from("assignments")
    .update({ status: "concluido", completed_at: new Date().toISOString() })
    .eq("project_id", params.projectId)
    .eq("document_id", params.documentId)
    .eq("user_id", params.userId)
    .eq("type", "codificacao")
    .eq("round_id", params.roundId);
  if (error) return { error: syncError("conclusão do assignment", error) };

  if (!alreadyCompleted) {
    await runCodingAutomation(
      params.automationMode,
      params.projectId,
      params.documentId,
      params.userId,
    );
  }
  return {};
}

async function keepCodingAssignmentInProgress(
  supabase: SupabaseServerClient,
  params: SyncCodingAssignmentParams,
): Promise<{ error?: string }> {
  const { data: currentAssignment, error: readError } = await supabase
    .from("assignments")
    .select("status")
    .eq("project_id", params.projectId)
    .eq("document_id", params.documentId)
    .eq("user_id", params.userId)
    .eq("type", "codificacao")
    .eq("round_id", params.roundId)
    .maybeSingle();
  if (readError) return { error: syncError("leitura do assignment", readError) };
  if (!currentAssignment || currentAssignment.status === "concluido") return {};

  const { error } = await supabase
    .from("assignments")
    .update({ status: "em_andamento", completed_at: null })
    .eq("project_id", params.projectId)
    .eq("document_id", params.documentId)
    .eq("user_id", params.userId)
    .eq("type", "codificacao")
    .eq("round_id", params.roundId);
  return error ? { error: syncError("assignment em andamento", error) } : {};
}

// Recalcula o status do assignment de "codificacao" logo depois de um save:
// conclui (e dispara a automação do projeto) quando todo campo está
// respondido; caso contrário regride para em_andamento — mas nunca para fora
// de concluido. Mesma forma "recalcula + atualiza assignment" já estabelecida
// por syncCompareAssignment (compare-sync.ts) para o tipo "comparacao".
export async function syncCodingAssignmentStatus(
  supabase: SupabaseServerClient,
  params: SyncCodingAssignmentParams,
): Promise<{ error?: string }> {
  // Definição única de "codificação completa" — ver lib/coding-completeness.
  // O mesmo helper gateia a fila de auto-revisão (issue #174).
  const allAnswered = isCodingComplete(params.fields, params.sanitizedAnswers);

  // Até o #608 a promoção era gateada também pelo canal de escrita
  // (`allAnswered && !isAutoSave`): sair da página disparava
  // visibilitychange -> saveResponse, e sem o gate o documento sumia do filtro
  // padrão por virar current_done sem ninguém ter clicado em Enviar. Removido
  // o auto-save, todo save que chega aqui é submit explícito — a completude
  // voltou a ser a condição inteira.
  if (allAnswered) {
    return completeCodingAssignment(supabase, params);
  }

  // Um submit incompleto sobre um assignment já concluído NÃO o rebaixa: a
  // conclusão foi um ato do pesquisador, e o guard de
  // `keepCodingAssignmentInProgress` é quem sustenta essa invariante agora que
  // o gate por canal saiu.
  return keepCodingAssignmentInProgress(supabase, params);
}
