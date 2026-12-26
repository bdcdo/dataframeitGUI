"use server";

import { createSupabaseServer } from "@/lib/supabase/server";
import { resolveActor } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import {
  fieldNamed,
  loadCompareProject,
  readComparison,
  retryStaleComparison,
} from "@/lib/server/compare-sync";
import { writeCompareVerdict } from "@/lib/server/compare-verdict";
import { copiedVerdictInDomain, OUT_OF_DOMAIN_VOTE_MESSAGE } from "@/lib/review-validity";
import { caughtErrorCopy } from "@/lib/server-error";

export interface ResponseSnapshotEntry {
  id: string;
  respondent_name: string;
  respondent_type: "humano" | "llm";
  answer: unknown;
  justification?: string;
}

const VERDICT_FAILED = "Não foi possível salvar o veredito. Tente novamente.";

export interface SubmitVerdictInput {
  projectId: string;
  documentId: string;
  fieldName: string;
  verdict: string;
  chosenResponseId?: string;
  comment?: string;
  responseSnapshot?: ResponseSnapshotEntry[];
}

export async function submitVerdict({
  projectId,
  documentId,
  fieldName,
  verdict,
  chosenResponseId,
  comment,
  responseSnapshot,
}: SubmitVerdictInput): Promise<{ error?: string }> {
  const [actor, supabase] = await Promise.all([
    resolveActor(),
    createSupabaseServer(),
  ]);
  if (!actor.ok) return { error: actor.error };
  const cell = { projectId, documentId, reviewerId: actor.user.id };

  try {
    const recorded = await retryStaleComparison(async () => {
      const project = await loadCompareProject(supabase, projectId);

      // Voto copiado de uma resposta cujo valor saiu das opções: gravaria com
      // sucesso um veredito que nasce sem validade (`review-validity.ts`). O
      // digitado ("Nenhuma correta") passa: com o hash atual ele vale fora das
      // opções.
      if (chosenResponseId && !copiedVerdictInDomain(verdict, fieldNamed(project, fieldName))) return null;

      // Veredito, comentário de ambiguidade e status da tarefa: tudo ou nada.
      return writeCompareVerdict(supabase, cell, {
        fieldName,
        verdict,
        chosenResponseId,
        comment,
        responseSnapshot,
        comparison: await readComparison(supabase, project, cell),
      });
    });
    if (!recorded) return { error: OUT_OF_DOMAIN_VOTE_MESSAGE };
  } catch (e) {
    // O texto do Postgres vai para o log; o toast recebe a copy (#502).
    return { error: caughtErrorCopy("[reviews] veredito falhou", e, VERDICT_FAILED) };
  }

  revalidatePath(`/projects/${projectId}/reviews/comments`);
  revalidatePath(`/projects/${projectId}/analyze/compare`);
  revalidatePath(`/projects/${projectId}/analyze/assignments`);

  return {};
}
