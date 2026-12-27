"use client";

import { useState } from "react";
import { previewSchemaImpact } from "@/actions/schema-impact";
import { changedQuestions, hasImpact, type SchemaImpact } from "@/lib/schema-impact";
import { actionErrorMessage } from "@/lib/server-error";
import type { PydanticField } from "@/lib/types";

type ImpactPreview = { impact: SchemaImpact } | { error: string };

export interface SchemaImpactDialogProps {
  questions: string[];
  preview: ImpactPreview;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

/**
 * Avisa, antes de gravar, quantas respostas, vereditos e comparações a mudança
 * alcança. Compartilhada pelas duas entradas de save de schema, como
 * `useInstructionChangeGuard`, e pela mesma razão tem de ser chamada FORA de
 * `startTransition`.
 *
 * `confirmSchemaImpact` devolve `false` quando quem edita desiste. Sem pergunta
 * alterada, ou sem nada que ela alcance, devolve `true` sem abrir nada. Contagem
 * que falha abre o aviso sem números: ela não impede o save, e o silêncio
 * pareceria "não afeta nada".
 */
export function useSchemaImpactGuard(projectId: string): {
  confirmSchemaImpact: (saved: PydanticField[], draft: PydanticField[]) => Promise<boolean>;
  isCheckingImpact: boolean;
  impactDialogProps: SchemaImpactDialogProps | null;
} {
  const [isCheckingImpact, setIsCheckingImpact] = useState(false);
  const [pending, setPending] = useState<{
    questions: string[];
    preview: ImpactPreview;
    resolve: (confirmed: boolean) => void;
  } | null>(null);

  const confirmSchemaImpact = async (saved: PydanticField[], draft: PydanticField[]): Promise<boolean> => {
    const questions = changedQuestions(saved, draft);
    if (questions.length === 0) return true;
    setIsCheckingImpact(true);
    const preview: ImpactPreview = await previewSchemaImpact(projectId, draft, questions).catch((e: unknown) => ({
      error: actionErrorMessage(e, "Não foi possível contar as respostas afetadas."),
    }));
    setIsCheckingImpact(false);
    if ("impact" in preview && !hasImpact(preview.impact)) return true;
    return new Promise<boolean>((resolve) => setPending({ questions, preview, resolve }));
  };

  const settle = (confirmed: boolean) => {
    pending?.resolve(confirmed);
    setPending(null);
  };

  return {
    confirmSchemaImpact,
    isCheckingImpact,
    impactDialogProps: pending && {
      questions: pending.questions,
      preview: pending.preview,
      onOpenChange: (open) => {
        if (!open) settle(false);
      },
      onConfirm: () => settle(true),
    },
  };
}
