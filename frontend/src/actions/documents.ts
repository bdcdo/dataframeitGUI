"use server";

import { createSupabaseServer, type SupabaseServerClient } from "@/lib/supabase/server";
import {
  getAuthUser,
  getProjectAccessContext,
  requireCoordinator,
  resolveActor,
} from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { createHash } from "crypto";
import { sanitizeStoredAnswers } from "@/lib/response-snapshot";
import { mergeDocumentMetadata } from "@/lib/document-metadata";
import type { DocumentMetadata, PydanticField } from "@/lib/types";
import type {
  DocumentRow,
  DuplicateMatch,
  UploadDoc,
  UploadOptions,
} from "@/lib/upload-types";

export type { DuplicateMatch, UploadDoc, UploadOptions };
import { serverErrorCopy, serverErrorScope, type ServerError } from "@/lib/server-error";
import { fetchAllAfterId, fetchAllIn, rowOrThrow, rowsOrThrow, writeIn } from "@/lib/supabase/fetch-all-paged";
import { byUploadOrder } from "@/lib/document-order";
import { documentPdfUrl } from "@/lib/document-pdf";
import { removeDocumentPdfs } from "@/lib/server/document-pdfs";
import { responseVersion } from "@/lib/server/response-version";

// Erro do Postgres ou PostgREST: o texto vai para o log, e o toast recebe a
// copy pt-BR do fluxo (#502). A guarda de `replace_and_add_documents` sobre o
// texto de documento já respondido levanta copy pt-BR própria com 55000
// (20261222190000): essa passa como veio.
const UPLOAD_FAILED = "Não foi possível gravar os documentos. Tente novamente.";
const ANSWERED_TEXT_GUARD_SQLSTATE = "55000";

const documentsServerError = serverErrorScope("documents");

function md5(text: string): string {
  return createHash("md5").update(text).digest("hex");
}

// "Ativo" é o mesmo recorte do índice único parcial
// documents_project_external_id_active_uniq.
async function activeDocumentsByExternalId(
  supabase: SupabaseServerClient,
  projectId: string,
  externalIds: string[],
) {
  const read = await fetchAllIn(externalIds, (chunk) =>
    supabase
      .from("documents")
      .select("id, external_id, text_hash")
      .eq("project_id", projectId)
      .is("excluded_at", null)
      .in("external_id", chunk),
  );
  return rowsOrThrow("Falha ao verificar duplicatas por ID externo", read);
}

export async function checkDuplicates(
  projectId: string,
  documents: { external_id?: string; text_hash: string; csvIndex?: number }[]
): Promise<{
  duplicates: DuplicateMatch[];
  duplicatesWithResponses: number;
  respondedDuplicatesWithNewText: number;
}> {
  const supabase = await createSupabaseServer();

  // Hash is computed client-side to keep payload small (Vercel ~4.5MB limit).
  // csvIndex maps back to the full CSV array when caller chunks the check.
  const hashes = documents.map((d) => d.text_hash);
  const indexFor = (i: number) => documents[i].csvIndex ?? i;

  // Collect external_ids that are present
  const externalIds = documents.flatMap((d, i) =>
    d.external_id ? [{ id: d.external_id, index: i }] : [],
  );

  const duplicates: DuplicateMatch[] = [];
  const matchedCsvIndices = new Set<number>();
  // Documentos casados por external_id cujo text_hash gravado difere do hash do
  // texto que chega. Casamento por text_hash nunca entra: o hash é o mesmo por
  // construção. text_hash NULL também não entra, porque aqui não dá para
  // decidir; quem decide é a guarda de replace_and_add_documents, que compara o
  // texto no banco.
  const docIdsWithNewText = new Set<string>();

  // 1. Match by external_id (excluidos sao ignorados — re-upload de doc
  //    excluido por engano cria um novo registro normal)
  if (externalIds.length > 0) {
    const byExtId = await activeDocumentsByExternalId(supabase, projectId, externalIds.map((e) => e.id));
    const extIdMap = new Map(byExtId.map((d) => [d.external_id, d]));
    for (const { id, index } of externalIds) {
      const existing = extIdMap.get(id);
      if (existing) {
        duplicates.push({
          csvIndex: indexFor(index),
          existingDocId: existing.id,
          matchType: "external_id",
        });
        matchedCsvIndices.add(index);
        if (existing.text_hash && existing.text_hash !== hashes[index]) {
          docIdsWithNewText.add(existing.id);
        }
      }
    }
  }

  // 2. Match remaining by text_hash
  const unmatchedHashes = hashes.flatMap((h, i) =>
    matchedCsvIndices.has(i) ? [] : [{ hash: h, index: i }],
  );

  if (unmatchedHashes.length > 0) {
    const byHash = rowsOrThrow(
      "Falha ao verificar duplicatas por hash de conteúdo",
      await fetchAllIn(unmatchedHashes.map((h) => h.hash), (chunk) =>
        supabase
          .from("documents")
          .select("id, text_hash")
          .eq("project_id", projectId)
          .is("excluded_at", null)
          .in("text_hash", chunk),
      ),
    );
    const hashMap = new Map(byHash.map((d) => [d.text_hash, d.id]));
    for (const { hash, index } of unmatchedHashes) {
      const existingId = hashMap.get(hash);
      if (existingId) {
        duplicates.push({
          csvIndex: indexFor(index),
          existingDocId: existingId,
          matchType: "text_hash",
        });
      }
    }
  }

  // 3. Count duplicates that have responses, and among them the ones whose
  //    text would change: the upload refuses replace_and_add keeping responses
  //    before writing the first chunk when this second count is not zero.
  let duplicatesWithResponses = 0;
  let respondedDuplicatesWithNewText = 0;
  if (duplicates.length > 0) {
    const docIds = [...new Set(duplicates.map((d) => d.existingDocId))];
    const responses = rowsOrThrow(
      "Falha ao verificar respostas das duplicatas",
      await fetchAllIn(docIds, (chunk) =>
        supabase
          .from("responses")
          .select("id, document_id")
          .eq("project_id", projectId)
          .in("document_id", chunk),
      ),
    );
    const docsWithResponses = new Set(responses.map((r) => r.document_id));
    const respondedIds = docIds.filter((id) => docsWithResponses.has(id));
    duplicatesWithResponses = respondedIds.length;
    respondedDuplicatesWithNewText = respondedIds.filter((id) =>
      docIdsWithNewText.has(id)
    ).length;
  }

  return { duplicates, duplicatesWithResponses, respondedDuplicatesWithNewText };
}

/**
 * Remove as linhas que violariam o indice unico parcial
 * documents_project_external_id_active_uniq — UNIQUE(project_id, external_id)
 * WHERE external_id IS NOT NULL AND excluded_at IS NULL (migration
 * 20260623130000). Dois conflitos possiveis num INSERT em lote, ambos abortariam
 * a operacao inteira (perdendo tambem as linhas novas validas):
 *   1. external_id ja ATIVO no projeto (re-import — a causa raiz das duplicatas);
 *   2. external_id repetido dentro do proprio lote (CSV com linhas duplicadas).
 * Linhas sem external_id nunca sao filtradas (varios docs sem external_id sao
 * validos). Retorna as linhas seguras + contagem do que foi pulado.
 */
async function filterActiveExternalIdConflicts<
  T extends { external_id: string | null },
>(
  supabase: SupabaseServerClient,
  projectId: string,
  rows: T[],
): Promise<{ rows: T[]; skippedExisting: number; skippedInBatch: number }> {
  const active = await activeDocumentsByExternalId(
    supabase,
    projectId,
    rows.flatMap((r) => (r.external_id ? [r.external_id] : [])),
  );
  const existing = new Set(active.map((d) => d.external_id));

  const seen = new Set<string>();
  let skippedExisting = 0;
  let skippedInBatch = 0;
  const safe = rows.filter((r) => {
    if (!r.external_id) return true;
    if (existing.has(r.external_id)) {
      skippedExisting++;
      return false;
    }
    if (seen.has(r.external_id)) {
      skippedInBatch++;
      return false;
    }
    seen.add(r.external_id);
    return true;
  });

  return { rows: safe, skippedExisting, skippedInBatch };
}

/**
 * Linhas de `p_duplicate_updates`. O que o arquivo não traz fica como está no
 * documento. A leitura fora da transação basta: título, ID externo e metadata só
 * mudam pela própria substituição. Trocar o external_id de um doc casado por
 * text_hash pode colidir com outro doc ativo (23505); dentro da transação isso
 * faz ROLLBACK de tudo, em vez de deixar estado parcial.
 */
async function buildDuplicateUpdates(
  supabase: SupabaseServerClient,
  projectId: string,
  documents: DocumentRow[],
  duplicateMap: DuplicateMatch[],
) {
  const current = rowsOrThrow(
    "Falha ao ler os documentos a substituir",
    await fetchAllIn(duplicateMap.map((d) => d.existingDocId), (chunk) =>
      supabase
        .from("documents")
        .select("id, title, external_id, metadata")
        .eq("project_id", projectId)
        .in("id", chunk),
    ),
  );
  const currentById = new Map(current.map((d) => [d.id, d]));
  return duplicateMap.map(({ csvIndex, existingDocId }) => {
    const doc = documents[csvIndex];
    const current = currentById.get(existingDocId);
    return {
      id: existingDocId,
      text: doc.text,
      title: (doc.title ?? current?.title) || null,
      external_id: (doc.external_id ?? current?.external_id) || null,
      text_hash: md5(doc.text),
      metadata: mergeDocumentMetadata(
        current?.metadata as DocumentMetadata | null | undefined,
        doc.metadata,
      ),
    };
  });
}

// Revalida o cache de documentos do projeto: os paths dinâmicos de config e de
// Atribuições, mais a tag de progresso (contagens de docs) — o mesmo conjunto
// que excludeDocuments/restoreDocuments/hardDeleteDocuments
// revalidam. Fonte única usada tanto pelo último chunk de uploadDocuments quanto
// pelo recovery do hook quando um upload em chunks falha no meio.
// Best-effort: uma falha de revalidação de cache não pode propagar como erro da
// action (caso contrário um INSERT já commitado seria reportado como falha, ou o
// catch do hook ficaria preso). Um cache stale é recuperável; um upload "perdido"
// não.
//
// Exportada (não client-callable — é uma "use server" function, mas seu uso
// pretendido é só server-to-server) para outras actions deste app que já
// fizeram o próprio gate de autorização (ex: project-comments.ts) reusarem a
// mesma invalidação em vez de duplicar os revalidatePath. Chamadas
// client-side desautenticadas ainda passam pelo wrapper `revalidateProjectDocuments`
// abaixo, que faz o gate de acesso antes de delegar aqui.
export async function revalidateProjectDocumentsCache(projectId: string) {
  try {
    revalidatePath(`/projects/${projectId}/config/documents`);
    // A rota de Atribuições entra pelo path: a lista é lida direto do banco
    // (sem unstable_cache desde o #664), mas o Router Cache do cliente ainda
    // pode servir uma renderização anterior — é o que faria um documento
    // recém-excluído seguir aparecendo como atribuível.
    revalidatePath(`/projects/${projectId}/analyze/assignments`);
  } catch (e) {
    console.error("[revalidateProjectDocuments] falha ao revalidar cache", e);
  }
}

// Server action client-callable (o hook de upload chama no recovery de falha
// parcial). Diferente dos chamadores internos — que já passaram pelo RLS de
// escrita — esta é exposta ao client, então gateia por acesso de leitura ao
// projeto antes de revalidar: sem o gate, qualquer usuário autenticado poderia
// invalidar o cache de um projeto alheio. Gate permissivo (qualquer membro que
// enxerga o projeto via RLS, não só coordenador) e fail-closed (sem acesso →
// não revalida).
export async function revalidateProjectDocuments(projectId: string) {
  const user = await getAuthUser();
  if (!user) return;
  const access = await getProjectAccessContext(projectId, user);
  if (access.status === "unavailable" || !access.project) return;
  await revalidateProjectDocumentsCache(projectId);
}

export async function uploadDocuments(
  projectId: string,
  documents: DocumentRow[],
  revalidate: boolean = true,
  options?: UploadOptions
) {
  const supabase = await createSupabaseServer();
  const mode = options?.mode ?? "add_all";
  const duplicateMap = options?.duplicateMap ?? [];

  const duplicateIndices = new Set(duplicateMap.map((d) => d.csvIndex));

  if (mode === "add_new_only") {
    // Filter out duplicates, only insert new ones
    const newDocs = documents.filter((_, i) => !duplicateIndices.has(i));
    // Duplicatas descartadas aqui (detectadas pelo duplicateMap) ja contam como
    // ignoradas — mantem a invariante count + skipped == documents.length para
    // o toast reportar o numero correto.
    const skippedDuplicates = documents.length - newDocs.length;
    if (newDocs.length === 0) return { count: 0, skipped: skippedDuplicates };

    const baseRows = newDocs.map((doc) => ({
      project_id: projectId,
      external_id: doc.external_id || null,
      title: doc.title || null,
      text: doc.text,
      text_hash: md5(doc.text),
      metadata: doc.metadata || null,
    }));
    // Defesa extra contra o indice unico: duplicateMap pode estar stale e o
    // proprio lote pode repetir external_id.
    const { rows, skippedExisting, skippedInBatch } =
      await filterActiveExternalIdConflicts(supabase, projectId, baseRows);

    if (rows.length > 0) {
      const { error } = await supabase.from("documents").insert(rows);
      if (error) return { error: documentsServerError("inserção dos documentos", error, UPLOAD_FAILED) };
    }

    if (revalidate) await revalidateProjectDocumentsCache(projectId);
    return {
      count: rows.length,
      skipped: skippedDuplicates + skippedExisting + skippedInBatch,
    };
  }

  if (mode === "replace_and_add") {
    // Update existing duplicates + insert new ones
    const existingDocIds = duplicateMap.map((d) => d.existingDocId);

    // Novos (não-duplicados) + defesa read-only contra o indice unico parcial
    // (duplicateMap stale / repeticao no lote). O filtro roda no TS por ser só
    // leitura; o rollback atômico continua dentro da RPC.
    const newDocs = documents.filter((_, i) => !duplicateIndices.has(i));
    const baseRows = newDocs.map((doc) => ({
      external_id: doc.external_id || null,
      title: doc.title || null,
      text: doc.text,
      text_hash: md5(doc.text),
      metadata: doc.metadata || null,
    }));

    const [{ rows, skippedExisting, skippedInBatch }, duplicateUpdates] = await Promise.all([
      filterActiveExternalIdConflicts(supabase, projectId, baseRows),
      buildDuplicateUpdates(supabase, projectId, documents, duplicateMap),
    ]);
    const skipped = skippedExisting + skippedInBatch;

    // Transação única (issue #284): delete reviews/responses + reset assignments
    // + update duplicados + insert novos. Falha em qualquer passo faz ROLLBACK
    // de tudo — respostas/revisões não ficam apagadas sem o upload concluir.
    // SECURITY INVOKER: a RLS do coordenador (braço coordinator_or_creator nas
    // policies de responses/reviews) continua valendo dentro da função.
    const { error } = await supabase.rpc("replace_and_add_documents", {
      p_project_id: projectId,
      p_existing_doc_ids: existingDocIds,
      p_delete_responses: !!options?.deleteResponses,
      p_duplicate_updates: duplicateUpdates,
      p_new_documents: rows,
    });
    if (error) {
      return {
        error:
          error.code === ANSWERED_TEXT_GUARD_SQLSTATE
            ? error.message
            : documentsServerError("substituição de documentos", error, UPLOAD_FAILED),
      };
    }

    if (revalidate) await revalidateProjectDocumentsCache(projectId);
    return { count: documents.length - skipped, skipped };
  }

  // Default: add_all — insere tudo, exceto o que violaria o indice unico
  // (external_id ja ativo no projeto ou repetido no proprio lote). Sem o filtro,
  // o INSERT em lote falharia inteiro no primeiro conflito.
  const allRows = documents.map((doc) => ({
    project_id: projectId,
    external_id: doc.external_id || null,
    title: doc.title || null,
    text: doc.text,
    text_hash: md5(doc.text),
    metadata: doc.metadata || null,
  }));
  const { rows, skippedExisting, skippedInBatch } =
    await filterActiveExternalIdConflicts(supabase, projectId, allRows);

  if (rows.length > 0) {
    const { error } = await supabase.from("documents").insert(rows);
    if (error) return { error: documentsServerError("inserção dos documentos", error, UPLOAD_FAILED) };
  }

  if (revalidate) await revalidateProjectDocumentsCache(projectId);
  return { count: rows.length, skipped: skippedExisting + skippedInBatch };
}

export interface BrowseDocument {
  id: string;
  external_id: string | null;
  title: string | null;
  created_at: string;
  responseCount: number;
  userAlreadyResponded: boolean;
  /** Sinalização "fora do escopo" pendente do PRÓPRIO usuário — o doc fica
   *  visível (bloqueado) para ele poder desfazer; pendências de outros somem
   *  da lista. */
  exclusionPendingMine: boolean;
}

export async function getDocumentsForBrowse(projectId: string): Promise<BrowseDocument[]> {
  const [supabase, actor] = await Promise.all([
    createSupabaseServer(),
    resolveActor(),
  ]);
  if (!actor.ok) throw new Error(actor.error);
  const { user } = actor;

  const [docsRead, responsesRead, myPendingRead] = await Promise.all([
    fetchAllAfterId(() =>
      supabase
        .from("documents")
        .select("id, external_id, title, created_at, exclusion_pending_at")
        .eq("project_id", projectId)
        .is("excluded_at", null),
    ),
    // Get human response counts
    fetchAllAfterId(() =>
      supabase
        .from("responses")
        .select("id, document_id, respondent_id")
        .eq("project_id", projectId)
        .eq("respondent_type", "humano"),
    ),
    fetchAllAfterId(() =>
      supabase
        .from("project_comments")
        .select("id, document_id")
        .eq("project_id", projectId)
        .eq("author_id", user.id)
        .eq("kind", "exclusion_request")
        .is("resolved_at", null)
        .is("rejected_at", null),
    ),
  ]);
  // Falha alto: `useBrowseDocuments` mostra o erro com "tentar de novo", e meia
  // lista passaria por lista inteira.
  const docs = rowsOrThrow("documentos do Explorar", docsRead).toSorted(byUploadOrder);
  const responses = rowsOrThrow("respostas do Explorar", responsesRead);
  const myPending = rowsOrThrow("pedidos de exclusão do Explorar", myPendingRead);

  if (docs.length === 0) return [];

  const countMap = new Map<string, Set<string>>();
  const userRespondedSet = new Set<string>();

  responses.forEach((r) => {
    let respondents = countMap.get(r.document_id);
    if (!respondents) {
      respondents = new Set();
      countMap.set(r.document_id, respondents);
    }
    respondents.add(r.respondent_id);
    if (r.respondent_id === user.id) userRespondedSet.add(r.document_id);
  });

  const minePendingSet = new Set(
    myPending.map((p) => p.document_id as string),
  );

  return docs
    // Doc em revisão de escopo some da lista, exceto para quem sinalizou
    // (que precisa vê-lo bloqueado para poder desfazer).
    .filter((d) => !d.exclusion_pending_at || minePendingSet.has(d.id))
    .map((d) => ({
      id: d.id,
      external_id: d.external_id,
      title: d.title,
      created_at: d.created_at,
      responseCount: countMap.get(d.id)?.size ?? 0,
      userAlreadyResponded: userRespondedSet.has(d.id),
      exclusionPendingMine:
        !!d.exclusion_pending_at && minePendingSet.has(d.id),
    }));
}

export interface DocumentExclusionPending {
  /** O pedido pendente é do próprio usuário? (permite desfazer) */
  mine: boolean;
  /** Justificativa do próprio usuário (null quando o pedido é de outro). */
  reason: string | null;
}

export async function getDocumentForCoding(
  projectId: string,
  documentId: string
): Promise<{ document: { id: string; external_id: string | null; title: string | null; text: string; pdfUrl: string | null; exclusionPending: DocumentExclusionPending | null }; existingAnswers: Record<string, unknown> | null; existingJustifications: Record<string, unknown> | null; existingVersion: string | null }> {
  const [supabase, actor] = await Promise.all([
    createSupabaseServer(),
    resolveActor(),
  ]);
  if (!actor.ok) throw new Error(actor.error);
  const { user } = actor;

  // Sem filtro de exclusion_pending_at: quem sinalizou precisa continuar
  // abrindo o doc (bloqueado) para poder desfazer; deep-link de terceiro
  // mostra o estado "pendente por outro".
  const [docRead, projectRead, myPendingRead] =
    await Promise.all([
      supabase
        .from("documents")
        .select("id, external_id, title, text, pdf_hash, exclusion_pending_at")
        .eq("id", documentId)
        .eq("project_id", projectId)
        .is("excluded_at", null)
        .maybeSingle(),
      supabase
        .from("projects")
        .select("pydantic_fields, current_round_id")
        .eq("id", projectId)
        .maybeSingle(),
      supabase
        .from("project_comments")
        .select("body")
        .eq("project_id", projectId)
        .eq("document_id", documentId)
        .eq("author_id", user.id)
        .eq("kind", "exclusion_request")
        .is("resolved_at", null)
        .is("rejected_at", null)
        // Nada no banco impede dois pedidos pendentes do mesmo autor (clique
        // duplo), e com duas linhas o `maybeSingle` sozinho erra.
        .limit(1)
        .maybeSingle(),
    ]);

  // Falha não é "não encontrado", nem formulário sem perguntas, nem pedido de
  // exclusão alheio.
  const rawDoc = rowOrThrow("[documents] documento", docRead);
  const project = rowOrThrow("[documents] projeto", projectRead);
  const myPending = rowOrThrow("[documents] pedido de exclusão", myPendingRead);
  if (!rawDoc) throw new Error("Documento não encontrado");

  const exclusionPending: DocumentExclusionPending | null =
    rawDoc.exclusion_pending_at
      ? myPending
        ? { mine: true, reason: myPending.body as string }
        : { mine: false, reason: null }
      : null;
  const doc = {
    id: rawDoc.id,
    external_id: rawDoc.external_id,
    title: rawDoc.title,
    text: rawDoc.text,
    pdfUrl: documentPdfUrl(projectId, rawDoc.id, rawDoc.pdf_hash),
    exclusionPending,
  };

  // O filtro is_latest e o maybeSingle espelham fetchSaveContext em
  // actions/responses.ts: a mesma pessoa pode ter respostas antigas
  // (is_latest=false) no mesmo documento. Sem o filtro, .single() erra com
  // múltiplas linhas e o formulário abriria em branco — e o save seguinte
  // gravaria o branco por cima da resposta vigente.
  const { data: response, error: responseError } = await supabase
    .from("responses")
    .select("answers, justifications, round_id")
    .eq("project_id", projectId)
    .eq("document_id", documentId)
    .eq("respondent_id", user.id)
    .eq("respondent_type", "humano")
    .eq("is_latest", true)
    .maybeSingle();

  // Uma leitura falha não pode virar "ainda não respondeu": o formulário em
  // branco que ela produziria é indistinguível de um documento novo.
  if (responseError) {
    throw new Error(responseError.message);
  }

  // Fronteira de leitura do modo Explorar — mesma primitiva do modo Atribuídos
  // (analyze/code/page.tsx), que lê o mesmo dado por outro caminho.
  const existingAnswers = sanitizeStoredAnswers(
    (project?.pydantic_fields as PydanticField[]) ?? [],
    response?.answers as Record<string, unknown> | null,
  );

  return {
    document: doc,
    existingAnswers,
    existingJustifications: (response?.justifications as Record<string, unknown>) ?? null,
    // O envio grava na rodada atual: a resposta de rodada anterior preenche o
    // formulário, mas não é a que será substituída.
    existingVersion:
      response?.round_id === project?.current_round_id ? responseVersion(response) : null,
  };
}

export async function getDocumentText(
  projectId: string,
  documentId: string,
): Promise<{ text: string; title: string; pdfUrl: string | null } | null> {
  const supabase = await createSupabaseServer();
  // Busca o texto de um doc por id (RLS aplica). Nao filtra excluded_at de
  // proposito: a visibilidade de soft-deleted e decidida nas queries de lista
  // (getDocumentsForBrowse, a pagina de documentos via ?show=excluded), nao no
  // fetch de texto por id. Quem chega a pedir o texto ja escolheu o doc na lista.
  const { data, error } = await supabase
    .from("documents")
    .select("title, text, pdf_hash")
    .eq("id", documentId)
    .eq("project_id", projectId)
    .maybeSingle();
  // Distingue erro real (RLS/transporte/schema) de doc inexistente: sem isto,
  // um doc que existe mas falhou na query viraria "(nao encontrado)" silencioso.
  if (error) {
    console.error("[getDocumentText] erro de query", { projectId, documentId, error });
    throw error;
  }
  if (!data) return null;
  return {
    text: data.text,
    title: data.title || documentId,
    pdfUrl: documentPdfUrl(projectId, documentId, data.pdf_hash),
  };
}

// Escrita em lotes comum à exclusão, à restauração e ao apagar: "selecionar
// todos" manda milhares de ids, que num `.in` só estouram a URL. Não é tudo ou
// nada: a falha no meio deixa os lotes anteriores gravados, e a mensagem diz
// quantos. Repetir com a mesma lista é seguro nas três: excluir e restaurar
// gravam de novo o mesmo estado, e apagar não encontra o que já saiu.
// Sem anotação de retorno explícita (de propósito): os 3 callers dependem da
// inferência "solta" que o TS produz a partir de returns de object literal
// (equivalente a {error?, count?}), não de uma união discriminada estrita —
// os call sites em useDocumentActions.ts fazem `result?.error` sem narrowing.
async function mutateDocuments(
  projectId: string,
  documentIds: string[],
  build: (chunk: string[]) => PromiseLike<{ data: null; error: ServerError | null }>,
) {
  const { processed, error } = await writeIn(documentIds, build);
  if (processed > 0) await revalidateProjectDocumentsCache(projectId);
  if (!error) return { count: processed };
  const done = processed > 0
    ? `A operação parou no meio: ${processed} de ${documentIds.length} documentos foram processados.`
    : "Não foi possível alterar os documentos.";
  return {
    error: serverErrorCopy("[documents] alteração dos documentos falhou", error, {
      generic: `${done} Tente novamente${processed > 0 ? " para concluir os demais" : ""}.`,
      // documents_project_external_id_active_uniq ou
      // documents_project_pdf_hash_active_uniq, só alcançáveis ao restaurar.
      // Repetir não resolve: o lote esbarra sempre no mesmo documento.
      byCode: {
        "23505": `${done} Há documento na seleção com o mesmo identificador ou o mesmo PDF de outro já ativo no projeto. Tire-o da seleção ou exclua o ativo antes de restaurar.`,
      },
    }),
  };
}

// Soft delete: marca documents.excluded_at. Reads default filtram excluidos.
// Coordenador pode visualizar/restaurar via toggle "Mostrar excluidos".
export async function excludeDocuments(
  projectId: string,
  documentIds: string[],
  reason: string,
) {
  // Nota: o gate de coordenador roda antes da validação de `reason` (antes
  // era auth → reason → coordenador). requireCoordinator empacota auth+
  // coordenador como unidade atômica; checar permissão antes de validar
  // input é ordem defensável e o caminho só é alcançável via chamada direta
  // da action (a UI já esconde a ação de não-coordenadores).
  const gate = await requireCoordinator(
    projectId,
    "Apenas coordenador pode excluir documentos",
  );
  if (!gate.ok) return { error: gate.error };
  if (!reason?.trim()) return { error: "Motivo da exclusão é obrigatório" };

  const supabase = await createSupabaseServer();

  const exclusion = {
    excluded_at: new Date().toISOString(),
    excluded_reason: reason.trim(),
    excluded_by: gate.user.id,
  };
  return mutateDocuments(projectId, documentIds, (chunk) =>
    supabase.from("documents").update(exclusion).eq("project_id", projectId).in("id", chunk),
  );
}

export async function restoreDocuments(
  projectId: string,
  documentIds: string[],
) {
  const gate = await requireCoordinator(
    projectId,
    "Apenas coordenador pode restaurar documentos",
  );
  if (!gate.ok) return { error: gate.error };

  const supabase = await createSupabaseServer();

  return mutateDocuments(projectId, documentIds, (chunk) =>
    supabase
      .from("documents")
      .update({ excluded_at: null, excluded_reason: null, excluded_by: null })
      .eq("project_id", projectId)
      .in("id", chunk),
  );
}

// Hard delete: remove DB permanente (CASCADE em responses/reviews/assignments)
// e o PDF no Storage.
// So usar quando coordenador confirma que o doc nao deve voltar nem manter
// historico — tipicamente apos soft delete + revisao.
export async function hardDeleteDocuments(
  projectId: string,
  documentIds: string[],
) {
  const gate = await requireCoordinator(
    projectId,
    "Apenas coordenador pode apagar documentos permanentemente",
  );
  if (!gate.ok) return { error: gate.error };

  const supabase = await createSupabaseServer();

  // O arquivo sai antes da linha: se ele falhar, o documento continua na lista
  // e apagar de novo resolve. Na ordem inversa, sobraria um PDF sem documento.
  return mutateDocuments(projectId, documentIds, async (chunk) => {
    const pdfs = await supabase
      .from("documents")
      .select("id, pdf_hash")
      .eq("project_id", projectId)
      .in("id", chunk)
      .not("pdf_hash", "is", null)
      .limit(chunk.length);
    if (pdfs.error) return pdfs;
    if (pdfs.data.length > 0) {
      const error = await removeDocumentPdfs(
        pdfs.data.map(({ id, pdf_hash }) => ({ projectId, documentId: id, pdfHash: pdf_hash })),
      );
      if (error) return { data: null, error };
    }
    return supabase.from("documents").delete().eq("project_id", projectId).in("id", chunk);
  });
}
