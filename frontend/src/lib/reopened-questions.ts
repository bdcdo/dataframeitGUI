// Perguntas alteradas que voltam a ficar em aberto, só elas, numa codificação já
// enviada (#1128). `assignments.reopened_fields` diz quais foram pedidas; aqui se
// decide quais ainda esperam resposta. Puro/client-safe.
//
// O que prova que a resposta é de outra versão da pergunta é o hash gravado nela
// (`answer_field_hashes`). Resposta sem hash por campo (legado) não prova qual
// pergunta mudou e nunca reabre.
import { parseAnswerProvenance, type AnswerProvenance } from "@/lib/answer-staleness";
import type { CodingResponseRow } from "@/lib/coding-initial-status";
import { isFieldAnswered } from "@/lib/coding-completeness";
import { isFieldVisible } from "@/lib/conditional";
import { isHumanField, resolveRequired } from "@/lib/pydantic-field";
import { sanitizeStoredAnswers } from "@/lib/response-snapshot";
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";

interface StoredCoding {
  answers: Record<string, unknown> | null | undefined;
  provenance: AnswerProvenance;
}

/**
 * As perguntas que a pessoa vê e cuja resposta é de outra versão, na ordem do
 * formulário. A visibilidade é a da tela: a resposta que já não cabe nas opções
 * não abre condicional.
 */
export function outdatedQuestions(fields: PydanticField[], { answers, provenance }: StoredCoding): string[] {
  if (provenance.kind === "legacy_unknown") return [];
  const shown = sanitizeStoredAnswers(fields, answers);
  return fields.flatMap((field) => {
    const answered = Object.hasOwn(provenance.hashes, field.name) ? provenance.hashes[field.name] : null;
    const outdated = answered !== null && answered !== field.hash;
    return outdated && isHumanField(field) && isFieldVisible(field, shown) ? [field.name] : [];
  });
}

/** Das perguntas marcadas na tarefa, as que ainda esperam resposta. */
export function awaitingQuestions(
  fields: PydanticField[],
  coding: StoredCoding,
  reopenedFields: readonly string[],
): string[] {
  if (reopenedFields.length === 0) return [];
  const reopened = new Set(reopenedFields);
  return outdatedQuestions(fields, coding).filter((name) => reopened.has(name));
}

/**
 * Confirmações que valem: a pergunta está em aberto para a pessoa, aparece com as
 * respostas enviadas e tem resposta, ou é opcional.
 */
export function acceptedConfirmations(
  fields: PydanticField[],
  submittedAnswers: Record<string, unknown>,
  reopenedFields: readonly string[],
  confirmedFields: readonly string[],
): string[] {
  const confirmable = new Set(reopenedFields).intersection(new Set(confirmedFields));
  return fields
    .filter(
      (field) =>
        confirmable.has(field.name) &&
        isFieldVisible(field, submittedAnswers) &&
        (!resolveRequired(field.required) || isFieldAnswered(field, submittedAnswers[field.name])),
    )
    .map((field) => field.name);
}

/**
 * O que continua em aberto depois de um envio: o que já estava e não foi
 * respondido, a resposta dada a uma versão que mudou com a tela aberta e, em
 * tarefa reaberta, a condicional que a nova resposta fez aparecer.
 */
export function questionsLeftOpen(input: {
  fields: PydanticField[];
  before: StoredCoding | null;
  after: StoredCoding;
  reopenedFields: readonly string[];
}): string[] {
  const { fields, before, after, reopenedFields } = input;
  const outdatedBefore = new Set(before ? outdatedQuestions(fields, before) : []);
  const reopened = new Set(reopenedFields);
  const hashBefore = hashesOf(before);
  const hashAfter = hashesOf(after);
  return outdatedQuestions(fields, after).filter(
    (name) =>
      reopened.has(name) ||
      hashBefore[name] !== hashAfter[name] ||
      (reopened.size > 0 && !outdatedBefore.has(name)),
  );
}

function hashesOf(coding: StoredCoding | null): Readonly<Record<string, string | null>> {
  return coding?.provenance.kind === "per_field" ? coding.provenance.hashes : {};
}

/** Tarefa de codificação da rodada corrente. */
export interface CodingTask {
  id: string;
  document_id: string;
  user_id: string;
  reopened_fields: string[];
}

export interface CodedResponse extends CodingResponseRow {
  answers: Record<string, unknown> | null;
  answer_field_hashes: AnswerFieldHashes;
  updated_at: string;
}

export interface CodingTaskState {
  task: CodingTask;
  /** A resposta vigente da pessoa no documento, na rodada da tarefa. */
  response: CodedResponse | null;
  /** Quem saiu do projeto não responde mais, e nada reabre para ele. */
  isMember: boolean;
}

/** O `p_plan` de `apply_reopened_questions`. */
export interface ReopenPlan {
  /** O que o banco confere: por tarefa, `updated_at` da resposta e as marcas lidas. */
  read: Record<string, [string | null, string[]]>;
  updates: { id: string; reopened_fields: string[]; status: string; completed_at: string | null }[];
}

/**
 * As marcas de cada tarefa sob `fields`, com as perguntas `asked` pedidas de novo.
 * A marca que perdeu o objeto (pergunta removida, escondida ou de volta à versão
 * respondida) sai, e a tarefa que ficou sem nenhuma volta ao status da resposta.
 */
export function planReopening(
  fields: PydanticField[],
  states: readonly CodingTaskState[],
  asked: readonly string[],
): ReopenPlan {
  return {
    read: Object.fromEntries(
      states.map(({ task, response }) => [task.id, [response?.updated_at ?? null, task.reopened_fields]]),
    ),
    updates: states.flatMap(({ task, response, isMember }) => {
      if (!response) return [];
      const wanted = isMember ? [...task.reopened_fields, ...asked] : task.reopened_fields;
      const next = awaitingQuestions(fields, storedCoding(response), wanted);
      const current = new Set(task.reopened_fields);
      if (next.length === current.size && next.every((name) => current.has(name))) return [];
      const status =
        next.length > 0
          ? { status: "em_andamento", completed_at: null }
          : statusBeforeReopening(response);
      return [{ id: task.id, reopened_fields: next, ...status }];
    }),
  };
}

/**
 * O status da tarefa sem perguntas em aberto. `is_partial`, e não a régua de hoje:
 * obrigatória criada depois do envio não desfaz a conclusão que ele teve.
 */
function statusBeforeReopening({ is_partial, updated_at }: CodedResponse) {
  return is_partial
    ? { status: "em_andamento", completed_at: null }
    : { status: "concluido", completed_at: updated_at };
}

/** Quantas codificações voltariam a ficar em aberto em cada pergunta. */
export function countReopenable(
  fields: PydanticField[],
  states: readonly CodingTaskState[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { task, response, isMember } of states) {
    if (!response || !isMember) continue;
    for (const name of outdatedQuestions(fields, storedCoding(response))) {
      if (!task.reopened_fields.includes(name)) counts[name] = (counts[name] ?? 0) + 1;
    }
  }
  return counts;
}

export function storedCoding(row: {
  answers: Record<string, unknown> | null;
  answer_field_hashes?: AnswerFieldHashes;
}): StoredCoding {
  return { answers: row.answers, provenance: parseAnswerProvenance(row.answer_field_hashes) };
}

/** O que o envio declara ter mostrado: o hash de cada pergunta na tela. */
export function presentedHashes(fields: readonly PydanticField[]): Record<string, string> {
  return Object.fromEntries(fields.flatMap(({ name, hash }) => (hash ? [[name, hash]] : [])));
}

export interface ReopenableResponse {
  document_id: string;
  respondent_type: string;
  respondent_id?: string | null;
  answers: Record<string, unknown> | null;
  answer_field_hashes?: AnswerFieldHashes;
}

/** Chave de (documento, pessoa). */
export const coderKey = (documentId: string, userId: string | null) => `${documentId}|${userId}`;

/**
 * Por (documento, pessoa), as perguntas à espera de nova resposta. `tasks` são as
 * de codificação da rodada corrente, e `responses`, as vigentes.
 */
export function awaitingByCoder(
  fields: PydanticField[],
  tasks: readonly Omit<CodingTask, "id">[],
  responses: readonly ReopenableResponse[],
): Map<string, ReadonlySet<string>> {
  const reopened = new Map(
    tasks.flatMap((task) =>
      task.reopened_fields.length > 0
        ? [[coderKey(task.document_id, task.user_id), task.reopened_fields] as const]
        : [],
    ),
  );
  const awaiting = new Map<string, ReadonlySet<string>>();
  if (reopened.size === 0) return awaiting;
  for (const response of responses) {
    if (response.respondent_type !== "humano") continue;
    const key = coderKey(response.document_id, response.respondent_id ?? null);
    const names = awaitingQuestions(fields, storedCoding(response), reopened.get(key) ?? []);
    if (names.length > 0) awaiting.set(key, new Set(names));
  }
  return awaiting;
}

/** Como `awaitingByCoder`, com as perguntas de todos os codificadores do documento. */
export function awaitingByDocument(
  ...args: Parameters<typeof awaitingByCoder>
): Map<string, ReadonlySet<string>> {
  const byDocument = new Map<string, ReadonlySet<string>>();
  for (const [key, names] of awaitingByCoder(...args)) {
    const documentId = key.split("|", 1)[0];
    byDocument.set(documentId, (byDocument.get(documentId) ?? new Set()).union(names));
  }
  return byDocument;
}
