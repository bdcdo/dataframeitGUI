import { Suspense } from "react";
import { createSupabaseServer } from "@/lib/supabase/server";
import { getProjectAccessContext } from "@/lib/auth";
import { requirePageAuthUser } from "@/lib/page-auth";
import { requireResolvedProjectAccess } from "@/lib/project-access";
import { MyVerdictsView } from "@/components/reviews/MyVerdictsView";
import { resolveViewedRespondentId } from "@/lib/reviews/queries";
import { buildMyVerdictItems, type MyVerdictReviewRow } from "@/lib/reviews/my-verdicts";
import { fetchProfileNames, withProfileNames } from "@/lib/respondent-names";
import { fetchAllAfterId, fetchByDocumentChunks, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import type { PydanticField } from "@/lib/types";

export type { VerdictItem } from "@/lib/reviews/my-verdicts";

export default async function MyVerdictsPage({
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

  // Project fields + papel do usuario. isCoordinator vem de
  // getProjectAccessContext (request-scoped via cache()) — reaproveita a
  // leitura project+membership ja feita pelo layout pai e cobre isMaster.
  // Fail-CLOSED aqui (ao contrario de comments/llm-insights): isCoordinator
  // gateia viewAsUser, que le o gabarito de OUTRO respondente. A policy RLS
  // "Members view responses" deixa qualquer membro ler todas as responses (nao
  // filtra por respondent_id), entao o recorte por viewedRespondentId e so
  // aplicacional — fail-open exporia gabarito de terceiros em erro transitorio.
  const [{ data: project }, rawAccess] = await Promise.all([
    supabase
      .from("projects")
      .select("pydantic_fields")
      .eq("id", id)
      .single(),
    getProjectAccessContext(id, user),
  ]);
  const access = requireResolvedProjectAccess(rawAccess);
  const { isCoordinator, memberUserId } = access;

  const viewedRespondentId = resolveViewedRespondentId({
    ownMemberUserId: memberUserId,
    isCoordinator,
    viewAsUser: sp.viewAsUser,
  });

  // Fetch responses for the effective user. Os ids vêm numa leitura à parte,
  // sem `is_latest`: o snapshot do veredito guarda o id da resposta que o
  // árbitro viu, que pode não ser mais a última.
  const [myResponsesRead, ownResponseIdsRead] = await Promise.all([
    fetchAllAfterId<{ id: string; document_id: string; answers: Record<string, unknown> }>(() =>
      supabase
        .from("responses")
        .select("id, document_id, answers")
        .eq("project_id", id)
        .eq("respondent_id", viewedRespondentId)
        .eq("respondent_type", "humano")
        .eq("is_latest", true),
    ),
    fetchAllAfterId<{ id: string }>(() =>
      supabase
        .from("responses")
        .select("id")
        .eq("project_id", id)
        .eq("respondent_id", viewedRespondentId)
        .eq("respondent_type", "humano"),
    ),
  ]);
  const myResponses = rowsOrThrow("MyVerdictsPage: leitura das respostas", myResponsesRead);
  // A tela segue usável sem os ids: a resposta do próprio respondente só
  // aparece repetida em "Outras respostas".
  if (ownResponseIdsRead.error) {
    console.error(
      "MyVerdictsPage: leitura dos ids das respostas do respondente falhou",
      ownResponseIdsRead.error.message,
    );
  }

  const fields = (project?.pydantic_fields || []) as PydanticField[];

  // Get document IDs where I have responses
  const myDocIds = [...new Set(myResponses.map((r) => r.document_id))];
  if (myDocIds.length === 0) {
    return (
      <div className="mx-auto max-w-4xl p-6">
        <p className="py-12 text-center text-sm text-muted-foreground">
          Nenhuma resposta submetida ainda.
        </p>
      </div>
    );
  }

  // Fetch reviews for those documents + document titles + my acknowledgments + respondents (for coordinator)
  const [
    reviewsRead,
    documentsRead,
    acknowledgmentsRead,
    respondentsRead,
    profileNames,
  ] = await Promise.all([
    // Todas as reviews ou nenhuma: numa leitura cortada, o veredito que vale
    // pode ser justamente o que ficou de fora.
    fetchByDocumentChunks(myDocIds, (ids) =>
      fetchAllAfterId<MyVerdictReviewRow>(() =>
        supabase
          .from("reviews")
          .select("id, document_id, field_name, verdict, comment, response_snapshot, reviewer_role, decided_at, field_hash, chosen_response_id")
          .eq("project_id", id)
          .in("document_id", ids),
      ),
    ),
    fetchByDocumentChunks(myDocIds, (ids) =>
      fetchAllAfterId<{ id: string; title: string | null; external_id: string | null }>(() =>
        supabase
          .from("documents")
          .select("id, title, external_id")
          .in("id", ids)
          .is("excluded_at", null)
          .is("exclusion_pending_at", null),
      ),
    ),
    fetchAllAfterId<{ id: string; review_id: string; status: string; comment: string | null; acknowledged_verdict: string | null }>(() =>
      supabase
        .from("verdict_acknowledgments")
        .select("id, review_id, status, comment, acknowledged_verdict")
        .eq("respondent_id", viewedRespondentId),
    ),
    isCoordinator
      ? fetchAllAfterId<{ id: string; respondent_id: string | null; respondent_type: string; respondent_name: string | null }>(() =>
          supabase
            .from("responses")
            .select("id, respondent_id, respondent_type, respondent_name")
            .eq("project_id", id)
            .eq("respondent_type", "humano")
            .eq("is_latest", true),
        )
      : { data: [], error: null },
    isCoordinator ? fetchProfileNames(supabase, id) : new Map<string, string>(),
  ]);

  // Deduplicate respondents
  const respondentsList = [...new Map(
    withProfileNames(rowsOrThrow("MyVerdictsPage: leitura dos respondentes", respondentsRead), profileNames)
      .filter((r) => r.respondent_id && r.respondent_id !== memberUserId)
      .map((r) => [r.respondent_id, { id: r.respondent_id as string, name: r.respondent_name || "Anônimo" }]),
  ).values()];

  const verdictItems = buildMyVerdictItems({
    reviews: rowsOrThrow("MyVerdictsPage: leitura dos vereditos", reviewsRead),
    fields,
    myAnswersByDoc: new Map(
      myResponses.map((r) => [r.document_id, r.answers]),
    ),
    docTitles: new Map(
      rowsOrThrow("MyVerdictsPage: leitura dos documentos", documentsRead)
        .map((d) => [d.id, d.title || d.external_id || d.id]),
    ),
    ownResponseIds: new Set(ownResponseIdsRead.data.map((r) => r.id)),
    acknowledgments: new Map(
      rowsOrThrow("MyVerdictsPage: leitura dos reconhecimentos", acknowledgmentsRead)
        .map((a) => [a.review_id, { status: a.status, comment: a.comment, acknowledged_verdict: a.acknowledged_verdict }]),
    ),
  });

  return (
    <div className="mx-auto max-w-6xl p-6">
      <Suspense fallback={<div className="text-sm text-muted-foreground">Carregando…</div>}>
        <MyVerdictsView
          projectId={id}
          items={verdictItems}
          fields={fields}
          isCoordinator={isCoordinator}
          respondents={respondentsList}
          currentViewUserId={
            viewedRespondentId !== memberUserId
              ? viewedRespondentId
              : undefined
          }
        />
      </Suspense>
    </div>
  );
}
