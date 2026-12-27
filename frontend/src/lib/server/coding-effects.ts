import "server-only";

import { after } from "next/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { concludeSettledComparisons } from "@/lib/server/compare-assignment-sync";

/**
 * Depois de responder a quem enviou a codificação: ela pode ter acabado com a
 * divergência do documento, e a comparação de outra pessoa ficaria pendente sem
 * nada a resolver. Admin client porque a RLS de quem codifica não alcança a tarefa
 * de quem compara; o envio já foi autorizado e gravado por `save_coding_response`.
 */
export function scheduleComparisonConclusion(projectId: string, documentId: string): void {
  after(() => concludeSettledComparisons(createSupabaseAdmin(), projectId, [documentId]));
}
