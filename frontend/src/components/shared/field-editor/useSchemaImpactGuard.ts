"use client";

import { useState } from "react";
import { previewSchemaImpact } from "@/actions/schema-impact";
import { changedQuestions, hasImpact, type SchemaImpact } from "@/lib/schema-impact";
import { actionErrorMessage } from "@/lib/server-error";
import type { PydanticField } from "@/lib/types";

type ImpactPreview = { impact: SchemaImpact } | { error: string };

export interface SchemaImpactDialogProps {
  questions: string[];
  /** `null` enquanto conta. */
  preview: ImpactPreview | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

/**
 * Avisa, antes de gravar, quantas respostas, vereditos e comparações a mudança
 * alcança. Usada só por `useSchemaSaveGuards`; como `useInstructionChangeGuard`,
 * tem de ser chamada FORA de `startTransition`.
 *
 * O diálogo abre já na contagem. Ele é modal, então nada muda no formulário entre
 * o que se contou e o que se grava, e desistir no meio dela vale. Sem pergunta
 * alterada não abre, e sem nada que ela alcance fecha sozinho e deixa gravar.
 * Contagem que falha avisa sem números: ela não impede o save, e o silêncio
 * pareceria "não afeta nada".
 */
export function useSchemaImpactGuard(projectId: string): {
  /** `false` quando quem edita desiste. */
  confirmSchemaImpact: (saved: PydanticField[], draft: PydanticField[]) => Promise<boolean>;
  impactDialogProps: SchemaImpactDialogProps | null;
} {
  const [pending, setPending] = useState<{
    questions: string[];
    preview: ImpactPreview | null;
    settle: (confirmed: boolean) => void;
  } | null>(null);

  const confirmSchemaImpact = (saved: PydanticField[], draft: PydanticField[]): Promise<boolean> => {
    const questions = changedQuestions(saved, draft);
    if (questions.length === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      // A contagem que chega depois da desistência não mexe no diálogo seguinte.
      const settle = (confirmed: boolean) => {
        setPending((current) => (current?.settle === settle ? null : current));
        resolve(confirmed);
      };
      setPending({ questions, preview: null, settle });
      void previewSchemaImpact(projectId, draft, questions)
        .catch((e: unknown) => ({
          error: actionErrorMessage(e, "Não foi possível contar as respostas afetadas."),
        }))
        .then((preview: ImpactPreview) => {
          if ("impact" in preview && !hasImpact(preview.impact)) return settle(true);
          setPending((current) => (current?.settle === settle ? { ...current, preview } : current));
        });
    });
  };

  return {
    confirmSchemaImpact,
    impactDialogProps: pending && {
      questions: pending.questions,
      preview: pending.preview,
      onOpenChange: (open) => {
        if (!open) pending.settle(false);
      },
      onConfirm: () => pending.settle(true),
    },
  };
}
