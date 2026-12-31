// Funcoes puras de classificacao de respostas LLM. Separadas de
// LlmResponseRow.tsx (que e "use client" e importa React) para serem
// testaveis em vitest com environment: "node".
//
// IMPORTANTE: a regra de classificacao espelha _answers_have_content no
// backend (services/llm_runner.py). Divergencia aqui deixa counters live
// inconsistentes com badges. Mudou aqui? Atualize o backend tambem.

import type { LlmResponseRecord } from "@/actions/llm";
import { hasMissingAnswers } from "@/lib/llm-coverage";

export type ResponseStatus = "complete" | "partial" | "empty";

type Classifiable = Pick<LlmResponseRecord, "answers" | "is_partial" | "llm_error">;

export function classifyResponse(r: Classifiable): ResponseStatus {
  const entries = Object.entries(r.answers ?? {});
  const hasValue = entries.some(([, v]) => {
    if (v == null) return false;
    if (typeof v === "string") return v.trim().length > 0;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === "object") return Object.keys(v).length > 0;
    return true;
  });
  if (!hasValue) return "empty";
  return hasMissingAnswers(r) ? "partial" : "complete";
}

/** Uma resposta na lista: o conteúdo só vem quando a linha é aberta. */
export interface LlmResponseListItem {
  id: string;
  document_id: string;
  llm_job_id: string | null;
  respondent_name: string | null;
  created_at: string;
  document: LlmResponseRecord["document"];
  status: ResponseStatus;
  filledCount: number;
}

export function toListItem(r: LlmResponseRecord): LlmResponseListItem {
  return {
    id: r.id,
    document_id: r.document_id,
    llm_job_id: r.llm_job_id,
    respondent_name: r.respondent_name,
    created_at: r.created_at,
    document: r.document,
    status: classifyResponse(r),
    filledCount: Object.values(r.answers).filter((v) => {
      if (v == null) return false;
      if (typeof v === "string") return v.trim().length > 0;
      if (Array.isArray(v)) return v.length > 0;
      return true;
    }).length,
  };
}
