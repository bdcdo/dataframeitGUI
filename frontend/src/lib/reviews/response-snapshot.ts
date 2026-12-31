import type { ResponseSnapshotEntry } from "@/lib/reviews/comment-types";

/**
 * As respostas gravadas com o veredito. O snapshot vem do cliente e é gravado
 * como chegou: só a lista é lida.
 */
export function snapshotEntries(snapshot: unknown): ResponseSnapshotEntry[] | null {
  return Array.isArray(snapshot) ? (snapshot as ResponseSnapshotEntry[]) : null;
}
