import { Suspense } from "react";
import { createSupabaseServer, type SupabaseServerClient } from "@/lib/supabase/server";
import {
  getProjectAccessContext,
  resolveProjectQueueIdentity,
} from "@/lib/auth";
import { requirePageAuthUser } from "@/lib/auth/page-auth";
import { requireResolvedProjectAccess } from "@/lib/project-access";
import { CodingPage } from "@/components/coding/CodingPage";
import { sanitizeStoredAnswers } from "@/lib/response-snapshot";
import { responseVersion } from "@/lib/server/response-version";
import { sortByAssignmentStatus } from "@/lib/coding-sort";
import { byUploadOrder } from "@/lib/document-order";
import { fetchAllAfterId, rowOrThrow, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import { awaitingQuestions, storedCoding } from "@/lib/reopened-questions";
import { isHumanField } from "@/lib/pydantic-field";
import type {
  AnswerFieldHashes,
  Document,
  Assignment,
  PydanticField,
  Round,
} from "@/lib/types";
import {
  classifyDocStatus,
  getCurrentRoundDescriptor,
  resolveRoundFilter,
  CURRENT_FILTER_VALUE,
  type RoundContext,
  type ResponseRoundFields,
  type DocRoundStatus,
} from "@/lib/rounds";

// As atribuições de codificação e as respostas da pessoa na rodada.
async function loadCodingQueue(
  supabase: SupabaseServerClient,
  projectId: string,
  userId: string,
  roundId: string | null,
) {
  const round = roundId ?? "00000000-0000-0000-0000-000000000000";
  const [assignmentsRead, responsesRead] = await Promise.all([
    fetchAllAfterId(() =>
      supabase
        .from("assignments")
        // Sem `text`: a fila é metadado. O texto do documento aberto vem por
        // `getDocumentText` (ver `AssignedCodingView`). Trazê-lo aqui serializava
        // o texto de TODOS os atribuídos no payload RSC e respondia por 126s dos
        // 214s de CPU de query medidos em produção em 2026-08-20.
        .select("id, status, document_id, round_id, reopened_fields, documents!inner(id, external_id, title, created_at)")
        .eq("project_id", projectId)
        .eq("user_id", userId)
        .eq("type", "codificacao")
        .eq("round_id", round)
        .is("documents.excluded_at", null),
    ),
    fetchAllAfterId(() =>
      supabase
        .from("responses")
        .select(
          "id, document_id, answers, answer_field_hashes, justifications, round_id, schema_version_major, schema_version_minor, schema_version_patch, is_partial, is_latest, updated_at",
        )
        .eq("project_id", projectId)
        .eq("respondent_id", userId)
        // Resposta de LLM tem respondent_id NULL; o filtro explícito alinha com
        // saveResponse.
        .eq("respondent_type", "humano")
        .eq("round_id", round),
    ),
  ]);
  const assignments = rowsOrThrow("[code] atribuições", assignmentsRead);
  const responses = rowsOrThrow("[code] respostas", responsesRead);
  return { assignments, responses };
}

// Separa os pedidos de exclusão pendentes entre os da própria pessoa e os alheios.
function splitPendingExclusions(
  requests: { document_id: string | null; author_id: string | null; body: string }[],
  ownUserIds: ReadonlySet<string>,
) {
  const pendingExclusionByDoc: Record<string, string> = {};
  const pendingByOthers = new Set<string>();
  for (const pc of requests) {
    if (!pc.document_id) continue;
    // Sob viewAsUser, o pedido do pesquisador observado também é "próprio"
    // para efeito de exibição: sem o id da fila em `ownUserIds`, o doc sumiria
    // da fila dele em vez de aparecer bloqueado com opção de desfazer.
    if (pc.author_id && ownUserIds.has(pc.author_id)) {
      pendingExclusionByDoc[pc.document_id] = pc.body as string;
    } else {
      pendingByOthers.add(pc.document_id);
    }
  }
  return { pendingExclusionByDoc, pendingByOthers };
}

// Por documento, a resposta e quando ela foi salva (`updated_at`), que alimenta a
// ordenação "codificados recentemente" (#108). Dado antigo pode ter
// duas respostas do mesmo documento na rodada: vale a vigente, que é a que o envio
// substitui, e, sem nenhuma, a mais recente.
function indexResponses(
  responses: Awaited<ReturnType<typeof loadCodingQueue>>["responses"],
) {
  const responseByDoc = new Map<
    string,
    ResponseRoundFields & {
      answers: Record<string, unknown>;
      answer_field_hashes: AnswerFieldHashes;
      justifications: Record<string, unknown> | null;
      is_latest: boolean;
    }
  >();
  const codedAtByDoc: Record<string, string> = {};
  const currentLast = responses.toSorted(
    (a, b) =>
      Number(a.is_latest) - Number(b.is_latest) ||
      ((a.updated_at ?? "") < (b.updated_at ?? "") ? -1 : 1),
  );
  for (const r of currentLast) {
    responseByDoc.set(r.document_id, {
      answers: (r.answers as Record<string, unknown>) ?? {},
      answer_field_hashes: r.answer_field_hashes as AnswerFieldHashes,
      justifications: (r.justifications as Record<string, unknown> | null) ?? null,
      round_id: r.round_id,
      schema_version_major: r.schema_version_major,
      schema_version_minor: r.schema_version_minor,
      schema_version_patch: r.schema_version_patch,
      is_partial: r.is_partial,
      is_latest: r.is_latest,
    });
    if (r.updated_at) codedAtByDoc[r.document_id] = r.updated_at;
  }
  return { responseByDoc, codedAtByDoc };
}

// Por documento reaberto, a resposta anterior de cada pergunta que espera outra.
function reopenedAnswersByDoc(
  fields: PydanticField[],
  assignments: readonly { document_id: string; reopened_fields: string[] }[],
  responseByDoc: ReturnType<typeof indexResponses>["responseByDoc"],
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    assignments.flatMap(({ document_id, reopened_fields }) => {
      const response = responseByDoc.get(document_id);
      const awaiting = response ? awaitingQuestions(fields, storedCoding(response), reopened_fields) : [];
      if (!response || awaiting.length === 0) return [];
      return [[document_id, Object.fromEntries(awaiting.map((name) => [name, response.answers[name] ?? null]))]];
    }),
  );
}

export default async function CodePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ viewAsUser?: string; round?: string }>;
}) {
  const [{ id }, sp, user] = await Promise.all([
    params,
    searchParams,
    requirePageAuthUser(),
  ]);

  // Impersonação master (viewAsUser) tem precedência sobre a própria conta.
  // resolveProjectQueueIdentity é a fonte única dessa precedência, compartilhada
  // com Comparação e Arbitragem.
  const access = requireResolvedProjectAccess(
    await getProjectAccessContext(id, user),
  );
  // `ownMemberUserId` é quem ESCREVE; `queueUserId` é só a fila exibida. O
  // rascunho local se chaveia pelo primeiro — chavear pelo observado faria o
  // master, sob impersonação, depositar trabalho no slot da pesquisadora.
  const { ownMemberUserId, queueUserId, isImpersonating } =
    resolveProjectQueueIdentity(access, sp.viewAsUser);
  const roundParam = sp.round ?? CURRENT_FILTER_VALUE;

  const supabase = await createSupabaseServer();

  const [projectRead, roundsRead, pendingExclusionsRead] = await Promise.all([
    supabase
      .from("projects")
      .select(
        "pydantic_fields, current_round_id, out_of_scope_enabled",
      )
      .eq("id", id)
      .maybeSingle(),
    supabase
      .from("rounds")
      .select("id, project_id, label, created_at")
      .eq("project_id", id)
      .order("created_at", { ascending: true }),
    // Sinalizações "fora do escopo" pendentes do projeto: as do próprio
    // usuário mantêm o doc na fila (bloqueado, com opção de desfazer);
    // as de outros escondem o doc até o coordenador decidir.
    fetchAllAfterId(() =>
      supabase
        .from("project_comments")
        .select("id, document_id, author_id, body")
        .eq("project_id", id)
        .eq("kind", "exclusion_request")
        .is("resolved_at", null)
        .is("rejected_at", null),
    ),
  ]);
  // Sem a rodada, a fila abriria vazia, como se não houvesse trabalho.
  const project = rowOrThrow("[code] projeto", projectRead);
  const rounds = rowsOrThrow("[code] rodadas", roundsRead);
  const pendingExclusions = rowsOrThrow("[code] pedidos de exclusão", pendingExclusionsRead);

  const ctx: RoundContext = {
    strategy: "manual",
    currentRoundId: project?.current_round_id ?? null,
    currentVersion: { major: 0, minor: 0, patch: 0 },
    rounds: rounds as Round[],
  };
  const roundsById = new Map(ctx.rounds.map((r) => [r.id, r]));
  const { key: currentRoundKey, label: currentRoundLabel } =
    getCurrentRoundDescriptor(ctx, roundsById);
  const effectiveRound = resolveRoundFilter(roundParam, ctx, currentRoundKey, []);
  const selectedRoundId =
    effectiveRound === CURRENT_FILTER_VALUE ? ctx.currentRoundId : effectiveRound;

  const { assignments, responses } = await loadCodingQueue(supabase, id, queueUserId, selectedRoundId);

  const { pendingExclusionByDoc, pendingByOthers } = splitPendingExclusions(
    pendingExclusions,
    new Set([user.id, queueUserId]),
  );

  // A ordem da fila é decidida aqui, não no `ORDER BY`: ver
  // `sortByAssignmentStatus`, que mantém a ordem do envio entre documentos do
  // mesmo estado. Esta é a ordem que o modo "Ordem de atribuição"
  // preserva (`?sort=default`) e a base sobre a qual "Codificados recentemente"
  // reordena no cliente.
  const allDocuments = sortByAssignmentStatus(
    assignments
      .map((a) => ({
        ...(a.documents as unknown as Document),
        assignment: { id: a.id, status: a.status } as Pick<Assignment, "id" | "status">,
      }))
      .toSorted(byUploadOrder)
      // Doc em revisão de escopo por OUTRO pesquisador sai da fila; com pedido
      // do próprio usuário permanece (o formulário fica bloqueado).
      .filter(
        (d) => !pendingByOthers.has(d.id) || pendingExclusionByDoc[d.id] !== undefined,
      ),
  );

  const { responseByDoc, codedAtByDoc } = indexResponses(responses);

  const allFields = (project?.pydantic_fields || []) as PydanticField[];

  // Só na rodada atual: numa anterior o painel é de leitura, e a marca que ficou
  // nela não pede mais nada.
  const reopenedByDoc =
    selectedRoundId === ctx.currentRoundId
      ? reopenedAnswersByDoc(allFields, assignments, responseByDoc)
      : {};

  // Estado por documento, capturado do MESMO `classifyDocStatus` que decide o
  // filtro: a tela precisa dizer à pesquisadora por que o documento à sua frente
  // está na fila (parcial dela × resposta de rodada anterior), e classificar de
  // novo no cliente abriria espaço para o rótulo discordar do filtro que pôs o
  // documento ali (#608).
  //
  // Guarda o status INTEIRO, não só o `kind`: o membro `previous` carrega o
  // `label` da rodada — o rótulo do coordenador na estratégia manual, o semver na
  // `schema_version` — e é ele que torna o texto na tela verdadeiro nas duas.
  const statusByDoc: Record<string, DocRoundStatus> = {};

  // Filtro server-side conforme effectiveRound
  const filteredDocuments = allDocuments.filter((d) => {
    const resp = responseByDoc.get(d.id);
    const status: DocRoundStatus = reopenedByDoc[d.id]
      ? { kind: "reopened" }
      : classifyDocStatus(ctx, resp ?? null, roundsById);
    statusByDoc[d.id] = status;

    if (effectiveRound === CURRENT_FILTER_VALUE) {
      // Padrao: mostra docs que ainda precisam ser respondidos na rodada atual
      // (sem resposta OU resposta de rodada anterior). Concluidos da atual saem.
      return status.kind !== "current_done";
    }
    return true;
  });

  const fields = allFields.filter(isHumanField);
  const existingAnswers: Record<string, Record<string, unknown>> = {};
  const existingJustifications: Record<string, Record<string, unknown>> = {};
  const existingVersions: Record<string, string | null> = {};
  for (const d of filteredDocuments) {
    const r = responseByDoc.get(d.id);
    if (!r) continue;
    // Fronteira de leitura do modo Atribuídos — mesma primitiva do modo
    // Explorar (getDocumentForCoding), que lê o mesmo dado por outro caminho.
    existingAnswers[d.id] = sanitizeStoredAnswers(allFields, r.answers);
    existingVersions[d.id] = r.is_latest ? responseVersion(r) : null;
    if (r.justifications) {
      existingJustifications[d.id] = r.justifications;
    }
  }

  // Quando filtra por rodada anterior, painel fica readOnly para evitar
  // que pesquisador edite achando que ainda esta na rodada antiga.
  // (Salvar promove para a rodada atual de qualquer jeito.)
  const isViewingPreviousRound =
    effectiveRound !== CURRENT_FILTER_VALUE;

  return (
    <Suspense fallback={<div className="p-6 text-sm text-muted-foreground">Carregando…</div>}>
      <CodingPage
        projectId={id}
        userId={ownMemberUserId}
        viewedUserId={queueUserId}
        documents={filteredDocuments}
        codedAtByDoc={codedAtByDoc}
        statusByDoc={statusByDoc}
        fields={fields}
        existingAnswers={existingAnswers}
        existingJustifications={existingJustifications}
        existingVersions={existingVersions}
        reopenedByDoc={reopenedByDoc}
        hasAssignments={allDocuments.length > 0}
        outOfScopeEnabled={project?.out_of_scope_enabled ?? true}
        pendingExclusionByDoc={pendingExclusionByDoc}
        readOnly={isImpersonating || isViewingPreviousRound}
        roundFilter={{
          currentRoundKey,
          currentRoundLabel,
          rounds: ctx.rounds,
          selected: effectiveRound,
        }}
      />
    </Suspense>
  );
}
