import { describe, it, expect } from "vitest";
import { fetchAllAfterId, fetchAllAfterDocumentField, fetchAllIn, rowOrThrow, rowsOrThrow, type CursorQueryBuilder } from "@/lib/supabase/fetch-all-paged";
import { makeFilterAwareSupabaseMock } from "@/test-utils/supabase-mock";

function selectMock(mock: ReturnType<typeof makeFilterAwareSupabaseMock>, table: string, columns: string): never {
  const builder = mock.from(table);
  return (builder.select as (columns: string) => unknown)(columns) as never;
}

describe("cursor nos contratos id e (document_id, field_name)", () => {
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

  it("a chave composta avança no mesmo documento e no seguinte após remoção", async () => {
    const data = [
      ...Array.from({ length: 1001 }, (_, i) => ({
        document_id: "d1", field_name: `f${String(i).padStart(4, "0")}`,
      })),
      { document_id: "d2", field_name: "f0000" },
    ];
    let reads = 0;
    const mock = makeFilterAwareSupabaseMock({
      tableData: { final_answers: data }, writeCalls: [],
      afterRead: (table) => {
        if (table === "final_answers" && ++reads === 1) data.shift();
      },
    });
    const result = await fetchAllAfterDocumentField<{ document_id: string; field_name: string }>(() => selectMock(mock, "final_answers", "document_id, field_name"));
    expect(result.error).toBeNull();
    expect(result.data).toHaveLength(1002);
    expect(result.data.at(-2)).toEqual({ document_id: "d1", field_name: "f1000" });
    expect(result.data.at(-1)).toEqual({ document_id: "d2", field_name: "f0000" });
    expect(new Set(result.data.map((row) => `${row.document_id}:${row.field_name}`)).size).toBe(1002);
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
