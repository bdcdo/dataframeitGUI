// Primitivas da relação entre uma resposta e o schema contra o qual ela foi
// codificada — ou seja, tudo que se apoia em `responses.answer_field_hashes`.
// Puro/client-safe: usado por server actions, componentes client e testes.
//
// Fonte única da relação entre uma resposta e o schema por campo. Uma chave
// com hash conhecido permite comparar versões; `null` prova apenas que o campo
// existia. Ausência em mapa não vazio significa que ele ainda não existia.
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";

/**
 * O que se sabe sobre o schema contra o qual a resposta foi codificada.
 *
 * - `per_field`: o mapa diz quais campos existiam e em que versão. Nunca vazio.
 * - `legacy_unknown`: resposta anterior à coluna, ou de projeto sem campos. Não
 *   dá para inferir nada por campo, e todo leitor supõe que o campo existia.
 */
export type AnswerProvenance =
  | { readonly kind: "per_field"; readonly hashes: Readonly<Record<string, string | null>> }
  | { readonly kind: "legacy_unknown" };

const LEGACY_UNKNOWN: AnswerProvenance = { kind: "legacy_unknown" };

/**
 * Único ponto que interpreta o valor cru de `responses.answer_field_hashes`.
 * `NULL` e `{}` significam a mesma coisa, e quem reler o vazio por conta
 * própria repete o #575: a sentinela de legado que nunca desligava.
 */
export function parseAnswerProvenance(raw: AnswerFieldHashes | undefined): AnswerProvenance {
  return raw && Object.keys(raw).length > 0 ? { kind: "per_field", hashes: raw } : LEGACY_UNKNOWN;
}

/** O valor a gravar na coluna: legado vai como `NULL`, nunca como `{}`. */
export function serializeAnswerProvenance(provenance: AnswerProvenance): AnswerFieldHashes {
  return provenance.kind === "per_field" ? provenance.hashes : null;
}

/** Respostas de uma linha com a proveniência já interpretada. */
export interface ProvenancedAnswers {
  id: string;
  answers: Record<string, unknown> | null | undefined;
  provenance: AnswerProvenance;
}

export function withProvenance(row: {
  id: string;
  answers: Record<string, unknown> | null | undefined;
  answer_field_hashes?: AnswerFieldHashes;
}): ProvenancedAnswers {
  return {
    id: row.id,
    answers: row.answers,
    provenance: parseAnswerProvenance(row.answer_field_hashes),
  };
}

// Projeção `name -> hash` de um conjunto de campos. A chave sempre existe;
// `null` representa um campo cuja proveniência não pode ser provada.
export function buildFieldHashMap(
  fields: PydanticField[],
): Record<string, string | null> {
  return Object.fromEntries(fields.map((field) => [field.name, field.hash ?? null]));
}

// True a menos que a response comprovadamente não tivesse o campo no schema
// contra o qual foi codificada. Em `legacy_unknown` não dá para inferir, então
// assume que o campo existia — sem isso, um campo obrigatório adicionado DEPOIS
// tornaria toda codificação anterior falsamente incompleta, e toda comparação
// antiga geraria um falso "(vazio)" divergente.
export function fieldExistedWhenCoded(provenance: AnswerProvenance, fieldName: string): boolean {
  return provenance.kind === "legacy_unknown" || Object.hasOwn(provenance.hashes, fieldName);
}

interface FieldStalenessInput {
  provenance: AnswerProvenance;
  /** Hash do schema inteiro na response — só usado no fallback legacy. */
  pydanticHash: string | null;
  fieldName: string;
  /** `buildFieldHashMap` dos campos atuais do projeto. */
  currentFieldHashes: Record<string, string | null>;
  /** Hash do schema inteiro no projeto — só usado no fallback legacy. */
  projectPydanticHash: string | null;
}

// True quando o campo mudou entre o schema da codificação e o atual. Um dos
// lados faltando também conta como stale: não dá para provar que é o mesmo
// campo. Sem o snapshot per-campo (response legacy) resta comparar o hash do
// schema INTEIRO, que marca stale todo campo de uma response antiga mesmo que
// só um campo alheio tenha mudado — é grosseiro de propósito, é só o fallback.
export function isFieldStale({
  provenance,
  pydanticHash,
  fieldName,
  currentFieldHashes,
  projectPydanticHash,
}: FieldStalenessInput): boolean {
  if (provenance.kind === "legacy_unknown") {
    return !!projectPydanticHash && pydanticHash !== projectPydanticHash;
  }
  const { hashes } = provenance;
  if (!Object.hasOwn(hashes, fieldName)) return true;
  const saved = hashes[fieldName];
  return (
    !saved ||
    !Object.hasOwn(currentFieldHashes, fieldName) ||
    saved !== currentFieldHashes[fieldName]
  );
}

// Se a resposta ao campo foi dada à versão ATUAL da pergunta, para os
// julgamentos presos a respostas (a equivalência "=" de valor só funde a
// resposta dada à versão da pergunta dela). Só o hash gravado
// na resposta prova a versão: diferente do atual, ou campo que saiu do schema
// (removido ou renomeado), reprova. Sem hash do campo na resposta (proveniência
// legada, chave ausente ou `null`) não há como provar, e a ausência não
// invalida sozinha, a mesma política de `reviews.field_hash` NULL em
// `review-validity.ts`. Campo atual sem hash com resposta carimbada reprova,
// como lá.
//
// Diferente de `isFieldStale`, que marca como desatualizada a resposta sem
// proveniência: aquela é a leitura da tela (avisar o revisor), esta decide se
// um julgamento já feito cai.
//
// A cópia SQL é `response_answers_current_question`, com a mesma matriz de
// casos nos testes: com ela o banco recusa gravar a equivalência a partir de
// resposta de outra versão (`record_value_equivalences`). A equivalência tem
// o próprio `field_hash`, que o save do schema confere para levá-la ao
// histórico; todo leitor passa por `lib/equivalence.ts` (`answerGroupKeys`,
// `cardGroupKeys`), que aplica as duas regras.
export function answersCurrentQuestion(
  provenance: AnswerProvenance,
  field: Pick<PydanticField, "name" | "hash"> | undefined,
): boolean {
  if (!field) return false;
  if (provenance.kind === "legacy_unknown") return true;
  // Sem `Object.hasOwn`: o que o protótipo devolve para um nome como
  // "constructor" não é string e cai no mesmo caso da chave ausente.
  const saved: unknown = provenance.hashes[field.name];
  if (typeof saved !== "string") return true;
  return saved === field.hash;
}
