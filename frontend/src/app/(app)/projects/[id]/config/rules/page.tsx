import { notFound } from "next/navigation";
import { createSupabaseServer } from "@/lib/supabase/server";
import { RulesForm } from "./RulesForm";

export default async function RulesPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const [{ id }, supabase] = await Promise.all([params, createSupabaseServer()]);

  const [{ data: project, error }, { count: memberCount, error: membersError }] = await Promise.all([
    supabase
      .from("projects")
      .select("min_responses_for_comparison, automation_mode, out_of_scope_enabled")
      .eq("id", id)
      .maybeSingle(),
    supabase.from("project_members").select("*", { count: "exact", head: true }).eq("project_id", id),
  ]);

  // Sem leitura confiável, nada de formulário: o RulesForm grava os
  // campos juntos, então valores inventados por fallback sobrescreveriam a
  // configuração real no primeiro "Salvar" (o modo de automação inclusive).
  if (error || membersError) throw new Error("Não foi possível carregar as regras do projeto.");
  if (!project) notFound();

  return (
    <div className="mx-auto max-w-2xl p-6">
      <RulesForm
        projectId={id}
        minResponses={project.min_responses_for_comparison || 2}
        memberCount={memberCount ?? 0}
        automationMode={project.automation_mode}
        outOfScopeEnabled={project.out_of_scope_enabled ?? true}
      />
    </div>
  );
}
