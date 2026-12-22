import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { copyWithRef, loggedLine } from "@/test-utils/error-ref";

import {
  makeFilterAwareSupabaseMock,
  type QueryError,
  type ReadCall,
  type RpcCall,
  type RpcResult,
  type WriteCall,
} from "@/test-utils/supabase-mock";

let writeCalls: WriteCall[];
let rpcCalls: RpcCall[];
let serverRows: Record<string, unknown[]>;
let adminRows: Record<string, unknown[]>;
let serverQueryErrors: Record<string, QueryError>;
let adminQueryErrors: Record<string, QueryError>;
let adminQueryErrorForCall: Parameters<typeof makeFilterAwareSupabaseMock>[0]["queryErrorForCall"];
let readCalls: ReadCall[];
const updateAuthUserById = vi.fn<
  (
    userId: string,
    attributes: { email: string; email_confirm: true },
  ) => Promise<{
    data: { user: { id: string } | null };
    error: { message: string } | null;
  }>
>(async (userId) => ({ data: { user: { id: userId } }, error: null }));

function makeClient(kind: "server" | "admin") {
  const client = makeFilterAwareSupabaseMock({
    tableData: kind === "server" ? serverRows : adminRows,
    queryErrors: kind === "server" ? serverQueryErrors : adminQueryErrors,
    queryErrorForCall: kind === "admin" ? adminQueryErrorForCall : undefined,
    writeCalls,
    readCalls,
    rpcCalls,
    rpcResults: kind === "server" ? serverRpcResults : adminRpcResults,
    projectColumns: true,
  });
  return { ...client, auth: { admin: { updateUserById: updateAuthUserById } } };
}

let serverRpcResults: Record<string, RpcResult | RpcResult[]>;
let adminRpcResults: Record<string, RpcResult | RpcResult[]>;
let adminCreateCalls: number;

const hoisted = vi.hoisted(() => ({
  revalidatePath: vi.fn<(path: string) => void>(),
  retry: vi.fn<
    (projectId: string) => Promise<{
      success: boolean;
      assigned: number;
      stillNoPool: number;
      error?: string;
    }>
  >(async () => ({
    success: true,
    assigned: 0,
    stillNoPool: 0,
  })),
  preregister: vi.fn<(email: string) => Promise<string>>(
    async () => "placeholderUid",
  ),
  reconcileClerkEmailOwner: vi.fn<
    (
      email: string,
    ) => Promise<
      | { status: "resolved"; userId: string; snapshotVersion: number }
      | { status: "unowned" }
      | { status: "changed" }
    >
  >(async () => ({ status: "unowned" })),
  retryComparisons: vi.fn<
    (projectId: string) => Promise<{
      success: boolean;
      assigned: number;
      stillNoPool: number;
      error?: string;
    }>
  >(async () => ({
    success: true,
    assigned: 0,
    stillNoPool: 0,
  })),
  requireCoordinator: vi.fn<
    (
      projectId: string,
      deniedMessage: string,
    ) => Promise<
      | { ok: true; user: { id: string } }
      | {
          ok: false;
          code: "authorization_unavailable";
          error: string;
        }
    >
  >(async () => ({ ok: true, user: { id: "userCoord" } })),
}));

vi.mock("next/cache", () => ({
  revalidatePath: hoisted.revalidatePath,
}));
vi.mock("@/lib/auth", () => ({
  requireCoordinator: hoisted.requireCoordinator,
}));
// ClerkIdentityConflictError vem do módulo real: o instanceof que separa
// conflito estrutural de falha transitória exige a mesma classe dos dois lados.
vi.mock("@/lib/clerk-sync", async (importOriginal) => ({
  ClerkIdentityConflictError: (
    await importOriginal<typeof import("@/lib/clerk-sync")>()
  ).ClerkIdentityConflictError,
  preregisterSupabaseUser: hoisted.preregister,
  reconcileVerifiedClerkEmailOwner: hoisted.reconcileClerkEmailOwner,
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () => makeClient("server"),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdmin: () => {
    adminCreateCalls++;
    return makeClient("admin");
  },
}));
vi.mock("@/actions/field-reviews", () => ({
  retryPendingArbitrations: hoisted.retry,
}));
vi.mock("@/actions/comparisons", () => ({
  retryPendingComparisons: hoisted.retryComparisons,
}));
// Erro do Postgres, PostgREST ou Auth não vai cru ao toast: o texto vai ao log
// do servidor, e a action devolve a copy pt-BR do fluxo (#502).
let consoleError: ReturnType<typeof vi.spyOn>;
function expectLogged(message: string) {
  expect(consoleError).toHaveBeenCalledWith(
    loggedLine(/\[members\] .* falhou/, { message }),
  );
}

afterEach(() => consoleError.mockRestore());

beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  writeCalls = [];
  readCalls = [];
  serverRows = { project_members: [
    { id: "member1", project_id: "p-derived" },
    { id: "other", project_id: "other-project" },
  ] };
  adminRows = {};
  serverQueryErrors = {};
  adminQueryErrors = {};
  adminQueryErrorForCall = undefined;
  rpcCalls = [];
  serverRpcResults = {
    remove_project_member: {
      data: { project_id: "p-derived" },
    },
    set_member_arbitration_permission: {
      data: { project_id: "p-derived" },
    },
    set_member_comparison_permission: {
      data: { project_id: "p-derived" },
    },
  };
  adminRpcResults = {};
  adminCreateCalls = 0;
  updateAuthUserById.mockReset();
  updateAuthUserById.mockResolvedValue({
    data: { user: { id: "member1" } },
    error: null,
  });
  hoisted.revalidatePath.mockReset();
  hoisted.retry.mockReset();
  hoisted.retry.mockResolvedValue({
    success: true,
    assigned: 0,
    stillNoPool: 0,
  });
  hoisted.preregister.mockReset();
  hoisted.preregister.mockResolvedValue("placeholderUid");
  hoisted.reconcileClerkEmailOwner.mockReset();
  hoisted.reconcileClerkEmailOwner.mockResolvedValue({ status: "unowned" });
  hoisted.retryComparisons.mockReset();
  hoisted.retryComparisons.mockResolvedValue({
    success: true,
    assigned: 0,
    stillNoPool: 0,
  });
  hoisted.requireCoordinator.mockReset();
  hoisted.requireCoordinator.mockResolvedValue({
    ok: true,
    user: { id: "userCoord" },
  });
});

// O primeiro `import("@/actions/members")` carrega o grafo inteiro da server
// action; os seguintes saem do cache de módulos. Isolada, a carga leva perto de
// 400 ms contra poucos ms de um teste quente, mas com os workers da suíte
// disputando a CPU passa de 5 s e estourava o timeout do primeiro teste. O
// estouro ainda contaminava o teste seguinte: o Vitest não cancela o corpo que
// estourou, e as actions disparadas depois do import rodavam já com os mocks
// resetados pelo beforeEach seguinte. No hook, com prazo próprio, a carga deixa
// de contar contra os testes, sem mexer no timeout global.
beforeAll(async () => {
  await import("@/actions/members");
  await import("@/lib/clerk-sync");
}, 30_000);

function rpcArgs(fn: string): Record<string, unknown> {
  const call = rpcCalls.find((entry) => entry.fn === fn);
  return (call?.args as Record<string, unknown>) ?? {};
}
function expectNoWriteRpc(fn: string) {
  expect(rpcCalls.some((call) => call.fn === fn)).toBe(false);
}

async function loadRemove() {
  return (await import("@/actions/members")).removeMember;
}

describe("mutations com projectId explícito — gate canônico", () => {
  it("interrompe antes de efeitos quando a autorização está indisponível", async () => {
    hoisted.requireCoordinator.mockResolvedValue({
      ok: false,
      code: "authorization_unavailable",
      error: "Não foi possível verificar sua permissão. Tente novamente.",
    });
    const actions = await import("@/actions/members");

    const results = await Promise.all([
      actions.addMember("p1", "membro@exemplo.com", "pesquisador"),
      actions.updatePendingMemberEmail("p1", "member1", "novo@exemplo.com"),
    ]);

    const denied = {
      error: "Não foi possível verificar sua permissão. Tente novamente.",
    };
    expect(results).toEqual([denied, denied]);
    expect(hoisted.requireCoordinator).toHaveBeenCalledTimes(2);
    expect(adminCreateCalls).toBe(0);
    expect(writeCalls).toEqual([]);
  });
});

describe("removeMember", () => {
  it("remove membership e pendências por uma RPC atômica", async () => {
    serverRpcResults.remove_project_member = {
      data: { project_id: "p-canonical" },
    };
    const remove = await loadRemove();
    const r = await remove("member-1");

    expect(r?.error).toBeUndefined();
    expect(rpcArgs("remove_project_member")).toEqual({
      p_member_id: "member-1",
    });
    expect(adminCreateCalls).toBe(0);
    expect(writeCalls).toEqual([]);
    expect(hoisted.revalidatePath).toHaveBeenCalledWith(
      "/projects/p-canonical",
    );
  });

  it("linha ausente → erro fail-closed", async () => {
    serverRpcResults.remove_project_member = { data: null };
    const remove = await loadRemove();

    expect(await remove("missing")).toEqual({
      error: "Membro não encontrado ou sem permissão.",
    });
    expect(adminCreateCalls).toBe(0);
  });

  it("falha transacional → propaga erro e não invalida cache", async () => {
    serverRpcResults.remove_project_member = {
      error: { message: "falha ao liberar pendências" },
    };
    const remove = await loadRemove();

    expect(await remove("member-1")).toEqual({
      error: "falha ao liberar pendências",
    });
    expect(hoisted.revalidatePath).not.toHaveBeenCalled();
  });
});

async function loadSet() {
  return (await import("@/actions/members")).setCanArbitrate;
}

describe("setCanArbitrate", () => {
  it("habilita via RPC e usa o projeto canônico no retry", async () => {
    hoisted.retry.mockResolvedValueOnce({
      success: true,
      assigned: 3,
      stillNoPool: 1,
    });
    const set = await loadSet();
    const r = await set("member1", true);
    expect(r.error).toBeUndefined();
    expect(r.retried).toEqual({ assigned: 3, stillNoPool: 1 });
    expect(hoisted.retry).toHaveBeenCalledWith("p-derived");
    expect(rpcArgs("set_member_arbitration_permission")).toEqual({
      p_member_id: "member1",
      p_enabled: true,
    });
    expect(adminCreateCalls).toBe(0);
    expect(writeCalls).toEqual([]);
  });

  it("desabilita atomicamente via RPC e dispara retry", async () => {
    hoisted.retry.mockResolvedValueOnce({
      success: true,
      assigned: 2,
      stillNoPool: 0,
    });
    const set = await loadSet();
    const r = await set("member1", false);
    expect(r.error).toBeUndefined();
    expect(hoisted.retry).toHaveBeenCalledWith("p-derived");
    expect(r.retried).toEqual({ assigned: 2, stillNoPool: 0 });
    expect(rpcArgs("set_member_arbitration_permission")).toEqual({
      p_member_id: "member1",
      p_enabled: false,
    });
    expect(adminCreateCalls).toBe(0);
  });

  it("habilita mas retry falha → result.retried undefined, sem propagar erro", async () => {
    hoisted.retry.mockResolvedValueOnce({
      success: false,
      error: "kaboom",
      assigned: 0,
      stillNoPool: 0,
    });
    const set = await loadSet();
    const r = await set("member1", true);
    // setCanArbitrate em si não falha — a RPC transacional deu certo.
    // O retry rodou em best-effort. Coordenador vê "habilitado" mas o banner
    // continua mostrando pendências se houver.
    expect(r.error).toBeUndefined();
    expect(r.retried).toBeUndefined();
  });

  it("RPC falha → retorna error e não dispara retry", async () => {
    serverRpcResults.set_member_arbitration_permission = {
      error: { message: "RLS bloqueou" },
    };
    const set = await loadSet();
    const r = await set("member1", true);
    expect(r.error).toEqual(copyWithRef("Não foi possível alterar a permissão do membro. Tente novamente."));
    expectLogged("RLS bloqueou");
    expect(hoisted.retry).not.toHaveBeenCalled();
  });

  it("RPC sem linha → erro fail-closed e não dispara retry", async () => {
    serverRpcResults.set_member_arbitration_permission = { data: null };
    const set = await loadSet();

    expect(await set("missing", false)).toEqual({
      error: "Membro não encontrado ou sem permissão.",
    });
    expect(hoisted.retry).not.toHaveBeenCalled();
  });
});

async function loadSetCompare() {
  return (await import("@/actions/members")).setCanCompare;
}

describe("setCanCompare", () => {
  it("desabilita atomicamente e usa o projeto canônico no retry", async () => {
    const set = await loadSetCompare();
    const r = await set("member-1", false);

    expect(r.error).toBeUndefined();
    expect(rpcArgs("set_member_comparison_permission")).toEqual({
      p_member_id: "member-1",
      p_enabled: false,
    });
    expect(hoisted.retryComparisons).toHaveBeenCalledWith("p-derived");
    expect(adminCreateCalls).toBe(0);
    expect(writeCalls).toEqual([]);
  });

  it("habilita via RPC e devolve a contagem do retry", async () => {
    hoisted.retryComparisons.mockResolvedValueOnce({
      success: true,
      assigned: 4,
      stillNoPool: 2,
    });
    const set = await loadSetCompare();

    expect(await set("member-1", true)).toEqual({
      retried: { assigned: 4, stillNoPool: 2 },
    });
    expect(rpcArgs("set_member_comparison_permission")).toEqual({
      p_member_id: "member-1",
      p_enabled: true,
    });
  });

  it("RPC falha → retorna error e não dispara retry", async () => {
    serverRpcResults.set_member_comparison_permission = {
      error: { message: "falha atômica" },
    };
    const set = await loadSetCompare();

    expect(await set("member-1", false)).toEqual({ error: copyWithRef("Não foi possível alterar a permissão do membro. Tente novamente.") });
    expectLogged("falha atômica");
    expect(hoisted.retryComparisons).not.toHaveBeenCalled();
  });

  it("retry falha após commit → mantém sucesso sem contagem", async () => {
    hoisted.retryComparisons.mockResolvedValueOnce({
      success: false,
      error: "retry indisponível",
      assigned: 0,
      stillNoPool: 0,
    });
    const set = await loadSetCompare();

    expect(await set("member-1", true)).toEqual({ retried: undefined });
    expect(hoisted.retryComparisons).toHaveBeenCalledWith("p-derived");
  });

  it("RPC sem linha → erro fail-closed e não dispara retry", async () => {
    serverRpcResults.set_member_comparison_permission = { data: null };
    const set = await loadSetCompare();

    expect(await set("missing", true)).toEqual({
      error: "Membro não encontrado ou sem permissão.",
    });
    expect(hoisted.retryComparisons).not.toHaveBeenCalled();
  });
});

async function loadChangeRole() {
  return (await import("@/actions/members")).changeRole;
}

describe("changeRole", () => {
  it("deriva o projeto da linha alterada", async () => {
    serverRows = { project_members: [
      { id: "member-1", project_id: "p-canonical" },
      { id: "other", project_id: "other-project" },
    ] };
    const change = await loadChangeRole();
    const r = await change("member-1", "coordenador");

    expect(r?.error).toBeUndefined();
    expect(hoisted.revalidatePath).toHaveBeenCalledWith(
      "/projects/p-canonical",
    );
  });

  it("linha ausente → erro fail-closed", async () => {
    serverRows = { project_members: [] };
    const change = await loadChangeRole();

    expect(await change("missing", "pesquisador")).toEqual({
      error: "Membro não encontrado ou sem permissão.",
    });
  });
});

async function loadSetResolve() {
  return (await import("@/actions/members")).setCanResolve;
}

describe("setCanResolve", () => {
  it("habilita e deriva o projeto sem disparar retry de arbitragem", async () => {
    const set = await loadSetResolve();
    const r = await set("member1", true);
    expect(r.error).toBeUndefined();
    expect(hoisted.retry).not.toHaveBeenCalled();
    expect(writeCalls).toContainEqual({
      table: "project_members",
      op: "update",
      payload: { can_resolve: true },
      filters: [["eq", "id", "member1"]],
    });
    expect(hoisted.revalidatePath).toHaveBeenCalledWith("/projects/p-derived");
  });

  it("desabilita → UPDATE com can_resolve=false", async () => {
    const set = await loadSetResolve();
    const r = await set("member1", false);
    expect(r.error).toBeUndefined();
    expect(writeCalls).toContainEqual({
      table: "project_members",
      op: "update",
      payload: { can_resolve: false },
      filters: [["eq", "id", "member1"]],
    });
  });

  it("UPDATE falha → retorna error", async () => {
    serverQueryErrors["project_members:update"] = { message: "RLS bloqueou" };
    const set = await loadSetResolve();
    const r = await set("member1", true);
    expect(r.error).toEqual(copyWithRef("Não foi possível alterar a permissão do membro. Tente novamente."));
    expectLogged("RLS bloqueou");
  });

  it("linha ausente → erro fail-closed", async () => {
    serverRows = { project_members: [] };
    const set = await loadSetResolve();

    expect(await set("missing", true)).toEqual({
      error: "Membro não encontrado ou sem permissão.",
    });
  });
});

async function loadAdd() {
  return (await import("@/actions/members")).addMember;
}

describe("addMember (pré-registro de membro sem conta)", () => {
  beforeEach(() => {
    adminRows = {
      profiles: [], clerk_user_mapping: [],
      project_members: [
        { id: "outside-project", project_id: "p2", user_id: "ownerUid" },
        { id: "other-member", project_id: "p1", user_id: "otherUid" },
      ],
    };
    adminRpcResults.add_project_member_with_identity_proof = { data: null };
  });
  it("e-mail inválido → erro sem tocar no banco nem pré-registrar", async () => {
    const add = await loadAdd();
    const r = await add("p1", "sem-arroba", "pesquisador");
    expect(r.error).toBe("E-mail inválido.");
    expect(hoisted.preregister).not.toHaveBeenCalled();
    expect(writeCalls).toEqual([]);
    expectNoWriteRpc("add_project_member_with_identity_proof");
  });

  it("normaliza e-mail (trim + lowercase) antes de pré-registrar", async () => {
    const add = await loadAdd();
    const r = await add("p1", "  Pessoa@Exemplo.COM ", "pesquisador");
    expect(r.error).toBeUndefined();
    expect(r.pending).toBe(true);
    expect(hoisted.requireCoordinator).toHaveBeenCalledWith(
      "p1",
      "Apenas coordenadores podem adicionar membros.",
    );
    expect(hoisted.preregister).toHaveBeenCalledWith("pessoa@exemplo.com");
    expect(rpcArgs("add_project_member_with_identity_proof")).toEqual({
      p_project_id: "p1",
      p_user_id: "placeholderUid",
      p_role: "pesquisador",
      p_email: "pessoa@exemplo.com",
      p_expected_snapshot_version: null,
    });
  });

  it("profile ativo histórico não bloqueia o dono Clerk atual distinto", async () => {
    hoisted.reconcileClerkEmailOwner.mockResolvedValue({
      status: "resolved",
      userId: "ownerUid",
      snapshotVersion: 102,
    });
    adminRows.profiles = [
      { id: "legacyUid", email: "ja-tem@conta.com", activated_at: "2026-01-01" },
      { id: "ownerUid" },
    ];
    const add = await loadAdd();
    const r = await add("p1", "ja-tem@conta.com", "pesquisador");
    expect(r.error).toBeUndefined();
    expect(r.pending).toBe(false);
    expect(hoisted.preregister).not.toHaveBeenCalled();
    expect(hoisted.reconcileClerkEmailOwner).toHaveBeenCalledWith(
      "ja-tem@conta.com",
    );
    expect(readCalls.some((call) =>
      call.table === "project_members" &&
      call.filters.some((filter) => filter[0] === "eq" && filter[1] === "user_id" && filter[2] === "legacyUid"),
    )).toBe(false);
    expect(rpcArgs("add_project_member_with_identity_proof")).toMatchObject({
      p_project_id: "p1",
      p_user_id: "ownerUid",
      p_role: "pesquisador",
      p_expected_snapshot_version: 102,
    });
  });

  it("profile ativo que ainda é o dono Clerk mantém o bloqueio de duplicação", async () => {
    hoisted.reconcileClerkEmailOwner.mockResolvedValue({
      status: "resolved",
      userId: "legacyUid",
      snapshotVersion: 103,
    });
    adminRows.profiles = [{ id: "legacyUid", email: "still-owned@conta.com", activated_at: "2026-01-01" }];
    adminRows.project_members = [{ id: "membership1", project_id: "p1", user_id: "legacyUid" }];
    const add = await loadAdd();

    expect(await add("p1", "still-owned@conta.com", "pesquisador")).toEqual({
      error: "Usuário já é membro deste projeto.",
    });
    expect(writeCalls.filter((call) => call.op === "insert")).toEqual([]);
    expectNoWriteRpc("add_project_member_with_identity_proof");
  });

  it("profile existente mas ainda pendente (pré-registrado em outro projeto) → pending true", async () => {
    adminRows.profiles = [{ id: "placeholderUid2", email: "pendente@conta.com", activated_at: null }];
    const add = await loadAdd();
    const r = await add("p1", "pendente@conta.com", "pesquisador");
    expect(r.error).toBeUndefined();
    expect(r.pending).toBe(true);
    expect(hoisted.preregister).not.toHaveBeenCalled();
  });

  it("profile pendente já mapeado e sem dono exato não vira membership", async () => {
    adminRows.profiles = [{ id: "claimedUid", email: "antigo@exemplo.com", activated_at: null }];
    adminRows.clerk_user_mapping = [{ supabase_user_id: "claimedUid" }];
    const add = await loadAdd();

    expect(await add("p1", "antigo@exemplo.com", "pesquisador")).toEqual({
      error:
        "Este pré-registro já pertence a outra conta Clerk e não pode ser reutilizado.",
    });
    expect(hoisted.preregister).not.toHaveBeenCalled();
    expectNoWriteRpc("add_project_member_with_identity_proof");
  });

  it("profile pendente mapeado só segue quando o dono exato resolve para o mesmo UID", async () => {
    hoisted.reconcileClerkEmailOwner.mockResolvedValue({
      status: "resolved",
      userId: "claimedUid",
      snapshotVersion: 104,
    });
    adminRows.profiles = [{ id: "claimedUid", email: "atual@exemplo.com", activated_at: null }];
    adminRows.clerk_user_mapping = [{ supabase_user_id: "claimedUid" }];
    const add = await loadAdd();

    expect(await add("p1", "atual@exemplo.com", "pesquisador")).toEqual({
      pending: false,
    });
    expect(rpcArgs("add_project_member_with_identity_proof")).toMatchObject({
      p_project_id: "p1",
      p_user_id: "claimedUid",
      p_role: "pesquisador",
      p_expected_snapshot_version: 104,
    });
  });

  it("profile ativo sem dono Clerk confirmado → falha fechada", async () => {
    adminRows.profiles = [{ id: "existingUid", email: "ja-tem@conta.com", activated_at: "2026-01-01" }];
    const add = await loadAdd();

    expect(await add("p1", "ja-tem@conta.com", "pesquisador")).toEqual({
      error:
        "Não foi possível confirmar que a conta ativa ainda possui este e-mail.",
    });
    expect(writeCalls.filter((call) => call.op === "insert")).toEqual([]);
    expectNoWriteRpc("add_project_member_with_identity_proof");
  });

  it("falha no lookup de posse Clerk → fail-closed após validações locais", async () => {
    hoisted.reconcileClerkEmailOwner.mockRejectedValue(
      new Error("Clerk indisponível"),
    );
    const add = await loadAdd();

    expect(await add("p1", "novo@exemplo.com", "pesquisador")).toEqual({
      error:
        "Não foi possível verificar a posse atual do e-mail. Tente novamente.",
    });
    expect(adminCreateCalls).toBe(1);
    expect(writeCalls).toEqual([]);
    expectNoWriteRpc("add_project_member_with_identity_proof");
  });

  it("conflito estrutural de identidade não é oferecido como retry", async () => {
    // "Tente novamente" num conflito que nunca resolve deixa o coordenador em
    // loop; a mensagem precisa dizer o que está no caminho.
    const { ClerkIdentityConflictError } = await import("@/lib/clerk-sync");
    hoisted.reconcileClerkEmailOwner.mockRejectedValue(
      new ClerkIdentityConflictError(
        "Mais de uma conta Clerk possui o e-mail verificado",
      ),
    );
    const add = await loadAdd();

    expect(await add("p1", "novo@exemplo.com", "pesquisador")).toEqual({
      error: "Mais de uma conta Clerk possui o e-mail verificado",
    });
    expect(writeCalls).toEqual([]);
    expectNoWriteRpc("add_project_member_with_identity_proof");
  });

  it("falha na validação local → não consulta o Clerk", async () => {
    adminQueryErrors["profiles:select:id, activated_at"] = { message: "profiles indisponível" };
    const add = await loadAdd();

    expect(await add("p1", "novo@exemplo.com", "pesquisador")).toEqual({
      error: copyWithRef("Não foi possível adicionar o membro. Tente novamente."),
    });
    expectLogged("profiles indisponível");
    expect(hoisted.reconcileClerkEmailOwner).not.toHaveBeenCalled();
    expect(writeCalls).toEqual([]);
    expectNoWriteRpc("add_project_member_with_identity_proof");
  });

  it("posse alterada durante a operação não cria membership pendente", async () => {
    hoisted.reconcileClerkEmailOwner.mockResolvedValue({ status: "changed" });
    const add = await loadAdd();

    expect(await add("p1", "novo@exemplo.com", "pesquisador")).toEqual({
      error: "A posse verificada do e-mail mudou. Tente novamente.",
    });
    expect(hoisted.preregister).not.toHaveBeenCalled();
    expect(writeCalls).toEqual([]);
    expectNoWriteRpc("add_project_member_with_identity_proof");
  });

  it("dono Clerk reconciliado sem profile Supabase → falha fechada", async () => {
    hoisted.reconcileClerkEmailOwner.mockResolvedValue({
      status: "resolved",
      userId: "ownerUid",
      snapshotVersion: 105,
    });
    const add = await loadAdd();

    expect(await add("p1", "novo@exemplo.com", "pesquisador")).toEqual({
      error: "A conta verificada não possui profile Supabase.",
    });
    expect(writeCalls.filter((call) => call.op === "insert")).toEqual([]);
    expectNoWriteRpc("add_project_member_with_identity_proof");
  });

  it("erro genérico no insert é propagado sem revalidar cache", async () => {
    adminRpcResults.add_project_member_with_identity_proof = { error: { message: "insert indisponível" } };
    const add = await loadAdd();

    expect(await add("p1", "novo@exemplo.com", "pesquisador")).toEqual({
      error: copyWithRef("Não foi possível adicionar o membro. Tente novamente."),
    });
    expectLogged("insert indisponível");
    expect(hoisted.revalidatePath).not.toHaveBeenCalled();
  });

  it("membership do profile administrativo bloqueia duplicação antes da reconciliação", async () => {
    adminRows.profiles = [{ id: "existingUid", email: "ja-tem@conta.com", activated_at: null }];
    adminRows.project_members = [{ id: "membership1", project_id: "p1", user_id: "existingUid" }];
    const add = await loadAdd();

    expect(await add("p1", "ja-tem@conta.com", "pesquisador")).toEqual({
      error: "Usuário já é membro deste projeto.",
    });
    expect(hoisted.reconcileClerkEmailOwner).not.toHaveBeenCalled();
  });

  it("insert concorrente duplicado (23505) → mensagem de já membro", async () => {
    hoisted.reconcileClerkEmailOwner.mockResolvedValue({
      status: "resolved",
      userId: "ownerUid",
      snapshotVersion: 101,
    });
    adminRows.profiles = [{ id: "ownerUid" }];
    adminRpcResults.add_project_member_with_identity_proof = { error: { message: "duplicate key", code: "23505" } };
    const add = await loadAdd();

    expect(await add("p1", "ja-tem@conta.com", "pesquisador")).toEqual({
      error: "Usuário já é membro deste projeto.",
    });
  });

  it("falha no pré-registro → erro amigável, sem insert em project_members", async () => {
    hoisted.preregister.mockRejectedValueOnce(new Error("kaboom"));
    const add = await loadAdd();
    const r = await add("p1", "novo@exemplo.com", "pesquisador");
    expect(r.error).toBe("Não foi possível pré-registrar o membro. Tente novamente.");
    expect(writeCalls.filter((c) => c.op === "insert")).toEqual([]);
    expectNoWriteRpc("add_project_member_with_identity_proof");
  });

  it("conflito estrutural no pré-registro mantém a mensagem própria, sem retry", async () => {
    // O e-mail foi ativado (ou reclamado por uma conta Clerk) entre a leitura
    // local e o pré-registro: "tente novamente" falharia do mesmo jeito.
    const { ClerkIdentityConflictError } = await import("@/lib/clerk-sync");
    hoisted.preregister.mockRejectedValueOnce(
      new ClerkIdentityConflictError("Este e-mail já pertence a uma conta ativa"),
    );
    const add = await loadAdd();
    const r = await add("p1", "novo@exemplo.com", "pesquisador");
    expect(r.error).toBe("Este e-mail já pertence a uma conta ativa");
    expect(writeCalls.filter((c) => c.op === "insert")).toEqual([]);
    expectNoWriteRpc("add_project_member_with_identity_proof");
  });
});

async function loadUpdatePendingEmail() {
  return (await import("@/actions/members")).updatePendingMemberEmail;
}

describe("updatePendingMemberEmail — lookups fail-closed", () => {
  beforeEach(() => {
    adminRows = {
      project_members: [
        { id: "pm1", project_id: "p1", user_id: "member1" },
        { id: "pm2", project_id: "p2", user_id: "member1" },
        { id: "pm3", project_id: "p3", user_id: "member1" },
      ],
      profiles: [{ id: "member1", activated_at: null }],
      clerk_user_mapping: [],
    };
  });
  it("delega a troca canônica ao Auth Admin sem duplicar a escrita do profile", async () => {
    const update = await loadUpdatePendingEmail();

    await expect(
      update("p1", "member1", " NOVO@EXEMPLO.COM "),
    ).resolves.toEqual({ otherProjectsCount: 2 });
    expect(updateAuthUserById).toHaveBeenCalledWith("member1", {
      email: "novo@exemplo.com",
      email_confirm: true,
    });
    expect(writeCalls).toEqual([]);
    expect(hoisted.revalidatePath).toHaveBeenCalledWith("/projects/p1");
  });

  // O e-mail já mudou: devolver erro faria repetir uma troca concluída.
  it("falha na contagem dos outros projetos fica no log, e a troca é sucesso", async () => {
    adminQueryErrorForCall = ({ filters }) =>
      filters.some(([kind]) => kind === "neq") ? { message: "timeout" } : undefined;
    const update = await loadUpdatePendingEmail();

    await expect(update("p1", "member1", "novo@exemplo.com")).resolves.toEqual({ otherProjectsCount: 0 });
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("outros projetos"), "timeout");
  });

  it("propaga a rejeição transacional do Auth Admin sem publicar sucesso", async () => {
    updateAuthUserById.mockResolvedValueOnce({
      data: { user: null },
      error: { message: "placeholder reclamado" },
    });
    const update = await loadUpdatePendingEmail();

    await expect(update("p1", "member1", "novo@exemplo.com")).resolves.toEqual({
      error: copyWithRef("Não foi possível atualizar o e-mail. Tente novamente."),
    });
    expectLogged("placeholder reclamado");
    expect(hoisted.revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "membership",
      key: "project_members:select:id",
      message: "membership indisponível",
    },
    {
      label: "perfil-alvo",
      key: "profiles:select:id, activated_at",
      message: "perfil-alvo indisponível",
    },
    {
      label: "dono do e-mail",
      key: "profiles:select:id",
      message: "dono indisponível",
    },
  ])(
    "falha em $label interrompe antes de mutações",
    async ({ key, message }) => {
      adminQueryErrors[key] = { message };
      const update = await loadUpdatePendingEmail();

      expect(await update("p1", "member1", "novo@exemplo.com")).toEqual({
        error: copyWithRef("Não foi possível atualizar o e-mail. Tente novamente."),
      });
      expectLogged(message);
      expect(writeCalls).toEqual([]);
      expect(updateAuthUserById).not.toHaveBeenCalled();
    },
  );

  it("profile pendente já mapeado não pode ter o e-mail alterado", async () => {
    adminRows.clerk_user_mapping = [{ supabase_user_id: "member1", clerk_user_id: "clerk_1" }];
    const update = await loadUpdatePendingEmail();

    expect(await update("p1", "member1", "novo@exemplo.com")).toEqual({
      error:
        "Este membro já está vinculado a uma conta Clerk e não pode ter o e-mail de pré-registro alterado.",
    });
    expect(writeCalls).toEqual([]);
    expect(updateAuthUserById).not.toHaveBeenCalled();
  });

  it("falha ao verificar mapping interrompe antes de alterar auth/profile", async () => {
    adminQueryErrors["clerk_user_mapping:select:supabase_user_id"] = { message: "mapping indisponível" };
    const update = await loadUpdatePendingEmail();

    expect(await update("p1", "member1", "novo@exemplo.com")).toEqual({
      error: copyWithRef("Não foi possível verificar a identidade do membro. Tente novamente."),
    });
    expectLogged("mapping indisponível");
    expect(writeCalls).toEqual([]);
    expect(updateAuthUserById).not.toHaveBeenCalled();
  });
});
