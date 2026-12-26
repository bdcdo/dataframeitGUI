import { describe, it, expect } from "vitest";
import { fetchAllAfterId, fetchAllIn, rowOrThrow, rowsOrThrow, type CursorQueryBuilder } from "@/lib/supabase/fetch-all-paged";
import { makeFilterAwareSupabaseMock, type ReadCall } from "@/test-utils/supabase-mock";

function selectMock(mock: ReturnType<typeof makeFilterAwareSupabaseMock>, table: string, columns: string): never {
  const builder = mock.from(table);
  return (builder.select as (columns: string) => unknown)(columns) as never;
}

describe("cursor por id", () => {
  it("a página que falha devolve o erro junto do que já foi lido, e o caller decide", async () => {
    const mock = makeFilterAwareSupabaseMock({
      tableData: { rows: Array.from({ length: 1001 }, (_, i) => ({ id: `r${String(i).padStart(4, "0")}` })) },
      writeCalls: [],
      queryErrorForCall: ({ filters }) =>
        filters.some(([kind]) => kind === "gt") ? { message: "conexão perdida" } : undefined,
    });
    const { data, error } = await fetchAllAfterId<{ id: string }>(() => selectMock(mock, "rows", "id"));
    // Truncado: ignorar o `error` não dá "menos dados", dá número errado.
    expect(data).toHaveLength(1000);
    expect(error).toEqual({ message: "conexão perdida" });
  });

  it.each(["remove", "insere"] as const)("id não repete nem pula ao %s antes da segunda página", async (change) => {
    const data = Array.from({ length: 1001 }, (_, i) => ({ id: `r${String(i).padStart(4, "0")}` }));
    let reads = 0;
    const mock = makeFilterAwareSupabaseMock({
      tableData: { rows: data }, writeCalls: [],
      afterRead: (table) => {
        if (table !== "rows" || ++reads !== 1) return;
        if (change === "remove") data.shift();
        else data.unshift({ id: "r0000a" });
      },
    });
    const result = await fetchAllAfterId<{ id: string }>(() => selectMock(mock, "rows", "id"));
    expect(result.error).toBeNull();
    expect(result.data).toHaveLength(1001);
    expect(result.data.at(-1)?.id).toBe("r1000");
    expect(new Set(result.data.map((row) => row.id)).size).toBe(1001);
    expect(result.data.some((row) => row.id === "r0000a")).toBe(false);
    expect(reads).toBe(2);
  });

  it("vazio e erro intermediário mantêm o contrato de erro explícito", async () => {
    const empty = makeFilterAwareSupabaseMock({ tableData: { rows: [] }, writeCalls: [] });
    expect(await fetchAllAfterId<{ id: string }>(() => selectMock(empty, "rows", "id"))).toEqual({ data: [], error: null });

    let reads = 0;
    const data = Array.from({ length: 1001 }, (_, i) => ({ id: `r${String(i).padStart(4, "0")}` }));
    const failing = makeFilterAwareSupabaseMock({
      tableData: { rows: data }, writeCalls: [],
      queryErrorForCall: ({ table }) => table === "rows" && ++reads === 2 ? { message: "segunda página" } : undefined,
    });
    const result = await fetchAllAfterId<{ id: string }>(() => selectMock(failing, "rows", "id"));
    expect(result.data).toHaveLength(1000);
    expect(result.error).toEqual({ message: "segunda página" });
  });
});

describe("faixas paralelas de uuid", () => {
  // uuid v4 determinístico: o prefixo percorre o espaço por igual, fora de ordem.
  const uuid = (i: number) =>
    `${((i * 2654435761) % 2 ** 32).toString(16).padStart(8, "0")}-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const read = async (rows: { id: string }[], fail?: (filters: [string, string, unknown][]) => boolean) => {
    const readCalls: ReadCall[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const mock = makeFilterAwareSupabaseMock({
      tableData: { rows }, writeCalls: [], readCalls,
      queryErrorForCall: ({ filters }) => (fail?.(filters) ? { message: "conexão perdida" } : undefined),
    });
    const result = await fetchAllAfterId<{ id: string }>(() => {
      const builder = selectMock(mock, "rows", "id") as unknown as { then: (resolve: (v: unknown) => unknown) => unknown };
      const { then } = builder;
      builder.then = (resolve) => {
        maxInFlight = Math.max(maxInFlight, ++inFlight);
        setTimeout(() => { inFlight -= 1; then(resolve); }, 1);
        return undefined;
      };
      return builder as never;
    });
    return { ...result, readCalls, maxInFlight };
  };

  it.each([1_000, 1_001, 1_900, 12_345])("%i linhas: todas, uma vez, em ordem de id", async (count) => {
    const rows = Array.from({ length: count }, (_, i) => ({ id: uuid(i) }));
    const { data, error, maxInFlight } = await read(rows);
    expect(error).toBeNull();
    expect(data).toEqual(rows.toSorted((a, b) => (a.id < b.id ? -1 : 1)));
    expect(maxInFlight).toBeLessThanOrEqual(4);
    if (count === 12_345) expect(maxInFlight).toBe(4);
  });

  it("faixa com mais linhas que a estimativa pagina em vez de cortar em 1000", async () => {
    const rows = Array.from({ length: 5_000 }, (_, i) => ({ id: uuid(i) }));
    // 3.000 linhas no fim do espaço, que a primeira página não deixa prever.
    rows.push(...Array.from({ length: 3_000 }, (_, i) => ({ id: `fffffff0-0000-4000-8000-${String(i).padStart(12, "0")}` })));
    const { data } = await read(rows);
    expect(new Set(data.map((row) => row.id)).size).toBe(8_000);
    expect(data).toHaveLength(8_000);
  });

  it("ids em sequência (uuid v7) não viram centenas de faixas vazias", async () => {
    const rows = Array.from({ length: 2_500 }, (_, i) => ({ id: `0198${String(i).padStart(4, "0")}-0000-7000-8000-000000000000` }));
    const { data, readCalls } = await read(rows);
    expect(data).toHaveLength(2_500);
    expect(readCalls).toHaveLength(3);
  });

  it("falha numa faixa devolve o erro e para de abrir faixas", async () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => ({ id: uuid(i) }));
    const { error, readCalls } = await read(rows, (filters) => filters.some(([kind]) => kind === "gt"));
    expect(error).toEqual({ message: "conexão perdida" });
    expect(readCalls.length).toBeLessThanOrEqual(5);
  });

  it("o lote de `fetchAllIn` pagina em série, para não multiplicar as leituras em voo", async () => {
    const rows = Array.from({ length: 5_000 }, (_, i) => ({ id: uuid(i), document_id: "d0" }));
    const readCalls: ReadCall[] = [];
    const mock = makeFilterAwareSupabaseMock({ tableData: { rows }, writeCalls: [], readCalls });
    const { data } = await fetchAllIn<{ id: string }>(["d0"], (chunk) =>
      (selectMock(mock, "rows", "id, document_id") as { in: (c: string, v: string[]) => never }).in("document_id", chunk),
    );
    expect(data).toHaveLength(5_000);
    expect(readCalls.flatMap((call) => call.filters).filter(([kind]) => kind === "lte")).toEqual([]);
  });
});

describe("rowsOrThrow", () => {
  it("devolve as linhas, e lista vazia quando a leitura não trouxe nenhuma", () => {
    expect(rowsOrThrow("documents", { data: [{ id: "d1" }], error: null })).toEqual([{ id: "d1" }]);
    expect(rowsOrThrow("documents", { data: null, error: null })).toEqual([]);
  });

  it("lança com o rótulo e o código do Postgres, mesmo com linhas parciais", () => {
    const error = { message: "gateway fora", code: "57014" };
    const thrown = (() => {
      try { rowsOrThrow("responses", { data: [{ id: "r1" }], error }); } catch (e) { return e as Error; }
    })();
    expect(thrown).toMatchObject({ message: "responses: gateway fora", code: "57014" });
  });
});

describe("rowOrThrow", () => {
  it("devolve a linha, null quando não existe, e lança com o código do Postgres quando falha", () => {
    expect(rowOrThrow("projects", { data: { id: "p1" }, error: null })).toEqual({ id: "p1" });
    expect(rowOrThrow("projects", { data: null, error: null })).toBeNull();
    const error = { message: "timeout", code: "57014" };
    expect(() => rowOrThrow("projects", { data: null, error })).toThrow(
      expect.objectContaining({ message: "projects: timeout", code: "57014" }),
    );
  });
});

describe("fetchAllIn", () => {
  const ids = Array.from({ length: 1_000 }, (_, i) => `d${i}`);
  type Result = { data: { id: string }[] | null; error: { message: string } | null };
  // Uma query que só responde a `.order().limit()`, como a primeira página.
  const query = (run: () => Promise<Result>) => {
    const builder = { order: () => builder, limit: run };
    return builder as unknown as CursorQueryBuilder<{ id: string }>;
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

  // Fora do modo de auto-revisão, num round reiniciado, os candidatos da
  // contagem sem LLM são todos os documentos codificados: sem teto, 5000
  // documentos viravam 50 requisições simultâneas por tabela.
  it("limita os lotes em voo e devolve as linhas na ordem dos lotes, sem valor repetido", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const { data, error } = await fetchAllIn([...ids, ...ids], (chunk) =>
      query(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await tick();
        inFlight -= 1;
        return { data: chunk.map((id) => ({ id })), error: null };
      }),
    );
    expect(error).toBeNull();
    expect(data.map((row) => row.id)).toEqual(ids);
    expect(maxInFlight).toBeLessThanOrEqual(4);
  });

  it("pagina o lote que passa de 1000 linhas", async () => {
    const responses = Array.from({ length: 1_500 }, (_, i) => ({ id: `r${i}`, document_id: `d${i % 2}` }));
    const mock = makeFilterAwareSupabaseMock({ tableData: { responses }, writeCalls: [] });
    const { data } = await fetchAllIn<{ id: string }>(["d0", "d1"], (chunk) =>
      (selectMock(mock, "responses", "id, document_id") as { in: (c: string, v: string[]) => never }).in("document_id", chunk),
    );
    expect(new Set(data.map((row) => row.id)).size).toBe(1_500);
  });

  it("a primeira falha vence e para de abrir lotes novos", async () => {
    let calls = 0;
    const result = await fetchAllIn(ids, (chunk) =>
      query(async () => {
        calls += 1;
        await tick();
        return chunk[0] === "d0"
          ? { data: null, error: { message: "conexão perdida" } }
          : { data: chunk.map((id) => ({ id })), error: null };
      }),
    );
    expect(result).toEqual({ data: [], error: { message: "conexão perdida" } });
    expect(calls).toBeLessThan(10);
  });
});
