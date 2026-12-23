import type { SupabaseServerClient } from "@/lib/supabase/server";
import { rowOrThrow } from "@/lib/supabase/fetch-all-paged";
import type { PydanticField } from "@/lib/types";

/**
 * A definição atual de um campo no schema do projeto, ou `undefined` quando o
 * campo não está nele. As actions que gravam veredito a leem para conferir o
 * domínio do voto antes da escrita (`copiedVerdictInDomain`).
 */
export async function fetchFieldDefinition(
  supabase: Pick<SupabaseServerClient, "from">,
  projectId: string,
  fieldName: string,
): Promise<PydanticField | undefined> {
  const read = await supabase
    .from("projects").select("pydantic_fields").eq("id", projectId).maybeSingle();
  const project = rowOrThrow("projects", read);
  return ((project?.pydantic_fields ?? []) as PydanticField[]).find((f) => f.name === fieldName);
}
