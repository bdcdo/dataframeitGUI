import { beforeAll, describe, it, expect, beforeEach, vi } from "vitest";

// Mock do Supabase: builder encadeavel cujo resultado por tabela e
// configurado por teste via `results`. Padrao alinhado a responses.test.ts.

interface QueryResult {
  data?: unknown;
  count?: number | null;
  error?: { message: string } | null;
}

let results: Record<string, QueryResult>;
let selects: Record<string, string[]>;
let filters: Record<string, unknown[][]>;

beforeEach(() => {
  results = {};
  selects = {};
  filters = {};
});

function makeChain(table: string, result: QueryResult) {
  const r: QueryResult = { data: null, count: null, error: null, ...result };
  const chain: Record<string, unknown> = {};
  for (const m of ["eq", "is", "gt", "order", "limit", "range", "or"]) {
    chain[m] = (...args: unknown[]) => {
      (filters[table] ??= []).push([m, ...args]);
      return chain;
    };
  }
  chain.select = (columns: string) => {
    (selects[table] ??= []).push(columns);
    return chain;
  };
  chain.maybeSingle = () => Promise.resolve(r);
  chain.single = () => Promise.resolve(r);
  // Thenable: `await query` (sem .single/.maybeSingle) resolve aqui.
  chain.then = (resolve: (v: QueryResult) => unknown) => resolve(r);
  return chain;
}

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () => ({
    from: (table: string) =>
      makeChain(table, results[table] ?? { data: [], count: 0, error: null }),
  }),
}));

async function loadLlm() {
  return import("@/actions/llm");
}

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/actions/llm");
}, 30_000);

describe("getLlmRuns", () => {
  it("propaga erro", async () => {
    results.llm_runs = { error: { message: "boom runs" } };
    const { getLlmRuns } = await loadLlm();
    await expect(getLlmRuns("p1")).rejects.toThrow("boom runs");
  });

  it("caminho feliz retorna os registros", async () => {
    results.llm_runs = { data: [{ id: "r1" }, { id: "r2" }] };
    const { getLlmRuns } = await loadLlm();
    await expect(getLlmRuns("p1")).resolves.toHaveLength(2);
  });

  it("seleciona round_id, que a aba Execuções exibe (#675)", async () => {
    const { getLlmRuns } = await loadLlm();
    await getLlmRuns("p1");
    expect(selects.llm_runs?.[0]?.split(/,\s*/)).toContain("round_id");
  });
});

describe("getRunningLlmCount", () => {
  it("propaga erro", async () => {
    results.llm_runs = { error: { message: "boom count" } };
    const { getRunningLlmCount } = await loadLlm();
    await expect(getRunningLlmCount("p1")).rejects.toThrow("boom count");
  });

  it("caminho feliz retorna o count", async () => {
    results.llm_runs = { count: 3 };
    const { getRunningLlmCount } = await loadLlm();
    await expect(getRunningLlmCount("p1")).resolves.toBe(3);
  });

  it("ignora run sem heartbeat nos ultimos 10 minutos", async () => {
    // O processo do CLI pode morrer sem fechar a run (terminal fechado,
    // kill -9); so a proxima execucao do projeto a marca como abandonada.
    const now = Date.parse("2026-12-01T12:00:00Z");
    const spy = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const { getRunningLlmCount } = await loadLlm();
      await getRunningLlmCount("p1");
      expect(filters.llm_runs).toContainEqual([
        "gt",
        "heartbeat_at",
        new Date(now - 10 * 60 * 1000).toISOString(),
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("getLlmRunStats", () => {
  it("propaga erro das contagens", async () => {
    results.responses = { error: { message: "boom stats" } };
    const { getLlmRunStats } = await loadLlm();
    await expect(getLlmRunStats("job-1")).rejects.toThrow("boom stats");
  });

  it("completa é só a que respondeu tudo; o resto é parcial", async () => {
    results.responses = { count: 7 };
    const { getLlmRunStats } = await loadLlm();
    // O mock devolve 7 no total e 7 nas parciais.
    await expect(getLlmRunStats("job-1")).resolves.toEqual({
      current: 0,
      partial: 7,
    });
    expect(filters.responses).toContainEqual([
      "or",
      'is_partial.eq.true,llm_error.not.like."dataframeit: Sucesso*"',
    ]);
  });
});

describe("getLlmResponsesForProject", () => {
  it("propaga erro", async () => {
    results.responses = { error: { message: "boom resp" } };
    const { getLlmResponsesForProject } = await loadLlm();
    await expect(getLlmResponsesForProject("p1")).rejects.toThrow("boom resp");
  });

  it("caminho feliz mapeia os registros", async () => {
    results.responses = {
      data: [{ id: "x1", document_id: "d1", answers: null, documents: null }],
    };
    const { getLlmResponsesForProject } = await loadLlm();
    const res = await getLlmResponsesForProject("p1");
    expect(res).toHaveLength(1);
    expect(res[0].answers).toEqual({});
  });
});

describe("getLlmResponseContent", () => {
  it("traz o conteúdo da resposta, restrito ao projeto", async () => {
    results.responses = { data: { answers: null, justifications: { q: "j" }, llm_error: "faltou" } };
    const { getLlmResponseContent } = await loadLlm();
    expect(await getLlmResponseContent("p1", "r1")).toEqual({
      value: { answers: {}, justifications: { q: "j" }, llm_error: "faltou" },
    });
    expect(filters.responses).toEqual([["eq", "project_id", "p1"], ["eq", "id", "r1"]]);
  });

  it("falha e resposta que sumiu viram erro, e não conteúdo vazio", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { getLlmResponseContent } = await loadLlm();
    results.responses = { error: { message: "boom" } };
    expect((await getLlmResponseContent("p1", "r1")).error).toMatch(/Não foi possível carregar a resposta/);
    results.responses = { data: null };
    expect((await getLlmResponseContent("p1", "r1")).error).toMatch(/não existe mais/);
  });
});
