import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

// Extrai a message de um erro desconhecido (Error ou string); "" caso contrário.
// Fonte única compartilhada pelo hook de upload e pelas actions de schema.
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : typeof e === "string" ? e : "";
}

// Alterna a presença de um id num Set, sempre copiando (nunca muta o Set
// recebido). `on` explícito serve para uso controlado (ex: checkbox que já
// emite o novo estado); omitido, alterna com base na presença atual.
export function toggleInSet<T>(
  set: ReadonlySet<T>,
  id: T,
  on: boolean = !set.has(id),
): Set<T> {
  const next = new Set(set);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

// Agrupa preservando a ordem de chegada dentro de cada grupo. `Map.groupBy`
// faria o mesmo, mas este módulo também roda no navegador.
export function groupBy<T>(rows: Iterable<T>, key: (row: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const bucket = grouped.get(k);
    if (bucket) bucket.push(row);
    else grouped.set(k, [row]);
  }
  return grouped;
}

// Normalizacao agressiva para comparar respostas de texto livre que sao
// "iguais" para um humano mas diferem em bytes: acentos decompostos
// (NFD vs NFC, comum em texto colado de PDF), maiusculas e espacos internos
// duplicados. Diacriticos sao removidos — "Adalimumabe" e "adalimumabé"
// passam a comparar igual. Usada por computeDivergentFieldNames (Comparar,
// auto-revisao) e isAnswerCorrect (Gabarito).
export function normalizeText(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// Título de exibição de um documento na fila: título > id externo > 8
// primeiros chars do id interno. Compartilhado por ReviewQueueDocList e
// CompareDocList.
export function resolveDocTitle(
  title: string | null,
  externalId: string | null,
  id: string,
): string {
  return title || externalId || id.slice(0, 8);
}

// crypto.randomUUID is only exposed in secure contexts (HTTPS/localhost); fall
// back so a dev server reached over a plain-http LAN IP doesn't crash editing.
// Shared because the fallback is the whole point: it existed inline in
// useStableListIds and CsvPreviewTable, and the third caller (the schema draft
// envelope) shipped without it — where the throw lands on the first keystroke,
// inside a route segment that has no error.tsx.
export function makeId(prefix: string): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${prefix}-${Math.random().toString(36).slice(2)}`
  );
}

export function normalizeForComparison(answer: unknown): string {
  if (typeof answer === "string") return JSON.stringify(normalizeText(answer));
  if (Array.isArray(answer))
    return JSON.stringify(
      answer.map((v) => (typeof v === "string" ? normalizeText(v) : v)),
    );
  return JSON.stringify(answer);
}

/** "1 resposta", "3 respostas". */
export function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}
