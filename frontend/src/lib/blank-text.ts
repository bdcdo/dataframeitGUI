import { isIncompleteOther } from "@/lib/other-option";
import { isSubfieldRecord } from "@/lib/subfield-value";

const withoutBlankString = (value: unknown): unknown =>
  typeof value === "string" && (value.trim() === "" || isIncompleteOther(value)) ? "" : value;

/**
 * A resposta com o texto só de espaços, e o "Outro" sem texto, reduzidos ao vazio
 * que digitar e apagar já grava: `""`, o item fora da lista ou o subcampo em
 * branco. A gravação e a condição `exists` leem por aqui, para a pergunta que a
 * tela mostra ser a mesma que o servidor guarda.
 */
export function withoutBlankText(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((item) => !isIncompleteOther(item));
  if (isSubfieldRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutBlankString(item)]));
  }
  return withoutBlankString(value);
}
