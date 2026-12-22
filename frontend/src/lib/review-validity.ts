// Quando um veredito da Comparação (`reviews`) ainda vale como gabarito.
//
// O veredito é sobre a resposta certa de um documento para uma pergunta. Ele
// vale enquanto (1) o campo existe no schema atual, (2) `field_hash`, o hash do
// campo carimbado no veredito pelo banco, é o hash atual do campo, ou é NULL
// (legado, sem como provar a pergunta) e (3) o valor do veredito está no
// domínio atual do campo, conferido só quando o hash é NULL ou o veredito foi
// copiado de uma resposta (`chosen_response_id`). O veredito digitado pelo
// revisor ("Nenhuma correta") com o hash atual vale mesmo fora das opções: as
// opções entram no hash, então o hash igual prova que o texto foi digitado sob
// as opções atuais. O copiado fora das opções é resposta recodificada depois
// sob outra versão, que o backfill pode ter carimbado com o hash novo. A
// rodada não entra na regra, e editar a resposta escolhida depois da
// arbitragem não invalida o veredito.
//
// Todo leitor de `reviews` que trata veredito como gabarito passa por aqui:
// Gabarito, export, métrica e fila do LLM Insights, Comparação, fecho do
// parecer, Meus vereditos, Comentários e a checagem de ambíguo de
// `submitVerdict`. A cópia SQL da regra é `review_verdict_valid` (migration
// 20260926120000_reviews_field_hash.sql), usada por `llm_error_context` e pelas
// invariantes; a matriz de casos do teste SQL é a mesma do teste unitário
// deste módulo.
//
// Puro e client-safe.
import { resolveAllowOther } from "@/lib/pydantic-field";
import { parseExistingMultiVerdict } from "@/lib/compare-multi-choices";
import {
  currentValueEquivalences,
  equivalenceValueKey,
  valueClassKeys,
  type ValueEquivalence,
} from "@/lib/equivalence";
import { groupBy } from "@/lib/utils";
import { formatCardAnswer } from "@/lib/verdict-display";
import type { PydanticField } from "@/lib/types";

/** As colunas de `reviews` de que a regra precisa. */
export interface ValidatableReview {
  field_name: string;
  verdict: string;
  /** `reviews.field_hash`; `null` é veredito legado, anterior ao carimbo. */
  field_hash: string | null;
  /** Presente quando o veredito foi copiado de uma resposta (voto em card). */
  chosen_response_id: string | null;
}

export type ReviewInvalidReason =
  | "campo_removido"
  | "pergunta_alterada"
  | "fora_do_dominio";

export type ReviewValidity =
  | { valid: true }
  | { valid: false; reason: ReviewInvalidReason };

/**
 * Como a tela nomeia o veredito que não vale, por motivo. Fonte única dos
 * rótulos da Comparação, do Gabarito e do LLM Insights: cada tela diz o
 * motivo real, e não "mudança da pergunta" para todos.
 */
export const INVALID_VERDICT_LABELS: Record<ReviewInvalidReason, string> = {
  pergunta_alterada: "Veredito anterior à mudança da pergunta",
  fora_do_dominio: "Veredito fora das opções atuais da pergunta",
  campo_removido: "Veredito de pergunta removida do formulário",
};

export type DomainField = Pick<PydanticField, "type" | "options" | "allow_other">;

// Marcadores da Comparação que nunca são resposta (ver compare-types.ts). O
// branco é o voto no grupo de respostas vazias: diz que o documento não traz o
// dado, e não depende das opções.
const DOMAIN_FREE_VERDICTS = new Set(["", "ambiguo", "pular"]);

// Só o espaço comum, como o `btrim` da cópia SQL: `String.prototype.trim` tira
// também tabulação, quebra de linha e NBSP, e as duas cópias divergiriam no
// mesmo veredito.
function trimSpaces(text: string): string {
  return text.replace(/^ +| +$/g, "");
}

/**
 * Se o valor do veredito está no domínio atual do campo. Opção de formulário
 * carrega espaço final e o valor gravado nem sempre, então os dois lados são
 * comparados sem espaço nas pontas.
 */
export function verdictInDomain(verdict: string, field: DomainField): boolean {
  const text = trimSpaces(verdict);
  if (DOMAIN_FREE_VERDICTS.has(text)) return true;
  if (resolveAllowOther(field.allow_other)) return true;
  const options = new Set((field.options ?? []).map(trimSpaces));
  if (options.size === 0) return true;
  if (field.type === "single") return options.has(text);
  if (field.type === "multi") {
    return verdictSelection(text, options).every((option) => options.has(trimSpaces(option)));
  }
  return true;
}

/**
 * As opções que um veredito de `multi` marca. O votado na grade é o JSON
 * `{opção: bool}`, e contam as chaves `true`. O votado em card (pergunta que
 * era `single` quando foi arbitrada) é o texto "A, B": uma opção inteira de
 * `options`, ou as partes separadas por ", ". Opção que contém ", " num
 * veredito em texto, fora de `options`, sai partida; no domínio é o único
 * falso negativo, e só alcança veredito legado, sem hash, de campo que virou
 * `multi`.
 */
export function verdictSelection(verdict: string, options: ReadonlySet<string>): string[] {
  const text = trimSpaces(verdict);
  const selection = parseExistingMultiVerdict(text);
  if (selection) return Object.entries(selection).flatMap(([option, marked]) => (marked === true ? [option] : []));
  if (text === "") return [];
  return options.has(text) ? [text] : text.split(", ").map(trimSpaces);
}

/**
 * O que o revisor lê quando o voto copiaria uma resposta que saiu das opções:
 * com o piso de versão `latest_major`, a Comparação mostra respostas de
 * versões minor anteriores, e o veredito copiado delas nasceria fora do
 * domínio. `submitVerdict` e `confirmEquivalentVerdict` recusam com esta
 * mensagem; o card e o teclado não oferecem o voto.
 */
export const OUT_OF_DOMAIN_VOTE_MESSAGE =
  "A resposta usa uma opção que não está mais no formulário. Escolha outra resposta ou digite o veredito.";

/**
 * Se o voto que copia `verdict` de uma resposta nasceria válido quanto ao
 * domínio. Campo ausente do schema não é assunto desta guarda: o veredito
 * nasce sem hash e a regra o trata como campo removido.
 */
export function copiedVerdictInDomain(verdict: string, field: DomainField | undefined): boolean {
  return !field || verdictInDomain(verdict, field);
}

/** A regra inteira, com o motivo quando o veredito não vale. */
export function reviewValidity(
  review: ValidatableReview,
  field: (DomainField & Pick<PydanticField, "hash">) | undefined,
): ReviewValidity {
  if (!field) return { valid: false, reason: "campo_removido" };
  // `field.hash` ausente com veredito carimbado não prova a pergunta: é a
  // mesma leitura de `p_field_hash = p_field->>'hash'` na cópia SQL, que dá
  // NULL e reprova.
  if (review.field_hash !== null && review.field_hash !== field.hash) {
    return { valid: false, reason: "pergunta_alterada" };
  }
  const domainApplies = review.field_hash === null || review.chosen_response_id !== null;
  if (domainApplies && !verdictInDomain(review.verdict, field)) {
    return { valid: false, reason: "fora_do_dominio" };
  }
  return { valid: true };
}

/** O motivo de o veredito não valer, ou `undefined` quando ele vale. */
export function invalidReasonOf(
  review: ValidatableReview,
  field: (DomainField & Pick<PydanticField, "hash">) | undefined,
): ReviewInvalidReason | undefined {
  const validity = reviewValidity(review, field);
  return validity.valid ? undefined : validity.reason;
}

export function reviewIsValid(
  review: ValidatableReview,
  field: (DomainField & Pick<PydanticField, "hash">) | undefined,
): boolean {
  return reviewValidity(review, field).valid;
}

/**
 * Se um ciclo de auto-revisão (`field_reviews`) vale contra o schema atual. O
 * ciclo carimba em `field_hash` o hash do campo quando é aberto ou
 * rotacionado, e toda mudança da pergunta o encerra; vale enquanto o campo
 * existe e o carimbo é o hash atual, ou é `null` (legado, sem como provar). A
 * mesma política de `reviewValidity`: campo atual sem hash com ciclo
 * carimbado reprova.
 *
 * A cópia SQL é `field_review_question_current` (migration
 * 20260927130000_judgments_follow_question.sql), usada pela view
 * `final_answers`, pelo reconciliador e pelo gatilho do save do schema.
 */
export function fieldReviewIsCurrent(
  fieldHash: string | null,
  field: Pick<PydanticField, "hash"> | undefined,
): boolean {
  if (!field) return false;
  return fieldHash === null || fieldHash === field.hash;
}

/** O papel de quem decidiu, carimbado pelo banco (`reviews.reviewer_role`). */
export type ReviewerRole = "coordenador" | "pesquisador";

/** O que `pickCellReview` precisa para desempatar. */
export interface OrderableReview {
  id: string;
  /**
   * `null` é papel desconhecido: veredito anterior ao carimbo, de revisor que
   * já tinha saído do projeto. Não prevalece sobre ninguém, e disputa com o do
   * pesquisador pela data.
   */
  reviewer_role: ReviewerRole | null;
  /**
   * `reviews.decided_at`: a data da última decisão, que anda na rearbitragem.
   * Em veredito anterior ao carimbo é a da primeira, a única que havia.
   */
  decided_at: string;
}

/**
 * A review que vale por (documento, campo) quando há mais de uma: a do
 * coordenador prevalece; no mesmo papel, a decisão mais recente; e no mesmo
 * instante a de maior `id`. Recebe só reviews válidas de UMA célula; filtrar é
 * trabalho do chamador (ou de `resolveValidCells`).
 *
 * O papel e a data são carimbo do banco (migration
 * 20261222210000_reviews_decision_stamp.sql).
 */
export function pickCellReview<R extends OrderableReview>(reviews: readonly R[]): R | undefined {
  let winner: R | undefined;
  for (const review of reviews) {
    if (!winner || prevails(review, winner)) winner = review;
  }
  return winner;
}

function prevails(candidate: OrderableReview, incumbent: OrderableReview): boolean {
  const byCoordinator = candidate.reviewer_role === "coordenador";
  if (byCoordinator !== (incumbent.reviewer_role === "coordenador")) return byCoordinator;
  // Por instante, não pelo texto: o PostgREST e as fixtures não serializam o
  // timestamptz sempre com o mesmo fuso e a mesma precisão.
  const byTime = Date.parse(candidate.decided_at) - Date.parse(incumbent.decided_at);
  if (byTime !== 0) return byTime > 0;
  return candidate.id > incumbent.id;
}

function cellKey(documentId: string, fieldName: string): string {
  return `${documentId}:${fieldName}`;
}

/** A decisão de uma célula: a review que vale e as que dizem outra coisa. */
export interface CellDecision<R> {
  review: R;
  /** Reviews válidas com outro veredito, da que mais pesaria à que menos. */
  overruled: R[];
}

type CellReview = ValidatableReview & OrderableReview & { document_id: string };

/**
 * A decisão de cada (documento, campo) com alguma review válida, indexada por
 * `cellKey`. Célula cujas reviews são todas inválidas fica de fora: ela volta
 * ao consenso ou à Comparação. `equivalences` são as do projeto: dois
 * vereditos que alguém declarou a mesma resposta não divergem.
 */
export function resolveValidCells<R extends CellReview>(
  reviews: readonly R[] | null | undefined,
  fieldByName: ReadonlyMap<string, PydanticField>,
  equivalences: readonly ValueEquivalence[],
): Map<string, CellDecision<R>> {
  const decisions = new Map<string, CellDecision<R>>();
  for (const [key, bucket] of validReviewsByCell(reviews, fieldByName)) {
    const review = pickCellReview(bucket)!;
    const field = fieldByName.get(review.field_name)!;
    const overruled = bucket
      .filter((other) => !sameVerdict(other.verdict, review.verdict, field, equivalences))
      .sort((a, b) => (prevails(a, b) ? -1 : 1));
    decisions.set(key, { review, overruled });
  }
  return decisions;
}

/** Só a review que vale em cada célula, para quem não mostra a divergência. */
export function pickValidCellReviews<R extends CellReview>(
  reviews: readonly R[] | null | undefined,
  fieldByName: ReadonlyMap<string, PydanticField>,
): Map<string, R> {
  const picked = new Map<string, R>();
  for (const [key, bucket] of validReviewsByCell(reviews, fieldByName)) picked.set(key, pickCellReview(bucket)!);
  return picked;
}

function validReviewsByCell<R extends CellReview>(
  reviews: readonly R[] | null | undefined,
  fieldByName: ReadonlyMap<string, PydanticField>,
): Map<string, R[]> {
  return groupBy(
    (reviews ?? []).filter((review) => reviewIsValid(review, fieldByName.get(review.field_name))),
    (review) => cellKey(review.document_id, review.field_name),
  );
}

// Se dois vereditos dizem a mesma resposta. Em `multi` com opções contam as
// marcadas, porque a grade grava também as desmarcadas e o voto em card grava
// texto; a Comparação não oferece "=" nesse tipo. Nos demais, a resposta
// normalizada ou a mesma classe de equivalência, montada com o texto que o voto
// em card grava: a equivalência guarda a resposta crua, e subcampos e data
// parcial não têm a mesma forma nos dois.
function sameVerdict(
  a: string,
  b: string,
  field: PydanticField,
  equivalences: readonly ValueEquivalence[],
): boolean {
  if (field.type === "multi" && field.options?.length) {
    const options = new Set(field.options.map(trimSpaces));
    const marked = (verdict: string) =>
      [...new Set(verdictSelection(verdict, options).map(equivalenceValueKey))].sort().join();
    return marked(a) === marked(b);
  }
  const [keyA, keyB] = [equivalenceValueKey(a), equivalenceValueKey(b)];
  if (keyA === keyB) return true;
  const classes = valueClassKeys(
    currentValueEquivalences(equivalences, field).map((equivalence) => ({
      ...equivalence,
      value_a: formatCardAnswer(equivalence.value_a),
      value_b: formatCardAnswer(equivalence.value_b),
    })),
  );
  return classes.has(keyA) && classes.get(keyA) === classes.get(keyB);
}
