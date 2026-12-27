import "server-only";

import { after } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { refreshComparisons } from "@/lib/server/compare-assignment-sync";

/**
 * Recalcula a comparação do documento depois de responder a quem enviou a
 * codificação. Quem tinha pergunta alterada em aberto (`answeredReopened`) reabre
 * até a votada, porque ela esperava essa resposta (#1128). Admin client porque a RLS
 * de quem codifica não alcança a tarefa de quem compara; o envio já foi autorizado e
 * gravado por `save_coding_response`.
 */
export function scheduleComparisonSync(
  projectId: string,
  documentId: string,
  { answeredReopened }: { answeredReopened: boolean },
): void {
  after(() => refreshComparisons(createSupabaseAdmin(), projectId, [documentId], { keepVoted: !answeredReopened }));
}
