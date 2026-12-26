import { mapWithConcurrency } from "@/lib/concurrency";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";
import type { ServerError } from "@/lib/server-error";

// Paginação de leitura do PostgREST, que corta toda resposta em 1000 linhas sem
// erro. O builder é de uso único (o await o executa), por isso o caller passa
// uma FÁBRICA de query, não a query pronta.
export const PAGE_SIZE = 1000;

// O cursor evita que INSERT/DELETE antes da página seguinte desloque o OFFSET;
// cada página ainda é um statement separado, sem snapshot transacional (para as
// respostas vigentes, ver `fetch-latest-responses.ts`).
export interface CursorQueryBuilder<T> extends PromiseLike<{ data: T[] | null; error: ServerError | null }> {
  order: (column: string) => CursorQueryBuilder<T>;
  limit: (count: number) => CursorQueryBuilder<T>;
  gt: (column: string, value: string) => CursorQueryBuilder<T>;
  lte: (column: string, value: string) => CursorQueryBuilder<T>;
}

// Requisições em voo ao mesmo tempo numa leitura, em faixas de id ou em lotes
// de `.in`: milhares de linhas não podem virar dezenas de requisições
// simultâneas contra o PostgREST.
const READ_CONCURRENCY = 4;

// Faixa da PK: ids maiores que `after`, até `through` inclusive.
interface IdRange {
  after?: string;
  through?: string;
}

async function fetchIdRange<T extends { id: string }>(
  build: () => CursorQueryBuilder<T>,
  { after, through }: IdRange,
): PagedRead<T> {
  const all: T[] = [];
  let last = after;
  for (;;) {
    let query = build();
    if (last !== undefined) query = query.gt("id", last);
    if (through !== undefined) query = query.lte("id", through);
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const { data, error } = await query.order("id").limit(PAGE_SIZE);
    if (error) return { data: all, error };
    const batch = data ?? [];
    all.push(...batch);
    if (batch.length < PAGE_SIZE) return { data: all, error: null };
    last = batch[batch.length - 1].id;
  }
}

// Linhas esperadas por faixa: a folga até `PAGE_SIZE` cobre a variação do
// sorteio, para quase toda faixa caber numa página só.
const ROWS_PER_RANGE = 850;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-/;
const UUID_PREFIXES = 2 ** 32;
const uuidPosition = (id: string) => Number.parseInt(id.slice(0, 8), 16) / UUID_PREFIXES;
const uuidAt = (position: number) =>
  `${Math.floor(position * UUID_PREFIXES).toString(16).padStart(8, "0")}-0000-0000-0000-000000000000`;

// O que falta depois da primeira página cheia, em faixas que se leem ao mesmo
// tempo. Os ids são uuid v4, sorteados por igual: se as primeiras mil linhas
// ocupam 10% do espaço, faltam umas nove mil. Id que não é uuid, ou que não
// está espalhado por igual (o do meio da página longe da metade do último, como
// no uuid v7), não permite a conta, e o resto é uma faixa só, lida em série. A
// estimativa só decide quantas faixas: a faixa que passa de uma página pagina.
function remainingRanges(firstPage: readonly { id: string }[]): IdRange[] {
  const last = firstPage[firstPage.length - 1].id;
  const middle = firstPage[firstPage.length >> 1].id;
  const rest = [{ after: last }];
  if (!UUID.test(last) || !UUID.test(middle)) return rest;
  const read = uuidPosition(last);
  const spread = uuidPosition(middle) / read;
  if (!(spread > 0.4 && spread < 0.6)) return rest;
  const count = Math.ceil((firstPage.length * (1 - read)) / read / ROWS_PER_RANGE);
  if (count <= 1) return rest;
  const bounds = Array.from({ length: count - 1 }, (_, i) => uuidAt(read + ((1 - read) * (i + 1)) / count));
  return [last, ...bounds].map((after, i) => ({ after, through: bounds[i] }));
}

// Lê tudo, em ordem de id. A primeira página diz se há mais, e o resto vem em
// faixas paralelas: em série, dez mil linhas eram onze idas ao banco, uma
// esperando a outra. `inSeries` mantém uma página depois da outra, para quem
// depende de a linha lida depois ser a mais recente (`fetch-latest-responses.ts`).
export async function fetchAllAfterId<T extends { id: string }>(
  build: () => CursorQueryBuilder<T>,
  { inSeries = false }: { inSeries?: boolean } = {},
): PagedRead<T> {
  if (inSeries) return fetchIdRange(build, {});
  const first = await build().order("id").limit(PAGE_SIZE);
  if (first.error) return { data: [], error: first.error };
  const firstPage = first.data ?? [];
  if (firstPage.length < PAGE_SIZE) return { data: firstPage, error: null };
  const rest = await readUntilError(remainingRanges(firstPage), (range) => fetchIdRange(build, range));
  return { data: firstPage.concat(rest.data), error: rest.error };
}

// As leituras de `parts` com concorrência limitada, na ordem de `parts`. A
// primeira falha vence e para de abrir outras; `data` traz então só o que as
// partes já lidas acumularam.
async function readUntilError<P, T>(parts: P[], read: (part: P) => PagedRead<T>): PagedRead<T> {
  let failed: ServerError | null = null;
  const results = await mapWithConcurrency(parts, READ_CONCURRENCY, async (part) => {
    if (failed) return null;
    const result = await read(part);
    failed ??= result.error;
    return result;
  });
  return { data: results.flatMap((result) => result?.data ?? []), error: failed };
}

// Leitura que falha em vez de devolver meia tabela: metade das linhas vira
// número errado com cara de completo.
export function rowsOrThrow<T>(
  label: string,
  { data, error }: { data: T[] | null; error: ServerError | null },
): T[] {
  if (error) throw new PostgrestWriteError(error, label);
  return data ?? [];
}

// O mesmo para a leitura de uma linha só. Use com `.maybeSingle()`: linha que
// não existe (ou que a RLS não mostra) volta `null`, e só falha lança. Com
// `.single()`, zero linhas também é `error` (PGRST116), e lança.
export function rowOrThrow<T>(
  label: string,
  { data, error }: { data: T | null; error: ServerError | null },
): T | null {
  if (error) throw new PostgrestWriteError(error, label);
  return data;
}

export async function readAllOrThrow<T>(label: string, read: PagedRead<T>): Promise<T[]> {
  return rowsOrThrow(label, await read);
}

// Lote do `.in(coluna, valores)`: uma lista longa de UUIDs vai na URL do
// PostgREST, e cem ficam bem abaixo do limite.
const IN_CHUNK = 100;

export interface PagedResult<T> {
  data: T[];
  error: ServerError | null;
}
export type PagedRead<T> = Promise<PagedResult<T>>;

// A ordem da PK, para quem lê em lotes e precisa da ordem de uma leitura só. O
// uuid vem em hexa minúsculo, e como texto ordena igual ao `ORDER BY id` do
// Postgres.
export const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function inChunks(values: readonly string[]): string[][] {
  const unique = [...new Set(values)];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    chunks.push(unique.slice(i, i + IN_CHUNK));
  }
  return chunks;
}

// Leitura restrita a `values` (ids, hashes ou identificadores do CSV), um `.in`
// por lote, cada lote paginado: cem documentos podem ter mais de mil respostas.
// Valor repetido sai antes, para a linha não voltar em dois lotes. A primeira
// falha vence e para de abrir lotes: um lote faltando daria número errado, não
// erro.
export async function fetchAllIn<T extends { id: string }>(
  values: readonly string[],
  build: (chunk: string[]) => CursorQueryBuilder<T>,
): PagedRead<T> {
  // Em série dentro do lote: os lotes já são paralelos, e faixas dentro deles
  // multiplicariam `READ_CONCURRENCY`.
  return readInChunks(values, (chunk) => fetchAllAfterId(() => build(chunk), { inSeries: true }));
}

// O mesmo recorte em lotes, com a leitura de cada lote por conta de quem chama.
export async function readInChunks<T>(
  values: readonly string[],
  read: (chunk: string[]) => PagedRead<T>,
): PagedRead<T> {
  const result = await readUntilError(inChunks(values), read);
  return result.error ? { data: [], error: result.error } : result;
}

// Escrita restrita a `values`, um `.in` por lote, em sequência. Não é tudo ou
// nada: a primeira falha para, e os lotes anteriores ficam gravados. `processed`
// é quantos valores eles cobriam, para a mensagem dizer até onde foi. Use só com
// escrita que se pode repetir com a lista inteira.
export async function writeIn<T>(
  values: readonly string[],
  build: (chunk: string[]) => PromiseLike<{ data: T[] | null; error: ServerError | null }>,
): Promise<{ data: T[]; processed: number; error: ServerError | null }> {
  const all: T[] = [];
  let processed = 0;
  for (const chunk of inChunks(values)) {
    // Em sequência para `processed` ser um prefixo da lista.
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const { data, error } = await build(chunk);
    if (error) return { data: all, processed, error };
    all.push(...(data ?? []));
    processed += chunk.length;
  }
  return { data: all, processed, error: null };
}
