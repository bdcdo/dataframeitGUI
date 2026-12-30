"use server";

// Server action do export completo (documentos, respostas e gabarito, com as
// colunas originais do CSV). Só exports async vivem aqui —
// export síncrono em módulo "use server" quebra o deploy silenciosamente e nenhum
// gate local pega (lição do PR #412); a montagem pura mora em lib/export/assemble.
import { createSupabaseServer } from "@/lib/supabase/server";
import { requireCoordinator } from "@/lib/auth";
import type { PydanticField } from "@/lib/types";
import { fetchAllAfterId } from "@/lib/supabase/fetch-all-paged";
import { fetchLatestResponses } from "@/lib/supabase/fetch-latest-responses";
import { serverErrorCopy } from "@/lib/server-error";
import type { ErrorResolutionRow } from "@/lib/error-resolution";
import { fetchProjectValueEquivalences } from "@/lib/server/value-equivalence-query";
import { computeAutoReviewCells } from "@/lib/auto-review-computed";
import { fetchAutoReviewDecisions } from "@/lib/server/auto-review-query";
import { gabaritoMinResponses } from "@/lib/min-responses";
import { groupValueEquivalencesByField } from "@/lib/equivalence";
import { withProfileNames } from "@/lib/respondent-names";
import { readProfileNames } from "@/lib/server/respondent-names";
import { readReviewerNames } from "@/lib/server/reviews/reviewer-names";
import {
  assembleExport,
  type ExportDataset,
  type ExportDocument,
  type ExportResponse,
  type ExportReview,
} from "@/lib/export/assemble";

export type GetExportDatasetResult = ExportDataset | { error: string };

export interface ExportOptions {
  /** Ver `AssembleInput.fillFromLlm`. */
  fillFromLlm?: boolean;
  /** Ver `AssembleInput.includeDrafts`. */
  includeDrafts?: boolean;
}

// Erro de leitura do Postgres: o texto vai para o log, e o toast recebe esta
// copy (#502).
const EXPORT_READ_FAILED = "Não foi possível carregar os dados da exportação. Tente novamente.";

// Retorna o conjunto completo do projeto (documentos + respostas + gabarito)
// já montado como planilhas de strings. Gate coordinator-only (fail-closed);
// lê documents.metadata APENAS aqui, nunca na listagem da página. As queries
// são paralelas e usam colunas explícitas (regras de performance do
// CLAUDE.md).
export async function getExportDataset(
  projectId: string,
  options: ExportOptions = {},
): Promise<GetExportDatasetResult> {
  const gate = await requireCoordinator(
    projectId,
    "Apenas coordenadores podem exportar os dados do projeto."
  );
  if (!gate.ok) return { error: gate.error };

  const supabase = await createSupabaseServer();

  const reviewsRead = fetchAllAfterId<ExportReview>(() =>
    supabase
      .from("reviews")
      .select("id, document_id, field_name, verdict, comment, reviewer_role, decided_at, field_hash, chosen_response_id, reviewer_id")
      .eq("project_id", projectId),
  );
  const [
    { data: project, error: projectError },
    { data: documents, error: documentsError },
    { data: pdfTexts, error: pdfTextsError },
    { data: responses, error: responsesError },
    { data: reviews, error: reviewsError },
    { data: errorResolutions, error: resolutionsError },
    { data: equivalences, error: equivalencesError },
    { data: comparisons, error: comparisonsError },
    { data: profileNames, error: profileNamesError },
    { data: reviewerNames, error: reviewerNamesError },
    { data: decisions, error: decisionsError },
    { data: rounds, error: roundsError },
  ] = await Promise.all([
    supabase
      .from("projects")
      .select("name, pydantic_fields, min_responses_for_comparison, automation_mode, current_round_id")
      .eq("id", projectId)
      .single(),
    // Base exportada: documentos não excluídos. Exclusão apenas pendente
    // (exclusion_pending_at) continua na base até ser confirmada. Paginado para
    // não truncar em projetos grandes (ver fetch-all-paged.ts).
    fetchAllAfterId<ExportDocument>(() =>
      supabase
        .from("documents")
        .select("id, external_id, title, created_at, metadata")
        .eq("project_id", projectId)
        .is("excluded_at", null),
    ),
    // O texto do CSV já vem em `metadata`; o do PDF só existe em `text`.
    fetchAllAfterId<{ id: string; text: string }>(() =>
      supabase
        .from("documents")
        .select("id, text")
        .eq("project_id", projectId)
        .not("pdf_hash", "is", null)
        .is("excluded_at", null),
    ),
    // `is_partial` marca o rascunho (`AssembleInput.includeDrafts`); sem a
    // coluna, toda resposta contaria como rascunho.
    fetchLatestResponses<ExportResponse>(supabase, projectId, "respondent_name, answers, answer_field_hashes, is_partial, created_at"),
    reviewsRead,
    fetchAllAfterId<ErrorResolutionRow>(() => supabase.rpc("read_error_resolutions", { p_project_id: projectId })),
    // `field_hash` vem junto: equivalência de outra versão da pergunta não
    // funde nada.
    fetchProjectValueEquivalences(supabase, projectId),
    // Atribuições de comparação de todas as rodadas: a rodada atual vem na
    // leitura do projeto, que corre em paralelo, e o recorte é feito abaixo.
    // Status não filtra: aberta ou concluída, a divergência tem quem a arbitre.
    fetchAllAfterId<{ id: string; document_id: string; round_id: string }>(() =>
      supabase
        .from("assignments")
        .select("id, document_id, round_id")
        .eq("project_id", projectId)
        .eq("type", "comparacao"),
    ),
    readProfileNames(supabase, projectId),
    reviewsRead.then(({ data, error }) =>
      error ? { data: new Map<string, string>(), error } : readReviewerNames(supabase, data.map((review) => review.reviewer_id)),
    ),
    fetchAutoReviewDecisions(supabase, projectId),
    fetchAllAfterId<{ id: string; label: string }>(() =>
      supabase.from("rounds").select("id, label").eq("project_id", projectId),
    ),
  ]);

  const error = [
    projectError,
    documentsError,
    pdfTextsError,
    responsesError,
    reviewsError,
    resolutionsError,
    equivalencesError,
    comparisonsError,
    profileNamesError,
    reviewerNamesError,
    decisionsError,
    roundsError,
  ].find(Boolean);
  if (error) return { error: serverErrorCopy("[export] leitura falhou", error, { generic: EXPORT_READ_FAILED }) };
  if (!project) return { error: "Projeto não encontrado." };

  const fields = (project.pydantic_fields || []) as PydanticField[];

  // Projeto sem rodada atual não tem como dizer quem foi atribuído: sem o
  // conjunto, a montagem mantém "aguarda arbitragem".
  const currentRound = project.current_round_id;
  const comparedDocumentIds = currentRound
    ? new Set(comparisons.filter((a) => a.round_id === currentRound).map((a) => a.document_id))
    : undefined;

  // documents/responses/reviews já são arrays (as leituras paginadas nunca devolvem null).
  return assembleExport({
    projectName: project.name || "Projeto",
    fields,
    minResponses: gabaritoMinResponses(project.automation_mode, project.min_responses_for_comparison),
    documents,
    pdfTexts: new Map(pdfTexts.map(({ id, text }) => [id, text])),
    // A mesma pessoa saía sob dois nomes (e-mail e nome) conforme a data de
    // cada gravação (#622).
    responses: withProfileNames(responses, profileNames),
    reviews,
    reviewerNames,
    errorResolutions,
    equivalences,
    autoReviewCells: computeAutoReviewCells({
      automationMode: project.automation_mode,
      fields,
      responses,
      equivalencesByField: groupValueEquivalencesByField(equivalences),
      decisions,
    }),
    comparedDocumentIds,
    roundLabels: new Map(rounds.map(({ id, label }) => [id, label])),
    // O argumento chega do cliente: só o `true` literal liga as opções.
    fillFromLlm: options.fillFromLlm === true,
    includeDrafts: options.includeDrafts === true,
  });
}
