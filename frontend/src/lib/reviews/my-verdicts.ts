// Montagem pura da aba "Meus vereditos" (reviews/my-verdicts/page.tsx): os
// vereditos que valem como gabarito sobre as respostas de um respondente.
import { isAnswerCorrect } from "@/lib/reviews/gabarito";
import { resolveValidCells, type ReviewerRole } from "@/lib/review-validity";
import { acknowledgmentIsCurrent, type PinnedAcknowledgment } from "@/lib/reviews/verdict-acknowledgment";
import { snapshotEntries } from "@/lib/reviews/response-snapshot";
import type { PydanticField } from "@/lib/types";

export interface VerdictItem {
  reviewId: string;
  documentId: string;
  documentTitle: string;
  fieldName: string;
  fieldDescription: string;
  fieldType: "single" | "multi" | "text" | "date";
  verdict: string;
  coordinatorComment: string | null;
  myAnswer: unknown;
  isCorrect: boolean;
  /**
   * As respostas que o árbitro viu, menos a do próprio respondente. A própria
   * sai pelo id da resposta (`ownResponseIds`), e não pelo nome gravado no
   * snapshot: o nome congela no dia do veredito, e dois membros podem ter o
   * mesmo.
   */
  otherResponses: Array<{
    id: string;
    respondent_name: string;
    respondent_type: "humano" | "llm";
    answer: unknown;
    /** O texto vem à parte, quando alguém o abre (`loadVerdictJustifications`). */
    hasJustification: boolean;
  }> | null;
  acknowledgmentStatus: "pending" | "accepted" | "questioned" | null;
  acknowledgmentComment: string | null;
  /**
   * O respondente reconheceu um veredito que não é mais o da célula: a review
   * foi rearbitrada (#758), ou a de outro revisor passou a valer (#489). O
   * reconhecimento antigo não vale, e o item volta a pedir resposta.
   */
  acknowledgmentOutdated: boolean;
}

export interface MyVerdictReviewRow {
  id: string;
  document_id: string;
  field_name: string;
  verdict: string;
  comment: string | null;
  response_snapshot: unknown;
  reviewer_role: ReviewerRole | null;
  decided_at: string;
  /** `reviews.field_hash`: o hash do campo quando a arbitragem foi feita. */
  field_hash: string | null;
  chosen_response_id: string | null;
}

interface BuildMyVerdictItemsInput {
  reviews: readonly MyVerdictReviewRow[];
  fields: readonly PydanticField[];
  /** Respostas do respondente, por documento. */
  myAnswersByDoc: ReadonlyMap<string, Record<string, unknown>>;
  docTitles: ReadonlyMap<string, string>;
  acknowledgments: ReadonlyMap<string, StoredAcknowledgment>;
  /** Ids de toda resposta do respondente no projeto, inclusive as antigas. */
  ownResponseIds: ReadonlySet<string>;
}

type StoredAcknowledgment = { status: string; comment: string | null } & PinnedAcknowledgment;

/**
 * Um item por (documento, campo) em que o respondente respondeu e há veredito
 * que vale, pela regra única de `review-validity.ts`: a mesma review que o
 * Gabarito mostra para a célula. Veredito dado sobre outra versão da pergunta
 * não entra: dizer ao pesquisador que ele errou contra uma pergunta que não
 * existe mais seria falso, e a célula volta à Comparação.
 */
export function buildMyVerdictItems({
  reviews, fields, myAnswersByDoc, docTitles, acknowledgments, ownResponseIds,
}: BuildMyVerdictItemsInput): VerdictItem[] {
  const fieldByName = new Map(fields.map((f) => [f.name, f]));
  return [...resolveValidCells(reviews, fieldByName).values()].flatMap(({ field, review: r, others }) => {
    const myAnswer = myAnswersByDoc.get(r.document_id)?.[r.field_name];
    if (myAnswer === undefined) return [];
    // O da própria review vem primeiro e tem preferência.
    const stored = [r, ...others].flatMap(({ id }) => acknowledgments.get(id) ?? []);
    return [toVerdictItem(r, myAnswer, field, docTitles, acknowledgmentOf(stored, r.verdict), ownResponseIds)];
  });
}

function toVerdictItem(
  r: MyVerdictReviewRow,
  myAnswer: unknown,
  field: PydanticField,
  docTitles: ReadonlyMap<string, string>,
  acknowledgment: ItemAcknowledgment,
  ownResponseIds: ReadonlySet<string>,
): VerdictItem {
  return {
    reviewId: r.id,
    documentId: r.document_id,
    documentTitle: docTitles.get(r.document_id) || r.document_id,
    fieldName: r.field_name,
    fieldDescription: field.description || r.field_name,
    fieldType: field.type,
    verdict: r.verdict,
    coordinatorComment: r.comment,
    myAnswer,
    isCorrect: isAnswerCorrect(myAnswer, r.verdict, field.type),
    otherResponses: snapshotEntries(r.response_snapshot)
      ?.filter((entry) => !ownResponseIds.has(entry.id))
      .map(({ justification, ...entry }) => ({ ...entry, hasJustification: !!justification })) ?? null,
    ...acknowledgment,
  };
}

type ItemAcknowledgment = Pick<VerdictItem, "acknowledgmentStatus" | "acknowledgmentComment" | "acknowledgmentOutdated">;

// O reconhecimento é do texto do veredito: vale o dado a qualquer review da
// célula que diga o mesmo que a que vale, para não pedir de novo a resposta que
// a pessoa já deu. O dado a outro texto não conta e marca o item como
// desatualizado.
function acknowledgmentOf(
  ofCell: readonly StoredAcknowledgment[],
  currentVerdict: string,
): ItemAcknowledgment {
  const ack = ofCell.find((stored) => acknowledgmentIsCurrent(stored, currentVerdict));
  return {
    acknowledgmentStatus: (ack?.status as VerdictItem["acknowledgmentStatus"]) ?? null,
    acknowledgmentComment: ack?.comment ?? null,
    acknowledgmentOutdated: !ack && ofCell.length > 0,
  };
}
