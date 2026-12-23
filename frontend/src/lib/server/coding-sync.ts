import "server-only";

import type { SupabaseServerClient } from "@/lib/supabase/server";
import { isCodingComplete } from "@/lib/coding-completeness";
import type { PydanticField } from "@/lib/types";
import { serverErrorScope, type ServerError } from "@/lib/server-error";

// A resposta já está gravada quando o sync roda: o toast diz isso, e o texto
// do PostgREST vai só ao log, com o código que liga os dois (#502).
const SYNC_FAILED =
  "Resposta salva, mas o status da codificação não pôde ser atualizado. Tente salvar novamente.";
const codingSyncError = serverErrorScope("coding-sync");
const syncError = (step: string, error: ServerError) =>
  codingSyncError(step, error, SYNC_FAILED);

export interface SyncCodingAssignmentParams {
  projectId: string;
  documentId: string;
  userId: string;
  fields: PydanticField[];
  sanitizedAnswers: Record<string, unknown>;
  roundId: string;
}

async function completeCodingAssignment(
  supabase: SupabaseServerClient,
  params: SyncCodingAssignmentParams,
): Promise<{ error?: string }> {
  const { error } = await supabase
    .from("assignments")
    .update({ status: "concluido", completed_at: new Date().toISOString() })
    .eq("project_id", params.projectId)
    .eq("document_id", params.documentId)
    .eq("user_id", params.userId)
    .eq("type", "codificacao")
    .eq("round_id", params.roundId);
  return error ? { error: syncError("conclusão do assignment", error) } : {};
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
// conclui quando todo campo está respondido; caso contrário regride para em_andamento — mas nunca para fora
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
