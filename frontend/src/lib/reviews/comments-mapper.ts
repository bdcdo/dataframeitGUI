import { ambiguityCommentBody } from "@/lib/reviews/ambiguity-comment";
import type { PydanticField } from "@/lib/types";
import type { ReviewComment } from "@/lib/reviews/comment-types";
import { invalidReasonOf } from "@/lib/review-validity";
import { profileDisplayName } from "@/lib/respondent-names";
import { snapshotEntries } from "@/lib/reviews/response-snapshot";
import { acknowledgmentIsCurrent } from "@/lib/reviews/verdict-acknowledgment";

/* ── Raw row shapes (subset de colunas realmente usadas por cada mapper) ── */

export interface ReviewCommentRow {
  id: string;
  document_id: string;
  field_name: string;
  verdict: string;
  comment: string | null;
  chosen_response_id: string | null;
  resolved_at: string | null;
  reviewer_id: string | null;
  created_at: string;
  response_snapshot: unknown;
  /** `reviews.field_hash`: o hash do campo quando a arbitragem foi feita. */
  field_hash: string | null;
}

interface AuthorProfile {
  email: string | null;
  first_name: string | null;
  last_name: string | null;
}

export interface NoteResponseRow {
  id: string;
  document_id: string;
  respondent_name: string | null;
  /** Só a chave `_notes` do JSONB, e não as justificativas inteiras. */
  notes: string | null;
  created_at: string;
}

export interface SuggestionRow {
  id: string;
  field_name: string;
  suggested_changes: Record<string, unknown>;
  reason: string | null;
  status: string;
  resolved_at: string | null;
  created_at: string;
  profiles: AuthorProfile | null;
}

export interface LlmResponseRow {
  id: string;
  document_id: string;
  /** Só essa chave do JSONB, e não as respostas inteiras. */
  llm_ambiguidades: string | null;
  respondent_name: string | null;
  created_at: string;
}

export interface VerdictQuestionRow {
  review_id: string;
  respondent_id: string;
  comment: string;
  resolved_at: string | null;
  created_at: string;
  /** O veredito sobre o qual a dúvida foi feita (#758). */
  acknowledged_verdict: string | null;
  reviews: {
    id: string;
    document_id: string;
    field_name: string;
    verdict: string;
  };
}

export interface ProjectCommentRow {
  id: string;
  document_id: string | null;
  field_name: string | null;
  body: string;
  resolved_at: string | null;
  created_at: string;
  kind: "note" | "exclusion_request" | "ambiguity";
  rejected_at: string | null;
  rejected_reason: string | null;
  profiles: AuthorProfile | null;
}

/* ── Mapping functions ── */

function resolveFieldMeta(fieldMap: Map<string, PydanticField>, fieldName: string) {
  const field = fieldMap.get(fieldName);
  return {
    fieldDescription: field?.description || fieldName,
    fieldHelpText: field?.help_text,
    fieldOptions: field?.options,
    fieldType: field?.type,
  };
}

export function mapReviewComments(
  reviews: ReviewCommentRow[],
  docMap: Map<string, string>,
  fieldMap: Map<string, PydanticField>,
  reviewerMap: Map<string, string>,
): ReviewComment[] {
  return reviews.map((r) => ({
    id: r.id,
    documentId: r.document_id,
    documentTitle: docMap.get(r.document_id) || r.document_id,
    fieldName: r.field_name,
    ...resolveFieldMeta(fieldMap, r.field_name),
    verdict: r.verdict,
    comment: r.comment!,
    reviewerName: r.reviewer_id
      ? reviewerMap.get(r.reviewer_id) || "Anônimo"
      : "Anônimo",
    resolvedAt: r.resolved_at,
    createdAt: r.created_at,
    chosenResponseId: r.chosen_response_id,
    // O comentário continua na aba como foi escrito, mesmo quando só faz
    // sentido na versão antiga da pergunta; o que muda é que o veredito dele
    // deixa de ser apresentado como gabarito (`review-validity.ts`).
    verdictInvalidReason: invalidReasonOf(r, fieldMap.get(r.field_name)),
    source: "review",
    // Sem as justificativas: nenhum card as mostra, e eram a maior parte do peso da aba.
    responseSnapshot:
      snapshotEntries(r.response_snapshot)?.map(({ id, respondent_name, respondent_type, answer }) => ({
        id, respondent_name, respondent_type, answer,
      })) ?? null,
  }));
}

export function mapNoteComments(
  responsesWithNotes: NoteResponseRow[],
  docMap: Map<string, string>,
  noteResolvedMap: Map<string, string | null>,
): ReviewComment[] {
  return responsesWithNotes
    .filter((r) => r.notes?.trim())
    .map((r) => ({
      id: `nota-${r.id}`,
      documentId: r.document_id,
      documentTitle: docMap.get(r.document_id) || r.document_id,
      fieldName: "(geral)",
      fieldDescription: "Nota do pesquisador",
      verdict: "nota",
      comment: r.notes!,
      reviewerName: r.respondent_name || "Anônimo",
      resolvedAt: noteResolvedMap.get(r.id) ?? null,
      createdAt: r.created_at,
      chosenResponseId: null,
      source: "nota" as const,
      responseSnapshot: null,
    }));
}

export function mapSuggestionComments(
  suggestions: SuggestionRow[],
  fieldMap: Map<string, PydanticField>,
): ReviewComment[] {
  return suggestions.map((s) => {
    const changes = s.suggested_changes;
    const currentField = fieldMap.get(s.field_name);
    return {
      id: `sugestao-${s.id}`,
      documentId: "",
      documentTitle: "",
      fieldName: s.field_name,
      ...resolveFieldMeta(fieldMap, s.field_name),
      verdict: "sugestao",
      comment: s.reason || "Sem motivo",
      reviewerName: profileDisplayName(s.profiles),
      resolvedAt: s.resolved_at,
      createdAt: s.created_at,
      chosenResponseId: null,
      source: "sugestao" as const,
      responseSnapshot: null,
      suggestionId: s.id,
      suggestionStatus: s.status as "pending" | "approved" | "rejected",
      suggestionChanges: {
        description:
          typeof changes.description === "string" ? changes.description : undefined,
        help_text:
          changes.help_text === null || typeof changes.help_text === "string"
            ? (changes.help_text as string | null)
            : undefined,
        options: Array.isArray(changes.options)
          ? (changes.options as string[])
          : changes.options === null
            ? null
            : undefined,
      },
      fieldSnapshot: {
        description: currentField?.description ?? "",
        help_text: currentField?.help_text ?? null,
        options: currentField?.options ?? null,
      },
    };
  });
}

export function mapDifficultyComments(
  llmResponses: LlmResponseRow[],
  docMap: Map<string, string>,
  fieldMap: Map<string, PydanticField>,
  resolvedDiffMap: Map<string, string | null>,
): ReviewComment[] {
  // Dificuldades do LLM vêm do campo llm_ambiguidades — conecta o comentário
  // a esse campo para que o EditFieldDialog inline funcione. Se o campo foi
  // removido do schema, cai no "(geral)" e o editor inline não é exposto.
  const ambiguitiesField = fieldMap.get("llm_ambiguidades");
  const difficultyFieldName = ambiguitiesField ? "llm_ambiguidades" : "(geral)";

  const difficultyComments: ReviewComment[] = [];
  for (const r of llmResponses) {
    if (!r.llm_ambiguidades?.trim()) continue;
    difficultyComments.push({
      id: `dificuldade-${r.id}`,
      documentId: r.document_id,
      documentTitle: docMap.get(r.document_id) || r.document_id,
      fieldName: difficultyFieldName,
      ...resolveFieldMeta(fieldMap, "llm_ambiguidades"),
      fieldDescription: ambiguitiesField?.description || "Dificuldade do LLM",
      verdict: "dificuldade",
      comment: r.llm_ambiguidades,
      reviewerName: r.respondent_name || "LLM",
      resolvedAt: resolvedDiffMap.get(r.id) || null,
      createdAt: r.created_at,
      chosenResponseId: null,
      source: "dificuldade" as const,
      responseSnapshot: null,
      difficultyResponseId: r.id,
      difficultyDocumentId: r.document_id,
    });
  }
  return difficultyComments;
}

export function mapDuvidaComments(
  verdictQuestions: VerdictQuestionRow[],
  docMap: Map<string, string>,
  fieldMap: Map<string, PydanticField>,
  reviewerMap: Map<string, string>,
): ReviewComment[] {
  // A dúvida é sobre o veredito que o pesquisador viu. Rearbitrado o veredito,
  // ela deixa de ser dúvida sobre o veredito da célula e sai da lista; o
  // pesquisador vê o veredito novo pendente em Meus vereditos (#758).
  return verdictQuestions.filter((q) => acknowledgmentIsCurrent(q, q.reviews.verdict)).map((q) => {
    const r = q.reviews;
    return {
      id: `duvida-${q.review_id}-${q.respondent_id}`,
      documentId: r.document_id,
      documentTitle: docMap.get(r.document_id) || r.document_id,
      fieldName: r.field_name,
      ...resolveFieldMeta(fieldMap, r.field_name),
      verdict: "duvida",
      comment: q.comment,
      reviewerName: reviewerMap.get(q.respondent_id) || "Anônimo",
      resolvedAt: q.resolved_at,
      createdAt: q.created_at,
      chosenResponseId: null,
      source: "duvida" as const,
      responseSnapshot: null,
      duvidaReviewId: q.review_id,
      duvidaRespondentId: q.respondent_id,
    };
  });
}

// Map project_comments — separa entre anotacoes livres e sugestoes de
// exclusao. Para sugestoes aprovadas, o doc esta excluido — o titulo vem de
// excludedDocTitles (buscado a parte pelo caller, ja que documents exclui
// registros com excluded_at != null do docMap principal).
//
// Ambiguidade (kind='ambiguity') e o comentario que o veredito "Ambiguo" da aba
// Comparar cria para o campo (RPC `submit_compare_verdict`).
// Mora na mesma tabela das anotacoes e resolve/reabre pelo mesmo caminho (dai
// `source: "anotacao"`), mas leva veredito proprio para ter rotulo e filtro
// proprios na aba, em vez de se perder entre as notas (#680).
export function mapProjectComments(
  rows: { exclusionRows: ProjectCommentRow[]; noteRows: ProjectCommentRow[] },
  docMap: Map<string, string>,
  excludedDocTitles: Map<string, string>,
  fieldMap: Map<string, PydanticField>,
): { annotationComments: ReviewComment[]; exclusionComments: ReviewComment[] } {
  const { exclusionRows, noteRows } = rows;

  function titleForDocId(docId: string | null): string {
    if (!docId) return "";
    return docMap.get(docId) || excludedDocTitles.get(docId) || docId;
  }

  const annotationComments: ReviewComment[] = noteRows.map((c) => ({
    id: `anotacao-${c.id}`,
    documentId: c.document_id || "",
    documentTitle: titleForDocId(c.document_id),
    fieldName: c.field_name || "(geral)",
    fieldDescription: c.field_name
      ? fieldMap.get(c.field_name)?.description || c.field_name
      : "Anotação livre",
    verdict: c.kind === "ambiguity" ? "ambiguidade" : "anotacao",
    comment: c.body,
    reviewerName: profileDisplayName(c.profiles),
    resolvedAt: c.resolved_at,
    createdAt: c.created_at,
    chosenResponseId: null,
    source: "anotacao" as const,
    responseSnapshot: null,
  }));

  const exclusionComments: ReviewComment[] = exclusionRows.map((c) => {
    const status: "pending" | "approved" | "rejected" = c.rejected_at
      ? "rejected"
      : c.resolved_at
        ? "approved"
        : "pending";
    return {
      id: `exclusao-${c.id}`,
      documentId: c.document_id || "",
      documentTitle: titleForDocId(c.document_id),
      fieldName: "(geral)",
      fieldDescription: "Sugestão de exclusão",
      verdict: "exclusao",
      comment: c.body,
      reviewerName: profileDisplayName(c.profiles),
      resolvedAt: c.resolved_at,
      createdAt: c.created_at,
      chosenResponseId: null,
      source: "exclusao" as const,
      responseSnapshot: null,
      exclusionCommentId: c.id,
      exclusionDocumentId: c.document_id || undefined,
      exclusionStatus: status,
      exclusionRejectedReason: c.rejected_reason,
    };
  });

  return { annotationComments, exclusionComments };
}

// O veredito "Ambíguo" com comentário cria também o comentário kind='ambiguity'
// da célula, cujo corpo repete a nota (`ambiguityCommentBody`): os dois cards
// diriam a mesma coisa (#680). Fica o da revisão, que tem o snapshot das
// respostas, a validade do veredito, a resolução própria e entra na revisão
// por documento; ele passa a responder também pelo filtro "Campos ambíguos".
// O comentário de ambiguidade só sai quando algum card da revisão na célula
// tem exatamente o texto dele e o mesmo estado (os dois abertos ou os dois
// resolvidos); senão, segue como card próprio. Resolver ou reabrir o card
// leva o comentário junto (RPC `set_review_comment_resolution`),
// mas pelas permissões de quem clica, que podem não alcançar `project_comments`;
// e o comentário também se resolve à parte. Como a Comparação conta o
// comentário aberto da célula, escondido sob um card já resolvido ele ficaria
// aberto sem card na aba para resolvê-lo.
function cellKey(c: ReviewComment): string {
  return `${c.documentId}\u0000${c.fieldName}`;
}

function mergeAmbiguityRepeats(
  reviewComments: ReviewComment[],
  annotationComments: ReviewComment[],
): { reviewComments: ReviewComment[]; annotationComments: ReviewComment[] } {
  const ambiguityComments = new Map(
    annotationComments
      .filter((c) => c.verdict === "ambiguidade")
      .map((c) => [cellKey(c), c]),
  );
  const coveredCells = new Set<string>();
  const reviews = reviewComments.map((r) => {
    if (r.verdict !== "ambiguo") return r;
    const key = cellKey(r);
    const ambiguity = ambiguityComments.get(key);
    if (ambiguity?.comment !== ambiguityCommentBody(r.comment)) return r;
    if (Boolean(ambiguity.resolvedAt) !== Boolean(r.resolvedAt)) return r;
    coveredCells.add(key);
    return { ...r, coversAmbiguityComment: true as const };
  });
  return {
    reviewComments: reviews,
    annotationComments: annotationComments.filter(
      (c) => c.verdict !== "ambiguidade" || !coveredCells.has(cellKey(c)),
    ),
  };
}

const newestFirst = (a: ReviewComment, b: ReviewComment) =>
  new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();

// Pending suggestions e exclusoes primeiro, demais por data. A ordem é toda
// daqui: as fontes chegam na ordem da PK, que é a do cursor de leitura.
export function buildOrderedComments(input: {
  reviewComments: ReviewComment[];
  noteComments: ReviewComment[];
  difficultyComments: ReviewComment[];
  duvidaComments: ReviewComment[];
  annotationComments: ReviewComment[];
  suggestionComments: ReviewComment[];
  exclusionComments: ReviewComment[];
}): ReviewComment[] {
  const {
    noteComments,
    difficultyComments,
    duvidaComments,
    suggestionComments,
    exclusionComments,
  } = input;
  const { reviewComments, annotationComments } = mergeAmbiguityRepeats(
    input.reviewComments,
    input.annotationComments,
  );

  const pendingSuggestions = suggestionComments
    .filter((s) => s.suggestionStatus === "pending")
    .sort(newestFirst);
  const pendingExclusions = exclusionComments
    .filter((e) => e.exclusionStatus === "pending")
    .sort(newestFirst);
  const restComments = [
    ...reviewComments,
    ...noteComments,
    ...difficultyComments,
    ...duvidaComments,
    ...annotationComments,
    ...suggestionComments.filter((s) => s.suggestionStatus !== "pending"),
    ...exclusionComments.filter((e) => e.exclusionStatus !== "pending"),
  ].sort(newestFirst);
  return [...pendingExclusions, ...pendingSuggestions, ...restComments];
}
