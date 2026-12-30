"use server";

import { createSupabaseServer } from "@/lib/supabase/server";
import { resolveActor } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { recordCompareVerdict } from "@/lib/server/compare-verdict";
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

  try {
    // Veredito, comentário de ambiguidade e status da tarefa: tudo ou nada.
    await recordCompareVerdict(supabase, { projectId, documentId, reviewerId: actor.user.id }, {
      fieldName, verdict, chosenResponseId, comment, responseSnapshot,
    });
  } catch (e) {
    // O texto do Postgres vai para o log; o toast recebe a copy (#502).
    return { error: caughtErrorCopy("[reviews] veredito falhou", e, VERDICT_FAILED) };
  }

  revalidatePath(`/projects/${projectId}/reviews/comments`);
  revalidatePath(`/projects/${projectId}/analyze/compare`);
  revalidatePath(`/projects/${projectId}/analyze/assignments`);

  return {};
}
