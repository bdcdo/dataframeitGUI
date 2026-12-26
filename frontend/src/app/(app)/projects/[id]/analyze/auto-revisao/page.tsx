import { Suspense } from "react";
import { createSupabaseServer, type SupabaseServerClient } from "@/lib/supabase/server";
import { getProjectAccessContext } from "@/lib/auth";
import { requirePageAuthUser } from "@/lib/auth/page-auth";
import {
  AutoReviewPage,
  type AutoReviewDoc,
  type AutoReviewQueueOwner,
} from "@/components/auto-review/AutoReviewPage";
import { loadAutoReviewQueue, type AutoReviewQueue } from "@/lib/server/auto-review-queue";
import { buildReviewQueueDocumentMap, loadReviewQueueDocuments } from "@/lib/server/review-queue";
import { requireResolvedProjectAccess } from "@/lib/project-access";
import { profileFullName } from "@/lib/respondent-names";
import { fetchAllIn, readAllOrThrow, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import type { PydanticField } from "@/lib/types";
import { groupBy } from "@/lib/utils";

interface MemberRow {
  user_id: string;
  profiles: {
    id: string;
    email: string | null;
    first_name: string | null;
    last_name: string | null;
  };
}

function buildQueueOwners(
  memberRows: unknown[] | null,
  isCoordinator: boolean,
): AutoReviewQueueOwner[] {
  if (!isCoordinator) return [];

  return (memberRows ?? []).map((row) => {
    const member = row as MemberRow;
    return {
      userId: member.user_id,
      email: member.profiles.email,
      name: profileFullName(member.profiles),
    };
  });
}

interface LlmJustificationRow {
  id: string;
  document_id: string;
  justifications: Record<string, unknown> | null;
}

function questionOf(field: PydanticField) {
  return {
    fieldName: field.name,
    fieldHash: field.hash ?? null,
    fieldDescription: field.description ?? null,
    fieldHelpText: field.help_text ?? null,
  };
}

/**
 * Os documentos em que a pessoa tem campo a decidir, com os que ela já decidiu
 * neles. O texto e as justificativas do LLM, que pesam, só vêm desses.
 */
async function loadOwnDocuments(
  supabase: SupabaseServerClient,
  queue: AutoReviewQueue,
  ownerId: string,
): Promise<AutoReviewDoc[]> {
  const pendingByDocument = groupBy(
    queue.pending.filter((item) => item.human?.respondent_id === ownerId),
    (item) => item.documentId,
  );
  const documentIds = [...pendingByDocument.keys()];
  const llmResponseIds = [...pendingByDocument.values()].map(([item]) => item.llmResponseId);
  const [documents, llmRows] = await Promise.all([
    loadReviewQueueDocuments(supabase, documentIds),
    readAllOrThrow("Não foi possível carregar as justificativas do LLM", fetchAllIn<LlmJustificationRow>(
      llmResponseIds,
      (ids) => supabase.from("responses").select("id, document_id, justifications").in("id", ids),
    )),
  ]);
  const justificationsByDocument = new Map(llmRows.map((row) => [row.document_id, row.justifications]));
  const cellsByDocument = groupBy(queue.cells, (cell) => cell.documentId);
  const fieldByName = new Map(queue.fields.map((field) => [field.name, field]));

  return [...buildReviewQueueDocumentMap<AutoReviewDoc["fields"][number]>(documents).values()].map((document) => {
    const pending = pendingByDocument.get(document.docId)!;
    const [{ human, llmResponseId }] = pending;
    const pendingFields = new Set(pending.map((item) => item.fieldName));
    const llmAnswers = queue.responseById.get(llmResponseId)?.answers;
    const justifications = justificationsByDocument.get(document.docId);
    const fields = (cellsByDocument.get(document.docId) ?? []).flatMap((cell) => {
      const own = cell.decision?.self_reviewer_id === ownerId ? cell.decision : null;
      if (!own && !pendingFields.has(cell.fieldName)) return [];
      const justification = justifications?.[cell.fieldName];
      return [{
        ...questionOf(fieldByName.get(cell.fieldName)!),
        humanAnswer: human?.answers?.[cell.fieldName] ?? null,
        llmAnswer: llmAnswers?.[cell.fieldName] ?? null,
        llmJustification: typeof justification === "string" ? justification : null,
        alreadyAnswered: own !== null,
        selfJustification: own?.self_justification ?? null,
      }];
    });
    return { ...document, fields };
  });
}

export default async function AutoReviewRoute({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ viewAs?: string }>;
}) {
  const [{ id }, { viewAs }, user] = await Promise.all([
    params,
    searchParams,
    requirePageAuthUser(),
  ]);

  const [supabase, accessResult] = await Promise.all([
    createSupabaseServer(),
    getProjectAccessContext(id, user),
  ]);
  const access = requireResolvedProjectAccess(accessResult);
  const { isCoordinator, userId: ownQueueUserId } = access;

  // O viewAs desta tela pertence ao coordenador e tem precedência sobre a
  // própria conta.
  const queueUserId = isCoordinator && viewAs ? viewAs : ownQueueUserId;

  const [queue, membersRead] = await Promise.all([
    // Só o coordenador precisa do projeto inteiro: é dele a contagem de
    // documentos sem geração do LLM.
    loadAutoReviewQueue(supabase, id, isCoordinator ? undefined : { coderId: queueUserId }),
    isCoordinator
      ? supabase
          .from("project_members")
          .select("user_id, profiles!inner(id, email, first_name, last_name)")
          .eq("project_id", id)
      : Promise.resolve({ data: [] as Array<unknown>, error: null }),
  ]);
  const reviewers = buildQueueOwners(
    rowsOrThrow<unknown>("[auto-revisao] membros", membersRead),
    isCoordinator,
  );
  const docsToReview = await loadOwnDocuments(supabase, queue, queueUserId);

  // Fila vazia: diz ao coordenador quantos documentos ficaram fora por falta
  // de geração LLM corrente (round reiniciado, #690), em vez de um vazio mudo.
  // Só para ele, porque rodar o LLM é ação dele.
  const docsWithoutLlm =
    isCoordinator && docsToReview.length === 0 ? queue.documentsWithoutLlm : undefined;

  return (
    <Suspense
      fallback={
        <div className="p-6 text-sm text-muted-foreground">Carregando…</div>
      }
    >
      <AutoReviewPage
        projectId={id}
        fields={queue.fields}
        docs={docsToReview}
        isCoordinator={isCoordinator}
        queueUserId={queueUserId}
        reviewers={reviewers}
        ownQueueUserId={ownQueueUserId}
        docsWithoutLlm={docsWithoutLlm}
      />
    </Suspense>
  );
}
