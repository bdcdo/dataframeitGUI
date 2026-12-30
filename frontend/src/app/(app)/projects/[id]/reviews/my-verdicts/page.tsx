import { Suspense } from "react";
import { createSupabaseServer } from "@/lib/supabase/server";
import { getProjectAccessContext } from "@/lib/auth";
import { requirePageAuthUser } from "@/lib/auth/page-auth";
import { requireResolvedProjectAccess } from "@/lib/project-access";
import { MyVerdictsView } from "@/components/reviews/MyVerdictsView";
import { resolveViewedRespondentId } from "@/lib/reviews/gabarito";
import { buildMyVerdictItems, type MyVerdictReviewRow } from "@/lib/reviews/my-verdicts";
import { latestPerRespondent } from "@/lib/latest-per-respondent";
import { groupBy } from "@/lib/utils";
import { withProfileNames } from "@/lib/respondent-names";
import { fetchProfileNames } from "@/lib/server/respondent-names";
import { fetchActiveDocuments } from "@/lib/supabase/fetch-active-documents";
import { fetchAllAfterId, fetchAllIn, rowOrThrow, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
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
  const [projectRead, rawAccess] = await Promise.all([
    supabase
      .from("projects")
      .select("pydantic_fields")
      .eq("id", id)
      .maybeSingle(),
    getProjectAccessContext(id, user),
  ]);
  const access = requireResolvedProjectAccess(rawAccess);
  const project = rowOrThrow("[my-verdicts] projeto", projectRead);
  const { isCoordinator, userId } = access;

  const viewedRespondentId = resolveViewedRespondentId({
    ownMemberUserId: userId,
    isCoordinator,
    viewAsUser: sp.viewAsUser,
  });

  // Fetch responses for the effective user. Os ids vêm numa leitura à parte,
  // sem `is_latest`: o snapshot do veredito guarda o id da resposta que o
  // árbitro viu, que pode não ser mais a última.
  const [
    myResponsesRead,
    ownResponseIdsRead,
    documentsRead,
    acknowledgmentsRead,
    respondentsRead,
    profileNames,
  ] = await Promise.all([
    fetchAllAfterId(() =>
      supabase
        .from("responses")
        .select("id, document_id, respondent_id, is_partial, created_at, answers")
        .eq("project_id", id)
        .eq("respondent_id", viewedRespondentId)
        .eq("respondent_type", "humano")
        .eq("is_latest", true),
    ),
    fetchAllAfterId(() =>
      supabase
        .from("responses")
        .select("id")
        .eq("project_id", id)
        .eq("respondent_id", viewedRespondentId)
        .eq("respondent_type", "humano"),
    ),
    fetchActiveDocuments(supabase, id),
    fetchAllAfterId(() =>
      supabase
        .from("verdict_acknowledgments")
        .select("id, review_id, status, comment, acknowledged_verdict")
        .eq("respondent_id", viewedRespondentId),
    ),
    // Só o coordenador escolhe de quem ver os vereditos.
    isCoordinator
      ? fetchAllAfterId(() =>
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
  const myResponses = [
    ...groupBy(rowsOrThrow("[my-verdicts] respostas", myResponsesRead), (r) => r.document_id).values(),
  ].flatMap(latestPerRespondent);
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

  // Todas as reviews ou nenhuma: numa leitura cortada, o veredito que vale pode
  // ser justamente o que ficou de fora.
  const reviewsRead = await fetchAllIn(myDocIds, (ids) =>
    supabase
      .from("reviews")
      .select("id, document_id, field_name, verdict, comment, response_snapshot, reviewer_role, decided_at, field_hash, chosen_response_id")
      .eq("project_id", id)
      .in("document_id", ids),
  );
  // Na ordem em que foram dados: o cursor devolve a da PK, que é aleatória.
  const reviews = (rowsOrThrow("[my-verdicts] vereditos", reviewsRead) as MyVerdictReviewRow[]).toSorted(
    (a, b) => Date.parse(a.decided_at) - Date.parse(b.decided_at),
  );
  const documents = rowsOrThrow("[my-verdicts] documentos", documentsRead);
  const acknowledgments = rowsOrThrow("[my-verdicts] ciências", acknowledgmentsRead);

  // Deduplicate respondents
  const respondentsList = [...new Map(
    withProfileNames(rowsOrThrow("[my-verdicts] respondentes", respondentsRead), profileNames)
      .filter((r) => r.respondent_id && r.respondent_id !== userId)
      .map((r) => [r.respondent_id, { id: r.respondent_id as string, name: r.respondent_name || "Anônimo" }]),
  ).values()];

  const verdictItems = buildMyVerdictItems({
    reviews,
    fields,
    myAnswersByDoc: new Map(
      myResponses.map((r) => [r.document_id, r.answers as Record<string, unknown>]),
    ),
    docTitles: new Map(
      documents.map((d) => [d.id, d.title || d.external_id || d.id]),
    ),
    ownResponseIds: new Set(ownResponseIdsRead.data.map((r) => r.id)),
    acknowledgments: new Map(
      acknowledgments.map((a) => [a.review_id, { status: a.status, comment: a.comment, acknowledged_verdict: a.acknowledged_verdict }]),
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
            viewedRespondentId !== userId
              ? viewedRespondentId
              : undefined
          }
        />
      </Suspense>
    </div>
  );
}
