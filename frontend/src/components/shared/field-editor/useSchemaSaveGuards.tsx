"use client";

import type { ReactNode } from "react";
import { applyInstructionChoices, type InstructionChangeChoices } from "@/lib/question-revision";
import type { PydanticField } from "@/lib/types";
import { InstructionChangeDialog } from "./InstructionChangeDialog";
import { SchemaImpactDialog } from "./SchemaImpactDialog";
import { useInstructionChangeGuard } from "./useInstructionChangeGuard";
import { useSchemaImpactGuard } from "./useSchemaImpactGuard";

/**
 * O que se pergunta antes de gravar o formulário, nas duas entradas de save
 * (SchemaEditor e EditFieldDialog): se a instrução alterada muda como
 * responder e, já com essa escolha, se quem edita aceita o que a mudança
 * alcança. `confirmSave` devolve as escolhas, ou `null` se houve desistência.
 * Tem de ser chamada fora de `startTransition` (ver `useInstructionChangeGuard`).
 */
export function useSchemaSaveGuards(projectId: string): {
  confirmSave: (saved: PydanticField[], draft: PydanticField[]) => Promise<InstructionChangeChoices | null>;
  isCheckingImpact: boolean;
  guardDialogs: ReactNode;
} {
  const { confirmInstructionChanges, dialogProps } = useInstructionChangeGuard();
  const { confirmSchemaImpact, isCheckingImpact, impactDialogProps } = useSchemaImpactGuard(projectId);

  const confirmSave = async (saved: PydanticField[], draft: PydanticField[]) => {
    const choices = await confirmInstructionChanges(saved, draft);
    if (!choices) return null;
    const revised = applyInstructionChoices(saved, draft, choices);
    return (await confirmSchemaImpact(saved, revised)) ? choices : null;
  };

  return {
    confirmSave,
    isCheckingImpact,
    guardDialogs: (
      <>
        {dialogProps && <InstructionChangeDialog open {...dialogProps} />}
        {impactDialogProps && <SchemaImpactDialog open {...impactDialogProps} />}
      </>
    ),
  };
}
