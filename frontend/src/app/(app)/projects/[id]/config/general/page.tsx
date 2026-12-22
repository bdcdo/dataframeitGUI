import { createSupabaseServer } from "@/lib/supabase/server";
import { rowOrThrow } from "@/lib/supabase/fetch-all-paged";
import { GeneralForm } from "./GeneralForm";

export default async function GeneralConfigPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const [{ id }, supabase] = await Promise.all([params, createSupabaseServer()]);

  const { data, error } = await supabase
    .from("projects")
    .select("name, description, arbitration_blind")
    .eq("id", id)
    .maybeSingle();
  // Formulário em branco por falha seria salvo por cima do nome e da descrição.
  const project = rowOrThrow("[config] projeto", { data, error });

  return (
    <GeneralForm
      projectId={id}
      name={project?.name ?? ""}
      description={project?.description ?? ""}
      arbitrationBlind={project?.arbitration_blind ?? true}
    />
  );
}
