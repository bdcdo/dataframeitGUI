import "server-only";

import { createHash } from "node:crypto";
import { stableStringify } from "@/lib/schema-utils";

interface StoredContent {
  answers: unknown;
  justifications: Record<string, unknown> | null | undefined;
}

/**
 * Identifica o conteúdo gravado de uma codificação: respostas e nota. `null` quando
 * não há resposta. O formulário guarda a versão que abriu e a devolve no envio, que
 * é recusado se a gravada já for outra.
 *
 * É do conteúdo, e não `updated_at`, porque quem envia precisa saber a versão que
 * acabou de gravar sem reler a linha: entre a escrita e a releitura cabe a gravação
 * de outra aba, que passaria por vista.
 */
export function responseVersion(row: StoredContent | null | undefined): string | null {
  if (!row) return null;
  // Pelo JSON porque é nele que o banco guarda: uma chave `undefined` não chega lá.
  const content: unknown = JSON.parse(
    JSON.stringify({ answers: row.answers ?? {}, notes: row.justifications?._notes ?? "" }),
  );
  return createHash("sha256").update(stableStringify(content)).digest("hex").slice(0, 16);
}
