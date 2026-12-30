// Sem `server-only`: o script de ressincronização da comparação roda fora do Next.
import { fetchAllAfterId, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import type { SupabaseServerClient } from "@/lib/supabase/server";

/**
 * Quem ainda é membro do projeto. Quem saiu deixa a codificação começada, que
 * ninguém vai terminar: quem pergunta o que está em aberto precisa descontá-la.
 */
export async function fetchMemberIds(
  client: SupabaseServerClient,
  projectId: string,
): Promise<ReadonlySet<string | null>> {
  const rows = rowsOrThrow("project_members", await fetchAllAfterId<{ id: string; user_id: string | null }>(() =>
    client.from("project_members").select("id, user_id").eq("project_id", projectId)));
  return new Set(rows.map((row) => row.user_id));
}
