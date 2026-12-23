import type { Project, ProjectMember } from "@/lib/types";

export interface AuthUser {
  id: string; // Supabase UUID
  email: string;
  firstName: string | null;
  lastName: string | null;
  clerkId: string;
  isMaster: boolean;
}

// Resultado observável da resolução de identidade.
// É a fonte única que distingue os estados que a feature precisa separar —
// substitui o antigo `AuthUser | null`, que colapsava "sem sessão", "vínculo
// pendente" e "falha técnica" num único `null` e escondia a diferença dos
// layouts protegidos.
export type AuthResolution =
  | { status: "signed-out" }
  | { status: "authenticated"; user: AuthUser }
  | {
      status: "access-completion-required";
      reason: "link-pending" | "link-divergent";
      actorEmail: string;
    }
  | {
      status: "technical-sync-failure";
      reason: "sync-temporary-failure";
      actorEmail?: string;
    };

export interface ResolvedProjectAccessContext {
  status: "resolved";
  userId: string;
  project: Pick<Project, "id" | "name" | "created_by"> | null;
  membershipRole: ProjectMember["role"] | null;
  isMaster: boolean;
  isCoordinator: boolean;
  canResolve: boolean;
}

export interface UnavailableProjectAccessContext {
  status: "unavailable";
}

export type ProjectAccessContext =
  | ResolvedProjectAccessContext
  | UnavailableProjectAccessContext;
