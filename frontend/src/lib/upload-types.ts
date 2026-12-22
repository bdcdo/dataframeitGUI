import type { DocumentMetadata } from "@/lib/types";

export interface DocumentRow {
  external_id?: string;
  title?: string;
  text: string;
  metadata?: DocumentMetadata | null;
}

// Single source of truth for the CSV-upload row shape (subset of DocumentRow).
// Inclui `metadata` (linha original do CSV) — o client
// monta a partir do buildDocs e flui até o INSERT/RPC sem transformação.
export type UploadDoc = Pick<
  DocumentRow,
  "text" | "title" | "external_id" | "metadata"
>;

export interface DuplicateMatch {
  csvIndex: number;
  existingDocId: string;
  matchType: "external_id" | "text_hash";
}

export interface UploadOptions {
  mode: "add_all" | "add_new_only" | "replace_and_add";
  duplicateMap?: DuplicateMatch[];
  deleteResponses?: boolean;
}
