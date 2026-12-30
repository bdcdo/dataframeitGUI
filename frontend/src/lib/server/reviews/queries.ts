import { buildFieldHashMap } from "@/lib/answer-staleness";
import { computeAutoReviewCells } from "@/lib/auto-review-computed";
import { groupValueEquivalencesByField } from "@/lib/equivalence";
import { assembleExport } from "@/lib/export/assemble";
import { gabaritoMinResponses } from "@/lib/min-responses";
import { fetchAutoReviewDecisions } from "@/lib/server/auto-review-query";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PydanticField } from "@/lib/types";
import { buildReviewLookupMaps } from "@/lib/reviews/lookup-maps";
import {
  gabaritoReviews,
  type ReviewComputationContext,
  type ReviewResponseRow,
  type ReviewRow,
} from "@/lib/reviews/gabarito";
import { fetchActiveDocuments, type ActiveDocumentRow } from "@/lib/supabase/fetch-active-documents";
import { fetchAllAfterId, readAllOrThrow, type PagedRead } from "@/lib/supabase/fetch-all-paged";
import { fetchLatestResponses } from "@/lib/supabase/fetch-latest-responses";
import type { ErrorResolutionRow } from "@/lib/error-resolution";
import { loadReviewerNames } from "@/lib/server/reviews/reviewer-names";
import { fetchProjectValueEquivalences } from "@/lib/server/value-equivalence-query";
import { latestPerRespondent } from "@/lib/latest-per-respondent";
import { isHumanField } from "@/lib/pydantic-field";
import { projectSchemaVersion } from "@/lib/compare-version";
import { respondentDisplayName } from "@/lib/respondent-names";
import { groupBy } from "@/lib/utils";
import { fetchProfileNames } from "@/lib/server/respondent-names";

// Metade das linhas renderizaria um Gabarito com cara de completo.
function gabaritoRows<T>(read: PagedRead<T>, what: string): Promise<T[]> {
  return readAllOrThrow(`Não foi possível carregar ${what}`, read);
}

// As tabelas são lidas inteiras, página a página: o PostgREST corta cada
// resposta em `max_rows` sem erro, e um `.limit()` acima disso não muda o corte.
export async function fetchReviewBaseData(
  supabase: SupabaseClient,
  projectId: string,
  /**
   * Conta `consensusCells`. Só para a coordenação: é ela que exporta, e a RLS
   * esconde dos demais as decisões de auto-revisão alheias, que a conta tomaria
   * por consenso.
   */
  countConsensus = false,
): Promise<ReviewComputationContext & {
  /** `ExportDataset.consensusCells`: o que o arquivo dá por decidido e nenhum veredito mostra na tela. */
  consensusCells: number;
}> {
  const reviewsRead = gabaritoRows(
    fetchAllAfterId<ReviewRow>(() =>
      supabase
        .from("reviews")
        .select(
          "id, document_id, field_name, verdict, chosen_response_id, comment, reviewer_id, reviewer_role, decided_at, field_hash",
        )
        .eq("project_id", projectId),
    ),
    "as revisões",
  );
  const [
    { data: project, error: projectError },
    responses,
    reviews,
    documents,
    errorResolutions,
    equivalences,
    profileNames,
    reviewerNames,
    decisions,
    pendingExclusions,
  ] = await Promise.all([
    supabase
      .from("projects")
      .select("pydantic_fields, schema_version_major, schema_version_minor, schema_version_patch, created_by, automation_mode, min_responses_for_comparison")
      .eq("id", projectId)
      .single(),
    gabaritoRows(
      fetchLatestResponses<ReviewResponseRow>(
        supabase,
        projectId,
        "respondent_name, answers, justifications, schema_version_major, schema_version_minor, schema_version_patch, answer_field_hashes, is_partial, created_at",
      ),
      "as respostas",
    ),
    reviewsRead,
    gabaritoRows(fetchActiveDocuments(supabase, projectId), "os documentos"),
    gabaritoRows(
      fetchAllAfterId<ErrorResolutionRow>(() => supabase.rpc("read_error_resolutions", { p_project_id: projectId })),
      "as decisões",
    ),
    gabaritoRows(fetchProjectValueEquivalences(supabase, projectId), "as equivalências"),
    fetchProfileNames(supabase, projectId),
    reviewsRead.then((rows) => loadReviewerNames(supabase, rows.map((row) => row.reviewer_id))),
    countConsensus ? gabaritoRows(fetchAutoReviewDecisions(supabase, projectId), "as decisões da auto-revisão") : [],
    // O arquivo mantém o documento até a exclusão ser confirmada, e a tela não.
    countConsensus
      ? gabaritoRows(
          fetchAllAfterId<ActiveDocumentRow>(() =>
            supabase
              .from("documents")
              .select("id, title, external_id")
              .eq("project_id", projectId)
              .is("excluded_at", null)
              .not("exclusion_pending_at", "is", null),
          ),
          "os documentos",
        )
      : [],
  ]);
  const fields = (project?.pydantic_fields || []) as PydanticField[];
  const projectVersion = projectSchemaVersion(project ?? {});

  const { fieldMap, docMap } = buildReviewLookupMaps(fields, documents);
  const currentFieldHashes = buildFieldHashMap(fields);

  // Sem o projeto não há schema, e todo veredito sairia como de campo removido.
  if (projectError) throw new Error(`Não foi possível carregar o projeto: ${projectError.message}`, { cause: projectError });

  const responsesByDoc = new Map<string, ReviewResponseRow[]>();
  for (const [documentId, rows] of groupBy(responses, (r) => r.document_id)) {
    responsesByDoc.set(
      documentId,
      latestPerRespondent(rows).map((r) => ({ ...r, respondent_name: respondentDisplayName(r, profileNames) })),
    );
  }
  // O cursor devolve as respostas na ordem da PK, que é aleatória. A ordem
  // dos respondentes de cada documento na tela segue a de gravação, por
  // instante e não pelo texto do timestamp, como em `pickCellReview`.
  for (const list of responsesByDoc.values()) {
    list.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || (a.id < b.id ? -1 : 1));
  }

  const uniqueReviews = gabaritoReviews(reviews, fieldMap, equivalences, reviewerNames);

  // Pela montagem do próprio export, com as opções no padrão, para a tela e o
  // arquivo não contarem consenso por regras diferentes.
  const consensusCells = !countConsensus ? 0 : assembleExport({
    projectName: "",
    fields,
    minResponses: gabaritoMinResponses(project?.automation_mode, project?.min_responses_for_comparison),
    documents: [...documents, ...pendingExclusions].map((doc) => ({ ...doc, created_at: "", metadata: null })),
    responses,
    reviews,
    errorResolutions,
    equivalences,
    autoReviewCells: computeAutoReviewCells({
      automationMode: project?.automation_mode ?? null,
      fields,
      responses,
      equivalencesByField: groupValueEquivalencesByField(equivalences),
      decisions,
    }),
  }).consensusCells;

  const comparableFields = fields.filter(isHumanField);

  return {
    fields,
    comparableFields,
    projectVersion,
    currentFieldHashes,
    fieldMap,
    docMap,
    responsesByDoc,
    uniqueReviews,
    errorResolutions,
    consensusCells,
  };
}
