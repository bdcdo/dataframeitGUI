// Perguntas alteradas que voltam a ficar em aberto, só elas, numa codificação já
// enviada (#1128). `assignments.reopened_fields` diz quais foram pedidas; aqui se
// decide quais ainda esperam resposta. Puro/client-safe.
//
// O que prova que a resposta é de outra versão da pergunta é o hash gravado nela
// (`answer_field_hashes`). Resposta sem hash por campo (legado) não prova qual
// pergunta mudou e nunca reabre.
import { answersCurrentQuestion, parseAnswerProvenance, type AnswerProvenance } from "@/lib/answer-staleness";
import type { CodingResponseRow } from "@/lib/coding-initial-status";
import { isFieldAnswered } from "@/lib/coding-completeness";
import { isFieldVisible } from "@/lib/conditional";
import { latestPerRespondent } from "@/lib/latest-per-respondent";
import { groupBy } from "@/lib/utils";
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
  return fields
    .filter(
      (field) =>
        !answersCurrentQuestion(provenance, field) && isHumanField(field) && isFieldVisible(field, shown),
    )
    .map((field) => field.name);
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

/** Só se confirma resposta que existe, ou o branco da pergunta opcional. */
export const canConfirmAnswer = (field: PydanticField, answer: unknown) =>
  !resolveRequired(field.required) || isFieldAnswered(field, answer);

/**
 * Confirmações que valem: a pergunta está em aberto para a pessoa, aparece com as
 * respostas enviadas e pode ser confirmada.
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
        canConfirmAnswer(field, submittedAnswers[field.name]),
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
  updates: { id: string; reopened_fields: string[] }[];
}

/** O que a coordenação decidiu sobre as perguntas alteradas. */
export interface ReopenRequest {
  /** Pedidas de novo. */
  asked: readonly string[];
  /** Cuja resposta anterior fica: o pedido já feito é retirado. */
  kept: readonly string[];
}

/**
 * As marcas de cada tarefa sob `fields`, com as perguntas `asked` pedidas de novo
 * e sem as `kept`.
 * A marca que perdeu o objeto (pergunta removida, escondida ou de volta à versão
 * respondida) sai. O status da tarefa decorre das marcas, e quem o grava é o banco.
 */
export function planReopening(
  fields: PydanticField[],
  states: readonly CodingTaskState[],
  { asked, kept }: ReopenRequest,
): ReopenPlan {
  const keptNames = new Set(kept);
  return {
    read: Object.fromEntries(
      states.map(({ task, response }) => [task.id, [response?.updated_at ?? null, task.reopened_fields]]),
    ),
    updates: states.flatMap(({ task, response, isMember }) => {
      if (!response) return [];
      const wanted = [...task.reopened_fields, ...(isMember ? asked : [])].filter((name) => !keptNames.has(name));
      const next = awaitingQuestions(fields, storedCoding(response), wanted);
      const current = new Set(task.reopened_fields);
      if (next.length === current.size && next.every((name) => current.has(name))) return [];
      return [{ id: task.id, reopened_fields: next }];
    }),
  };
}

export interface OutdatedCount {
  /** Codificações com resposta de outra versão da pergunta. */
  codings: number;
  /** Dessas, as que já foram pedidas de novo e ainda esperam resposta. */
  open: number;
}

/** Por pergunta, quantas codificações um pedido alcança. */
export function countOutdated(
  fields: PydanticField[],
  states: readonly CodingTaskState[],
): Record<string, OutdatedCount> {
  const counts: Record<string, OutdatedCount> = {};
  for (const { task, response, isMember } of states) {
    if (!response || !isMember) continue;
    for (const name of outdatedQuestions(fields, storedCoding(response))) {
      const count = (counts[name] ??= { codings: 0, open: 0 });
      count.codings += 1;
      if (task.reopened_fields.includes(name)) count.open += 1;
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
  id: string;
  document_id: string;
  respondent_type: string;
  respondent_id?: string | null;
  answers: Record<string, unknown> | null;
  answer_field_hashes?: AnswerFieldHashes;
  is_partial: boolean;
  created_at: string;
}

/** Chave de (documento, pessoa). */
export const coderKey = (documentId: string, userId: string | null) => `${documentId}|${userId}`;

interface AwaitingInput {
  fields: PydanticField[];
  /** Tarefas de codificação; a marca de rodada anterior ficou no histórico e não conta. */
  tasks: readonly (Omit<CodingTask, "id"> & { round_id: string | null })[];
  currentRoundId: string | null;
  /** As vigentes. */
  responses: readonly ReopenableResponse[];
}

/** Quem ainda deve nova resposta a quais perguntas. */
function awaitingAnswers({ fields, tasks, currentRoundId, responses }: AwaitingInput) {
  const reopened = new Map(
    tasks.flatMap((task) =>
      task.round_id === currentRoundId && task.reopened_fields.length > 0
        ? [[coderKey(task.document_id, task.user_id), task.reopened_fields] as const]
        : [],
    ),
  );
  if (reopened.size === 0) return [];
  // Só a resposta mais recente de cada pessoa: a de rodada anterior não será refeita.
  const current = [...groupBy(responses, (r) => r.document_id).values()].flatMap(latestPerRespondent);
  return current.flatMap((response) => {
    if (response.respondent_type !== "humano") return [];
    const key = coderKey(response.document_id, response.respondent_id ?? null);
    const names = awaitingQuestions(fields, storedCoding(response), reopened.get(key) ?? []);
    return names.length > 0 ? [{ key, documentId: response.document_id, names: new Set(names) }] : [];
  });
}

/** Por (documento, pessoa), as perguntas à espera de nova resposta. */
export function awaitingByCoder(input: AwaitingInput): Map<string, ReadonlySet<string>> {
  return new Map(awaitingAnswers(input).map(({ key, names }) => [key, names]));
}

/** Como `awaitingByCoder`, com as perguntas de todos os codificadores do documento. */
export function awaitingByDocument(input: AwaitingInput): Map<string, ReadonlySet<string>> {
  const byDocument = new Map<string, ReadonlySet<string>>();
  for (const { documentId, names } of awaitingAnswers(input)) {
    byDocument.set(documentId, names.union(byDocument.get(documentId) ?? new Set()));
  }
  return byDocument;
}
