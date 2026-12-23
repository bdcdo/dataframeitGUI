interface ArbitrationAnswer {
  answer: unknown;
  justification: string | null;
}

/** Campo na tela do árbitro: dois lados, sem dizer qual deles é o LLM. */
export interface ArbitrationField {
  fieldReviewId: string;
  fieldName: string;
  description: string | undefined;
  a: ArbitrationAnswer;
  b: ArbitrationAnswer;
}

export interface ArbitrationDoc {
  docId: string;
  title: string | null;
  externalId: string | null;
  text: string;
  pdfUrl: string | null;
  fields: ArbitrationField[];
}
