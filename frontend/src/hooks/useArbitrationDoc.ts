"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { withErrorCode } from "@/lib/server-error";
import { withActionTimeout } from "@/lib/action-timeout";
import { submitArbitration, type ArbitrationChoice } from "@/actions/field-reviews";
import type { ArbitrationDoc } from "@/components/arbitration/ArbitrationPage";

/** O que o árbitro preencheu num campo, ainda não enviado. */
export type ArbitrationDraft = Partial<
  Pick<ArbitrationChoice, "choice" | "questionImprovementSuggestion" | "arbitratorComment">
>;

/**
 * Rascunho e envio da arbitragem do documento atual. Os rascunhos são chaveados
 * por fieldReviewId, único por documento e campo: chavear por fieldName vazaria
 * o voto de um documento para outro com o mesmo campo.
 */
export function useArbitrationDoc({
  doc,
  docIndex,
  docsLength,
  projectId,
  onNavigate,
}: {
  doc: ArbitrationDoc | undefined;
  docIndex: number;
  docsLength: number;
  projectId: string;
  onNavigate: (index: number) => void;
}) {
  const { refresh } = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, ArbitrationDraft>>({});

  const onDraft = useCallback((fieldReviewId: string, patch: ArbitrationDraft) => {
    setDrafts((all) => ({ ...all, [fieldReviewId]: { ...all[fieldReviewId], ...patch } }));
  }, []);

  const choices = (doc?.fields ?? []).flatMap(({ fieldReviewId, fieldName }): ArbitrationChoice[] => {
    const draft = drafts[fieldReviewId];
    return draft?.choice ? [{ fieldReviewId, fieldName, ...draft, choice: draft.choice }] : [];
  });
  const complete = doc !== undefined && choices.length === doc.fields.length;

  const submit = async () => {
    if (!doc || !complete) return;
    setSubmitting(true);
    let failure: string | null = null;
    try {
      const result = await withActionTimeout(submitArbitration(projectId, doc.docId, choices));
      if (!result.success) failure = result.error ?? "Falha ao enviar a arbitragem";
    } catch (error) {
      console.error("[useArbitrationDoc] erro ao enviar a arbitragem", error);
      failure = withErrorCode(error, "Não foi possível enviar a arbitragem. Tente novamente.");
    }
    setSubmitting(false);
    if (failure !== null) {
      toast.error(failure);
      // O campo pode ter sido votado em outra aba ou substituído por uma edição:
      // sem recarregar, ele travaria o documento inteiro.
      refresh();
      return;
    }
    toast.success("Arbitragem concluída para este documento.");
    if (docIndex < docsLength - 1) onNavigate(docIndex + 1);
    else refresh();
  };

  return { drafts, onDraft, complete, submitting, submit };
}
