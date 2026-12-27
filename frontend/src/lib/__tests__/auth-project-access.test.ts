import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

interface AccessScenario {
  project: { id: string; name: string; created_by: string } | null;
  membershipRole: "coordenador" | "pesquisador" | null;
  canResolve?: boolean;
  projectError?: string;
  membershipError?: string;
}

let authenticated: boolean;
let authThrows: boolean;
let isMaster: boolean;
let accessByProject: Record<string, AccessScenario>;
let membershipUserIds: string[];
let serverQueries: number;
let serverClientError: Error | null;

type QueryFilters = Map<string, string>;
type QueryResult = { data: unknown; error: { message: string } | null };
type QueryResolver = (table: string, filters: QueryFilters) => QueryResult;

interface QueryBuilder {
  select(): QueryBuilder;
  eq(column: string, value: string): QueryBuilder;
  maybeSingle(): Promise<QueryResult>;
}

function makeQueryBuilder(table: string, resolve: QueryResolver): QueryBuilder {
  const filters: QueryFilters = new Map();
  const builder: QueryBuilder = {
    select: () => builder,
    eq: (column, value) => {
      filters.set(column, value);
      return builder;
    },
    maybeSingle: () => Promise.resolve(resolve(table, filters)),
  };
  return builder;
}

function makeQueryClient(resolve: QueryResolver) {
  return {
    from: (table: string) => makeQueryBuilder(table, resolve),
  };
}

function filterValue(filters: QueryFilters, column: string) {
  return filters.get(column) ?? "";
}

function queryError(message: string | undefined) {
  return message ? { message } : null;
}

function resolveAdminQuery(table: string, filters: QueryFilters): QueryResult {
  if (table === "clerk_user_mapping") {
    return {
      data: { supabase_user_id: "acc1", access_sync_version: 1 },
      error: null,
    };
  }
  if (table === "master_users") {
    return {
      data: isMaster ? { user_id: filterValue(filters, "user_id") } : null,
      error: null,
    };
  }
  return { data: null, error: null };
}

function accessScenario(projectId: string): AccessScenario {
  return (
    accessByProject[projectId] ?? {
      project: { id: projectId, name: "Projeto", created_by: "owner" },
      membershipRole: null,
    }
  );
}

function resolveProjectQuery(filters: QueryFilters): QueryResult {
  const scenario = accessScenario(filterValue(filters, "id"));
  return {
    data: scenario.project,
    error: queryError(scenario.projectError),
  };
}

function resolveMembershipQuery(filters: QueryFilters): QueryResult {
  const scenario = accessScenario(filterValue(filters, "project_id"));
  membershipUserIds.push(filterValue(filters, "user_id"));
  return {
    data: scenario.membershipRole ? { role: scenario.membershipRole, can_resolve: scenario.canResolve ?? false } : null,
    error: queryError(scenario.membershipError),
  };
}

function resolveServerQuery(table: string, filters: QueryFilters): QueryResult {
  serverQueries += 1;
  return table === "projects"
    ? resolveProjectQuery(filters)
    : resolveMembershipQuery(filters);
}

vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: null, sessionClaims: null }),
  currentUser: async () => {
    if (authThrows) throw new Error("Clerk indisponível");
    if (!authenticated) return null;
    return {
      id: "clerk_acc1",
      publicMetadata: { supabase_uid: "acc1" },
      primaryEmailAddressId: "email_primary",
      emailAddresses: [
        {
          id: "email_primary",
          emailAddress: "acc1@exemplo.com",
          verification: { status: "verified" },
        },
      ],
    };
  },
}));

vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdmin: () => makeQueryClient(resolveAdminQuery),
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () => {
    if (serverClientError) throw serverClientError;
    return makeQueryClient(resolveServerQuery);
  },
}));

beforeEach(() => {
  vi.resetModules();
  authenticated = true;
  authThrows = false;
  isMaster = false;
  accessByProject = {};
  membershipUserIds = [];
  serverQueries = 0;
  serverClientError = null;
});

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/lib/auth");
}, 30_000);

describe("resolveActor", () => {
  it("devolve a conta autenticada sem consultar projeto ou membership", async () => {
    const { resolveActor } = await import("@/lib/auth");

    await expect(resolveActor()).resolves.toMatchObject({
      ok: true,
      user: { id: "acc1" },
    });
    expect(serverQueries).toBe(0);
  });

  it("token recusado vira identidade indisponível, e não exceção", async () => {
    serverClientError = new Error("Session token do Clerk sem supabase_uid");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { resolveActor } = await import("@/lib/auth");

    await expect(resolveActor()).resolves.toEqual({
      ok: false,
      code: "identity_unavailable",
      error: "Não foi possível verificar sua identidade no projeto.",
    });
    expect(consoleError).toHaveBeenCalledOnce();
    consoleError.mockRestore();
  });

  it("distingue ausência de sessão de indisponibilidade técnica", async () => {
    authenticated = false;
    const { resolveActor } = await import("@/lib/auth");

    await expect(resolveActor()).resolves.toEqual({
      ok: false,
      code: "unauthenticated",
      error: "Não autenticado",
    });

    vi.resetModules();
    authenticated = true;
    authThrows = true;
    const { resolveActor: resolveAfterFailure } =
      await import("@/lib/auth");

    await expect(resolveAfterFailure()).resolves.toEqual({
      ok: false,
      code: "identity_unavailable",
      error: "Não foi possível verificar sua identidade no projeto.",
    });
  });
});

const projectUser = { id: "account-1", isMaster: false };

async function resolveProjectAccess(
  user: { id: string; isMaster: boolean } = projectUser,
) {
  const { getProjectAccessContext } = await import("@/lib/auth");
  return getProjectAccessContext("p1", user);
}

describe("getProjectAccessContext", () => {
  it.each([false, true])("can_resolve=%s vem da membership sem conceder coordenação", async (canResolve) => {
    accessByProject.p1 = { project: { id: "p1", name: "Projeto", created_by: "owner" }, membershipRole: "pesquisador", canResolve };
    expect(await resolveProjectAccess()).toMatchObject({
      status: "resolved",
      userId: "account-1",
      membershipRole: "pesquisador",
      isMaster: false,
      isCoordinator: false,
      canResolve,
    });
    expect(membershipUserIds).toEqual(["account-1"]);
  });

  it("quem criou o projeto é coordenador mesmo com papel de pesquisador", async () => {
    accessByProject.p1 = {
      project: { id: "p1", name: "Projeto", created_by: "account-1" },
      membershipRole: "pesquisador",
    };

    const access = await resolveProjectAccess();

    expect(access).toMatchObject({
      status: "resolved",
      userId: "account-1",
      isCoordinator: true,
    });
  });

  it("master é coordenador no contexto resolvido", async () => {
    const access = await resolveProjectAccess({
      ...projectUser,
      isMaster: true,
    });

    expect(access).toMatchObject({
      status: "resolved",
      isMaster: true,
      isCoordinator: true,
    });
  });

  it("projeto não visível é estado resolvido sem acesso", async () => {
    accessByProject.p1 = { project: null, membershipRole: null };

    const access = await resolveProjectAccess();

    expect(access).toMatchObject({
      status: "resolved",
      project: null,
      isCoordinator: false,
    });
  });

  it("classifica falha técnica do projeto", async () => {
    accessByProject.p1 = {
      project: null,
      membershipRole: null,
      projectError: "timeout",
    };

    await expect(resolveProjectAccess()).resolves.toEqual({
      status: "unavailable",
    });
  });

  it("classifica falha técnica da membership", async () => {
    accessByProject.p1 = {
      project: { id: "p1", name: "Projeto", created_by: "account-1" },
      membershipRole: null,
      membershipError: "timeout",
    };

    await expect(resolveProjectAccess()).resolves.toEqual({
      status: "unavailable",
    });
  });

  it("falha fechada quando as duas queries paralelas falham", async () => {
    accessByProject.p1 = {
      project: null,
      membershipRole: null,
      projectError: "project timeout",
      membershipError: "membership timeout",
    };

    await expect(resolveProjectAccess()).resolves.toEqual({
      status: "unavailable",
    });
  });
});

describe("resolveProjectQueueIdentity", () => {
  const ownAccess = {
    status: "resolved" as const,
    userId: "acc1",
    project: { id: "p1", name: "Projeto", created_by: "owner" },
    membershipRole: "pesquisador" as const,
    isMaster: false,
    isCoordinator: false,
    canResolve: false,
  };

  it("usa a própria conta como dona e fila", async () => {
    const { resolveProjectQueueIdentity } = await import("@/lib/auth");

    expect(resolveProjectQueueIdentity(ownAccess, undefined)).toEqual({
      ownMemberUserId: "acc1",
      queueUserId: "acc1",
      isImpersonating: false,
    });
  });

  it("não-master ignora viewAsUser global", async () => {
    const { resolveProjectQueueIdentity } = await import("@/lib/auth");

    expect(resolveProjectQueueIdentity(ownAccess, "member-9")).toEqual({
      ownMemberUserId: "acc1",
      queueUserId: "acc1",
      isImpersonating: false,
    });
  });

  it("master com viewAsUser preserva o dono e troca apenas a fila", async () => {
    const { resolveProjectQueueIdentity } = await import("@/lib/auth");

    expect(
      resolveProjectQueueIdentity(
        { ...ownAccess, isMaster: true, isCoordinator: true },
        "member-9",
      ),
    ).toEqual({
      ownMemberUserId: "acc1",
      queueUserId: "member-9",
      isImpersonating: true,
    });
  });
});

describe("requireCoordinator", () => {
  it("classifica ausência de sessão", async () => {
    authenticated = false;
    const { requireCoordinator } = await import("@/lib/auth");

    await expect(requireCoordinator("p1", "Acesso negado")).resolves.toEqual({
      ok: false,
      code: "unauthenticated",
      error: "Não autenticado",
    });
  });

  it("classifica falta de papel", async () => {
    accessByProject.p1 = {
      project: { id: "p1", name: "Projeto", created_by: "owner" },
      membershipRole: "pesquisador",
    };
    const { requireCoordinator } = await import("@/lib/auth");

    await expect(requireCoordinator("p1", "Acesso negado")).resolves.toEqual({
      ok: false,
      code: "forbidden",
      error: "Acesso negado",
    });
  });

  it("classifica indisponibilidade sem rejeitar", async () => {
    accessByProject.p1 = {
      project: null,
      membershipRole: null,
      projectError: "timeout",
    };
    const { requireCoordinator } = await import("@/lib/auth");

    await expect(requireCoordinator("p1", "Acesso negado")).resolves.toEqual({
      ok: false,
      code: "authorization_unavailable",
      error: "Não foi possível verificar sua permissão. Tente novamente.",
    });
  });

  it("classifica falha da resolução autenticada sem rejeitar", async () => {
    authThrows = true;
    const { requireCoordinator } = await import("@/lib/auth");

    await expect(requireCoordinator("p1", "Acesso negado")).resolves.toEqual({
      ok: false,
      code: "authorization_unavailable",
      error: "Não foi possível verificar sua permissão. Tente novamente.",
    });
  });

  it("autoriza pelo papel de coordenador", async () => {
    accessByProject.p1 = {
      project: { id: "p1", name: "Projeto", created_by: "owner" },
      membershipRole: "coordenador",
    };
    const { requireCoordinator } = await import("@/lib/auth");

    const result = await requireCoordinator("p1", "Acesso negado");
    expect(result.ok).toBe(true);
    expect(membershipUserIds).toEqual(["acc1"]);
  });

  it("master retorna antes da leitura do projeto", async () => {
    isMaster = true;
    const { requireCoordinator } = await import("@/lib/auth");

    const result = await requireCoordinator("p1", "Acesso negado");
    expect(result.ok).toBe(true);
    expect(serverQueries).toBe(0);
  });
});
