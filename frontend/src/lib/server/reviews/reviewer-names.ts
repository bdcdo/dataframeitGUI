import type { SupabaseServerClient } from "@/lib/supabase/server";
import type { ServerError } from "@/lib/server-error";
import { profileDisplayName } from "@/lib/respondent-names";

/**
 * Nome de cada revisor (o do perfil; sem nome, a parte local do e-mail), por
 * id. A RLS de `profiles` decide quais aparecem: fora o próprio e o master, só
 * se vê perfil de membro, e o revisor sem linha de membro fica sem nome. Sem
 * ids, nenhuma query.
 */
export async function readReviewerNames(
  supabase: Pick<SupabaseServerClient, "from">,
  reviewerIds: readonly (string | null | undefined)[],
): Promise<{ data: Map<string, string>; error: ServerError | null }> {
  const ids = [...new Set(reviewerIds.filter((id) => id != null))];
  if (ids.length === 0) return { data: new Map(), error: null };
  const { data, error } = await supabase.from("profiles").select("id, email, first_name, last_name").in("id", ids);
  return { data: new Map((data ?? []).map((profile) => [profile.id, profileDisplayName(profile)])), error };
}

/**
 * Para as telas, que seguem usáveis sem o nome: a falha vai para o log. O
 * export usa `readReviewerNames` e trata o erro.
 */
export async function loadReviewerNames(
  supabase: Pick<SupabaseServerClient, "from">,
  reviewerIds: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
  const { data, error } = await readReviewerNames(supabase, reviewerIds);
  if (error) console.error("loadReviewerNames: leitura dos perfis falhou; o revisor fica sem nome", error.message);
  return data;
}
