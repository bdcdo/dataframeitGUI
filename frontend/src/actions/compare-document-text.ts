"use server";

import { z } from "zod";
import { getProjectAccessContext, resolveAuth, resolveProjectQueueIdentity } from "@/lib/auth";
import { readCompareTexts } from "@/lib/server/compare-document-text";
import { resolveShowAllQueue } from "@/lib/compare-filters";
import { serverErrorScope } from "@/lib/server-error";
import { createSupabaseServer } from "@/lib/supabase/server";

const textRequest = z.strictObject({
  projectId: z.guid(),
  documentIds: z.array(z.guid()).min(1).max(3),
  showingAll: z.boolean(),
  viewAsUser: z.guid().optional(),
});
const readError = serverErrorScope("compare-document-text");
const errorMessage = "Não foi possível carregar o texto do documento.";

export async function getCompareDocumentTexts(input: z.infer<typeof textRequest>) {
  const parsed = textRequest.safeParse(input);
  if (!parsed.success) return [];
  const { projectId, documentIds, showingAll, viewAsUser } = parsed.data;
  const auth = await resolveAuth();
  if (auth.status === "technical-sync-failure") throw new Error(errorMessage);
  if (auth.status !== "authenticated") return [];
  const access = await getProjectAccessContext(projectId, auth.user);
  if (access.status === "unavailable") throw new Error(errorMessage);
  if (!access.project || (!access.isCoordinator && !access.membershipRole)) return [];

  const identity = resolveProjectQueueIdentity(access, viewAsUser);
  if (viewAsUser && !identity.isImpersonating) return [];
  const all = resolveShowAllQueue(access.isCoordinator, showingAll ? "all" : undefined);
  const supabase = await createSupabaseServer();
  const { texts, error } = await readCompareTexts(
    supabase,
    projectId,
    documentIds,
    all ? null : identity.queueUserId,
  );
  if (error) throw new Error(readError("leitura de documents", error, errorMessage));
  return texts;
}
