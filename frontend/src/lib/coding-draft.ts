import { isFieldVisible } from "@/lib/conditional";
import { isBlankAnswer } from "@/lib/blank-answer";
import { sanitizeStoredAnswers } from "@/lib/response-snapshot";
import { stableStringify } from "@/lib/schema-utils";
import { isSubfieldRecord as isRecord } from "@/lib/subfield-value";
import type { PydanticField } from "@/lib/types";

// Rascunho local das RESPOSTAS de codificação. Espelha deliberadamente o
// desenho de `schema-draft.ts` (envelope versionado + leitura de 4 estados),
// porque as armadilhas são as mesmas e já foram pagas uma vez lá. O que muda é
// o escopo — aqui a chave desce até o documento — e o baseline, que aqui é um
// snapshot de conteúdo em vez de uma `revision` monotônica: respostas não têm
// versionamento no banco, e `updated_at` não diria QUAIS campos mudaram.
//
// Esta camada não toca em `window`: só conhece string -> resultado tipado. Todo
// o I/O vive em `coding-draft-storage.ts`.
export const CODING_DRAFT_FORMAT_VERSION = 1;

const CODING_DRAFT_KEY_PREFIX = "dataframeit:coding-draft:";

// O escopo é recebido inteiro, nunca como `projectId: string` solto — é o que
// impede, por construção, que se construa uma chave sem usuário. O motivo está
// em `useSchemaDraft` e vale igual aqui: o localStorage é do navegador, não da
// sessão, e nada o limpa no logout. Sem o usuário na chave, duas pesquisadoras
// que dividem a mesma máquina veem o rascunho uma da outra.
//
// O `userId` correto é o membro DONO da escrita (`ownMemberUserId` de
// `resolveProjectQueueIdentity`), nunca o `queueUserId` da impersonação: sob
// `?viewAsUser=` a fila exibida muda, mas o ator das mutations não. Chavear
// pelo usuário observado faria o master depositar rascunho no slot alheio.
export interface CodingDraftScope {
  userId: string;
  projectId: string;
  documentId: string;
}

export function codingDraftStorageKey(scope: CodingDraftScope): string {
  return `${CODING_DRAFT_KEY_PREFIX}${scope.userId}:${scope.projectId}:${scope.documentId}`;
}

// Prefixo de varredura do GC: delimita os slots DESTE usuário. O GC nunca sai
// daqui — apagar rascunho de outro usuário numa máquina compartilhada é apagar
// trabalho alheio.
export function codingDraftUserPrefix(userId: string): string {
  return `${CODING_DRAFT_KEY_PREFIX}${userId}:`;
}

// As notas viajam no mesmo diff que as respostas, sob a chave que o servidor já
// usa para elas (`justifications._notes`, ver `saveResponse`). Um único diff
// nomeado é o que permite à faixa de recuperação listar o que seria
// sobrescrito sem manter um caminho paralelo só para as notas.
export const CODING_DRAFT_NOTES_KEY = "_notes";

export interface CodingSnapshot {
  // Sem tipagem por campo, de propósito. O schema Pydantic do projeto pode ter
  // mudado entre a escrita e a leitura deste envelope; uma leitura que conhecesse
  // os tipos rejeitaria o rascunho INTEIRO por causa de um campo que virou grupo
  // (o caso real medido no #606). A validação contra o schema acontece na hora
  // de APLICAR, via `sanitizeCodingSnapshot`. Aqui só se exige a forma estrutural.
  answers: Record<string, unknown>;
  notes: string;
}

export interface CodingDraftEnvelope {
  formatVersion: typeof CODING_DRAFT_FORMAT_VERSION;
  writeToken: string;
  // Redundantes com a chave, e não por decoração: o separador é `:` e três
  // UUIDs se parecem. Sem esta cópia, um bug de composição/parse de chave
  // aplicaria as respostas do documento A no documento B — fabricar dado de
  // pesquisa em silêncio é o pior desfecho que esta feature consegue produzir.
  // Com ela, o mesmo bug degrada para "rascunho descartado".
  userId: string;
  projectId: string;
  documentId: string;
  // Alimenta três consumidores: o TTL do GC, a evicção por idade e o "há N
  // horas" da faixa de recuperação. `schema-draft` não tem nenhum dos três
  // porque lá existe um slot por projeto; aqui existe um por documento.
  updatedAt: number;
  // O que estava na tela quando este rascunho nasceu. É o que permite
  // distinguir "o servidor não andou desde então" de "andou, e retomar
  // sobrescreve" — sem construir um merge de três vias.
  base: CodingSnapshot;
  draft: CodingSnapshot;
}

// A forma é conferida à mão, e não com Zod como em `schema-draft`: só este
// envelope já bastaria para pôr a biblioteca no carregamento inicial da tela de
// codificação. O `Record<keyof ...>` obriga toda propriedade nova a ter checagem.
type Shape<T> = Record<keyof T, (value: unknown) => boolean>;

const isNonEmptyString = (value: unknown) => typeof value === "string" && value !== "";

const SNAPSHOT_SHAPE: Shape<CodingSnapshot> = {
  answers: isRecord,
  notes: (value) => typeof value === "string",
};
const isSnapshot = (value: unknown) => matchesShape(value, SNAPSHOT_SHAPE);

const ENVELOPE_SHAPE: Shape<CodingDraftEnvelope> = {
  formatVersion: (value) => value === CODING_DRAFT_FORMAT_VERSION,
  writeToken: isNonEmptyString,
  userId: isNonEmptyString,
  projectId: isNonEmptyString,
  documentId: isNonEmptyString,
  updatedAt: (value) => Number.isSafeInteger(value) && (value as number) >= 0,
  base: isSnapshot,
  draft: isSnapshot,
};

// Fechada: propriedade desconhecida reprova, tanto quanto a que falta.
function matchesShape<T>(value: unknown, shape: Shape<T>): value is T {
  if (!isRecord(value)) return false;
  const keys = Object.keys(shape) as (keyof T & string)[];
  return (
    Object.keys(value).every((key) => Object.hasOwn(shape, key)) &&
    keys.every((key) => shape[key](value[key]))
  );
}

// Mesma taxonomia de `schema-draft.ts`, pelo mesmo motivo: colapsar "não tem
// nada" e "tem algo que não sei ler" num único `null` faz o compare-and-swap
// concluir "slot livre" e sobrescrever, em silêncio, o rascunho de uma aba mais
// nova durante um deploy que bumpe o formato.
export type CodingDraftRead =
  | { kind: "empty" }
  | { kind: "draft"; draft: CodingDraftEnvelope }
  | { kind: "stale-format"; formatVersion: number }
  | { kind: "newer-format"; formatVersion: number };

export function readCodingDraft(raw: string | null): CodingDraftRead {
  if (!raw) return { kind: "empty" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "empty" };
  }

  if (matchesShape(parsed, ENVELOPE_SHAPE)) return { kind: "draft", draft: parsed };

  // Só o marcador de formato: um envelope que existe mas que este build não sabe ler.
  const formatVersion = isRecord(parsed) ? parsed.formatVersion : undefined;
  if (typeof formatVersion === "number" && Number.isSafeInteger(formatVersion)) {
    return {
      kind: formatVersion > CODING_DRAFT_FORMAT_VERSION ? "newer-format" : "stale-format",
      formatVersion,
    };
  }

  return { kind: "empty" };
}

export function parseCodingDraft(raw: string | null): CodingDraftEnvelope | null {
  const read = readCodingDraft(raw);
  return read.kind === "draft" ? read.draft : null;
}

// Segunda barreira contra o envelope certo no slot errado. A primeira é a
// chave; esta prova que o conteúdo concorda com ela.
export function envelopeMatchesScope(
  envelope: CodingDraftEnvelope,
  scope: CodingDraftScope,
): boolean {
  return (
    envelope.userId === scope.userId &&
    envelope.projectId === scope.projectId &&
    envelope.documentId === scope.documentId
  );
}

const sameValue = (a: unknown, b: unknown): boolean => stableStringify(a) === stableStringify(b);

// Nomes dos campos em que dois snapshots discordam, restrito aos campos que o
// schema atual conhece — mais `_notes` quando as notas diferem.
//
// A restrição a `fields` não é um detalhe de performance: uma resposta a campo
// que saiu do schema não tem onde aparecer, então contá-la aqui faria a faixa
// oferecer um rascunho cuja retomada não mudaria nada de visível. Quem responde
// por ela é `unplacedAnswers`.
//
// A comparação é por `stableStringify` para que reordenar as chaves de um valor
// composto — um grupo de subcampos, tipicamente — não passe por edição.
export function diffCodingSnapshots(
  a: CodingSnapshot,
  b: CodingSnapshot,
  fields: PydanticField[],
): string[] {
  const changed: string[] = [];
  for (const field of fields) {
    if (!sameValue(a.answers[field.name], b.answers[field.name])) changed.push(field.name);
  }
  if (a.notes !== b.notes) changed.push(CODING_DRAFT_NOTES_KEY);
  return changed;
}

// O conteúdo do envelope que a tela consegue mostrar: descarta opção, pergunta e
// condicional que o schema atual não aceita. Sem schema não há formulário, e
// portanto nada a mostrar (`sanitizeStoredAnswers` devolveria o JSON cru).
//
// Resposta em branco sai também: digitar e apagar deixa `""` (ou `[]`) onde não
// havia chave, e contar isso como diferença ofereceria um rascunho vazio.
function sanitizeCodingSnapshot(
  snapshot: CodingSnapshot,
  fields: PydanticField[],
): CodingSnapshot {
  const answers = fields.length > 0 ? sanitizeStoredAnswers(fields, snapshot.answers) : {};
  return {
    answers: Object.fromEntries(
      Object.entries(answers).filter(([, value]) => !isBlankAnswer(value)),
    ),
    notes: snapshot.notes,
  };
}

/** Os campos em que duas codificações diferem para quem lê: branco é igual a ausente. */
export function diffShownAnswers(
  a: CodingSnapshot,
  b: CodingSnapshot,
  fields: PydanticField[],
): string[] {
  return diffCodingSnapshots(sanitizeCodingSnapshot(a, fields), sanitizeCodingSnapshot(b, fields), fields);
}

// O que a pesquisadora mudou (`draft`) e a partir de quê (`base`), sem a
// identidade nem a posse do slot.
export type CodingDraftContent = Pick<CodingDraftEnvelope, "base" | "draft" | "updatedAt">;

function editedAnswerNames({ base, draft }: Pick<CodingDraftContent, "base" | "draft">): string[] {
  const names = new Set([...Object.keys(base.answers), ...Object.keys(draft.answers)]);
  return [...names].filter((name) => !sameValue(base.answers[name], draft.answers[name]));
}

export interface UnplacedAnswer {
  name: string;
  value: unknown;
}

// Respostas digitadas que o formulário atual não aceita mais, porque a pergunta, a
// opção ou a condição mudou. Retomar não as traz de volta e o servidor nunca as
// recebeu: sem este registro elas sumiriam caladas no saneamento.
//
// Fica de fora a resposta em branco, que não tem conteúdo a perder — inclusive a
// condicional que a própria tela escondeu, que o formulário já grava como `null`.
function unplacedAnswers(
  content: Pick<CodingDraftContent, "base" | "draft">,
  fields: PydanticField[],
): UnplacedAnswer[] {
  const typed = content.draft.answers;
  const placed = sanitizeCodingSnapshot(content.draft, fields).answers;
  return editedAnswerNames(content)
    .filter((name) => !isBlankAnswer(typed[name]) && !sameValue(typed[name], placed[name]))
    .map((name) => ({ name, value: typed[name] }));
}

// O que o envelope guarda e a tela NÃO mostra: a oferta que ainda não foi
// decidida e, depois de retomar, as respostas que não couberam no formulário.
// `shown` é o que a tela exibia quando isso foi apurado — é contra ele que se
// sabe se a pesquisadora mexeu numa resposta.
export interface HeldDraft extends CodingDraftContent {
  shown: CodingSnapshot;
}

// Junta ao que está na tela o que continua só no envelope. Sem isto, a primeira
// tecla com a oferta pendente (ou o envio) regravava o slot só com o formulário,
// e o trabalho oferecido sumia com a faixa ainda na tela.
//
// O que a pesquisadora digitou por cima vence; o que ela não tocou fica. Marcar
// e desmarcar uma pergunta que estava em branco conta como não ter tocado.
export function withHeldDraft(
  live: Pick<CodingDraftContent, "base" | "draft">,
  held: HeldDraft | null,
): Pick<CodingDraftContent, "base" | "draft"> {
  if (!held) return live;
  const base = { ...live.base, answers: { ...live.base.answers } };
  const draft = { ...live.draft, answers: { ...live.draft.answers } };
  for (const name of editedAnswerNames(held)) {
    const onScreen = live.draft.answers[name];
    const shown = held.shown.answers[name];
    const untouched =
      sameValue(onScreen, shown) || (isBlankAnswer(onScreen) && isBlankAnswer(shown));
    if (!untouched) continue;
    if (sameValue(onScreen, held.draft.answers[name])) continue;
    base.answers[name] = held.base.answers[name];
    draft.answers[name] = held.draft.answers[name];
  }
  const notesOnScreen = live.draft.notes;
  if (
    held.base.notes !== held.draft.notes &&
    notesOnScreen === held.shown.notes &&
    notesOnScreen !== held.draft.notes
  ) {
    base.notes = held.base.notes;
    draft.notes = held.draft.notes;
  }
  return { base, draft };
}

// O que "Retomar" põe no formulário. Onde a resposta do rascunho não cabe, vale a
// que já está na tela: deixar a pergunta em branco faria o próximo envio apagar do
// servidor uma resposta que ninguém quis apagar. O mesmo vale para a condicional que
// o rascunho escondia: se o gatilho volta ao do servidor, ela volta junto (e, se
// continuar escondida, o saneamento a tira de novo).
function restorableDraft(
  draft: CodingSnapshot,
  unplaced: UnplacedAnswer[],
  onScreen: CodingSnapshot,
  fields: PydanticField[],
): CodingSnapshot {
  const placed = sanitizeCodingSnapshot(draft, fields).answers;
  const answers = { ...draft.answers };
  for (const { name } of unplaced) {
    if (isBlankAnswer(placed[name])) answers[name] = onScreen.answers[name];
  }
  for (const field of fields) {
    if (!isFieldVisible(field, draft.answers)) answers[field.name] = onScreen.answers[field.name];
  }
  return sanitizeCodingSnapshot({ ...draft, answers }, fields);
}

export type CodingDraftRecovery =
  // Sem envelope legível: nada a oferecer.
  | { kind: "none" }
  // O rascunho repete o que o servidor já tem. Retomá-lo não mudaria nada, e
  // oferecer seria ruído que ensina a pesquisadora a ignorar a faixa — a
  // primeira coisa que a tornaria inútil no dia em que ela importa.
  | { kind: "redundant" }
  // Só restam respostas que não cabem no formulário atual. Não há o que
  // retomar, mas apagar o slot perderia esse trabalho sem aviso.
  | { kind: "orphaned"; unplaced: UnplacedAnswer[] }
  // O servidor não andou desde que o rascunho nasceu: retomar só acrescenta.
  | {
      kind: "resumable";
      draft: CodingSnapshot;
      updatedAt: number;
      changedFields: string[];
      unplaced: UnplacedAnswer[];
    }
  // O servidor andou. Retomar ainda é legítimo — é trabalho da própria
  // pesquisadora —, mas ela precisa saber o que perde.
  | {
      kind: "diverged";
      draft: CodingSnapshot;
      updatedAt: number;
      changedFields: string[];
      overwrittenFields: string[];
      unplaced: UnplacedAnswer[];
    };

// Decide o que oferecer ao reabrir um documento. Puro: recebe o conteúdo do
// envelope, o que o servidor entregou no render (`remote`) e o schema atual.
//
// Tudo é saneado antes de comparar: com o valor cru, uma opção que saiu do schema
// seria anunciada como retomável (e retomar não a traria) ou como mudança feita no
// servidor, e uma múltipla escolha desmarcada (`[]`) diferiria de uma ausente.
export function classifyCodingDraft(
  content: CodingDraftContent | null,
  remote: CodingSnapshot,
  fields: PydanticField[],
): CodingDraftRecovery {
  if (!content) return { kind: "none" };

  const { updatedAt } = content;
  const onScreen = sanitizeCodingSnapshot(remote, fields);
  const unplaced = unplacedAnswers(content, fields);
  const draft = restorableDraft(content.draft, unplaced, onScreen, fields);

  // O que retomar mudaria em relação ao que está na tela.
  const changedFields = diffCodingSnapshots(draft, onScreen, fields);
  if (changedFields.length === 0) {
    return unplaced.length > 0 ? { kind: "orphaned", unplaced } : { kind: "redundant" };
  }

  // O que o servidor mudou desde que este rascunho nasceu.
  const remoteMoved = diffCodingSnapshots(
    sanitizeCodingSnapshot(content.base, fields),
    onScreen,
    fields,
  );
  if (remoteMoved.length === 0) {
    return { kind: "resumable", draft, updatedAt, changedFields, unplaced };
  }

  // A INTERSEÇÃO, não `remoteMoved` inteiro: um campo que o servidor mudou e
  // que o rascunho não toca não seria sobrescrito por retomar. Listá-lo como
  // perda é mentira que empurra a pesquisadora a descartar trabalho bom.
  const changedSet = new Set(changedFields);
  return {
    kind: "diverged",
    draft,
    updatedAt,
    changedFields,
    overwrittenFields: remoteMoved.filter((name) => changedSet.has(name)),
    unplaced,
  };
}
