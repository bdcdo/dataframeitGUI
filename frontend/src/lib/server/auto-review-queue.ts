import "server-only";

import {
  computeAutoReviewCells,
  pendingSelfReviews,
  usesAutoReview,
  type AutoReviewCell,
  type AutoReviewResponse,
  type PendingSelfReview,
} from "@/lib/auto-review-computed";
import { fetchAutoReviewDecisions } from "@/lib/server/auto-review-query";
import { isSubmittedResponse } from "@/lib/compare-version";
import { groupValueEquivalencesByField } from "@/lib/equivalence";
import { awaitingByCoder, coderKey, type CodingTask } from "@/lib/reopened-questions";
import { reviewIsValid, type ValidatableReview } from "@/lib/review-validity";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { fetchAllAfterId, readAllOrThrow, rowOrThrow, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import { fetchLatestResponses } from "@/lib/supabase/fetch-latest-responses";
import type { SupabaseServerClient } from "@/lib/supabase/server";
import type { PydanticField } from "@/lib/types";
import { fetchProjectValueEquivalences } from "@/lib/server/value-equivalence-query";

export interface AutoReviewQueue {
  fields: PydanticField[];
  /** Uma por (documento ativo, campo), na ordem do schema em cada documento. */
  cells: AutoReviewCell[];
  pending: PendingSelfReview[];
  responseById: ReadonlyMap<string, AutoReviewResponse>;
  /**
   * Documentos ativos com codificação enviada e sem geração do LLM (#690): o
   * início de uma rodada arquiva todas, e eles não têm com o que divergir.
   */
  documentsWithoutLlm: number;
}

type ComparisonReview = ValidatableReview & { id: string; document_id: string };

const QUEUE = "Não foi possível carregar a fila de auto-revisão";

/** O recorte da fila: um documento, ou os documentos que a pessoa codificou. */
export type AutoReviewScope = { documentId: string } | { coderId: string };

async function scopeDocumentIds(
  client: SupabaseServerClient,
  projectId: string,
  scope: AutoReviewScope | undefined,
): Promise<string[] | undefined> {
  if (!scope) return undefined;
  if ("documentId" in scope) return [scope.documentId];
  const coded = await readAllOrThrow(QUEUE, fetchAllAfterId<{ id: string; document_id: string }>(() =>
    client
      .from("responses")
      .select("id, document_id")
      .eq("project_id", projectId)
      .eq("respondent_id", scope.coderId)
      .eq("respondent_type", "humano")
      .eq("is_latest", true),
  ));
  return coded.map((response) => response.document_id);
}

/**
 * A fila de auto-revisão do projeto, ou só do recorte, calculada das respostas
 * correntes. Com `coderId`, a fila da pessoa sai completa, porque pendência dela
 * só existe em documento que ela codificou, sem ler as respostas dos outros
 * documentos; `documentsWithoutLlm` conta só o recorte.
 * Lança quando uma leitura falha: a fila sem uma parte dos dados mostraria
 * pendência já decidida, ou nenhuma.
 *
 * Quem chama já resolveu o acesso ao projeto. As decisões saem com a service
 * key porque a RLS esconde de cada pessoa as das outras, e sem elas o campo já
 * decidido por um codificador voltaria à fila do próximo. Elas ficam no
 * servidor: a tela recebe só as do dono da fila.
 */
export async function loadAutoReviewQueue(
  client: SupabaseServerClient,
  projectId: string,
  scope?: AutoReviewScope,
): Promise<AutoReviewQueue> {
  const documentId = scope && "documentId" in scope ? scope.documentId : undefined;
  const [projectRead, documents, responses, reviews, equivalences, decisions, membersRead, reopenedRead] = await Promise.all([
    client.from("projects").select("pydantic_fields, automation_mode, current_round_id").eq("id", projectId).maybeSingle(),
    readAllOrThrow(QUEUE, fetchAllAfterId<{ id: string }>(() =>
      client
        .from("documents")
        .select("id")
        .match({ project_id: projectId, id: documentId })
        .is("excluded_at", null)
        .is("exclusion_pending_at", null),
    )),
    scopeDocumentIds(client, projectId, scope).then((documentIds) =>
      readAllOrThrow(QUEUE, fetchLatestResponses<AutoReviewResponse>(
        client,
        projectId,
        "is_partial, created_at, answers, answer_field_hashes",
        documentIds,
      )),
    ),
    readAllOrThrow(QUEUE, fetchAllAfterId<ComparisonReview>(() =>
      client
        .from("reviews")
        .select("id, document_id, field_name, verdict, chosen_response_id, field_hash")
        .match({ project_id: projectId, document_id: documentId }),
    )),
    readAllOrThrow(QUEUE, fetchProjectValueEquivalences(client, projectId)),
    readAllOrThrow(QUEUE, fetchAutoReviewDecisions(createSupabaseAdmin(), projectId, documentId)),
    client.from("project_members").select("user_id").eq("project_id", projectId),
    readAllOrThrow(QUEUE, fetchAllAfterId<CodingTask & { round_id: string }>(() =>
      client
        .from("assignments")
        .select("id, document_id, user_id, round_id, reopened_fields")
        .match({ project_id: projectId, type: "codificacao", document_id: documentId })
        .neq("reopened_fields", "{}"),
    )),
  ]);
  const project = rowOrThrow(QUEUE, projectRead);
  const members = rowsOrThrow(QUEUE, membersRead);

  const automationMode = project?.automation_mode ?? null;
  const fields = (project?.pydantic_fields ?? []) as PydanticField[];
  const activeDocuments = new Set(documents.map((document) => document.id));
  const active = responses.filter((response) => activeDocuments.has(response.document_id));
  const cells = computeAutoReviewCells({
    automationMode,
    fields,
    responses: active,
    equivalencesByField: groupValueEquivalencesByField(equivalences),
    decisions,
  });
  // Pergunta reaberta: a pessoa responde de novo antes de rever a resposta antiga.
  const awaiting = awaitingByCoder({
    fields, tasks: reopenedRead, currentRoundId: project?.current_round_id ?? null, responses: active,
  });
  return {
    fields,
    cells,
    pending: pendingSelfReviews(
      withoutComparisonVerdict(cells, reviews, fields),
      new Set(members.map((member) => member.user_id)),
    ).filter(
      ({ documentId, fieldName, human }) =>
        !awaiting.get(coderKey(documentId, human?.respondent_id ?? null))?.has(fieldName),
    ),
    responseById: new Map(active.map((response) => [response.id, response])),
    documentsWithoutLlm: usesAutoReview(automationMode) ? countDocumentsWithoutLlm(active) : 0,
  };
}

// O campo que a Comparação já julgou tem gabarito, e a auto-revisão dele não
// mudaria nada. "pular" não julga.
function withoutComparisonVerdict(
  cells: readonly AutoReviewCell[],
  reviews: readonly ComparisonReview[],
  fields: readonly PydanticField[],
): AutoReviewCell[] {
  const fieldByName = new Map(fields.map((field) => [field.name, field]));
  const judged = new Set(
    reviews
      .filter((review) => review.verdict !== "pular" && reviewIsValid(review, fieldByName.get(review.field_name)))
      .map((review) => `${review.document_id}:${review.field_name}`),
  );
  return cells.filter((cell) => !judged.has(`${cell.documentId}:${cell.fieldName}`));
}

function countDocumentsWithoutLlm(responses: readonly AutoReviewResponse[]): number {
  const documentsOf = (type: string) =>
    new Set(
      responses
        .filter((response) => response.respondent_type === type && isSubmittedResponse(response))
        .map((response) => response.document_id),
    );
  return documentsOf("humano").difference(documentsOf("llm")).size;
}
