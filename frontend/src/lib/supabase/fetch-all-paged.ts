import { mapWithConcurrency } from "@/lib/upload-chunking";

// Paginação de leitura do PostgREST, que corta toda resposta em 1000 linhas sem
// erro. O builder é de uso único (o await o executa), por isso o caller passa
// uma FÁBRICA de query, não a query pronta.
export const PAGE_SIZE = 1000;

// O cursor evita que INSERT/DELETE antes da página seguinte desloque o OFFSET;
// cada página ainda é um statement separado, sem snapshot transacional (para as
// respostas vigentes, ver `fetch-latest-responses.ts`).
export interface CursorQueryBuilder<T> extends PromiseLike<{ data: T[] | null; error: { message: string } | null }> {
  order: (column: string) => CursorQueryBuilder<T>;
  limit: (count: number) => CursorQueryBuilder<T>;
  gt: (column: string, value: string) => CursorQueryBuilder<T>;
}

export async function fetchAllAfterId<T extends { id: string }>(
  build: () => CursorQueryBuilder<T>,
): Promise<{ data: T[]; error: { message: string } | null }> {
  const all: T[] = [];
  let last: T | undefined;
  for (;;) {
    const query = last === undefined ? build() : build().gt("id", last.id);
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const { data, error } = await query.order("id").limit(PAGE_SIZE);
    if (error) return { data: all, error };
    const batch = data ?? [];
    all.push(...batch);
    if (batch.length < PAGE_SIZE) return { data: all, error: null };
    last = batch[batch.length - 1];
  }
}

// Leitura que falha em vez de devolver meia tabela: metade das linhas vira
// número errado com cara de completo.
export function rowsOrThrow<T>(
  label: string,
  { data, error }: { data: T[] | null; error: { message: string } | null },
): T[] {
  if (error) throw new Error(`${label}: ${error.message}`, { cause: error });
  return data ?? [];
}

export async function readAllOrThrow<T>(label: string, read: PagedRead<T>): Promise<T[]> {
  return rowsOrThrow(label, await read);
}

// Lote do `.in(coluna, valores)`: uma lista longa de UUIDs vai na URL do
// PostgREST, e cem ficam bem abaixo do limite.
const IN_CHUNK = 100;
// Lotes em voo ao mesmo tempo. Uma lista de milhares de ids não pode
// virar dezenas de requisições simultâneas contra o PostgREST.
const CHUNK_CONCURRENCY = 4;

export type PagedRead<T> = Promise<{ data: T[]; error: { message: string } | null }>;

// Leitura restrita a `values` (ids, hashes ou identificadores do CSV), um `.in`
// por lote, cada lote paginado: cem documentos podem ter mais de mil respostas.
// Valor repetido sai antes, para a linha não voltar em dois lotes. A primeira
// falha vence e para de abrir lotes: um lote faltando daria número errado, não
// erro.
export async function fetchAllIn<T extends { id: string }>(
  values: readonly string[],
  build: (chunk: string[]) => CursorQueryBuilder<T>,
): PagedRead<T> {
  const unique = [...new Set(values)];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    chunks.push(unique.slice(i, i + IN_CHUNK));
  }
  let failed: { message: string } | null = null;
  const results = await mapWithConcurrency(chunks, CHUNK_CONCURRENCY, async (chunk) => {
    if (failed) return null;
    const result = await fetchAllAfterId(() => build(chunk));
    failed ??= result.error;
    return result;
  });
  if (failed) return { data: [], error: failed };
  return { data: results.flatMap((result) => result?.data ?? []), error: null };
}
