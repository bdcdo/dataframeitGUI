import { Suspense } from "react";
import { createSupabaseServer } from "@/lib/supabase/server";
import { getProjectAccessContext } from "@/lib/auth";
import { requirePageAuthUser } from "@/lib/auth/page-auth";
import { profileFullName } from "@/lib/respondent-names";
import { getRunningLlmCount } from "@/actions/llm";
import { Header } from "@/components/shell/Header";
import { ProjectTabs } from "@/components/shell/ProjectTabs";
import { notFound } from "next/navigation";

export default async function ProjectLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) {
  const [{ id }, user, supabase] = await Promise.all([
    params,
    requirePageAuthUser(),
    createSupabaseServer(),
  ]);

  // project + membership vem de getProjectAccessContext (request-scoped via
  // cache()) — mesma leitura reaproveitada pelos layouts filhos config/llm.
  const [access, { data: profile, error: profileError }, runningLlmCount] =
    await Promise.all([
      getProjectAccessContext(id, user),
      supabase
        .from("profiles")
        .select("first_name, email")
        .eq("id", user.id)
        .single(),
      // Best-effort: o badge "LLM rodando" e cosmetico. Uma falha aqui (RLS,
      // rede) nao deve derrubar o layout inteiro do projeto — degrada para 0.
      getRunningLlmCount(id).catch(() => 0),
    ]);

  if (access.status === "unavailable") {
    throw new Error("Não foi possível verificar seu acesso ao projeto.");
  }
  const { project, isCoordinator } = access;
  if (!project) notFound();

  // O nome no cabeçalho e a lista do "visualizar como" são acessórios: falha
  // neles não derruba o projeto inteiro, e fica no log.
  if (profileError) console.error("ProjectLayout: leitura do perfil falhou", profileError.message);

  // Fetch project members for master impersonation dropdown
  let projectMembers: {
    userId: string;
    name: string;
    email: string;
    role: string;
  }[] = [];
  if (user.isMaster) {
    const { data: members, error: membersError } = await supabase
      .from("project_members")
      .select("user_id, role, profiles(first_name, last_name, email)")
      .eq("project_id", id);
    if (membersError) console.error("ProjectLayout: leitura dos membros falhou", membersError.message);
    projectMembers = (members || []).map((m) => {
      const p = m.profiles as unknown as {
        first_name: string | null;
        last_name: string | null;
        email: string;
      };
      return {
        userId: m.user_id,
        name: profileFullName(p) ?? (p?.email || "Sem nome"),
        email: p?.email || "",
        role: m.role,
      };
    });
  }

  return (
    <div className="flex min-h-screen flex-col">
      <Header
        projectName={project.name}
        user={{ email: profile?.email ?? "", firstName: profile?.first_name }}
      />
      <Suspense fallback={<div className="h-12 border-b" />}>
        <ProjectTabs
          projectId={id}
          isCoordinator={isCoordinator}
          isMaster={user.isMaster}
          projectMembers={projectMembers}
          isLlmRunning={runningLlmCount > 0}
        />
      </Suspense>
      <main className="flex-1">{children}</main>
    </div>
  );
}
