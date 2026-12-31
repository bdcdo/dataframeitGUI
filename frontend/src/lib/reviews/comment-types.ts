import type { ReviewInvalidReason } from "@/lib/review-validity";

export interface ResponseSnapshotEntry {
  id: string;
  respondent_name: string;
  respondent_type: "humano" | "llm";
  answer: unknown;
  justification?: string;
}

export interface ReviewComment {
  id: string;
  documentId: string;
  documentTitle: string;
  fieldName: string;
  fieldDescription: string;
  fieldHelpText?: string;
  fieldOptions?: string[] | null;
  fieldType?: "single" | "multi" | "text" | "date";
  verdict: string;
  comment: string;
  reviewerName: string;
  resolvedAt: string | null;
  createdAt: string;
  chosenResponseId: string | null;
  /**
   * Só em comentário de review cujo veredito não é mais gabarito: o motivo
   * (`review-validity.ts`), que a tela usa para rotulá-lo (#758).
   */
  verdictInvalidReason?: ReviewInvalidReason;
  /**
   * Só em comentário de review com veredito "Ambíguo" cujo texto o comentário
   * kind='ambiguity' da célula repete, no mesmo estado (aberto ou resolvido):
   * o card da ambiguidade sai da lista, e este responde também pelo filtro
   * "Campos ambíguos" (`buildOrderedComments`).
   */
  coversAmbiguityComment?: true;
  source:
    | "review"
    | "nota"
    | "sugestao"
    | "dificuldade"
    | "anotacao"
    | "duvida"
    | "exclusao";
  responseSnapshot: Omit<ResponseSnapshotEntry, "justification">[] | null;
  suggestionId?: string;
  suggestionStatus?: "pending" | "approved" | "rejected";
  suggestionChanges?: {
    description?: string;
    help_text?: string | null;
    options?: string[] | null;
  };
  fieldSnapshot?: {
    description: string;
    help_text: string | null;
    options: string[] | null;
  };
  difficultyResponseId?: string;
  difficultyDocumentId?: string;
  duvidaReviewId?: string;
  duvidaRespondentId?: string;
  /** Para exclusao_request — id do project_comment, status e document_id alvo. */
  exclusionCommentId?: string;
  exclusionDocumentId?: string;
  exclusionStatus?: "pending" | "approved" | "rejected";
  exclusionRejectedReason?: string | null;
}
