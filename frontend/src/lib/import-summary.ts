// O que acontece com cada linha do CSV antes de ir ao servidor: o resumo que a
// pessoa lê no mapeamento e a lista de linhas que de fato vira documento.

import { fileLine } from "@/lib/csv-file";
import type { ColumnMapping, Csv } from "@/lib/upload-chunking";
import type { DuplicateMatch, UploadDoc } from "@/lib/upload-types";

export interface RepeatedLine {
  line: number;
  /** A primeira linha do arquivo com o mesmo valor. */
  sameAs: number;
}

export interface ImportSummary {
  totalLines: number;
  withoutText: number[];
  /**
   * Repetem o ID externo de uma linha que entra. Ficam de fora: o banco só
   * aceita um documento ativo por ID (documents_project_external_id_active_uniq).
   */
  repeatedIds: RepeatedLine[];
  /** Repetem o texto de uma linha que entra; entram ou não por decisão da pessoa. */
  repeatedTexts: RepeatedLine[];
  /** Posições em `csv.rows` das linhas que viram documento. */
  rowsToImport: number[];
}

export function summarizeImport(
  csv: Csv,
  mapping: ColumnMapping,
  importRepeated: boolean,
): ImportSummary {
  const summary: ImportSummary = {
    totalLines: csv.rows.length,
    withoutText: [],
    repeatedIds: [],
    repeatedTexts: [],
    rowsToImport: [],
  };
  // Só linha que entra é registrada: uma descartada não pode, por sua vez,
  // fazer outra ser descartada como repetição dela.
  const lineOfId = new Map<string, number>();
  const lineOfText = new Map<string, number>();

  csv.rows.forEach((row, index) => {
    const line = fileLine(index);
    const text = row[mapping.text];
    if (!text?.trim()) {
      summary.withoutText.push(line);
      return;
    }
    // Igualdade exata, a mesma do hash com que o servidor acha duplicatas.
    const sameText = lineOfText.get(text);
    if (sameText !== undefined && !importRepeated) {
      summary.repeatedTexts.push({ line, sameAs: sameText });
      return;
    }
    const externalId = mapping.external_id ? row[mapping.external_id] : "";
    const sameId = externalId ? lineOfId.get(externalId) : undefined;
    if (sameId !== undefined) {
      summary.repeatedIds.push({ line, sameAs: sameId });
      return;
    }
    if (externalId) lineOfId.set(externalId, line);
    if (sameText === undefined) lineOfText.set(text, line);
    else summary.repeatedTexts.push({ line, sameAs: sameText });
    summary.rowsToImport.push(index);
  });
  return summary;
}

/**
 * Na substituição, cada documento do projeto recebe uma linha só: a de mesmo ID
 * externo ou, sem ela, a primeira de mesmo texto. As outras linhas de mesmo
 * texto ficam de fora (`leftOut`, posições em `docs`); enviá-las todas deixaria
 * o banco escolher qual delas vale. Se a linha de mesmo ID troca o texto do
 * documento, a de texto igual ao antigo não repete mais nada e entra como nova.
 */
export function planReplacement(
  docs: UploadDoc[],
  duplicates: DuplicateMatch[],
): { docs: UploadDoc[]; duplicates: DuplicateMatch[]; leftOut: number[] } {
  const matchByIndex = new Map<number, DuplicateMatch>();
  const textByDocId = new Map<string, string>();
  const leftOut = new Set<number>();
  const byIdFirst = duplicates.toSorted(
    (a, b) =>
      Number(b.matchType === "external_id") - Number(a.matchType === "external_id") ||
      a.csvIndex - b.csvIndex,
  );
  for (const match of byIdFirst) {
    const { text } = docs[match.csvIndex];
    const newText = textByDocId.get(match.existingDocId);
    if (newText === undefined) {
      textByDocId.set(match.existingDocId, text);
      matchByIndex.set(match.csvIndex, match);
    } else if (newText === text) {
      leftOut.add(match.csvIndex);
    }
  }

  const kept: UploadDoc[] = [];
  const keptMatches: DuplicateMatch[] = [];
  docs.forEach((doc, index) => {
    if (leftOut.has(index)) return;
    const match = matchByIndex.get(index);
    if (match) keptMatches.push({ ...match, csvIndex: kept.length });
    kept.push(doc);
  });
  return { docs: kept, duplicates: keptMatches, leftOut: [...leftOut].sort((a, b) => a - b) };
}

const MAX_ITEMS = 20;

function joinItems(items: string[], hidden: number): string {
  if (hidden > 0) return `${items.join(", ")} e mais ${hidden}`;
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")} e ${items.at(-1)}`;
}

/** "linha 4", "linhas 4, 7 a 9 e 12"; lista longa termina em "e mais N". */
export function formatLines(lines: number[]): string {
  const ranges: { from: number; to: number }[] = [];
  for (const line of lines) {
    const last = ranges.at(-1);
    if (last && line === last.to + 1) last.to = line;
    else ranges.push({ from: line, to: line });
  }
  const hidden = ranges
    .slice(MAX_ITEMS)
    .reduce((count, { from, to }) => count + to - from + 1, 0);
  const items = ranges
    .slice(0, MAX_ITEMS)
    .map(({ from, to }) => (from === to ? `${from}` : `${from} a ${to}`));
  return `${lines.length === 1 ? "linha" : "linhas"} ${joinItems(items, hidden)}`;
}

/** "linha 5 (igual à 3)", "linhas 5 (igual à 3) e 8 (igual à 2)". */
export function formatRepeated(repeated: RepeatedLine[]): string {
  const items = repeated
    .slice(0, MAX_ITEMS)
    .map(({ line, sameAs }) => `${line} (igual à ${sameAs})`);
  return `${repeated.length === 1 ? "linha" : "linhas"} ${joinItems(items, Math.max(0, repeated.length - MAX_ITEMS))}`;
}
