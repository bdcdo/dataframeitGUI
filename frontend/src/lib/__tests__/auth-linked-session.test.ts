import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  makeFakeSession,
  type FakeSession,
  type FakeSessionOptions,
} from "./auth-test-helpers";

// Conta já vinculada se resolve pelo token e pelo banco, sem a ida à API do Clerk,
// que custava ~170 ms em toda página e toda gravação. Qualquer dúvida devolve a
// decisão ao caminho completo: o atalho nunca aprova o que ele recusaria.

let session: FakeSession;
const currentUser = vi.fn(() => session.currentUser());

vi.mock("@clerk/nextjs/server", () => ({
  currentUser: () => currentUser(),
  auth: () => session.auth(),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdmin: () => session.admin(),
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () => {
    throw new Error("não usado");
  },
}));

beforeEach(() => {
  vi.resetModules();
  currentUser.mockClear();
});

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/lib/auth");
}, 30_000);

async function resolveWith(options: FakeSessionOptions) {
  session = makeFakeSession({ tokenUid: "sb_user_1", ...options });
  return (await import("@/lib/auth")).resolveAuth();
}

describe("conta vinculada, com supabase_uid no token", () => {
  it.each([false, true])("resolve sem chamar o Clerk (master: %s)", async (isMaster) => {
    await expect(resolveWith({ isMaster })).resolves.toEqual({
      status: "authenticated",
      user: { id: "sb_user_1", isMaster },
    });
    expect(currentUser).not.toHaveBeenCalled();
    // clerk_user_mapping e master_users, uma vez cada: roda em toda página e gravação.
    expect(session.lookupCount()).toBe(2);
  });

  it.each<[string, FakeSessionOptions, object]>([
    [
      // O webhook zera a versão de conta excluída ou sem e-mail primário verificado.
      "acesso revogado no banco",
      { mappingSyncVersion: 0 },
      { status: "access-completion-required", reason: "link-pending" },
    ],
    [
      "sem mapping",
      { mappingUid: null },
      { status: "access-completion-required", reason: "link-pending" },
    ],
    [
      "mapping de outra pessoa",
      { mappingUid: "sb_outro_9" },
      { status: "access-completion-required", reason: "link-divergent" },
    ],
    ["mapping ilegível", { mappingError: "timeout" }, { status: "technical-sync-failure" }],
    ["master ilegível", { masterError: "timeout" }, { status: "technical-sync-failure" }],
  ])("%s: não aprova, e o caminho completo diz o motivo", async (_, options, expected) => {
    await expect(resolveWith(options)).resolves.toMatchObject(expected);
    expect(currentUser).toHaveBeenCalledTimes(1);
  });

  it("token de outro uid que o mapping não confirma não autentica como ele", async () => {
    const resolution = await resolveWith({ tokenUid: "sb_outro_9" });
    expect(resolution).toMatchObject({ status: "authenticated", user: { id: "sb_user_1" } });
    expect(currentUser).toHaveBeenCalledTimes(1);
  });
});
