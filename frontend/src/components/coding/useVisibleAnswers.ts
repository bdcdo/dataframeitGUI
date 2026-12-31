import { useMemo } from "react";
import { clearHiddenConditionalAnswers } from "@/lib/conditional";
import type { PydanticField } from "@/lib/types";

/**
 * As respostas como a tela as mostra, o rascunho as guarda e o envio as grava: o
 * que foi digitado, menos o que ficou numa condicional escondida por outra resposta.
 */
export function useVisibleAnswers(
  fields: PydanticField[],
  typedAnswers: Record<string, unknown>,
): Record<string, unknown> {
  return useMemo(() => clearHiddenConditionalAnswers(fields, typedAnswers), [fields, typedAnswers]);
}
