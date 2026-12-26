import { createSupabaseServer } from "@/lib/supabase/server";
import { getProjectAccessContext } from "@/lib/auth";
import { requirePageAuthUser } from "@/lib/auth/page-auth";
import { coordinatorGate } from "@/lib/project-access";
import { LlmInsightsView } from "@/components/stats/LlmInsightsView";
import { fetchActiveDocuments } from "@/lib/supabase/fetch-active-documents";
import { fetchAllAfterId, fetchAllIn, rowOrThrow, type PagedRead } from "@/lib/supabase/fetch-all-paged";
import { fetchProjectValueEquivalences } from "@/lib/server/value-equivalence-query";
import {
  computeLlmErrorMetrics,
  isMeasurableField,
  type MetricsResponse,
  type MetricsReview,
} from "@/lib/llm-error-metrics";
import { computeAutoReviewCells, usesAutoReview, type AutoReviewResponse } from "@/lib/auto-review-computed";
import { fetchAutoReviewDecisions } from "@/lib/server/auto-review-query";
import { groupValueEquivalencesByField } from "@/lib/equivalence";
import { withProfileNames } from "@/lib/respondent-names";
import { fetchProfileNames } from "@/lib/server/respondent-names";
import type { PydanticField } from "@/lib/types";

import type { ErrorResolutionRow } from "@/lib/error-resolution";

type SupabaseServer = Awaited<ReturnType<typeof createSupabaseServer>>;

/** Uma linha de `responses`, com o que a métrica e a auto-revisão leem dela. */
type InsightsResponse = MetricsResponse & AutoReviewResponse;

// As leituras de dados do projeto, com as colunas explícitas que formam o
// contrato real com `computeLlmErrorMetrics`. Todas paginadas com ordem total:
// ver `fetch-all-paged.ts` para a ordem e o cursor.
function fetchMetricsSources(supabase: SupabaseServer, id: string) {
  return Promise.all([
    // Todas as reviews, de qualquer rodada: quais valem e qual vale por
    // célula a métrica decide pela regra de `review-validity.ts`, que precisa
    // de `field_hash`. Sem o filtro de `chosen_response_id`, que a escolha por
    // célula aplica depois de escolher.
    fetchAllAfterId<MetricsReview>(
      () =>
        supabase
          .from("reviews")
          .select(
            "id, document_id, field_name, verdict, chosen_response_id, comment, reviewer_role, decided_at, field_hash",
          )
          .eq("project_id", id),
    ),
    // Só os documentos ativos: a métrica usa as CHAVES deste conjunto para
    // decidir o que medir, então um documento excluído some da taxa junto com
    // o título. Paginado pelo mesmo motivo das responses — sem isso, acima de
    // 1000 documentos o excedente sairia da métrica sem erro nenhum.
    fetchActiveDocuments(supabase, id),
    fetchAllAfterId<ErrorResolutionRow>(
      () =>
        supabase.rpc("read_error_resolutions", { p_project_id: id }),
    ),
    // `field_hash` vem junto: equivalência de outra versão da pergunta não
    // funde nada.
    fetchProjectValueEquivalences(supabase, id),
    // Fonte de veredito do fluxo de auto-revisão. A RPC desse fluxo grava em
    // `field_reviews` e nunca em `reviews`, então sem esta query os projetos
    // em `automation_mode = 'auto_review_llm'` não teriam taxa nenhuma.
    fetchAutoReviewDecisions(supabase, id),
  ] as const);
}

interface InsightsResponses {
  responses: Awaited<PagedRead<InsightsResponse>>;
  /** Documentos com resposta vigente do LLM, medidos ou não. */
  llmDocIds: Awaited<PagedRead<{ id: string; document_id: string }>>;
}

// As responses que a métrica lê, de todas as rodadas e dos dois tipos de
// respondente: o union-find de equivalência precisa dos dois endpoints de cada
// par, e `chosen_response_id` pode apontar para uma resposta que não é mais
// `is_latest`.
//
// Fora da auto-revisão, a métrica só mede documento com veredito ou com decisão
// gravada, e o conteúdo vem só desses: as respostas do projeto inteiro passavam
// de 50 MB com 5 mil documentos. Na auto-revisão, consenso também conta, e toda
// resposta é lida.
async function fetchInsightsResponses(
  supabase: SupabaseServer,
  id: string,
  automationMode: string | null,
  measuredDocIds: readonly string[],
): Promise<InsightsResponses> {
  const responsesQuery = () =>
    supabase
      .from("responses")
      .select(
        "id, document_id, respondent_type, respondent_id, respondent_name, is_latest, is_partial, answers, justifications, answer_field_hashes, created_at, schema_version_major, schema_version_minor, schema_version_patch",
      )
      .eq("project_id", id);
  if (usesAutoReview(automationMode)) {
    const responses = await fetchAllAfterId<InsightsResponse>(responsesQuery);
    const llm = responses.data.filter((response) => response.respondent_type === "llm" && response.is_latest);
    return { responses, llmDocIds: { data: llm, error: null } };
  }
  const [responses, llmDocIds] = await Promise.all([
    fetchAllIn<InsightsResponse>(measuredDocIds, (ids) => responsesQuery().in("document_id", ids)),
    fetchAllAfterId<{ id: string; document_id: string }>(() =>
      supabase
        .from("responses")
        .select("id, document_id")
        .eq("project_id", id)
        .eq("respondent_type", "llm")
        .eq("is_latest", true),
    ),
  ]);
  return { responses, llmDocIds };
}

// Falha numa fonte não pode virar número: a leitura paginada devolve o
// que já acumulou JUNTO com o erro, então ignorá-lo exibiria uma taxa calculada
// sobre um recorte arbitrário dos dados — ou "0 erros / 0%" sem aviso nenhum.
// Todas são estruturais: sem `documents` a métrica mede zero documento, e sem
// `error_resolutions` erro já resolvido reaparece como aberto.
function firstStructuralError(
  results: ReadonlyArray<{ error: { message: string } | null }>,
): { message: string } | null {
  return results.find((result) => result.error)?.error ?? null;
}

async function loadInsightsData(
  supabase: SupabaseServer,
  id: string,
  user: Awaited<ReturnType<typeof requirePageAuthUser>>,
) {
  const [
    projectRead,
    accessResult,
    profileNames,
    [
      reviewsResult,
      documentsResult,
      errorResolutionsResult,
      equivalencesResult,
      decisionsResult,
    ],
  ] = await Promise.all([
    supabase
      .from("projects")
      .select("pydantic_fields, schema_revision, automation_mode")
      .eq("id", id)
      .maybeSingle(),
    getProjectAccessContext(id, user),
    fetchProfileNames(supabase, id),
    fetchMetricsSources(supabase, id),
  ]);
  const project = rowOrThrow("[llm-insights] projeto", projectRead);
  const { responses: responsesResult, llmDocIds: llmDocIdsResult } = await fetchInsightsResponses(
    supabase,
    id,
    project?.automation_mode ?? null,
    [...reviewsResult.data, ...errorResolutionsResult.data].map((row) => row.document_id),
  );

  return {
    project,
    accessResult,
    responses: withProfileNames(responsesResult.data, profileNames),
    llmDocIds: new Set(llmDocIdsResult.data.map((response) => response.document_id)),
    reviews: reviewsResult.data,
    documents: documentsResult.data,
    errorResolutions: errorResolutionsResult.data,
    equivalences: equivalencesResult.data,
    decisions: decisionsResult.data,
    structuralError: firstStructuralError([
      responsesResult,
      llmDocIdsResult,
      reviewsResult,
      documentsResult,
      errorResolutionsResult,
      equivalencesResult,
      decisionsResult,
    ]),
  };
}

// Documentos que o LLM respondeu e que a métrica ainda não alcançou — o
// rodapé dos cards avisa que a taxa não cobre o projeto inteiro.
function buildSummary(
  llmDocIds: ReadonlySet<string>,
  reviewedEntries: { documentId: string }[],
): { totalLlmDocs: number; unreviewedLlmDocs: number } {
  const measuredDocIds = new Set(reviewedEntries.map((e) => e.documentId));
  return {
    totalLlmDocs: llmDocIds.size,
    unreviewedLlmDocs: [...llmDocIds].filter((id) => !measuredDocIds.has(id)).length,
  };
}

export default async function LlmInsightsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const [{ id }, user, supabase] = await Promise.all([
    params,
    requirePageAuthUser(),
    createSupabaseServer(),
  ]);

  const {
    project,
    accessResult,
    responses,
    llmDocIds,
    reviews,
    documents,
    errorResolutions,
    equivalences,
    decisions,
    structuralError,
  } = await loadInsightsData(supabase, id, user);

  if (structuralError) {
    console.error(
      `[llm-insights] projeto ${id}: leitura incompleta, taxa não calculada —`,
      structuralError.message,
    );
    return (
      <div className="mx-auto max-w-4xl p-6">
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
          <p className="font-medium text-destructive">
            Não foi possível carregar a taxa de erro do LLM agora.
          </p>
          <p className="mt-1 text-muted-foreground">
            Parte dos dados não veio, e uma taxa calculada sobre dados
            incompletos seria enganosa. Isso costuma ser temporário — recarregue
            a página em instantes.
          </p>
        </div>
      </div>
    );
  }

  // Fail-open em contexto de acesso indisponível (erro transitório de query):
  // não rebaixa um coordenador legítimo a não-coordenador por falha transiente.
  // Seguro aqui porque isCoordinator só liga affordances no LlmInsightsView
  // (a view não recorta dados por papel) e as mutações por trás delas
  // re-checam via requireCoordinator (fail-closed).
  // NB: ao contrário de config/rounds, o layout-pai reviews/layout.tsx NÃO
  // gateia coordenador (só exige usuário autenticado) — a segurança do
  // fail-open aqui depende inteiramente do affordance-only acima, não de um
  // backstop no layout.
  const isCoordinator = coordinatorGate(accessResult, { failOpen: true });

  const allFields = (project?.pydantic_fields || []) as PydanticField[];
  const schemaBaseline = {
    revision: project?.schema_revision ?? 0,
  };

  const { errors, reviewedEntries, lapsedDecisions } = computeLlmErrorMetrics({
    fields: allFields,
    documentTitles: new Map(
      documents.map((d) => [d.id, d.title || d.external_id || d.id]),
    ),
    responses,
    reviews,
    autoReviewCells: computeAutoReviewCells({
      automationMode: project?.automation_mode ?? null,
      fields: allFields,
      responses: responses.filter((response) => response.is_latest),
      equivalencesByField: groupValueEquivalencesByField(equivalences),
      decisions,
    }),
    equivalences,
    errorResolutions: new Map(
      errorResolutions.map((r) => [
        `${r.document_id}:${r.field_name}`,
        r,
      ]),
    ),
  });

  const summary = buildSummary(llmDocIds, reviewedEntries);

  // O dropdown de filtro por campo lista exatamente os campos que a métrica
  // mede — mesmo predicado, não uma cópia dele (um campo `human_only` no filtro
  // seria uma opção que nunca casa com erro nenhum).
  const visibleFields = allFields.filter((f) => isMeasurableField(f));

  return (
    <div className="mx-auto max-w-4xl p-6">
      <LlmInsightsView
        projectId={id}
        errors={errors}
        reviewedEntries={reviewedEntries}
        lapsedDecisions={lapsedDecisions}
        fields={visibleFields}
        schemaEditor={{ fields: allFields, baseline: schemaBaseline }}
        isCoordinator={isCoordinator}
        canResolve={accessResult.status === "resolved" && accessResult.canResolve}
        summary={summary}
      />
    </div>
  );
}
