// Invariante "viewAs é somente leitura": o ?viewAsUser= da URL só troca a
// identidade EXIBIDA pela fila (resolveProjectQueueIdentity, testada em
// auth-project-access.test.ts) e nunca chega às Server Actions de escrita — elas nem aceitam um
// parâmetro de identidade: resolvem o ator via
// resolveActor a partir da sessão autenticada. Este arquivo
// exercita uma action de escrita real (saveResponse) e prova que o valor
// persistido é a própria conta mesmo quando o chamador tenta injetar um
// viewAsUser como argumento extra.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFilterAwareProjectIdentityActionHarness } from "@/actions/__tests__/project-identity-harness";

const resolveUserId = vi.hoisted(() =>
  vi.fn(async () => "member-1"),
);
const harness = createFilterAwareProjectIdentityActionHarness(resolveUserId);

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => harness.supabaseServerModule);
vi.mock("@/lib/auth", () => harness.authModule);

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/actions/responses");
}, 30_000);

describe("saveResponse — escrita persiste o ator real, nunca o viewAs", () => {
  beforeEach(() => {
    harness.reset({
      profiles: [
        { id: "member-1", first_name: "Ana", last_name: "Souza" },
        { id: "member-viewed", first_name: "Outra", last_name: "Pessoa" },
      ],
      responses: [
        {
          id: "other-project", project_id: "project-2", document_id: "doc-1",
          respondent_id: "member-1", respondent_type: "humano",
          round_id: "round-1", is_latest: true,
        },
        {
          id: "other-user", project_id: "project-1", document_id: "doc-1",
          respondent_id: "member-viewed", respondent_type: "humano",
          round_id: "round-1", is_latest: true,
        },
      ],
      projects: [
        {
          id: "project-1",
          pydantic_hash: null,
          pydantic_fields: [],
          schema_version_major: 1,
          schema_version_minor: 0,
          schema_version_patch: 0,
          round_strategy: null,
          current_round_id: "round-1",
          automation_mode: null,
        },
      ],
      documents: [],
    });
    resolveUserId.mockReset();
    resolveUserId.mockResolvedValue("member-1");
  });

  it("persiste o respondent_id da própria conta mesmo com viewAsUser injetado como argumento extra", async () => {
    const { saveResponse } = await import("@/actions/responses");

    // A assinatura não tem parâmetro de identidade — o cast simula um caller
    // malicioso empurrando um viewAsUser além dos parâmetros declarados.
    const saveWithInjectedViewAs = saveResponse as unknown as (
      ...args: unknown[]
    ) => ReturnType<typeof saveResponse>;

    const result = await saveWithInjectedViewAs(
      "project-1",
      "doc-1",
      {},
      { expectedRoundId: "round-1" },
      "member-viewed",
    );

    // `missingRequiredFields` acompanha todo save bem-sucedido: são os nomes das
    // obrigatórias em aberto no conjunto GRAVADO (vazio = codificação completa).
    expect(result).toEqual({ success: true, missingRequiredFields: [] });
    // A identidade veio do ator autenticado, não de input do caller.
    expect(resolveUserId).toHaveBeenCalledOnce();

    const insert = harness.supabase.writeCalls.find(
      (w) => w.table === "responses" && w.op === "insert",
    );
    expect(insert).toBeDefined();
    const payload = insert!.payload as { respondent_id: string; project_id: string };
    expect(payload.respondent_id).toBe("member-1");
    expect(payload.respondent_id).not.toBe("member-viewed");
    expect(payload.project_id).toBe("project-1");
    expect(harness.supabase.writeCalls.filter((w) => w.table === "responses" && w.op === "update")).toEqual([
      expect.objectContaining({
        filters: expect.arrayContaining([
          ["eq", "project_id", "project-1"],
          ["eq", "document_id", "doc-1"],
          ["eq", "respondent_id", "member-1"],
        ]),
      }),
    ]);
    expect(harness.supabase.readCalls).toContainEqual(expect.objectContaining({
      table: "responses",
      filters: expect.arrayContaining([
        ["eq", "project_id", "project-1"],
        ["eq", "respondent_id", "member-1"],
      ]),
    }));
  });

  it("não grava quando a identidade está indisponível", async () => {
    resolveUserId.mockRejectedValueOnce(
      new Error("identity unavailable"),
    );
    const { saveResponse } = await import("@/actions/responses");

    const result = await saveResponse("project-1", "doc-1", {}, {
      expectedRoundId: "round-1",
    });

    expect(result).toEqual({
      success: false,
      error: "Não foi possível verificar sua identidade no projeto.",
    });
    expect(harness.supabase.writeCalls).toEqual([]);
  });
});
