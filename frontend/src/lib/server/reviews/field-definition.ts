import type { SupabaseServerClient } from "@/lib/supabase/server";
import { rowOrThrow } from "@/lib/supabase/fetch-all-paged";
import type { PydanticField } from "@/lib/types";

/** O campo no schema já lido, ou `undefined` quando não está nele. */
export function fieldNamed(
  project: { pydantic_fields: PydanticField[] | null } | null,
  name: string,
): PydanticField | undefined {
  return project?.pydantic_fields?.find((field) => field.name === name);
}

/** A definição atual de um campo, para quem não leu o projeto. */
export async function fetchFieldDefinition(
  supabase: Pick<SupabaseServerClient, "from">,
  projectId: string,
  fieldName: string,
): Promise<PydanticField | undefined> {
  const read = await supabase
    .from("projects").select("pydantic_fields").eq("id", projectId).maybeSingle();
  return fieldNamed(rowOrThrow("projects", read), fieldName);
}
