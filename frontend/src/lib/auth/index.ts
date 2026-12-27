import { auth, currentUser } from "@clerk/nextjs/server";
import { unstable_rethrow } from "next/navigation";
import { cache } from "react";
import { getVerifiedPrimaryEmail } from "@/lib/auth/clerk-primary-email";
import { readSupabaseUidFromMetadata } from "@/lib/auth/clerk-supabase-uid";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { createSupabaseServer } from "@/lib/supabase/server";
import type { ProjectMember } from "@/lib/types";
import { PROJECT_IDENTITY_UNAVAILABLE_MESSAGE } from "@/lib/project-access";
import type {
  AuthResolution,
  AuthUser,
  ProjectAccessContext,
  ResolvedProjectAccessContext,
  UnavailableProjectAccessContext,
} from "@/lib/auth-types";

export type { AuthUser, ProjectAccessContext };

function technicalSyncFailure(actorEmail?: string): AuthResolution {
  return {
    status: "technical-sync-failure",
    reason: "sync-temporary-failure",
    ...(actorEmail ? { actorEmail } : {}),
  };
}

// Resolve o UUID Supabase da sessão SEM escrever nada: exige que
// metadata do Clerk e `clerk_user_mapping` existam simultaneamente. Nunca chama
// `reconcileClerkUserAccess` — a criação/reparo do vínculo é responsabilidade
// explícita da ação de conclusão de acesso, fora do render protegido.
type SupabaseIdentityRead =
  | { status: "resolved"; uid: string; mappingUid: string }
  | { status: "pending" }
  | { status: "unavailable" };

type SupabaseAdmin = ReturnType<typeof createSupabaseAdmin>;

async function readSupabaseUid(
  admin: SupabaseAdmin,
  clerkUserId: string,
  metadataUid: string | undefined,
): Promise<SupabaseIdentityRead> {
  const { data: mapping, error: mappingError } = await admin
    .from("clerk_user_mapping")
    .select("supabase_user_id, access_sync_version")
    .eq("clerk_user_id", clerkUserId)
    .maybeSingle();
  // A leitura também valida que metadata e mapping continuam coerentes. Se ela
  // falha, autenticar apenas pela metadata esconderia uma divergência possível.
  if (mappingError) {
    console.error("[auth] leitura de clerk_user_mapping falhou", {
      clerkUserId,
      error: mappingError,
    });
    return { status: "unavailable" };
  }
  const mappingUid = mapping?.supabase_user_id ?? null;
  // Os dois lados são necessários: a metadata alimenta o JWT/RLS e o mapping
  // confirma o vínculo interno. Aceitar apenas um produziria duas identidades
  // observáveis diferentes na mesma request.
  if (
    !metadataUid ||
    !mapping ||
    !mappingUid ||
    mapping.access_sync_version < 1
  ) {
    return { status: "pending" };
  }
  return { status: "resolved", uid: metadataUid, mappingUid };
}

function readMasterRow(admin: SupabaseAdmin, supabaseUid: string) {
  return admin
    .from("master_users")
    .select("user_id")
    .eq("user_id", supabaseUid)
    .maybeSingle();
}

/**
 * O caminho de toda conta já vinculada, só com o banco. O `supabase_uid` do token,
 * que o Clerk assina e `auth()` confere, é a identidade que a RLS usa. O mapping
 * guarda o resto do que `currentUser()` responderia: o webhook do Clerk zera
 * `access_sync_version` quando a conta é excluída ou perde o e-mail primário
 * verificado. A ida à API do Clerk custa ~170 ms, contra ~10 ms de uma consulta.
 *
 * `null` é "não deu para confirmar", nunca uma recusa: quem chama decide pelo
 * caminho completo, que sabe dizer o motivo.
 */
async function readLinkedUser(): Promise<AuthUser | null> {
  const { userId, sessionClaims } = await auth();
  const uid = sessionClaims?.supabase_uid;
  if (!userId || typeof uid !== "string") return null;

  const admin = createSupabaseAdmin();
  const [identity, master, profile] = await Promise.all([
    readSupabaseUid(admin, userId, uid),
    readMasterRow(admin, uid),
    admin.from("profiles").select("email").eq("id", uid).maybeSingle(),
  ]);
  if (identity.status !== "resolved" || identity.mappingUid !== uid) return null;
  if (profile.error) console.error("[auth] leitura de profiles falhou", { uid, error: profile.error });
  if (master.error || !profile.data?.email) return null;
  return { id: uid, email: profile.data.email, isMaster: !!master.data };
}

/**
 * Resolução de identidade autenticada, request-scoped e read-only.
 *
 * `cache()` deduplica a resolução quando vários layouts, pages e helpers da mesma
 * request pedem a identidade. Não faz nenhuma escrita: quando
 * o vínculo interno está ausente, pendente ou divergente, retorna
 * `access-completion-required` para que a página protegida falhe fechada e
 * redirecione à conclusão de acesso, em vez de reparar no render.
 */
async function resolveAuthUncached(): Promise<AuthResolution> {
  const linked = await readLinkedUser();
  if (linked) return { status: "authenticated", user: linked };

  const user = await currentUser();
  if (!user) return { status: "signed-out" };

  const metadataUid = readSupabaseUidFromMetadata(user);
  const email = getVerifiedPrimaryEmail(user);

  // AuthUser exige o e-mail primário verificado em qualquer estado do vínculo.
  // Um secundário não pode substituir silenciosamente a identidade canônica.
  if (!email) {
    return technicalSyncFailure();
  }

  // Em paralelo: `master_users` se lê pelo uid da metadata, que só passa daqui
  // quando o mapping o confirma. Sem metadata não há o que ler, e a resolução
  // para em "pending".
  const admin = createSupabaseAdmin();
  const [identity, masterRead] = await Promise.all([
    readSupabaseUid(admin, user.id, metadataUid),
    metadataUid ? readMasterRow(admin, metadataUid) : { data: null, error: null },
  ]);

  if (identity.status === "unavailable") {
    return technicalSyncFailure(email);
  }

  // Vínculo ainda não existe, mas o e-mail necessário para repará-lo já foi
  // validado acima.
  if (identity.status === "pending") {
    return {
      status: "access-completion-required",
      reason: "link-pending",
      actorEmail: email,
    };
  }

  const { uid, mappingUid } = identity;

  // Metadata e mapping apontam para identidades incompatíveis: não adivinhar
  // qual vale — encaminhar para reparo. "Divergente" é derivado desta
  // leitura, não fica gravado em coluna.
  if (uid !== mappingUid) {
    return {
      status: "access-completion-required",
      reason: "link-divergent",
      actorEmail: email,
    };
  }

  const { data: masterRow, error: masterError } = masterRead;
  // Sem confirmar `master_users`, não existe um `AuthUser` completo: rebaixar
  // silenciosamente um master para não-master esconderia uma falha de autorização.
  if (masterError) {
    console.error("[auth] leitura de master_users falhou", {
      supabaseUid: uid,
      error: masterError,
    });
    return technicalSyncFailure(email);
  }

  // Nota: a ativação de perfil (`activated_at`) NÃO acontece aqui.
  // Este caminho é read-only por design — a ativação é reparo de vínculo e vive
  // fora do render: no webhook `user.created` (com retry do Svix) e na ação
  // `completeAccess` da tela de conclusão. Não recolocar a escrita neste ponto:
  // além de reintroduzir mutação no caminho crítico, ela quebraria os testes de
  // contagem de lookups (auth-request-dedup / auth-no-remote-lookup).
  return {
    status: "authenticated",
    user: {
      id: uid,
      email,
      isMaster: !!masterRow,
    },
  };
}

export const resolveAuth = cache(async (): Promise<AuthResolution> => {
  // Observabilidade: como o corpo do `cache()` roda uma vez por request, cada
  // execução aqui é uma resolução real. Com o flag ligado, o log por request
  // confirma que a identidade é resolvida uma vez, não por leitura.
  // Server-only e opt-in — nunca vaza para o cliente nem polui logs por padrão.
  if (process.env.AUTH_RESOLVE_DEBUG === "1") {
    console.info("[auth] resolveAuth: nova resolução de identidade na request");
  }

  try {
    return await resolveAuthUncached();
  } catch (error) {
    // APIs dinâmicas e navegação do Next usam exceções como controle de fluxo.
    // Preservá-las evita classificar prerender/redirect como falha do Clerk.
    unstable_rethrow(error);
    console.error("[auth] resolução de identidade falhou", { error });
    return technicalSyncFailure();
  }
});

/**
 * Retorna o usuário autenticado ou `null`. Fina camada sobre `resolveAuth` para
 * os muitos callers (actions, pages) que só precisam do par autenticado/não —
 * eles já tratam `null` como fail-closed. Layouts que precisam distinguir
 * "vínculo pendente" de "sem sessão" devem usar `resolveAuth` diretamente.
 */
export const getAuthUser = cache(async (): Promise<AuthUser | null> => {
  const resolution = await resolveAuth();
  return resolution.status === "authenticated" ? resolution.user : null;
});

type ProjectAccessRead =
  | {
      status: "resolved";
      project: ResolvedProjectAccessContext["project"];
      membershipRole: ProjectMember["role"] | null;
      membershipCanResolve: boolean;
    }
  | UnavailableProjectAccessContext;

async function readProjectAccess(
  projectId: string,
  userId: string,
): Promise<ProjectAccessRead> {
  try {
    const supabase = await createSupabaseServer();
    const [projectResult, membershipResult] = await Promise.all([
      supabase
        .from("projects")
        .select("id, name, created_by")
        .eq("id", projectId)
        .maybeSingle(),
      supabase
        .from("project_members")
        .select("role, can_resolve")
        .eq("project_id", projectId)
        .eq("user_id", userId)
        .maybeSingle(),
    ]);

    if (projectResult.error) {
      console.error("getProjectAccessContext: project query failed", {
        projectId,
        userId,
        error: projectResult.error.message,
      });
    }
    if (membershipResult.error) {
      console.error("getProjectAccessContext: membership query failed", {
        projectId,
        userId,
        error: membershipResult.error.message,
      });
    }
    if (projectResult.error || membershipResult.error) {
      return { status: "unavailable" };
    }

    const membership = membershipResult.data ?? { role: null, can_resolve: false };
    return {
      status: "resolved",
      project: projectResult.data ?? null,
      membershipRole: membership.role ?? null,
      membershipCanResolve: membership.can_resolve === true,
    };
  } catch (error) {
    console.error("getProjectAccessContext: access queries failed", {
      projectId,
      userId,
      error,
    });
    return { status: "unavailable" };
  }
}

// Cache da leitura composta de projeto/papel. Os argumentos primitivos garantem
// que layouts e pages dedupliquem a mesma resolução mesmo quando recebem
// objetos AuthUser distintos com os mesmos dados.
const getProjectAccessContextCached = cache(
  async (
    projectId: string,
    userId: string,
    isMaster: boolean,
  ): Promise<ProjectAccessContext> => {
    const access = await readProjectAccess(projectId, userId);
    if (access.status === "unavailable") {
      return access;
    }
    const { project, membershipRole, membershipCanResolve } = access;
    const isCoordinator = isMaster || project?.created_by === userId || membershipRole === "coordenador";

    return {
      status: "resolved",
      userId,
      project,
      membershipRole,
      isMaster,
      isCoordinator,
      canResolve: isCoordinator || membershipCanResolve,
    };
  },
);

// Porta pública única para identidade, projeto e papel. O caller fornece o
// ator autenticado, nunca ids soltos capazes de divergir entre si.
export function getProjectAccessContext(
  projectId: string,
  user: Pick<AuthUser, "id" | "isMaster">,
): Promise<ProjectAccessContext> {
  return getProjectAccessContextCached(projectId, user.id, user.isMaster);
}

type ActorResult =
  | { ok: true; user: AuthUser }
  | {
      ok: false;
      code: "unauthenticated" | "identity_unavailable";
      error: string;
    };

// Porta única para mutations pessoais: resolve a conta autenticada sem
// transformar falhas técnicas em "não autenticado". O client da sessão é criado
// aqui só para conferir o token: as actions criam o seu fora de try, e um token
// recusado (ver `assertTokenContract`) derrubaria a tela em vez de virar aviso.
export async function resolveActor(): Promise<ActorResult> {
  const resolution = await resolveAuth();
  if (resolution.status === "signed-out") {
    return { ok: false, code: "unauthenticated", error: "Não autenticado" };
  }
  if (resolution.status !== "authenticated") {
    return {
      ok: false,
      code: "identity_unavailable",
      error: PROJECT_IDENTITY_UNAVAILABLE_MESSAGE,
    };
  }
  try {
    await createSupabaseServer();
  } catch (error) {
    console.error("resolveActor: session client failed", {
      userId: resolution.user.id,
      error,
    });
    return {
      ok: false,
      code: "identity_unavailable",
      error: PROJECT_IDENTITY_UNAVAILABLE_MESSAGE,
    };
  }
  return { ok: true, user: resolution.user };
}

// Resolve apenas a identidade exibida pela fila. O ?viewAsUser= global só tem
// efeito para master e não altera o ator autenticado usado pelas mutations.
export function resolveProjectQueueIdentity(
  access: ResolvedProjectAccessContext,
  viewAsUser: string | undefined,
): {
  ownMemberUserId: string;
  queueUserId: string;
  isImpersonating: boolean;
} {
  if (access.isMaster && viewAsUser) {
    return {
      ownMemberUserId: access.userId,
      queueUserId: viewAsUser,
      isImpersonating: true,
    };
  }
  return {
    ownMemberUserId: access.userId,
    queueUserId: access.userId,
    isImpersonating: false,
  };
}

export type RequireCoordinatorResult =
  | { ok: true; user: AuthUser }
  | {
      ok: false;
      code: "unauthenticated" | "forbidden" | "authorization_unavailable";
      error: string;
    };

const AUTHORIZATION_UNAVAILABLE_MESSAGE =
  "Não foi possível verificar sua permissão. Tente novamente.";

// Gate único das mutations coordinator-only. Falhas técnicas são observáveis e
// retornadas como estado, nunca rebaixadas para "forbidden" nem propagadas como
// rejection. Master mantém o atalho global e não consulta o projeto.
export async function requireCoordinator(
  projectId: string,
  deniedMessage: string,
): Promise<RequireCoordinatorResult> {
  const resolution = await resolveAuth();

  if (resolution.status === "signed-out") {
    return { ok: false, code: "unauthenticated", error: "Não autenticado" };
  }
  if (resolution.status !== "authenticated") {
    return {
      ok: false,
      code: "authorization_unavailable",
      error: AUTHORIZATION_UNAVAILABLE_MESSAGE,
    };
  }
  const { user } = resolution;
  if (user.isMaster) return { ok: true, user };

  const access = await getProjectAccessContext(projectId, user);
  if (access.status === "unavailable") {
    return {
      ok: false,
      code: "authorization_unavailable",
      error: AUTHORIZATION_UNAVAILABLE_MESSAGE,
    };
  }
  if (!access.isCoordinator) {
    return { ok: false, code: "forbidden", error: deniedMessage };
  }
  return { ok: true, user };
}
