import type { PydanticField } from "@/lib/types";

const DEFAULT_FIELDS: PydanticField[] = [
  {
    id: "00000000-0000-4000-8000-000000000001",
    name: "q1",
    type: "text",
    options: null,
    description: "",
    required: true,
    hash: "q1-hash",
  },
];

// Versão corrente do projeto nas fixtures. Projeto e respostas usam a mesma
// constante: divergindo, as respostas sairiam do piso de versão e um teste de
// "não materializa" passaria pelo motivo errado.
const CURRENT_VERSION = {
  schema_version_major: 0,
  schema_version_minor: 1,
  schema_version_patch: 0,
};

export function makeProjectRow(over: Record<string, unknown> = {}) {
  return {
    id: "p1",
    pydantic_fields: DEFAULT_FIELDS,
    min_responses_for_comparison: 2,
    automation_mode: "compare_humans",
    ...CURRENT_VERSION,
    ...over,
  };
}

// Resposta humana na versão corrente do projeto, que passa no piso vivo
// `latest_major` (#247). `extra` sobrescreve qualquer campo, incluindo
// document_id e schema_version_*, para emular rodadas antigas ou docs alternativos.
export function makeHumanResponse(
  respondentId: string,
  q1: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id: `r-${respondentId}`,
    project_id: "p1",
    document_id: "doc1",
    respondent_id: respondentId,
    respondent_type: "humano",
    is_latest: true,
    is_partial: false,
    answers: { q1 },
    answer_field_hashes: null,
    created_at: "2026-01-01T00:00:00Z",
    ...CURRENT_VERSION,
    // Chaves do filtro de embed `documents!inner` (fora-de-escopo): o mock
    // filter-aware compara r["documents.excluded_at"] literalmente.
    "documents.excluded_at": null,
    "documents.exclusion_pending_at": null,
    ...extra,
  };
}

// Equivalência de VALOR registrada pela revisora num campo (`value_equivalences`).
// Vale no projeto inteiro, na versão da pergunta com `fieldHash`; o default
// casa com o hash do campo em `DEFAULT_FIELDS` (`<campo>-hash`), senão a
// leitura (`currentValueEquivalences`) a ignora. Os ids das respostas só
// compõem o id da linha, para os testes manterem os nomes de antes.
export function makeEquivalenceRow(
  fieldName: string,
  a: { id: string; answer: unknown },
  b: { id: string; answer: unknown },
  fieldHash = `${fieldName}-hash`,
) {
  return {
    id: `eq-${a.id}-${b.id}`,
    project_id: "p1",
    field_name: fieldName,
    field_hash: fieldHash,
    value_a: a.answer,
    value_b: b.answer,
    reviewer_id: "rev1",
    source: "comparacao",
    origin_document_id: "doc1",
  };
}
