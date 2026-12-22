// Quem ocupa o lado A e o lado B na arbitragem. Sai do hash do field_review.id
// para que a apresentação não mude entre renders nem entre dispositivos: mudar o
// algoritmo troca A e B de arbitragem em andamento.
//
// Só o servidor chama: com o id e esta função, o navegador saberia quem é o LLM.
import "server-only";
import type { ArbitrationVerdict } from "@/lib/types";

export type ArbitrationSide = "a" | "b";

export function verdictOfSide(fieldReviewId: string, side: ArbitrationSide): ArbitrationVerdict {
  let hash = 0;
  for (let i = 0; i < fieldReviewId.length; i++) {
    hash = (hash * 31 + fieldReviewId.charCodeAt(i)) >>> 0;
  }
  const humanIsA = hash % 2 === 0;
  return (side === "a") === humanIsA ? "humano" : "llm";
}
