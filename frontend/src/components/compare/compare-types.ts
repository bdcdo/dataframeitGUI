// Tipos "wire" compartilhados entre `ComparePage`, seus hooks e a view
// `CompareWorkspace`. Extraídos de `ComparePage` para evitar import circular de
// tipos quando os hooks foram destacados do container.

export {
  respondentKey,
  type CompareDocument,
  type CompareDocumentText,
  type CompareResponse,
  type DocCoverage,
} from "@/lib/compare-types";

/**
 * Impersonação master (`?viewAsUser=`) torna a Comparação somente-leitura: a
 * navegação continua, mas nenhum controle prepara ou persiste decisão. Segue a
 * mesma convenção `readOnly: boolean` já usada no Codificar
 * (`code/page.tsx` → `SubmitBar`). Texto único de tooltip/aviso para os
 * controles desabilitados (issue #428). Consumido só via `readOnlyTitle`
 * abaixo, então fica local ao módulo.
 */
const COMPARE_READ_ONLY_REASON = "Indisponível no modo somente leitura";

/**
 * Tooltip do controle: o motivo padrão de somente-leitura quando `readOnly`,
 * senão o texto ativo do controle (ou nenhum). Fonte única do texto (issue #428).
 */
export function readOnlyTitle(
  readOnly: boolean,
  activeTitle?: string,
): string | undefined {
  return readOnly ? COMPARE_READ_ONLY_REASON : activeTitle;
}

/**
 * Documento/campo em que uma decisão foi TOMADA — que não é necessariamente o
 * campo em que ela seria gravada. Os dois divergem quando a tela exibe conteúdo
 * de um campo que o React já deveria ter desmontado (issue #613: o DOM do
 * `AgreementGroup` do campo anterior sobrevivia à troca de campo, e clicar num
 * card fantasma gravava o valor dele no campo atual).
 *
 * A origem é lida do `CompareFieldScope` (`compare-field-scope.tsx`), montado
 * junto com os cards: uma subárvore fantasma nunca re-renderiza, logo o valor
 * de contexto que ela enxerga é, por construção, o do campo em que foi montada.
 * É isso — e não um guard adicional — que impede a escrita cruzada.
 */
export interface VerdictOrigin {
  documentId: string;
  fieldName: string;
}

/**
 * Interseção (e não uma propriedade opcional em cada variante) para que o
 * compilador enumere todos os sítios que constroem um rascunho: adicionar uma
 * variante nova sem origem passa a não compilar.
 */
export type PendingVerdict = (
  | { kind: "response"; verdict: string; chosenResponseId: string }
  | { kind: "ambiguous"; verdict: "ambiguo" }
  | { kind: "skip"; verdict: "pular" }
  | { kind: "custom"; verdict: string }
) & { origin: VerdictOrigin };

/**
 * Origem e destino descrevem o mesmo par (documento, campo)?
 *
 * Os dois lados são `VerdictOrigin` — e não um struct contra `(documentId,
 * fieldName)` soltos — porque a assinatura assimétrica convidava a trocar a
 * ordem das duas strings sem o compilador reclamar, exatamente no ponto que
 * decide se uma escrita cruzada é aceita.
 */
export function verdictOriginMatches(
  a: VerdictOrigin,
  b: VerdictOrigin,
): boolean {
  return a.documentId === b.documentId && a.fieldName === b.fieldName;
}

/**
 * Texto único da recusa por origem divergente. Vive aqui, ao lado de
 * `verdictOriginMatches`, porque as duas camadas que recusam (a primária no
 * clique, em `ComparePage`, e o backstop de escrita em `useCompareVerdicts`)
 * são defesa em profundidade deliberada: duas cópias da mesma frase divergiriam
 * na primeira vez que alguém reescrevesse uma delas.
 */
export const COMPARE_ORIGIN_MISMATCH_MESSAGE =
  "Essa resposta pertence a outro campo e não pode ser registrada aqui. Recarregue a página — a tela está exibindo conteúdo desatualizado.";

export function pendingVerdictLabel(pending: PendingVerdict): string {
  switch (pending.kind) {
    case "ambiguous":
      return "Ambíguo";
    case "skip":
      return "Pular";
    case "custom":
      return pending.verdict;
    case "response":
      return pending.verdict || "(vazia)";
  }
}

/** Forma de cada item em `fieldResponses` (derivado por `useCompareFieldData`). */
export interface FieldResponse {
  id: string;
  respondent_type: "humano" | "llm";
  respondent_name: string;
  respondent_id: string | null;
  answer: unknown;
  justification: string | undefined;
  is_latest: boolean;
  isFieldStale: boolean;
  /** Se a pergunta existia e estava à vista de quem respondeu (`isFieldApplicable`). */
  isApplicable: boolean;
  /**
   * Se a resposta foi dada à versão atual da pergunta (`answersCurrentQuestion`).
   * Só ela pode entrar num par "=": a RPC recusa o par com resposta de outra
   * versão. Diferente de `isFieldStale`, a resposta sem hash não reprova.
   */
  answersCurrentQuestion: boolean;
  schemaVersion: string | null;
}

/** O que o revisor já decidiu na grade da múltipla escolha e ainda não confirmou. */
export interface MultiPicks {
  picked: Record<string, boolean>;
  onPick: (option: string, marked: boolean) => void;
  onDiscard: () => void;
}
