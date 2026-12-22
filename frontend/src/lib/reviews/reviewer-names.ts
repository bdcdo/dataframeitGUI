import type { SupabaseServerClient } from "@/lib/supabase/server";
import { profileDisplayName } from "@/lib/respondent-names";

/**
 * Nome de cada revisor (o do perfil; sem nome, a parte local do e-mail), por
 * id, para as abas de Revisões. Sem ids, nenhuma query. A leitura que falha
 * deixa a aba usável sem os nomes, como em `fetchProfileNames`.
 */
export async function loadReviewerNames(
  supabase: Pick<SupabaseServerClient, "from">,
  reviewerIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(reviewerIds)];
  if (ids.length === 0) return new Map();
  const { data: profiles, error } = await supabase.from("profiles").select("id, email, first_name, last_name").in("id", ids);
  if (error) console.error("loadReviewerNames: leitura dos perfis falhou; a autoria fica sem nome", error.message);
  return new Map((profiles ?? []).map((profile) => [profile.id, profileDisplayName(profile)]));
}
