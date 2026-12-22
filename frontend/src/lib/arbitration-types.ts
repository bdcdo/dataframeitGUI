import type { ArbitrationVerdict } from "@/lib/types";

export interface ArbitrationField {
  fieldReviewId: string;
  fieldName: string;
  aAnswer: unknown;
  bAnswer: unknown;
  blindVerdict: ArbitrationVerdict | null;
  reveal: {
    aSide: ArbitrationVerdict;
    bSide: ArbitrationVerdict;
    humanName: string | null;
    llmName: string | null;
    llmJustification: string | null;
    selfJustification: string | null;
  } | null;
}

export interface ArbitrationDoc {
  docId: string;
  title: string | null;
  externalId: string | null;
  text: string;
  fields: ArbitrationField[];
}
