import { createSupabaseServer } from "@/lib/supabase/server";
import {
  getProjectAccessContext,
  resolveProjectQueueIdentity,
} from "@/lib/auth";
import { requirePageAuthUser } from "@/lib/page-auth";
import { ArbitrationPage } from "@/components/arbitration/ArbitrationPage";
import { verdictOfSide, type ArbitrationSide } from "@/lib/arbitration-order";
import type { ArbitrationDoc, ArbitrationField } from "@/lib/arbitration-types";
import {
  openArbitrationAssignmentsQuery,
  pendingArbitrationFieldsQuery,
} from "@/lib/arbitration-queue";
import { requireResolvedProjectAccess } from "@/lib/project-access";
import {
  buildReviewQueueDocumentMap,
  loadReviewQueueRows,
} from "@/lib/review-queue";
import { fetchAllAfterId, fetchAllIn, rowOrThrow, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import type { PydanticField } from "@/lib/types";

interface ArbitrationFieldReviewRow {
  id: string;
  document_id: string;
  field_name: string;
  human_answer_snapshot: unknown;
  llm_answer_snapshot: unknown;
  llm_justification_snapshot: unknown;
  self_justification: string | null;
}

// O navegador recebe só o lado A e o lado B: quem é o LLM fica no servidor.
function buildArbitrationField(
  review: ArbitrationFieldReviewRow,
  description: string | undefined,
): ArbitrationField {
  const side = (letter: ArbitrationSide) =>
    verdictOfSide(review.id, letter) === "humano"
      ? { answer: review.human_answer_snapshot, justification: review.self_justification }
      : {
          answer: review.llm_answer_snapshot,
          justification:
            typeof review.llm_justification_snapshot === "string" ? review.llm_justification_snapshot : null,
        };
  return { fieldReviewId: review.id, fieldName: review.field_name, description, a: side("a"), b: side("b") };
}

const QUEUE_FAILED = "Não foi possível carregar a fila de arbitragem";

export default async function ArbitrationRoute({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ viewAsUser?: string }>;
}) {
  const [{ id }, sp, user, supabase] = await Promise.all([
    params,
    searchParams,
    requirePageAuthUser(),
    createSupabaseServer(),
  ]);

  // Fila 100% pessoal: pertence à identidade EFETIVA (impersonação master via
  // ?viewAsUser= ou conta-alias por e-mail vinculado), como no Codificar/Comparação.
  // Com user.id cru, o master "visualizando como" via a própria fila (vazia).
  const access = requireResolvedProjectAccess(
    await getProjectAccessContext(id, user),
  );
  const { queueUserId } = resolveProjectQueueIdentity(access, sp.viewAsUser);

  const [projectRead, assignmentsRead] = await Promise.all([
    supabase.from("projects").select("pydantic_fields").eq("id", id).maybeSingle(),
    fetchAllAfterId<{ id: string; document_id: string }>(() =>
      openArbitrationAssignmentsQuery(supabase, id, queueUserId),
    ),
  ]);
  const project = rowOrThrow("[arbitragem] projeto", projectRead);
  // Leitura que falha derruba a página em vez de abrir a fila vazia, como na
  // auto-revisão (P3).
  const assignments = rowsOrThrow(QUEUE_FAILED, assignmentsRead);

  // Sem repetição: o mesmo documento em dois lotes traria os campos dele duas
  // vezes.
  const docIds = Array.from(
    new Set(assignments.map((a) => a.document_id)),
  );
  const { documents: docs, fieldReviews } = await loadReviewQueueRows(
    supabase,
    docIds,
    (ids) =>
      fetchAllIn<ArbitrationFieldReviewRow>(ids, (chunk) =>
        pendingArbitrationFieldsQuery(
          supabase,
          id,
          queueUserId,
          "id, document_id, field_name, human_answer_snapshot, llm_answer_snapshot, llm_justification_snapshot, self_justification",
        )
          .in("document_id", chunk)
          // A projeção é `string`: o tipo da linha é declarado aqui.
          .returns<ArbitrationFieldReviewRow[]>() as never,
      ),
    // O documento sem campo pendente não entra na fila (filtro abaixo), e o
    // texto dele não precisa trafegar.
    { onlyDocumentsWithReviews: true },
  );

  const descriptions = new Map(
    ((project?.pydantic_fields as PydanticField[] | null) ?? []).map((field) => [field.name, field.description]),
  );
  const docMap = buildReviewQueueDocumentMap<ArbitrationField>(docs);
  for (const review of fieldReviews) {
    docMap.get(review.document_id)?.fields.push(
      buildArbitrationField(review, descriptions.get(review.field_name)),
    );
  }
  const arbitratableDocs: ArbitrationDoc[] = Array.from(docMap.values()).filter((d) => d.fields.length > 0);

  return <ArbitrationPage projectId={id} docs={arbitratableDocs} />;
}
