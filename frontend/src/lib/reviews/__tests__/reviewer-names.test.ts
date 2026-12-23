import { describe, expect, it, vi } from "vitest";
import { loadReviewerNames } from "@/lib/server/reviews/reviewer-names";
import {
  makeFilterAwareSupabaseMock,
  type ReadCall,
} from "@/test-utils/supabase-mock";

// Vereditos e dúvidas da tela de Comentários mostravam a parte local do
// e-mail, e as notas da mesma tela, o nome do perfil.

const profiles = [
  { id: "ana", email: "ana.lima@x.com", first_name: "Ana", last_name: "Lima" },
  { id: "bia", email: "bia@x.com", first_name: null, last_name: null },
  { id: "caio", email: "caio@x.com", first_name: "Caio", last_name: null },
];

function load(ids: (string | null)[], queryErrors = {}) {
  const readCalls: ReadCall[] = [];
  const client = makeFilterAwareSupabaseMock({
    tableData: { profiles },
    writeCalls: [],
    queryErrors,
    readCalls,
    // Como o PostgREST: coluna fora do select não chega.
    projectColumns: true,
  }) as never;
  return { names: loadReviewerNames(client, ids), readCalls };
}

describe("loadReviewerNames", () => {
  it("devolve o nome do perfil, e a parte local do e-mail de quem não tem nome", async () => {
    const { names } = load(["ana", null, "bia", "ana"]);
    expect([...(await names)]).toEqual([
      ["ana", "Ana Lima"],
      ["bia", "bia"],
    ]);
  });

  it("leitura que falha deixa a aba sem os nomes, e fica no log", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { names } = load(["ana"], { "profiles:select": { message: "timeout" } });
    expect((await names).size).toBe(0);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("loadReviewerNames"), "timeout");
    consoleError.mockRestore();
  });

  it("sem ids, não consulta", async () => {
    const { names, readCalls } = load([]);
    expect((await names).size).toBe(0);
    expect(readCalls).toEqual([]);
  });
});
