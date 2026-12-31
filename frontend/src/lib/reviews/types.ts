import type { VerdictDivergence } from "./verdict-divergence";

export interface RespondentAnswer {
  responseId: string;
  respondentKey: string;
  respondentName: string;
  respondentType: "humano" | "llm";
  answer: unknown;
  /** O texto vem à parte, quando alguém o abre (`loadDocumentJustifications`). */
  hasJustification: boolean;
  isCorrect: boolean;
  isStale: boolean;
}

export interface ReviewedField {
  fieldName: string;
  fieldDescription: string;
  fieldType: "single" | "multi" | "text" | "date";
  verdict: string;
  resolutionLabel?: string;
  resolutionStatus?: "approved" | "discussion";
  /** Ausente também quando uma decisão do LLM Insights substituiu o veredito. */
  divergence?: VerdictDivergence;
  respondentAnswers: RespondentAnswer[];
}

export interface ReviewedDocument {
  documentId: string;
  documentTitle: string;
  fields: ReviewedField[];
}
