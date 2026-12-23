import { AnalyzeNav } from "@/components/analyze/AnalyzeNav";
import { createSupabaseServer } from "@/lib/supabase/server";
import { getProjectAccessContext } from "@/lib/auth";
import { requirePageAuthUser } from "@/lib/auth/page-auth";
import { requireResolvedProjectAccess } from "@/lib/project-access";
import { computeAnalyzeTabVisibility } from "@/lib/analyze-tabs";
import { hasPendingArbitration } from "@/lib/server/arbitration-queue";
import type { AutomationMode } from "@/lib/types";

export default async function AnalyzeLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) {
  // Quais abas de revisão aparecem depende do modo de automação do projeto e
  // do trabalho ativo do usuário: arbitragem deriva de assignments e
  // field_reviews, e comparação de assignments.
  const [{ id }, user, supabase] = await Promise.all([
    params,
    requirePageAuthUser(),
    createSupabaseServer(),
  ]);
  // Queries direcionadas com .limit(1) em vez de uma genérica com .limit(50),
  // que poderia mascarar um tipo se o membro tiver muitos assignments
  // de outro. O probe da arbitragem cruza as duas regras da fila dela.
  const [
    { data: hasPendingArbitragem, error: arbitragemError },
    { data: comparacaoRow, error: comparacaoError },
    { data: project, error: projectError },
    rawAccess,
  ] = await Promise.all([
    hasPendingArbitration(supabase, id, user.id),
    supabase
      .from("assignments")
      .select("id")
      .eq("project_id", id)
      .eq("user_id", user.id)
      .eq("type", "comparacao")
      .limit(1)
      .maybeSingle(),
    supabase
      .from("projects")
      .select("automation_mode")
      .eq("id", id)
      .single(),
    getProjectAccessContext(id, user),
  ]);
  const { isCoordinator, isMaster } = requireResolvedProjectAccess(rawAccess);

  // A aba some quando a leitura dela falha, e a área continua usável: derrubar
  // o layout tiraria também Codificar. Sem o log, some sem rastro.
  for (const [probe, error] of [
    ["probe de arbitragem aberta", arbitragemError],
    ["probe de comparação atribuída", comparacaoError],
    ["leitura do modo de automação", projectError],
  ] as const) {
    if (error) console.error(`AnalyzeLayout: ${probe} falhou`, error.message);
  }

  const { showAutoReview, showArbitragem, showCompare } =
    computeAnalyzeTabVisibility({
      mode: project?.automation_mode as AutomationMode | undefined,
      isCoordinator,
      hasPendingArbitragem,
      hasComparacaoAssignment: comparacaoRow !== null,
    });

  return (
    <div className="flex flex-col">
      <AnalyzeNav
        projectId={id}
        showAutoReview={showAutoReview}
        showArbitragem={showArbitragem}
        showCompare={showCompare}
        isMaster={isMaster}
      />
      <div className="flex-1">{children}</div>
    </div>
  );
}
