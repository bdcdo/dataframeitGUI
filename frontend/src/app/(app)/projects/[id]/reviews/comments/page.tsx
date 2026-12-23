import {
  createSupabaseServer,
  type SupabaseServerClient,
} from "@/lib/supabase/server";
import { getProjectAccessContext } from "@/lib/auth";
import { requirePageAuthUser } from "@/lib/auth/page-auth";
import { coordinatorGate } from "@/lib/project-access";
import { ReviewCommentsView } from "@/components/stats/ReviewCommentsView";
import type { PydanticField } from "@/lib/types";
import {
  mapReviewComments,
  mapNoteComments,
  mapSuggestionComments,
  mapDifficultyComments,
  mapDuvidaComments,
  mapProjectComments,
  buildOrderedComments,
  type ProjectCommentRow,
  type SuggestionRow,
  type VerdictQuestionRow,
} from "@/lib/reviews/comments-mapper";
import { buildReviewLookupMaps } from "@/lib/reviews/lookup-maps";
import { loadReviewerNames } from "@/lib/server/reviews/reviewer-names";
import { withProfileNames } from "@/lib/respondent-names";
import { fetchProfileNames } from "@/lib/server/respondent-names";
import { fetchAllAfterId, fetchAllIn, readAllOrThrow, rowOrThrow, type PagedRead } from "@/lib/supabase/fetch-all-paged";

// Cada fonte é lida inteira, página a página, e a que falha derruba a aba: sem
// uma delas, comentário some ou item já resolvido reaparece como aberto.
function commentRows<T>(source: string, read: PagedRead<T>): Promise<T[]> {
  return readAllOrThrow(`Não foi possível carregar os comentários (${source})`, read);
}

// Títulos de docs excluídos referenciados por exclusion_requests resolvidas.
async function loadExcludedDocTitles(
  supabase: SupabaseServerClient,
  exclusionRows: readonly ProjectCommentRow[],
  docMap: ReadonlyMap<string, string>,
): Promise<Map<string, string>> {
  const excludedDocIds = exclusionRows.flatMap((c) =>
    c.document_id && !docMap.has(c.document_id) ? [c.document_id] : [],
  );
  const titles = new Map<string, string>();
  if (excludedDocIds.length === 0) return titles;
  const excludedDocs = await commentRows(
    "documentos excluídos",
    fetchAllIn(excludedDocIds, (ids) =>
      supabase.from("documents").select("id, title, external_id").in("id", ids),
    ),
  );
  for (const d of excludedDocs) {
    titles.set(d.id, d.title || d.external_id || d.id);
  }
  return titles;
}

function countWithoutAmbiguities(
  llmResponses: ReadonlyArray<{ llm_ambiguidades: string | null }>,
): number {
  return llmResponses.filter((r) => !r.llm_ambiguidades?.trim()).length;
}

export default async function CommentsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const [{ id }, user, supabase] = await Promise.all([
    params,
    requirePageAuthUser(),
    createSupabaseServer(),
  ]);

  const [
    projectRead,
    reviews,
    documents,
    responsesWithNotes,
    suggestions,
    llmResponses,
    difficultyResolutions,
    projectComments,
    verdictQuestions,
    noteResolutions,
    accessResult,
    profileNames,
  ] = await Promise.all([
    supabase
      .from("projects")
      .select(
        "pydantic_fields, schema_revision",
      )
      .eq("id", id)
      .maybeSingle(),
    commentRows("vereditos", fetchAllAfterId(() =>
      supabase
        .from("reviews")
        .select(
          "id, document_id, field_name, verdict, comment, chosen_response_id, resolved_at, reviewer_id, created_at, response_snapshot, field_hash",
        )
        .eq("project_id", id)
        .not("comment", "is", null),
    )),
    commentRows("documentos", fetchAllAfterId(() =>
      supabase
        .from("documents")
        .select("id, title, external_id")
        .eq("project_id", id)
        .is("excluded_at", null),
    )),
    commentRows("notas", fetchAllAfterId(() =>
      supabase
        .from("responses")
        .select("id, document_id, respondent_id, respondent_type, respondent_name, created_at, notes:justifications->>_notes")
        .eq("project_id", id)
        .eq("respondent_type", "humano")
        .not("justifications->>_notes", "is", null),
    )),
    commentRows("sugestões", fetchAllAfterId(() =>
      supabase
        .from("schema_suggestions")
        .select("id, field_name, suggested_changes, reason, status, resolved_at, created_at, profiles!suggested_by(email, first_name, last_name)")
        .eq("project_id", id),
    )),
    commentRows("respostas do LLM", fetchAllAfterId(() =>
      supabase
        .from("responses")
        .select("id, document_id, respondent_name, created_at, llm_ambiguidades:answers->>llm_ambiguidades")
        .eq("project_id", id)
        .eq("respondent_type", "llm")
        .eq("is_latest", true),
    )),
    commentRows("dificuldades resolvidas", fetchAllAfterId(() =>
      supabase
        .from("difficulty_resolutions")
        .select("id, response_id, resolved_at")
        .eq("project_id", id),
    )),
    commentRows("anotações", fetchAllAfterId(() =>
      supabase
        .from("project_comments")
        .select("id, document_id, field_name, author_id, body, parent_id, resolved_at, resolved_by, created_at, kind, rejected_at, rejected_reason, profiles!author_id(email, first_name, last_name)")
        .eq("project_id", id)
        .is("parent_id", null),
    )),
    commentRows("dúvidas", fetchAllAfterId(() =>
      supabase
        .from("verdict_acknowledgments")
        .select(
          "id, review_id, respondent_id, comment, resolved_at, created_at, acknowledged_verdict, reviews!inner(id, project_id, document_id, field_name, verdict)",
        )
        .eq("status", "questioned")
        .not("comment", "is", null)
        .eq("reviews.project_id", id),
    )),
    commentRows("notas resolvidas", fetchAllAfterId(() =>
      supabase
        .from("note_resolutions")
        .select("id, response_id, resolved_at")
        .eq("project_id", id),
    )),
    getProjectAccessContext(id, user),
    fetchProfileNames(supabase, id),
  ]);

  const project = rowOrThrow("[comments] projeto", projectRead);
  const noteResolvedMap = new Map(
    noteResolutions.map((n) => [n.response_id, n.resolved_at]),
  );

  const fields = (project?.pydantic_fields || []) as PydanticField[];

  const { fieldMap, docMap } = buildReviewLookupMaps(fields, documents);

  // Fetch reviewer and respondent (dúvida author) names
  const reviewerIds = [
    ...new Set([
      ...reviews.flatMap((r) => (r.reviewer_id ? [r.reviewer_id] : [])),
      ...verdictQuestions.flatMap((q) =>
        q.respondent_id ? [q.respondent_id] : [],
      ),
    ]),
  ];
  const schemaBaseline = {
    revision: project?.schema_revision ?? 0,
  };

  // Fail-open em contexto de acesso indisponível (erro transitório de query):
  // não rebaixa um coordenador legítimo a não-coordenador por falha transiente.
  // Seguro aqui porque isCoordinator só liga affordances no ReviewCommentsView
  // (a view não recorta dados por papel) e as mutações por trás delas
  // re-checam via requireCoordinator (fail-closed).
  // NB: ao contrário de config/rounds, o layout-pai reviews/layout.tsx NÃO
  // gateia coordenador (só exige usuário autenticado) — a segurança do
  // fail-open aqui depende inteiramente do affordance-only acima, não de um
  // backstop no layout.
  const isCoordinator = coordinatorGate(accessResult, { failOpen: true });

  const reviewerMap = await loadReviewerNames(supabase, reviewerIds);

  const reviewComments = mapReviewComments(reviews, docMap, fieldMap, reviewerMap);

  const noteComments = mapNoteComments(
    withProfileNames(responsesWithNotes, profileNames),
    docMap,
    noteResolvedMap,
  );

  const suggestionComments = mapSuggestionComments(
    suggestions as unknown as SuggestionRow[],
    fieldMap,
  );

  const resolvedDiffMap = new Map(
    difficultyResolutions.map((d) => [d.response_id, d.resolved_at]),
  );
  const difficultyComments = mapDifficultyComments(
    llmResponses,
    docMap,
    fieldMap,
    resolvedDiffMap,
  );

  const duvidaComments = mapDuvidaComments(
    verdictQuestions as unknown as VerdictQuestionRow[],
    docMap,
    fieldMap,
    reviewerMap,
  );

  const typedProjectComments = projectComments as unknown as ProjectCommentRow[];

  const exclusionRows = typedProjectComments.filter(
    (c) => c.kind === "exclusion_request",
  );
  const noteRows = typedProjectComments.filter(
    (c) => c.kind !== "exclusion_request",
  );

  const excludedDocTitles = await loadExcludedDocTitles(
    supabase,
    exclusionRows,
    docMap,
  );

  const { annotationComments, exclusionComments } = mapProjectComments(
    { exclusionRows, noteRows },
    docMap,
    excludedDocTitles,
    fieldMap,
  );

  const comments = buildOrderedComments({
    reviewComments,
    noteComments,
    difficultyComments,
    duvidaComments,
    annotationComments,
    suggestionComments,
    exclusionComments,
  });

  return (
    <div className="mx-auto max-w-4xl p-6">
      <ReviewCommentsView
        projectId={id}
        comments={comments}
        fields={fields}
        schemaBaseline={schemaBaseline}
        isCoordinator={isCoordinator}
        totalLlmDocs={llmResponses.length}
        llmDocsWithoutAmbiguities={countWithoutAmbiguities(llmResponses)}
      />
    </div>
  );
}
