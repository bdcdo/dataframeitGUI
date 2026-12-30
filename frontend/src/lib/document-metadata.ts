import type { DocumentMetadata } from "@/lib/types";

/**
 * Colunas originais de um documento depois de uma reimportação: as do arquivo
 * novo vencem, e as que ele não traz ficam. A exceção é a antiga coluna de
 * texto: o conteúdo dela foi substituído pelo texto novo, e mantê-la a faria
 * sair no export como coluna auxiliar.
 */
export function mergeDocumentMetadata(
  current: DocumentMetadata | null | undefined,
  incoming: DocumentMetadata | null | undefined,
): DocumentMetadata | null {
  if (!current || !incoming) return incoming ?? current ?? null;
  const keptColumns = (current.original_columns ?? []).filter(
    (column) => column !== current.text_column || incoming.original_columns.includes(column),
  );
  const columns = [...new Set([...keptColumns, ...incoming.original_columns])];
  const row = { ...current.original_row, ...incoming.original_row };
  return {
    ...incoming,
    original_row: Object.fromEntries(columns.map((column) => [column, row[column] ?? ""])),
    original_columns: columns,
  };
}
