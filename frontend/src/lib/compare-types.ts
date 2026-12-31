// Tipos "wire" e chave de respondente da fila de comparação, compartilhados
// entre serviços em `lib/` e a camada de UI em `components/compare/`.

import type { AnswerFieldHashes } from "@/lib/types";

export interface CompareResponse {
  id: string;
  respondent_type: "humano" | "llm";
  respondent_name: string;
  respondent_id: string | null;
  answers: Record<string, unknown>;
  justifications: Record<string, string> | null;
  is_latest: boolean;
  // Codificação parcial (régua de completude reprovou o conjunto gravado).
  // Trafega até a fila porque
  // `responseQualifiesForVersion` decide sobre o dado, não sobre o WHERE da
  // query — ver regra 2 do predicado e #678.
  is_partial: boolean;
  answer_field_hashes: AnswerFieldHashes;
  /**
   * Dos campos divergentes, os que esta resposta não tinha a responder
   * (`isFieldApplicable`). Sai do servidor porque a condição lê perguntas que não
   * vão ao navegador.
   */
  inapplicable_fields: string[];
  schema_version_major: number | null;
  schema_version_minor: number | null;
  schema_version_patch: number | null;
  created_at: string;
}

// Cobertura de um documento da fila, medida por `loadCompareQueue`
// (compare-queue.ts) e exibida na lista e no painel.
export interface DocCoverage {
  docId: string;
  humanCount: number; // responderam com versão ok
  totalCount: number;
  assignedCodingCount: number; // pesquisadores atribuídos em codificação
  humansFromAssigned: number; // dos atribuídos, quantos responderam
  divergentCount: number;
  reviewedCount: number;
  assignmentStatus: "pendente" | "em_andamento" | "concluido" | null;
}

// Por que um documento do escopo da fila (os atribuídos à pessoa, ou os do
// projeto na aba "Todos") não aparece nela.
export type QueueAbsenceReason =
  | "filtro" // apareceria sem os filtros escolhidos na tela
  | "versao" // só tem par com respostas anteriores à última MAJOR
  | "concordam" // as respostas não divergem
  | "aguardam_resposta" // só diverge em pergunta alterada, à espera de quem codificou
  | "faltam_respostas" // não há par a comparar
  | "indisponivel"; // sem resposta enviada, ou com exclusão em análise

export interface QueueAbsence {
  /** Documentos do escopo, na fila ou fora dela. */
  total: number;
  /** Quantos ficaram fora, por motivo; só motivos com ao menos um. */
  reasons: Partial<Record<QueueAbsenceReason, number>>;
  /** Versões das respostas que o motivo "versao" deixou de fora, da mais nova à mais antiga. */
  olderVersions: string[];
}

export interface CompareDocument {
  id: string;
  title: string | null;
  external_id: string | null;
}

export interface CompareDocumentText {
  id: string;
  text: string;
  pdfUrl: string | null;
}

/**
 * Identidade de respondente para dedup/contagem: `respondent_id` quando
 * existe, senão o id da própria resposta — fallback para dados legados que
 * não funde respostas anônimas distintas (o id é único por linha). É a MESMA
 * chave nos dois lados que precisam concordar: a contagem de humanos da fila
 * (gate `minHumans` em analyze/compare/page.tsx) e o aviso "não preencheu"
 * (UnansweredNotice).
 */
export function respondentKey(r: {
  id: string;
  respondent_id?: string | null;
}): string {
  return r.respondent_id ?? r.id;
}
