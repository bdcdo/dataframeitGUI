import "server-only";

import { after } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { concludeSettledComparisons, resyncProjectCompareAssignments } from "@/lib/server/compare-assignment-sync";
import { errorMessage } from "@/lib/utils";

/**
 * Depois de responder a quem enviou a codificação, recalcula a comparação do
 * documento: o envio pode ter acabado com a divergência, e a tarefa de outra pessoa
 * ficaria pendente sem nada a resolver. Só quem tinha pergunta alterada em aberto
 * (`answeredReopened`) também reabre a concluída, porque a comparação esperava essa
 * resposta (#1128). Admin client porque a RLS de quem codifica não alcança a tarefa
 * de quem compara; o envio já foi autorizado e gravado por `save_coding_response`.
 */
export function scheduleComparisonSync(
  projectId: string,
  documentId: string,
  { answeredReopened }: { answeredReopened: boolean },
): void {
  after(async () => {
    const admin = createSupabaseAdmin();
    if (!answeredReopened) return concludeSettledComparisons(admin, projectId, [documentId]);
    try {
      await resyncProjectCompareAssignments(admin, projectId, { documentIds: [documentId] });
    } catch (e) {
      // A codificação está salva; o próximo voto ou save do formulário refaz.
      console.error(`[coding-effects] ressincronização da comparação falhou (doc ${documentId}): ${errorMessage(e)}`);
    }
  });
}
