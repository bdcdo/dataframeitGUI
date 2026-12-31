"use server";

import { getAuthUser } from "@/lib/auth";
import { caughtErrorCopy } from "@/lib/server-error";
import { createSupabaseServer } from "@/lib/supabase/server";
import { rowOrThrow, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import { snapshotEntries } from "@/lib/reviews/response-snapshot";

// As justificativas são o grosso do peso do Gabarito e de Meu Gabarito, e só
// aparecem quando alguém as abre: as telas recebem apenas se existem, e o texto
// vem daqui. Leitura pelo cliente do usuário, com a mesma RLS da página.

const FAILED = "Não foi possível carregar a justificativa. Feche e abra para tentar de novo.";

/** Por resposta do documento, a justificativa de cada campo. */
export async function loadDocumentJustifications(
  projectId: string,
  documentId: string,
): Promise<{ value?: Record<string, Record<string, string>>; error?: string }> {
  try {
    if (!(await getAuthUser())) return { error: "Não autenticado" };
    const supabase = await createSupabaseServer();
    const rows = rowsOrThrow<{ id: string; justifications: Record<string, string> | null }>(
      "[justificativas] respostas",
      await supabase
        .from("responses")
        .select("id, justifications")
        .eq("project_id", projectId)
        .eq("document_id", documentId)
        .eq("is_latest", true)
        .limit(1000),
    );
    return {
      value: Object.fromEntries(rows.map((row) => [row.id, row.justifications ?? {}])),
    };
  } catch (e) {
    return { error: caughtErrorCopy("[justificativas] respostas do documento", e, FAILED) };
  }
}

/** As justificativas que o árbitro viu ao dar o veredito, por resposta. */
export async function loadVerdictJustifications(
  projectId: string,
  reviewId: string,
): Promise<{ value?: Record<string, string>; error?: string }> {
  try {
    if (!(await getAuthUser())) return { error: "Não autenticado" };
    const supabase = await createSupabaseServer();
    const review = rowOrThrow<{ response_snapshot: unknown }>(
      "[justificativas] veredito",
      await supabase
        .from("reviews")
        .select("response_snapshot")
        .eq("project_id", projectId)
        .eq("id", reviewId)
        .maybeSingle(),
    );
    return {
      value: Object.fromEntries(
        (snapshotEntries(review?.response_snapshot) ?? []).flatMap((entry) =>
          entry.justification ? [[entry.id, entry.justification]] : [],
        ),
      ),
    };
  } catch (e) {
    return { error: caughtErrorCopy("[justificativas] veredito", e, FAILED) };
  }
}
