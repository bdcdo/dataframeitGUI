import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyWithRef, loggedLine } from "@/test-utils/error-ref";
import { AUTOMATION_MODES } from "@/lib/types";
import {
  makeFilterAwareSupabaseMock,
  type RpcCall,
  type WriteCall,
} from "@/test-utils/supabase-mock";

// O modo de automação nas actions de projeto. Os modos aceitos por
// createProject e updateProject saem de AUTOMATION_MODES (lib/types.ts); a
// lista derivada não é exportada (arquivo "use server"), então os testes a
// observam pelo que as actions aceitam e recusam. Projeto sem escolha
// explícita (campo ausente ou valor desconhecido no FormData) nasce sem
// automação; o coordenador liga a automação de propósito.

const hoisted = vi.hoisted(() => ({
  redirect: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: hoisted.revalidatePath }));
// redirect real lança NEXT_REDIRECT; o dublê só registra o destino.
vi.mock("next/navigation", () => ({ redirect: hoisted.redirect }));
vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(async () => ({ id: "user-1" })),
}));

let rpcCalls: RpcCall[];
let writeCalls: WriteCall[];
let dbError: { code?: string; message: string } | null;
let membersError: { message: string } | null;

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () =>
    makeFilterAwareSupabaseMock({
      rpcCalls,
      writeCalls,
      rpcResults: {
        create_project_with_initial_round: dbError
          ? { error: dbError }
          : { data: "project-1" },
      },
      // updateOrThrow exige ao menos uma linha alcançada pelo UPDATE, que só
      // alcança o projeto pedido.
      tableData: {
        projects: [{ id: "project-1" }, { id: "project-2" }],
        project_members: [
          ...["a", "b", "c"].map((id) => ({ id, project_id: "project-1" })),
          { id: "d", project_id: "project-2" },
        ],
      },
      queryErrors: { "projects:update": dbError, "project_members:select": membersError },
    }),
}));

beforeEach(() => {
  rpcCalls = [];
  writeCalls = [];
  dbError = null;
  membersError = null;
  hoisted.redirect.mockClear();
  hoisted.revalidatePath.mockClear();
});

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

async function automationModeSent(fields: Record<string, string>) {
  const { createProject } = await import("@/actions/projects");
  await createProject(null, form({ name: "Projeto", ...fields }));
  expect(rpcCalls).toHaveLength(1);
  expect(rpcCalls[0].fn).toBe("create_project_with_initial_round");
  return (rpcCalls[0].args as { p_automation_mode: unknown }).p_automation_mode;
}

async function updateMode(mode: string) {
  const { updateProject } = await import("@/actions/projects");
  // O cast imita o cliente que envia um valor fora do tipo AutomationMode.
  return updateProject("project-1", {
    automation_mode: mode as (typeof AUTOMATION_MODES)[number]["value"],
  });
}

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/actions/projects");
}, 30_000);

describe("createProject — modo de automação", () => {
  it("sem automation_mode no form → none", async () => {
    expect(await automationModeSent({})).toBe("none");
    expect(hoisted.redirect).toHaveBeenCalledWith("/projects/project-1/documents");
  });

  it("automation_mode desconhecido → none", async () => {
    expect(await automationModeSent({ automation_mode: "xyz" })).toBe("none");
  });

  it.each(AUTOMATION_MODES.map((m) => m.value))(
    "'%s' passa intacto à RPC",
    async (mode) => {
      expect(await automationModeSent({ automation_mode: mode })).toBe(mode);
    },
  );
});

describe("updateProject — modo de automação", () => {
  it.each(AUTOMATION_MODES.map((m) => m.value))("grava '%s'", async (mode) => {
    expect(await updateMode(mode)).toEqual({});
    expect(writeCalls).toEqual([
      {
        table: "projects",
        op: "update",
        payload: { automation_mode: mode },
        filters: [["eq", "id", "project-1"]],
      },
    ]);
  });

  it("recusa modo desconhecido sem tocar no banco", async () => {
    expect(await updateMode("xyz")).toEqual({
      error: "Modo de automação inválido.",
    });
    expect(writeCalls).toEqual([]);
  });

  // O UPDATE que não alcança linha (projeto inexistente, ou a RLS escondendo
  // o projeto) não é sucesso.
  it("projeto que o UPDATE não alcança vira erro de permissão", async () => {
    const { updateProject } = await import("@/actions/projects");
    expect(await updateProject("project-x", { name: "Novo" })).toEqual({
      error: "Sem permissão para alterar as configurações deste projeto.",
    });
    expect(writeCalls.map((w) => w.filters)).toEqual([[["eq", "id", "project-x"]]]);
    expect(hoisted.revalidatePath).not.toHaveBeenCalled();
  });

  it("sem automation_mode não é barrado pela validação", async () => {
    const { updateProject } = await import("@/actions/projects");
    expect(await updateProject("project-1", { name: "Novo nome" })).toEqual({});
    expect(writeCalls).toHaveLength(1);
  });
});

// O formulário mandava 0 com o campo vazio, e 1 ou 50 passavam sem aviso.
describe("updateProject: mínimo de codificações", () => {
  const updateMin = async (min: number) => {
    const { updateProject } = await import("@/actions/projects");
    return updateProject("project-1", { min_responses_for_comparison: min });
  };

  it.each([2, 3])("grava %d num projeto de 3 membros", async (min) => {
    expect(await updateMin(min)).toEqual({});
    expect(writeCalls.map((w) => w.payload)).toEqual([{ min_responses_for_comparison: min }]);
  });

  it.each([0, 1, 4, 50, 2.5, NaN])("recusa %d sem tocar no banco", async (min) => {
    expect((await updateMin(min)).error).toMatch(/de 2 a 3/);
    expect(writeCalls).toEqual([]);
  });

  it("sem saber quantos membros há, não grava", async () => {
    membersError = { message: "timeout" };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await updateMin(2)).error).toMatch(/Não foi possível salvar/);
    expect(writeCalls).toEqual([]);
    consoleError.mockRestore();
  });
});

// Uma lista copiada à mão passaria nos testes acima enquanto coincidisse com
// a fonte. Trocar a fonte por uma lista fictícia reprova a cópia já agora:
// o modo acrescentado precisa valer e o retirado precisa deixar de valer.
describe("a lista de modos acompanha AUTOMATION_MODES", () => {
  const FICTICIOS = ["none", "modo_novo"];

  beforeEach(() => {
    vi.resetModules();
    vi.doMock("@/lib/types", () => ({
      AUTOMATION_MODES: FICTICIOS.map((value) => ({
        value,
        label: value,
        description: "",
      })),
    }));
  });

  afterEach(() => {
    vi.doUnmock("@/lib/types");
    vi.resetModules();
  });

  it("modo acrescentado à fonte vale em createProject e updateProject", async () => {
    expect(await automationModeSent({ automation_mode: "modo_novo" })).toBe(
      "modo_novo",
    );
    expect(await updateMode("modo_novo")).toEqual({});
  });

  it("modo retirado da fonte deixa de valer em createProject e updateProject", async () => {
    // O fallback de createProject também tem de ser um modo da fonte.
    expect(FICTICIOS).toContain(
      await automationModeSent({ automation_mode: "compare_llm" }),
    );
    expect(await updateMode("compare_llm")).toEqual({
      error: "Modo de automação inválido.",
    });
  });
});

// O texto do Postgres ia cru, em inglês, ao toast pt-BR: vai ao log do
// servidor, com o `code`, e a action devolve a copy do fluxo (#502).
describe("erro do banco não chega cru ao toast", () => {
  it.each([
    ["createProject", async () => (await import("@/actions/projects")).createProject(null, form({ name: "Projeto" })),
      "Não foi possível criar o projeto. Tente novamente.", []],
    ["updateProject", async () => (await import("@/actions/projects")).updateProject("project-1", { name: "Novo" }),
      "Não foi possível salvar o projeto. Tente novamente.", [[["eq", "id", "project-1"]]]],
  ])("%s", async (_, run, copy, writeFilters) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    dbError = { code: "57014", message: "canceling statement due to statement timeout" };

    expect(await run()).toEqual({ error: copyWithRef(copy) });
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine(/\[projects\] .* falhou/, dbError),
    );
    // O erro veio do banco: a escrita chegou a ele, e no projeto pedido.
    expect(writeCalls.map((w) => w.filters)).toEqual(writeFilters);
    consoleError.mockRestore();
  });
});
