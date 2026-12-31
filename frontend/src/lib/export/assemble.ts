// Montagem pura e testável dos datasets de export, portada do RSC
// reviews/export/page.tsx. Sem I/O: recebe as linhas cruas do Supabase e devolve
// as visões Documentos/Respostas/Gabarito + o CSV unificado já como string[][].
//
// Decisões de design:
// - A BASE é a tabela documents (não as respostas): identidade e título de cada
//   documento vêm daí (document_id = external_id || id), de forma consistente em
//   TODAS as visões — assim o XLSX cruza abas pelo mesmo id. Respostas e reviews
//   de documentos fora da base (ex.: excluídos) são descartados: nenhuma linha
//   do arquivo referencia documento ausente da visão Documentos.
// - Colunas originais: união preservando a ordem do CSV, docs por created_at asc.
// - Colisão de nome de coluna original com controle/campo do schema → original_<nome>.

import type { AnswerFieldHashes, DocumentMetadata, PydanticField } from "@/lib/types";
import { groupBy } from "@/lib/utils";
import {
  multiAnswersAgree,
} from "@/lib/compare-multi-options";
import {
  answerGroupKeys,
  currentValueEquivalences,
  equivalenceValueKey,
  groupValueEquivalencesByField,
  type ValueEquivalence,
} from "@/lib/equivalence";
import { answersCurrentQuestion, withProvenance } from "@/lib/answer-staleness";
import { isResponseCompared } from "@/lib/compare-divergence";
import { isFieldVisible } from "@/lib/conditional";
import { isExportedField } from "@/lib/pydantic-field";
import { withAccentedSpelling } from "@/lib/accented-spelling";
import { latestPerRespondent } from "@/lib/latest-per-respondent";
import type { AutoReviewCell, AutoReviewProvenance } from "@/lib/auto-review-computed";
import { valueLabels, withChosenLabels, type LabeledEquivalence } from "./equivalence-labels";
import { claimHeader, formatExportValue, formatVerdict } from "./format";
import { decisionUnderVerdict, effectiveErrorResolution, errorResolutionComment, type EffectiveErrorResolution, type ErrorResolutionRow } from "@/lib/error-resolution";
import { resolveValidCells, reviewIsValid, type CellDecision, type ReviewerRole } from "@/lib/review-validity";
import { verdictDivergence, type VerdictDivergence } from "@/lib/reviews/verdict-divergence";
import { isSubmittedResponse } from "@/lib/compare-version";

export interface ExportSheet {
  headers: string[];
  rows: string[][];
}

export interface ExportDataset {
  projectName: string;
  documents: ExportSheet;
  responses: ExportSheet;
  verdicts: ExportSheet;
  /** Células do Gabarito em branco, com o motivo. Só vai para o XLSX. */
  pending: ExportSheet;
  /** Células do Gabarito preenchidas pela opção `fillFromLlm`. Só vai para o XLSX. */
  llmOnly: ExportSheet;
  csv: ExportSheet;
  /** Células com vereditos divergentes, listadas em `DIVERGENCE_COLUMN`. */
  divergentCells: number;
  /** Células que o consenso das respostas decidiu, sem veredito (`ORIGIN_COLUMN`). */
  consensusCells: number;
}

export interface ExportDocument {
  id: string;
  external_id: string | null;
  title: string | null;
  created_at: string;
  metadata: DocumentMetadata | null;
}

export interface ExportResponse {
  id: string;
  document_id: string;
  respondent_name: string | null;
  respondent_type: string;
  /** Marca a autocomparação: o revisor que também codificou o documento. */
  respondent_id?: string | null;
  answers: Record<string, unknown> | null;
  /** Decide se um par "=" ainda vale para a versão atual da pergunta. */
  answer_field_hashes?: AnswerFieldHashes;
  /** Rascunho, pela régua da Comparação (`isSubmittedResponse`). */
  is_partial: boolean;
  round_id?: string | null;
  /** Escolhe a resposta que vale de quem respondeu em mais de uma rodada. */
  created_at: string;
}

/** O valor e a proveniência da auto-revisão numa célula. */
export type ExportAutoReviewCell = Pick<AutoReviewCell, "documentId" | "fieldName" | "provenance" | "answer">;

export interface ExportReview {
  id: string;
  document_id: string;
  field_name: string;
  verdict: string;
  comment: string | null;
  reviewer_role: ReviewerRole | null;
  decided_at: string;
  /** `reviews.field_hash`: o hash do campo quando a arbitragem foi feita. */
  field_hash: string | null;
  chosen_response_id: string | null;
  /** Marca a autocomparação e dá o autor do veredito divergente. */
  reviewer_id?: string | null;
}

export interface AssembleInput {
  projectName: string;
  fields: PydanticField[];
  minResponses: number;
  documents: ExportDocument[];
  /** id do documento -> texto extraído do PDF, que não está em `metadata`. */
  pdfTexts?: ReadonlyMap<string, string>;
  responses: ExportResponse[];
  reviews: ExportReview[];
  /** id do revisor -> nome do perfil, para a coluna de divergência. */
  reviewerNames?: ReadonlyMap<string, string>;
  errorResolutions?: ErrorResolutionRow[];
  /** Equivalências de valor do projeto (`value_equivalences`), COM `field_hash`. */
  equivalences?: ValueEquivalence[];
  /** Vazio quando o projeto não usa auto-revisão. */
  autoReviewCells?: readonly ExportAutoReviewCell[];
  /**
   * Preenche com a resposta do LLM a célula do Gabarito que nenhum
   * pesquisador respondeu, e põe os campos `llm_only` nas colunas. Desligado
   * por padrão porque o Gabarito serve para medir o LLM: uma célula com o valor
   * dele contaria como acerto dele mesmo. Ligado, o arquivo serve para usar o
   * dado, e as células que só o LLM preencheu ficam listadas na aba "Só LLM".
   */
  fillFromLlm?: boolean;
  /**
   * Conta os rascunhos no Gabarito e nas Pendências. Desligado por padrão
   * porque a Comparação não os considera (`isSubmittedResponse`): rascunho é
   * resposta que o pesquisador não entregou, e a célula que só ele preenchia
   * sai em branco, com o motivo que as demais respostas derem. O documento em
   * que todo pesquisador só tem rascunho conta como não codificado e não
   * entra nas Pendências. Independe de `fillFromLlm`: sem o rascunho, a
   * célula que ninguém mais respondeu é célula sem pesquisador, e a opção do
   * LLM a preenche. As abas Respostas e o CSV mostram os rascunhos com a
   * opção ligada ou não, marcados em `DRAFT_COLUMN`.
   */
  includeDrafts?: boolean;
  /**
   * Os documentos (`documents.id`) com alguma atribuição de comparação, aberta
   * ou concluída, na rodada atual do projeto. Separa, nas Pendências, a
   * divergência que já tem quem a arbitre ("aguarda arbitragem") da que
   * ninguém foi chamado a arbitrar. Sem o campo, todo documento conta como
   * atribuído, e o motivo é sempre "aguarda arbitragem".
   */
  comparedDocumentIds?: ReadonlySet<string>;
  /** id da rodada -> nome, para `ROUND_COLUMN`. */
  roundLabels?: ReadonlyMap<string, string>;
}

// Colunas de controle do CSV unificado + reviewer_comments. Formam, junto dos
// nomes dos campos do schema, o conjunto "reservado" contra o qual as colunas
// originais podem colidir.
const CONTROL_COLUMNS = [
  "document_id",
  "document_title",
  "respondent",
  "respondent_type",
  "source",
] as const;
const REVIEWER_COMMENTS = "reviewer_comments";
// Marca de rascunho nas linhas de resposta (abas Respostas e CSV). Vai no fim
// das duas, depois de `reviewer_comments` no CSV, para que as colunas que já
// existiam fiquem na mesma posição: quem lê o arquivo por índice não quebra.
// O nome em português segue as abas mais novas (Pendências, Só LLM). Entra
// no conjunto reservado, como as colunas de controle.
const DRAFT_COLUMN = "rascunho";
const draftCell = (r: ExportResponse): string => (isSubmittedResponse(r) ? "não" : "sim");
// Marca, na linha de Gabarito, que algum veredito dela veio de quem também
// codificou o documento: a autocomparação que o coordenador pode liberar
// (20261113120000). Os vereditos contam no gabarito e nas métricas como
// qualquer outro; a coluna só deixa a origem visível para quem analisa. Vai
// no fim, pelo mesmo motivo de `DRAFT_COLUMN`.
const SELF_COMPARISON_COLUMN = "autocomparacao";
// Na linha de Gabarito, os campos em que os revisores deram vereditos
// diferentes: o que vale e os demais, com autor, papel e data. A célula do
// campo traz só o que vale (`pickCellReview`). Vai no fim, pelo mesmo motivo
// de `DRAFT_COLUMN`. Decisão do LLM Insights que grava valor próprio, ou põe a
// célula em discussão, substitui os vereditos e tira o campo daqui.
const DIVERGENCE_COLUMN = "vereditos_divergentes";
// Nas linhas de resposta, a rodada em que ela foi dada: a mesma pessoa pode ter
// uma resposta por rodada no mesmo documento. No fim, como `DRAFT_COLUMN`.
const ROUND_COLUMN = "rodada";
// Na linha de Gabarito, de onde saiu cada célula decidida, na forma
// "[campo] consenso | [campo] veredito". `source` diz "comparacao" em toda linha
// de Gabarito, inclusive na que ninguém comparou, e fica assim porque há
// scripts que filtram por ela. No fim, como `DRAFT_COLUMN`.
const ORIGIN_COLUMN = "origem_gabarito";

// "veredito": revisor na Comparação ou decisão no LLM Insights.
// "consenso": duas ou mais respostas que concordam, sem ninguém comparar.
// "um pesquisador": só ele respondeu o campo, e não há com quem concordar.
type CellOrigin = "veredito" | "auto-revisão" | "consenso" | "um pesquisador" | "LLM";

function formatDivergence(fieldName: string, { applied, overruled }: VerdictDivergence): string {
  const others = overruled.map((other) => `"${other.verdict}", de ${other.author}`).join("; ");
  return `[${fieldName}] vale "${applied.verdict}", de ${applied.author}; diverge: ${others}`;
}

// Resolve os cabeçalhos exibidos das colunas originais garantindo unicidade:
// colidiu com um nome reservado → prefixo `original_`; se o resultado ainda
// estiver tomado (ex.: já existe uma coluna literal `original_x`), acrescenta
// sufixo numérico `_2`, `_3`... O mapeamento é posicional com `rawCols`.
export function resolveOriginalHeaders(
  rawCols: string[],
  reserved: Set<string>
): string[] {
  const taken = new Set(reserved);
  return rawCols.map((col) => claimHeader(reserved.has(col) ? `original_${col}` : col, taken));
}

interface DocIdentity {
  displayId: string;
  title: string;
}

interface VerdictEntry {
  fields: Map<string, string>;
  comments: string[];
  /** Campo -> texto da divergência, para `DIVERGENCE_COLUMN`. */
  divergences: Map<string, string>;
  /** Algum valor da linha veio de veredito de quem codificou o documento. */
  selfCompared?: boolean;
}

const emptyVerdictEntry = (): VerdictEntry => ({ fields: new Map(), comments: [], divergences: new Map() });

// Identidade e título de cada documento derivam da base (document_id =
// external_id || id), consistentes em todas as visões. O título é `title || ""`
// SEM fallback para external_id de propósito: o document_id já carrega o
// external_id, então o fallback só duplicaria o id numa segunda coluna.
function buildIdentity(baseDocs: ExportDocument[]): Map<string, DocIdentity> {
  return new Map(
    baseDocs.map((d) => [
      d.id,
      { displayId: d.external_id || d.id, title: d.title || "" },
    ])
  );
}

// União ordenada das colunas originais cruas (docs por created_at asc já
// ordenados; primeira aparição vence).
function unionOriginalColumns(baseDocs: ExportDocument[]): string[] {
  const union: string[] = [];
  const seen = new Set<string>();
  for (const d of baseDocs) {
    for (const col of d.metadata?.original_columns ?? []) {
      if (!seen.has(col)) {
        seen.add(col);
        union.push(col);
      }
    }
  }
  return union;
}

// Agrupa os veredictos do revisor por documento (valor formatado + comentários),
// pela regra única de `review-validity.ts`: o valor da célula é o da review de
// `resolveValidCells`, de qualquer rodada, e os comentários são os das
// reviews válidas da célula. Veredito que perdeu a validade (a pergunta mudou
// depois dele, ou o valor saiu das opções) não é gabarito, e o comentário dele
// sai junto, de propósito: foi escrito sobre outra versão da pergunta. Sai do
// arquivo inteiro, não só da célula: o texto do revisor só aparece na coluna
// `reviewer_comments`, alimentada também por estas entradas (as decisões de
// erro entram nela por `applyExportResolutions`), e o export não tem aba de
// comentários (ver o `return` de `assembleExport`). Quem precisar dele lê a
// tela de Comentários do app, que mostra todo comentário.
function buildVerdictsByDoc(
  cells: ReadonlyMap<string, CellDecision<ExportReview>>,
  reviews: ExportReview[],
  fieldByName: ReadonlyMap<string, PydanticField>,
  coderIdsByDoc: ReadonlyMap<string, ReadonlySet<string>>,
  equivalences: readonly ValueEquivalence[] = [],
  reviewerNames: ReadonlyMap<string, string> = new Map(),
): Map<string, VerdictEntry> {
  const byDoc = new Map<string, VerdictEntry>();
  const entryOf = (documentId: string) => {
    let entry = byDoc.get(documentId);
    if (!entry) {
      entry = emptyVerdictEntry();
      byDoc.set(documentId, entry);
    }
    return entry;
  };
  for (const decision of cells.values()) {
    const r = decision.review;
    const entry = entryOf(r.document_id);
    entry.fields.set(r.field_name, formatVerdict(r.verdict));
    const divergence = verdictDivergence(decision, equivalences, reviewerNames);
    if (divergence) entry.divergences.set(r.field_name, formatDivergence(r.field_name, divergence));
    if (r.reviewer_id && coderIdsByDoc.get(r.document_id)?.has(r.reviewer_id)) {
      entry.selfCompared = true;
    }
  }
  for (const r of reviews) {
    if (!r.comment || !reviewIsValid(r, fieldByName.get(r.field_name))) continue;
    entryOf(r.document_id).comments.push(`[${r.field_name}] ${r.comment}`);
  }
  return byDoc;
}

// O que a decisão escreve na célula, ou `undefined` para deixá-la como está.
// "Ambos corretos" não aprova valor: o campo fica com o que o veredito ou a
// concordância já puseram ali, e só recebe o veredito guardado no contexto
// (auto-revisão) quando nada chegou por outra via.
function exportResolutionValue(
  resolution: ExportedResolution,
  cellHasValue: boolean,
): string | undefined {
  if (resolution.status === "approved") return formatExportValue(resolution.value);
  if (resolution.status === "discussion") return "";
  return cellHasValue || resolution.verdictValue === undefined ? undefined : formatExportValue(resolution.verdictValue);
}

type ExportedResolution = Extract<EffectiveErrorResolution, { status: "approved" | "discussion" | "upheld" }>;

function exportedResolution(row: ErrorResolutionRow): ExportedResolution | null {
  const resolution = effectiveErrorResolution(row);
  return resolution.status === "approved" || resolution.status === "discussion" || resolution.status === "upheld"
    ? resolution : null;
}

function applyExportResolutions(
  verdicts: Map<string, VerdictEntry>,
  rows: ErrorResolutionRow[],
  documents: ReadonlyMap<string, DocIdentity>,
  fieldNames: ReadonlySet<string>,
): void {
  for (const row of rows) {
    if (!documents.has(row.document_id) || !fieldNames.has(row.field_name)) continue;
    const resolution = exportedResolution(row);
    if (!resolution) continue;
    const existing = verdicts.get(row.document_id);
    const entry = existing ?? emptyVerdictEntry();
    const value = exportResolutionValue(resolution, entry.fields.has(row.field_name));
    // Decisão que não escreve valor não cria linha de Gabarito sozinha: um
    // documento só com o comentário sairia no arquivo com todos os campos em
    // branco, e a tela do Gabarito não o mostra.
    if (value === undefined && !existing) continue;
    // O valor da decisão substitui os vereditos. "Ambos corretos" sobre um
    // veredito não escreve valor, e a divergência sobre ele continua.
    if (value !== undefined) {
      entry.fields.set(row.field_name, value);
      entry.divergences.delete(row.field_name);
    }
    entry.comments.push(errorResolutionComment(row));
    verdicts.set(row.document_id, entry);
  }
}

// Quem tem codificação humana corrente em cada documento.
function coderIdsByDocument(responses: ExportResponse[]): Map<string, Set<string>> {
  const byDoc = new Map<string, Set<string>>();
  for (const r of responses) {
    if (r.respondent_type !== "humano" || !r.respondent_id) continue;
    let ids = byDoc.get(r.document_id);
    if (!ids) byDoc.set(r.document_id, (ids = new Set()));
    ids.add(r.respondent_id);
  }
  return byDoc;
}

function cellKey(documentId: string, fieldName: string): string {
  return `${documentId}:${fieldName}`;
}

// Motivos da aba Pendências. Saem do que o export já lê para montar o
// Gabarito, mais as atribuições de comparação da rodada atual
// (`AssembleInput.comparedDocumentIds`).
const PENDING_REASON = {
  discussion: "em discussão no LLM Insights",
  arbitration: "aguarda arbitragem",
  unassigned: "divergência sem comparação atribuída",
  autoReview: "auto-revisão pendente",
  questionChanged: "pergunta alterada",
  ambiguous: "ambíguo ou pular",
  fewResponses: "poucas respostas",
  researchers: "divergência entre pesquisadores",
  llmOnly: "só o LLM respondeu",
  nobody: "ninguém respondeu o campo",
  contradiction: (parent: string) => `julgamento contradiz o campo ${parent}`,
} as const;

// O que cada proveniência da auto-revisão faz com a célula: "decidido" quando
// ela escolheu um valor; um motivo quando está pendente ou não produz gabarito;
// `null` quando não há o que ela decidir, e ali quem decide é a concordância
// das respostas.
const AUTO_REVIEW_CELL = {
  auto_corrigido: "decidido",
  equivalente: "decidido",
  arbitrado: "decidido",
  sem_comparacao: null,
  consenso: null,
  aguarda_auto_revisao: PENDING_REASON.autoReview,
  aguarda_arbitragem: PENDING_REASON.arbitration,
  ambiguo: PENDING_REASON.ambiguous,
  pergunta_alterada: PENDING_REASON.questionChanged,
} satisfies Record<AutoReviewProvenance, string | null>;

// As respostas atuais de um documento, separadas como a concordância as usa.
interface DocResponses {
  all: ExportResponse[];
  humans: ExportResponse[];
  llm: ExportResponse | undefined;
}

// Se um conjunto de respostas cai num grupo só. `multi` segue a regra de
// `computeDivergentFieldNames`: conjuntos de opções, sem pares "=", que a
// Comparação não oferece nesse tipo. Os demais tipos usam as classes de
// `answerGroupKeys` (equivalências de valor da versão atual da pergunta mais a
// mesma resposta normalizada).
function groupAgreement(
  field: PydanticField,
  applicable: DocResponses,
  equivalences: readonly ValueEquivalence[],
): (responses: ExportResponse[]) => boolean {
  if (field.type === "multi" && field.options?.length) {
    return (responses) =>
      multiAnswersAgree(responses.map((response) => response.answers?.[field.name]));
  }
  const keys = answerGroupKeys(
    applicable.all.map(withProvenance),
    equivalences,
    field,
    field.name,
  );
  return (responses) => new Set(responses.map((r) => keys.get(r.id))).size === 1;
}

// O valor de um grupo concordante. A resposta do LLM vem primeiro: é uma só
// por documento e sai do mesmo gerador em todos eles, então a coluna fica com
// a mesma grafia de documento para documento, enquanto entre pesquisadores o
// mesmo conteúdo aparece escrito de jeitos diferentes ("NI", "N/A"). Sem o LLM
// no grupo, vence a forma mais frequente, e o empate cai na ordem alfabética
// para que dois exports do mesmo dado saiam iguais: a ordem das linhas que o
// Postgres devolve não é estável. Escolhido o valor, sai a grafia que o
// representa no grupo (`withAccentedSpelling`).
function groupValue(field: PydanticField, group: ExportResponse[], llm: ExportResponse | undefined): string {
  const answerOf = (r: ExportResponse): unknown => r.answers?.[field.name];
  const chosen = llm && group.includes(llm)
    ? answerOf(llm)
    : [...groupBy(group.map(answerOf), formatExportValue)]
        .sort(([a, as], [b, bs]) => bs.length - as.length || a.localeCompare(b, "pt-BR"))[0][1][0];
  return formatExportValue(withAccentedSpelling(chosen, group.map(answerOf), field.options));
}

// As respostas que contam numa célula que a linha do Gabarito já deu como
// aplicável, por `isFieldApplicable`, o mesmo predicado da Comparação e da
// auto-revisão: quem codificou antes de o campo existir, ou respondeu o
// campo pai com outro valor e por isso não viu este, não tem resposta a
// comparar, e o branco dele não conta como voto nem como divergência. O mesmo
// vale para quem não recebe a pergunta (`isFieldAskedTo`): o LLM em "Apenas
// humano" e o pesquisador em `llm_only` (que só chega aqui com `fillFromLlm`).
function applicableResponses(field: PydanticField, doc: DocResponses): DocResponses {
  return splitResponses(
    doc.all.filter((r) =>
      isResponseCompared(field, { ...withProvenance(r), respondent_type: r.respondent_type })),
  );
}

// Consenso da célula, ou null, contado só entre as respostas que contam, com
// pelo menos um pesquisador entre elas (a célula sem pesquisador é barrada
// antes). Vale quando todas elas, LLM incluído, caem num grupo (com o piso
// `minResponses` de sempre, sobre as respostas do documento), ou quando pelo
// menos dois pesquisadores caem num grupo e o LLM diverge: dois humanos
// concordantes já são gabarito, e o LLM é justamente o que está sendo medido.
// Um pesquisador só, sem o LLM, preenche com a resposta dele: ninguém mais viu
// o campo, e a Comparação também não a arbitraria (`applicable.length < 2` em
// `computeDivergentFieldNames`).
function cellConsensus(
  field: PydanticField,
  applicable: DocResponses,
  agree: (responses: ExportResponse[]) => boolean,
  totalResponses: number,
  minResponses: number,
): { value: string; origin: CellOrigin } | null {
  const floor = totalResponses >= minResponses;
  const allAgree = agree(applicable.all);
  if (allAgree && floor) {
    return {
      value: groupValue(field, applicable.all, applicable.llm),
      origin: applicable.all.length === 1 ? "um pesquisador" : "consenso",
    };
  }
  if (applicable.humans.length >= 2 && agree(applicable.humans)) {
    return {
      value: groupValue(field, allAgree ? applicable.all : applicable.humans, applicable.llm),
      origin: "consenso",
    };
  }
  return null;
}

interface CellContext {
  minResponses: number;
  autoReview: ReadonlyMap<string, ExportAutoReviewCell>;
  /** Células com alguma review, válida ou não. */
  reviewedCells: ReadonlySet<string>;
  /** Células que a decisão "Em discussão" do LLM Insights deixou em branco. */
  discussed: ReadonlySet<string>;
  equivalencesByField: ReadonlyMap<string, readonly LabeledEquivalence[]>;
  fillFromLlm: boolean;
  comparedDocumentIds: ReadonlySet<string> | undefined;
}

// A linha do Gabarito em montagem, na forma das respostas, para que as
// condições dos campos se avaliem com o mesmo `isFieldVisible` da codificação.
// Só tem chave o campo já decidido: com valor, ou `undefined` quando a condição
// dele não se cumpre. Campo sem chave está pendente, e o filho dele espera.
type GabaritoRow = Record<string, unknown>;

// A linha e os campos dela que só estão decididos porque `fillFromLlm` está
// ligada: os que o LLM preencheu, o branco que a condição tirou de um pai
// desses, e todo campo `llm_only`, que sem a opção nem entra no arquivo. Ligar
// a opção só pode mudar a célula que nenhum pesquisador respondeu; para as
// demais, esses campos contam como não decididos, como com a opção desligada.
interface GabaritoLine {
  row: GabaritoRow;
  optionOnly: Set<string>;
}

// Os rótulos de "ambíguo" e "pular" são o veredito de que o campo não tem
// valor, não um valor: a célula fica fora da linha, e o filho espera como se o
// pai estivesse pendente.
const NOT_A_VALUE = new Set([formatVerdict("ambiguo"), formatVerdict("pular")]);

// O que a planilha mostra na célula que a condição do campo deixa em branco,
// para quem a lê separar esse branco do branco que espera decisão (que tem
// linha nas Pendências). Só existe na saída (`verdictFieldValue` em
// `assembleExport`): na linha do Gabarito o campo continua `undefined`, ou o
// `""` do julgamento em branco, e por isso fica fora de `NOT_A_VALUE`. Se
// entrasse na linha, a condição do neto o leria como valor (`exists`,
// `not_equals`), e se entrasse em `NOT_A_VALUE` o neto passaria a esperar
// pelo filho em vez de seguir o branco dele.
const NOT_APPLICABLE_CELL = "[NÃO SE APLICA]";

// Grava na linha uma célula decidida. O multi volta a ser lista, desfazendo o
// "; " de `formatExportValue` e `formatVerdict`, porque a condição sobre ele
// testa pertinência.
function settleCell(row: GabaritoRow, field: PydanticField, cell: string | undefined): void {
  if (cell !== undefined && NOT_A_VALUE.has(cell)) return;
  row[field.name] = cell && field.type === "multi" ? cell.split("; ") : cell;
}

// A condição do campo avaliada na linha do Gabarito, e não na resposta de cada
// respondente: se um pesquisador só respondeu "Sim" ao pai e o Gabarito ficou
// com "Não", o filho que só ele viu não entra, senão a linha se contradiz.
// Devolve null quando o campo se aplica. O schema só aceita condição sobre
// campo anterior (`conditionTrigger` em pydantic-field.ts), então, percorrendo
// os campos na ordem dele, o pai já passou por aqui; pai fora do Gabarito
// (`none`, e `llm_only` sem `fillFromLlm`) nunca se decide, e o filho espera.
// `readOptionOnly` diz se o pai em `GabaritoLine.optionOnly` vale como
// decidido: só vale para a célula que nenhum pesquisador respondeu, e o branco
// que ele decide entra também nesse conjunto.
function conditionOutcome(field: PydanticField, line: GabaritoLine, readOptionOnly: boolean): CellOutcome | null {
  const parent = field.condition?.field;
  if (!parent) return null;
  const byOption = line.optionOnly.has(parent);
  if (!Object.hasOwn(line.row, parent) || (byOption && !readOptionOnly)) return { reason: `aguarda o campo ${parent}` };
  if (isFieldVisible(field, line.row)) return null;
  return byOption ? { value: undefined, optionOnly: true, notApplicable: true } : { value: undefined, notApplicable: true };
}

// `value: undefined` é o branco legítimo: a condição não se cumpre na linha.
// `notApplicable` dá o campo como fora da linha. Com valor, a célula sai com
// `NOT_APPLICABLE_CELL` (o branco da condição, ou o julgamento em branco que
// ela confirma); com motivo, fica em branco nas Pendências (ver `judgedCell`).
// `optionOnly` marca a célula que só a opção `fillFromLlm` decidiu (ver
// `GabaritoLine`); com valor, é a que o LLM preencheu e vai para "Só LLM".
// `origin` acompanha o valor decidido; o branco que a condição pede não a tem.
type CellOutcome =
  | { value: string | undefined; origin?: CellOrigin; optionOnly?: true; notApplicable?: true }
  | { reason: string; notApplicable?: true };

// Uma célula com julgamento explícito (veredito do revisor, decisão do LLM
// Insights, auto-revisão decidida) diante da condição do campo na linha. O
// julgamento não passa por cima da condição: se o pai no Gabarito diz que o
// campo não se aplica e o julgamento pôs valor nele, os dois se contradizem, e
// a célula fica em branco nas Pendências até alguém decidir qual dos dois
// cede. Branco não contradiz nada: é o que a condição pede, e é o que "Erro
// humano" aprova quando o LLM deixou de fora o campo condicional. "Ambíguo" e
// "pular" (`NOT_A_VALUE`) também não, porque não afirmam valor nenhum: entram
// como antes da regra, e o filho deles espera. Pai ainda pendente, ou decidido
// só pela opção `fillFromLlm`, também não: o julgamento entra, porque não há o
// que contradizer.
// Na contradição, o campo sai da linha como não aplicável (`settleCell` com
// `undefined`), o mesmo estado do branco legítimo: é o que o pai no Gabarito
// diz, e assim o neto segue a linha como ela está, em vez de esperar por um
// filho que, com esse pai, nunca terá valor. O julgamento em branco que a
// condição confirma sai marcado como não aplicável, como o branco dela; na
// linha ele continua `""`, como antes da marca.
function judgedCell(field: PydanticField, line: GabaritoLine, cell: string, origin: CellOrigin): CellOutcome {
  const parent = field.condition?.field;
  const gate = conditionOutcome(field, line, false);
  if (parent && gate && "value" in gate) {
    if (cell === "") return { value: cell, notApplicable: true };
    if (!NOT_A_VALUE.has(cell)) return { reason: PENDING_REASON.contradiction(parent), notApplicable: true };
  }
  return { value: cell, origin };
}

// Uma célula sem veredito: o valor que ela recebe ou o motivo de ficar em
// branco. Ordem: auto-revisão decidida (pesada contra a condição por
// `judgedCell`), condição na linha do Gabarito, concordância, e então o motivo.
function resolveCell(
  docId: string,
  field: PydanticField,
  doc: DocResponses,
  line: GabaritoLine,
  ctx: CellContext,
): CellOutcome {
  const auto = ctx.autoReview.get(cellKey(docId, field.name));
  if (auto && AUTO_REVIEW_CELL[auto.provenance] === "decidido") return judgedCell(field, line, formatExportValue(auto.answer), "auto-revisão");
  const applicable = applicableResponses(field, doc);
  const uncoded = applicable.humans.length === 0;
  const gate = conditionOutcome(field, line, uncoded);
  if (gate) return gate;
  // Vem depois da condição na linha: o LLM não preenche campo que ela diz não
  // se aplicar.
  if (uncoded) return uncodedCell(field, applicable, ctx.fillFromLlm);
  const agree = groupAgreement(field, applicable, ctx.equivalencesByField.get(field.name) ?? []);
  const consensus = cellConsensus(field, applicable, agree, doc.all.length, ctx.minResponses);
  if (consensus !== null) return consensus;
  const signals = pendingSignals(doc, applicable, agree, ctx.minResponses);
  return { reason: pendingReason(docId, field.name, ctx, signals) };
}

// Célula sem pesquisador entre as respostas que contam: não há gabarito. Só o
// LLM: fica pendente, salvo com `AssembleInput.fillFromLlm` (a resposta em
// branco não tem o que preencher e segue pendente). Ninguém: a linha diz que o
// campo se aplica, mas nenhum respondente o viu nessa condição (o pai no
// Gabarito veio de um veredito que ninguém tinha escolhido, ou o campo nasceu
// depois da codificação), e o branco precisa de quem o preencha.
function uncodedCell(field: PydanticField, applicable: DocResponses, fillFromLlm: boolean): CellOutcome {
  const llmCell = fillFromLlm && applicable.llm ? formatExportValue(applicable.llm.answers?.[field.name]) : "";
  if (llmCell !== "") return { value: llmCell, origin: "LLM", optionOnly: true };
  return { reason: applicable.all.length > 0 ? PENDING_REASON.llmOnly : PENDING_REASON.nobody };
}

// O que decide o motivo de uma célula que ficou sem consenso.
interface PendingSignals {
  researchersDiverge: boolean;
  fewResponses: boolean;
}

function pendingSignals(
  doc: DocResponses,
  applicable: DocResponses,
  agree: (responses: ExportResponse[]) => boolean,
  minResponses: number,
): PendingSignals {
  const allAgree = agree(applicable.all);
  return {
    researchersDiverge: applicable.humans.length >= 2 && !agree(applicable.humans),
    // As que contam concordam e mesmo assim não fizeram consenso, então só o
    // piso `minResponses` as barrou; ou o documento todo fica abaixo do piso
    // sem dois pesquisadores.
    fewResponses: allAgree || (doc.all.length < minResponses && doc.humans.length < 2),
  };
}

function pendingReason(docId: string, fieldName: string, ctx: CellContext, signals: PendingSignals): string {
  const key = cellKey(docId, fieldName);
  // Pesquisadores que divergem entre si vêm antes da auto-revisão: ela confronta
  // o LLM com um pesquisador só por campo, e a divergência com os demais é
  // resolvida na Comparação, também nos projetos de auto-revisão.
  if (signals.researchersDiverge) return PENDING_REASON.researchers;
  const auto = ctx.autoReview.get(key);
  const autoReason = auto ? AUTO_REVIEW_CELL[auto.provenance] : null;
  if (autoReason) return autoReason;
  // Há review na célula e nenhuma entrou no Gabarito: todas perderam a
  // validade (`review-validity.ts`), porque a pergunta mudou depois delas.
  if (ctx.reviewedCells.has(key)) return PENDING_REASON.questionChanged;
  if (signals.fewResponses) return PENDING_REASON.fewResponses;
  return arbitrationReason(docId, ctx);
}

// A divergência só tem quem a arbitre se o documento tem atribuição de
// comparação na rodada atual.
function arbitrationReason(docId: string, ctx: CellContext): string {
  const unassigned = ctx.comparedDocumentIds !== undefined && !ctx.comparedDocumentIds.has(docId);
  return unassigned ? PENDING_REASON.unassigned : PENDING_REASON.arbitration;
}

// O contexto das células sem veredito, montado do que o export leu.
function buildCellContext(input: AssembleInput, baseReviews: ExportReview[], fillFromLlm: boolean): CellContext {
  const discussed = (input.errorResolutions ?? []).filter((row) => exportedResolution(row)?.status === "discussion");
  return {
    minResponses: input.minResponses,
    autoReview: new Map((input.autoReviewCells ?? []).map((cell) => [cellKey(cell.documentId, cell.fieldName), cell])),
    reviewedCells: new Set(baseReviews.map((r) => cellKey(r.document_id, r.field_name))),
    discussed: new Set(discussed.map((row) => cellKey(row.document_id, row.field_name))),
    equivalencesByField: groupValueEquivalencesByField(withChosenLabels(input.equivalences ?? [], input.reviews)),
    fillFromLlm,
    comparedDocumentIds: input.comparedDocumentIds,
  };
}

// O valor que sai no arquivo: o rótulo da classe de equivalência do valor
// decidido, quando alguém escolheu um, ou o próprio valor. Vale para a célula de
// qualquer origem, veredito incluído, senão a mesma categoria sairia dividida
// conforme quem a decidiu. O julgamento (veredito, auto-revisão) já é da versão
// atual da pergunta; o consenso só recebe o rótulo se uma resposta com aquele
// valor for dela, como em `answerGroupKeys`.
function exportedValue(field: PydanticField, { value, origin }: FilledCell, doc: DocResponses, ctx: CellContext): string {
  const key = equivalenceValueKey(value);
  const label = valueLabels(currentValueEquivalences(ctx.equivalencesByField.get(field.name), field)).get(key);
  if (label === undefined || origin === "veredito" || origin === "auto-revisão") return label ?? value;
  const answered = doc.all.map(withProvenance).some((r) =>
    answersCurrentQuestion(r.provenance, field) &&
    equivalenceValueKey(formatExportValue(r.answers?.[field.name])) === key);
  return answered ? label : value;
}

// As células de um documento, na ordem do schema: as que o veredito, a
// auto-revisão ou a concordância preenchem, e as que ficam em branco, com o
// motivo. O veredito (com as decisões do LLM Insights, que chegam pelo mesmo
// mapa em `applyExportResolutions`) vale acima da concordância, mas não acima
// da condição: passa por `judgedCell` como a auto-revisão decidida. O branco
// de "Em discussão" vai para as Pendências antes disso.
function resolveDocCells(
  docId: string,
  doc: DocResponses,
  verdictFields: ReadonlyMap<string, string> | undefined,
  fields: PydanticField[],
  ctx: CellContext,
): DocCells {
  const cells: DocCells = { filled: new Map(), notApplicable: new Set(), pending: [], fromLlm: [] };
  const line: GabaritoLine = { row: {}, optionOnly: new Set() };
  for (const field of fields) {
    if (field.target === "llm_only") line.optionOnly.add(field.name);
    const verdict = verdictFields?.get(field.name);
    if (verdict !== undefined && ctx.discussed.has(cellKey(docId, field.name))) {
      cells.pending.push([field.name, PENDING_REASON.discussion]);
      continue;
    }
    const outcome = verdict !== undefined ? judgedCell(field, line, verdict, "veredito") : resolveCell(docId, field, doc, line, ctx);
    recordCell(cells, line, field, outcome);
    // Depois da linha: a condição dos filhos se avalia com o valor respondido, e o
    // rótulo de outro valor a faria descartar respostas que os pesquisadores deram.
    const filled = cells.filled.get(field.name);
    if (filled?.origin) filled.value = exportedValue(field, filled, doc, ctx);
  }
  return cells;
}

interface FilledCell {
  value: string;
  /** Sem ela, o valor é o branco que a condição do campo confirma. */
  origin?: CellOrigin;
}

interface DocCells {
  filled: Map<string, FilledCell>;
  /** Células sem linha nas Pendências porque a condição não se cumpre. */
  notApplicable: Set<string>;
  pending: [string, string][];
  /** As células que o LLM preencheu, para a aba "Só LLM". */
  fromLlm: string[];
}

// Grava o desfecho de uma célula nas saídas do documento e na linha, onde os
// campos seguintes leem a condição.
function recordCell(cells: DocCells, line: GabaritoLine, field: PydanticField, outcome: CellOutcome): void {
  if ("reason" in outcome) {
    cells.pending.push([field.name, outcome.reason]);
    if (outcome.notApplicable) settleCell(line.row, field, undefined);
    return;
  }
  if (outcome.value !== undefined) cells.filled.set(field.name, { value: outcome.value, origin: outcome.origin });
  if (outcome.notApplicable) cells.notApplicable.add(field.name);
  if (outcome.optionOnly) {
    line.optionOnly.add(field.name);
    if (outcome.value !== undefined) cells.fromLlm.push(field.name);
  }
  settleCell(line.row, field, outcome.value);
}

function splitResponses(all: ExportResponse[]): DocResponses {
  return {
    all,
    humans: all.filter((r) => r.respondent_type !== "llm"),
    llm: all.find((r) => r.respondent_type === "llm"),
  };
}

// Percorre os documentos: as células preenchidas vão para `filledByDoc`, as em
// branco viram linhas de Pendências, e as que só o LLM preencheu, de "Só LLM".
function resolveOpenCells(input: {
  baseDocs: ExportDocument[];
  identity: ReadonlyMap<string, DocIdentity>;
  exportableFields: PydanticField[];
  verdictsByDoc: ReadonlyMap<string, VerdictEntry>;
  responses: ExportResponse[];
  ctx: CellContext;
}): OpenCells {
  const responsesByDoc = groupBy(input.responses, (r) => r.document_id);
  const filledByDoc = new Map<string, Map<string, FilledCell>>();
  const notApplicableByDoc = new Map<string, Set<string>>();
  const pendingRows: string[][] = [];
  const llmOnlyRows: string[][] = [];
  for (const { id: docId } of input.baseDocs) {
    const doc = splitResponses(latestPerRespondent(responsesByDoc.get(docId) ?? []));
    const verdictFields = input.verdictsByDoc.get(docId)?.fields;
    const { filled, notApplicable, pending, fromLlm } = resolveDocCells(docId, doc, verdictFields, input.exportableFields, input.ctx);
    if (filled.size > 0) filledByDoc.set(docId, filled);
    notApplicableByDoc.set(docId, notApplicable);
    // Entram nas Pendências os documentos que têm linha no Gabarito ou alguma
    // codificação humana. Documento só com a resposta do LLM (e, com
    // `includeDrafts` desligada, os rascunhos) ainda não foi codificado, e
    // listá-lo campo a campo só esconderia os brancos que importam.
    // Com `fillFromLlm`, o LLM preenche o documento e ele passa a ter linha.
    const hasGabaritoRow = filled.size > 0 || verdictFields !== undefined;
    if (!hasGabaritoRow && doc.humans.length === 0) continue;
    const { displayId, title } = input.identity.get(docId)!;
    for (const [fieldName, reason] of pending) pendingRows.push([displayId, title, fieldName, reason]);
    for (const fieldName of fromLlm) llmOnlyRows.push([displayId, title, fieldName]);
  }
  return { filledByDoc, notApplicableByDoc, pendingRows, llmOnlyRows };
}

interface OpenCells {
  filledByDoc: Map<string, Map<string, FilledCell>>;
  /** Separado de `filledByDoc` para não mudar quais documentos têm linha no Gabarito. */
  notApplicableByDoc: Map<string, Set<string>>;
  pendingRows: string[][];
  llmOnlyRows: string[][];
}

// As respostas que contam no Gabarito e nas Pendências: sem `includeDrafts`,
// só as entregues, pela regra da Comparação.
function countedResponses(responses: ExportResponse[], includeDrafts: boolean): ExportResponse[] {
  return includeDrafts ? responses : responses.filter(isSubmittedResponse);
}

/** O inteiro teor de cada documento, do CSV ou do PDF; `null` se nenhum tem de onde tirá-lo. */
function fullTexts(documents: ExportDocument[], pdfTexts?: ReadonlyMap<string, string>): Map<string, string> | null {
  const texts = new Map<string, string>();
  for (const { id, metadata } of documents) {
    const text = metadata?.text_column
      ? formatExportValue(metadata.original_row?.[metadata.text_column])
      : pdfTexts?.get(id);
    if (metadata?.text_column || text) texts.set(id, text ?? "");
  }
  return texts.size > 0 ? texts : null;
}

export function assembleExport(input: AssembleInput): ExportDataset {
  const { projectName, fields, documents, responses, reviews } = input;
  const fillFromLlm = input.fillFromLlm === true;
  const includeDrafts = input.includeDrafts === true;

  // `llm_only` só entra com `fillFromLlm`: sem ela, nenhuma célula dele teria
  // gabarito, porque nenhum pesquisador o responde.
  const exportableFields = fields.filter(
    (f) => isExportedField(f, fillFromLlm)
  );
  const fieldNames = exportableFields.map((f) => f.name);
  const fieldNameSet = new Set(fieldNames);

  // Base ordenada de forma determinística (created_at asc, id como desempate).
  const baseDocs = [...documents].sort((a, b) => {
    if (a.created_at !== b.created_at)
      return a.created_at < b.created_at ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const docById = new Map(baseDocs.map((d) => [d.id, d]));
  const identity = buildIdentity(baseDocs);

  const unionRaw = unionOriginalColumns(baseDocs);

  // O inteiro teor sai APENAS na aba Documentos (coluna dedicada `document_text`,
  // uma linha por doc); as colunas auxiliares (tribunal, classe...) são leves e
  // seguem repetidas por linha no CSV. `text_column` tem escopo por documento:
  // um nome entra no header auxiliar se ao menos um documento o usa como coluna
  // auxiliar, mesmo que outro documento use o mesmo nome como inteiro teor.
  const auxiliaryColumns = new Set<string>();
  const texts = fullTexts(baseDocs, input.pdfTexts);
  for (const d of baseDocs) {
    const metadata = d.metadata;
    for (const col of metadata?.original_columns ?? []) {
      if (col !== metadata?.text_column) auxiliaryColumns.add(col);
    }
  }
  const auxRaw = unionRaw.filter((col) => auxiliaryColumns.has(col));

  // Projeto que já tem uma pergunta com um destes nomes ficaria com duas colunas
  // iguais no arquivo: a nova cede.
  const taken = new Set(fieldNames);
  const roundHeader = claimHeader(ROUND_COLUMN, taken);
  const originHeader = claimHeader(ORIGIN_COLUMN, taken);
  const reserved = new Set<string>([
    ...CONTROL_COLUMNS,
    REVIEWER_COMMENTS,
    DRAFT_COLUMN,
    SELF_COMPARISON_COLUMN,
    DIVERGENCE_COLUMN,
    roundHeader,
    originHeader,
    ...fieldNames,
  ]);
  // Reserva `document_text` só quando há coluna de texto: assim uma coluna
  // auxiliar homônima vira `original_document_text` e o header dedicado do texto
  // fica garantidamente único. Sem texto, nenhuma coluna dedicada é criada e uma
  // auxiliar chamada `document_text` mantém seu nome.
  const auxReserved = texts ? new Set([...reserved, "document_text"]) : reserved;
  const auxHeaders = resolveOriginalHeaders(auxRaw, auxReserved);
  // `original_row` é jsonb: documento gravado por script pode trazer número, e as
  // abas são `string[][]`.
  const auxCells = (docId: string): string[] => {
    const metadata = docById.get(docId)?.metadata;
    return auxRaw.map((col) =>
      col === metadata?.text_column ? "" : formatExportValue(metadata?.original_row[col])
    );
  };

  // Filtragem à base: descarta respostas/reviews de docs fora dela.
  const baseResponses = responses.filter((r) => identity.has(r.document_id));
  const baseReviews = reviews.filter((r) => identity.has(r.document_id));
  // As abas de respostas seguem com `baseResponses`, rascunhos incluídos.
  const codingResponses = countedResponses(baseResponses, includeDrafts);

  const fieldByName = new Map<string, PydanticField>();
  for (const f of fields) if (!fieldByName.has(f.name)) fieldByName.set(f.name, f);
  const cells = resolveValidCells(baseReviews, fieldByName);
  const errorResolutions = (input.errorResolutions ?? []).map((row) =>
    decisionUnderVerdict(row, cells.get(cellKey(row.document_id, row.field_name))?.review),
  );
  const verdictsByDoc = buildVerdictsByDoc(
    cells, baseReviews, fieldByName, coderIdsByDocument(baseResponses), input.equivalences, input.reviewerNames,
  );
  applyExportResolutions(verdictsByDoc, errorResolutions, identity, fieldNameSet);
  const { filledByDoc, notApplicableByDoc, pendingRows, llmOnlyRows } = resolveOpenCells({
    baseDocs,
    identity,
    exportableFields,
    verdictsByDoc,
    responses: codingResponses,
    ctx: buildCellContext(input, baseReviews, fillFromLlm),
  });

  // Documentos com gabarito (veredicto, auto-revisão ou concordância), na ordem da base.
  const gabaritoIds = baseDocs
    .map((d) => d.id)
    .filter((id) => verdictsByDoc.has(id) || filledByDoc.has(id));
  const gabaritoSet = new Set(gabaritoIds);

  // Cada célula vem de `resolveDocCells`, que aplica a prioridade: veredicto
  // do revisor (com as decisões do LLM Insights) > auto-revisão decidida >
  // concordância > vazio, com a condição na linha acima dos julgamentos. O
  // branco da condição sai marcado, e o que espera decisão, vazio.
  const verdictFieldValue = (docId: string, fieldName: string): string =>
    notApplicableByDoc.get(docId)?.has(fieldName)
      ? NOT_APPLICABLE_CELL
      : (filledByDoc.get(docId)?.get(fieldName)?.value ?? "");

  const sourceOf = (respondentType: string): string =>
    respondentType === "llm" ? "llm" : "codificacao";
  const roundCell = (r: ExportResponse): string => (r.round_id && input.roundLabels?.get(r.round_id)) || "";
  const originCell = (docId: string): string =>
    [...(filledByDoc.get(docId) ?? [])]
      .flatMap(([name, { origin }]) => (origin ? [`[${name}] ${origin}`] : []))
      .join(" | ");
  const responseFieldCells = (r: ExportResponse): string[] =>
    exportableFields.map((f) => formatExportValue(r.answers?.[f.name]));
  const verdictFieldCells = (docId: string): string[] =>
    fieldNames.map((name) => verdictFieldValue(docId, name));

  // --- Visão Documentos --- (única visão com o inteiro teor: coluna document_text)
  const documentsSheet: ExportSheet = {
    headers: [
      "document_id",
      "document_title",
      ...auxHeaders,
      ...(texts ? ["document_text"] : []),
    ],
    rows: baseDocs.map((d) => {
      const info = identity.get(d.id)!;
      return [
        info.displayId,
        info.title,
        ...auxCells(d.id),
        ...(texts ? [texts.get(d.id) ?? ""] : []),
      ];
    }),
  };

  // --- Visão Respostas individuais ---
  const responsesSheet: ExportSheet = {
    headers: [
      "document_id",
      "document_title",
      "respondent",
      "respondent_type",
      "source",
      ...fieldNames,
      DRAFT_COLUMN,
      roundHeader,
    ],
    rows: baseResponses.map((r) => {
      const info = identity.get(r.document_id)!;
      return [
        info.displayId,
        info.title,
        r.respondent_name || "",
        r.respondent_type,
        sourceOf(r.respondent_type),
        ...responseFieldCells(r),
        draftCell(r),
        roundCell(r),
      ];
    }),
  };

  const selfComparisonCell = (docId: string): string =>
    verdictsByDoc.get(docId)?.selfCompared ? "sim" : "não";
  const divergencesOf = (docId: string): string[] =>
    fieldNames.flatMap((name) => verdictsByDoc.get(docId)?.divergences.get(name) ?? []);

  // --- Visão Gabarito ---
  const verdictsSheet: ExportSheet = {
    headers: [
      "document_id",
      "document_title",
      "source",
      ...fieldNames,
      REVIEWER_COMMENTS,
      SELF_COMPARISON_COLUMN,
      DIVERGENCE_COLUMN,
      originHeader,
    ],
    rows: gabaritoIds.map((docId) => {
      const info = identity.get(docId)!;
      return [
        info.displayId,
        info.title,
        "comparacao",
        ...verdictFieldCells(docId),
        (verdictsByDoc.get(docId)?.comments ?? []).join(" | "),
        selfComparisonCell(docId),
        divergencesOf(docId).join(" | "),
        originCell(docId),
      ];
    }),
  };

  // --- Visão Pendências --- (só no XLSX: o CSV é uma tabela só)
  const pendingSheet: ExportSheet = {
    headers: ["document_id", "document_title", "campo", "motivo"],
    rows: pendingRows,
  };

  // --- Visão Só LLM --- (só no XLSX, como Pendências)
  const llmOnlySheet: ExportSheet = {
    headers: ["document_id", "document_title", "campo"],
    rows: llmOnlyRows,
  };

  // --- CSV unificado: respostas + gabaritos + documentos órfãos ---
  const docsWithResponse = new Set(baseResponses.map((r) => r.document_id));
  const responseCsvRows = baseResponses.map((r) => {
    const info = identity.get(r.document_id)!;
    return [
      info.displayId,
      info.title,
      r.respondent_name || "",
      r.respondent_type,
      sourceOf(r.respondent_type),
      ...auxCells(r.document_id),
      ...responseFieldCells(r),
      "",
      draftCell(r),
      "",
      "",
      roundCell(r),
      "",
    ];
  });
  const verdictCsvRows = gabaritoIds.map((docId) => {
    const info = identity.get(docId)!;
    return [
      info.displayId,
      info.title,
      "",
      "",
      "comparacao",
      ...auxCells(docId),
      ...verdictFieldCells(docId),
      (verdictsByDoc.get(docId)?.comments ?? []).join(" | "),
      "",
      selfComparisonCell(docId),
      divergencesOf(docId).join(" | "),
      "",
      originCell(docId),
    ];
  });
  // Linha source=documento apenas para documentos SEM resposta E SEM gabarito.
  const documentoCsvRows = baseDocs
    .filter((d) => !docsWithResponse.has(d.id) && !gabaritoSet.has(d.id))
    .map((d) => {
      const info = identity.get(d.id)!;
      return [
        info.displayId,
        info.title,
        "",
        "",
        "documento",
        ...auxCells(d.id),
        ...fieldNames.map(() => ""),
        "",
        "",
        "",
        "",
        "",
        "",
      ];
    });

  const csvSheet: ExportSheet = {
    headers: [
      ...CONTROL_COLUMNS,
      ...auxHeaders,
      ...fieldNames,
      REVIEWER_COMMENTS,
      DRAFT_COLUMN,
      SELF_COMPARISON_COLUMN,
      DIVERGENCE_COLUMN,
      roundHeader,
      originHeader,
    ],
    rows: [...responseCsvRows, ...verdictCsvRows, ...documentoCsvRows],
  };

  return {
    projectName,
    documents: documentsSheet,
    responses: responsesSheet,
    verdicts: verdictsSheet,
    pending: pendingSheet,
    llmOnly: llmOnlySheet,
    csv: csvSheet,
    divergentCells: gabaritoIds.reduce((total, docId) => total + divergencesOf(docId).length, 0),
    consensusCells: [...filledByDoc.values()]
      .flatMap((filled) => [...filled.values()])
      .filter(({ origin }) => origin === "consenso").length,
  };
}
