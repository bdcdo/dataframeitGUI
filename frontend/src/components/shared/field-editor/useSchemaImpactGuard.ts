"use client";

import { useState } from "react";
import { previewSchemaImpact } from "@/actions/schema-impact";
import { changedQuestions, hasImpact, questionsLeavingExport, type SchemaImpact } from "@/lib/schema-impact";
import { actionErrorMessage } from "@/lib/server-error";
import { isHumanField } from "@/lib/pydantic-field";
import type { PydanticField } from "@/lib/types";

type ImpactPreview = { impact: SchemaImpact } | { error: string };

export interface SchemaImpactDialogProps {
  questions: string[];
  /** Das alteradas, as que quem codifica continua a responder. */
  askable: string[];
  /** Das alteradas, as que saem do arquivo exportado. */
  leaving: string[];
  /** `null` enquanto conta. */
  preview: ImpactPreview | null;
  onOpenChange: (open: boolean) => void;
  /** `keepAnswers`: as perguntas que não devem ser pedidas de novo. */
  onConfirm: (keepAnswers: string[]) => void;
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
  /** As perguntas a não pedir de novo, ou `null` quando quem edita desiste. */
  confirmSchemaImpact: (saved: PydanticField[], draft: PydanticField[]) => Promise<string[] | null>;
  impactDialogProps: SchemaImpactDialogProps | null;
} {
  const [pending, setPending] = useState<{
    questions: string[];
    askable: string[];
    leaving: string[];
    preview: ImpactPreview | null;
    settle: (keepAnswers: string[] | null) => void;
  } | null>(null);

  const confirmSchemaImpact = (saved: PydanticField[], draft: PydanticField[]): Promise<string[] | null> => {
    // Deixar de perguntar não muda o hash da pergunta, mas tira a coluna do arquivo.
    const leaving = questionsLeavingExport(saved, draft).map((field) => field.name);
    const questions = [...new Set([...changedQuestions(saved, draft), ...leaving])];
    if (questions.length === 0) return Promise.resolve([]);
    const changed = new Set(questions);
    const askable = draft
      .filter((field) => changed.has(field.name) && isHumanField(field))
      .map((field) => field.name);
    return new Promise((resolve) => {
      // A contagem que chega depois da desistência não mexe no diálogo seguinte.
      const settle = (keepAnswers: string[] | null) => {
        setPending((current) => (current?.settle === settle ? null : current));
        resolve(keepAnswers);
      };
      setPending({ questions, askable, leaving, preview: null, settle });
      void previewSchemaImpact(projectId, draft, questions)
        .catch((e: unknown) => ({
          error: actionErrorMessage(e, "Não foi possível contar as respostas afetadas."),
        }))
        .then((preview: ImpactPreview) => {
          if ("impact" in preview && !hasImpact(preview.impact)) return settle([]);
          setPending((current) => (current?.settle === settle ? { ...current, preview } : current));
        });
    });
  };

  return {
    confirmSchemaImpact,
    impactDialogProps: pending && {
      questions: pending.questions,
      askable: pending.askable,
      leaving: pending.leaving,
      preview: pending.preview,
      onOpenChange: (open) => {
        if (!open) pending.settle(null);
      },
      onConfirm: pending.settle,
    },
  };
}
