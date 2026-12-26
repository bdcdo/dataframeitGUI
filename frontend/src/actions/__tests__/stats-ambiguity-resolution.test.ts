import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  makeFilterAwareSupabaseMock,
  makeSupabaseServerModuleMock,
  type QueryError,
  type RpcCall,
  type RpcResult,
  type WriteCall,
} from "@/test-utils/supabase-mock";
import { copyWithRef, loggedLine } from "@/test-utils/error-ref";
import { reopenReviewComment, resolveReviewComment } from "@/actions/stats";

// O card da revisão com veredito "Ambíguo" esconde, na aba Comentários, o
// comentário kind='ambiguity' da célula que repete a nota dele
// (`buildOrderedComments`). Resolver ou reabrir o card leva o comentário junto,
// na mesma transação; o efeito no banco está em
// integration/atomic-writes.test.ts.

let tableData: Record<string, unknown[]>;
let writeCalls: WriteCall[];
let rpcCalls: RpcCall[];
let rpcResults: Record<string, RpcResult>;
let queryErrors: Record<string, QueryError | null>;

function makeClient() {
  return makeFilterAwareSupabaseMock({ tableData, writeCalls, rpcCalls, rpcResults, queryErrors });
}

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/auth", () => ({ getAuthUser: async () => ({ id: "coord-1" }) }));
vi.mock("@/lib/supabase/server", () => makeSupabaseServerModuleMock(makeClient));

const FORBIDDEN = { success: false, error: "Sem permissão para resolver este comentário" };

beforeEach(() => {
  tableData = { reviews: [{ id: "r1", comment: "a pergunta admite duas leituras" }] };
  writeCalls = [];
  rpcCalls = [];
  rpcResults = { set_review_comment_resolution: { data: true } };
  queryErrors = {};
});

describe("resolver e reabrir o card da revisão", () => {
  it.each([
    ["resolver", resolveReviewComment, true],
    ["reabrir", reopenReviewComment, false],
  ])("%s manda uma RPC, com o texto do comentário que o card cobre", async (_label, action, resolved) => {
    expect(await action("r1", "p1")).toEqual({ success: true });
    expect(rpcCalls).toEqual([{
      fn: "set_review_comment_resolution",
      args: {
        p_review_id: "r1",
        p_resolved: resolved,
        p_ambiguity_body: "Campo marcado como ambíguo na revisão (aba Comparar): a pergunta admite duas leituras",
      },
    }]);
    expect(writeCalls).toEqual([]);
  });

  it("revisão que o usuário não enxerga: sem permissão, sem gravar", async () => {
    tableData.reviews = [];
    expect(await resolveReviewComment("r1", "p1")).toEqual(FORBIDDEN);
    expect(rpcCalls).toEqual([]);
  });

  it("revisão que o usuário vê e não pode alterar: sem permissão", async () => {
    rpcResults.set_review_comment_resolution = { data: false };
    expect(await resolveReviewComment("r1", "p1")).toEqual(FORBIDDEN);
  });

  it.each([
    ["leitura", () => { queryErrors["reviews:select"] = { message: "statement timeout", code: "57014" }; }],
    ["gravação", () => { rpcResults.set_review_comment_resolution = { error: { message: "statement timeout", code: "57014" } }; }],
  ])("falha na %s avisa, com o texto do banco só no log", async (_label, fail) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    fail();
    expect(await resolveReviewComment("r1", "p1")).toEqual({
      success: false,
      error: copyWithRef("Não foi possível resolver o comentário. Tente novamente."),
    });
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine("[stats] resolver comentário falhou", { code: "57014" }),
    );
    consoleError.mockRestore();
  });
});
