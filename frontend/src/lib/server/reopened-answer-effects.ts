import "server-only";

import { resyncProjectCompareAssignments } from "@/lib/server/compare-assignment-sync";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { errorMessage } from "@/lib/utils";

/**
 * Depois de respondida uma pergunta reaberta, a tarefa de comparação do documento
 * é recalculada: a resposta nova pode criar ou desfazer a divergência. Admin
 * client porque a RLS de quem codifica não alcança a tarefa de quem compara; a
 * autorização foi a do envio que acabou de gravar. A falha só é registrada: a
 * codificação está salva, e o próximo voto ou save do formulário refaz.
 */
export async function resyncAfterReopenedAnswer(projectId: string, documentId: string): Promise<void> {
  try {
    await resyncProjectCompareAssignments(createSupabaseAdmin(), projectId, { documentIds: [documentId] });
  } catch (e) {
    console.error(`[reopened-answer] ressincronização da comparação falhou (doc ${documentId}): ${errorMessage(e)}`);
  }
}
