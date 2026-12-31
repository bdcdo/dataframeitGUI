"use client";

import { memo, useCallback, useLayoutEffect, useOptimistic, useRef, useState, useTransition, type ComponentProps } from "react";
import { useRouter } from "next/navigation";
import { LlmErrorCard } from "./LlmErrorCard";
import { ListFillNotice } from "@/components/shared/ListFillNotice";
import { EditFieldDialog } from "@/components/shared/field-editor/EditFieldDialog";
import { ErrorStatsCards } from "./ErrorStatsCards";
import { ErrorFiltersToolbar } from "./ErrorFiltersToolbar";
import { ErrorDecisionDialog, type PendingErrorDecision } from "./ErrorDecisionDialog";
import { LapsedDecisionsNotice } from "./LapsedDecisionsNotice";
import { choosesValue, type ErrorDecision, type ErrorResolutionInput } from "@/lib/error-resolution";
import { useLlmErrorFiltering } from "@/hooks/useLlmErrorFiltering";
import { useProgressiveCount } from "@/hooks/useProgressiveCount";
import {
  resolveError,
  reopenError,
  prepareErrorResolution,
} from "@/actions/stats";
import { markLlmEquivalent } from "@/actions/equivalences";
import { toast } from "sonner";
import type { PydanticField, SchemaBaselineIdentity } from "@/lib/types";
import type {
  LapsedDecision,
  LlmError,
  ReviewedEntry,
} from "@/lib/llm-error-metrics";
import { withErrorCode } from "@/lib/server-error";

interface LlmInsightsViewProps {
  projectId: string;
  errors: LlmError[];
  reviewedEntries: ReviewedEntry[];
  /** Decisões que saíram da fila por terem perdido a validade. */
  lapsedDecisions?: LapsedDecision[];
  fields: { name: string; description: string }[];
  schemaEditor?: {
    fields: PydanticField[];
    baseline: SchemaBaselineIdentity;
  };
  isCoordinator?: boolean;
  canResolve?: boolean;
  summary: {
    totalLlmDocs: number;
    unreviewedLlmDocs?: number;
  };
}

// O valor que acompanha a decisão: nas de seletor, o que o revisor escolheu
// (#733); em "Ambos corretos", o valor comum que a fila calculou e o diálogo
// mostrou, e que o RPC confere contra o contexto (#758).
function decisionValue(pending: Extract<PendingErrorDecision, { decision: ErrorDecision }>, value: unknown): { value?: ErrorResolutionInput["value"] } {
  if (choosesValue(pending.decision)) return { value: value as ErrorResolutionInput["value"] };
  if (pending.decision === "both_correct" && pending.error.bothCorrectValue) {
    return { value: pending.error.bothCorrectValue.value as ErrorResolutionInput["value"] };
  }
  return {};
}

async function persistDecision(projectId: string, pending: PendingErrorDecision, note: string, value?: unknown) {
  const { error } = pending;
  if (pending.decision && pending.context) {
    return resolveError(projectId, error.documentId, error.fieldName, {
      decision: pending.decision, context: pending.context, expected: error.resolution ?? null, note,
      ...decisionValue(pending, value),
    });
  }
  const { decision } = pending;
  if (decision === null && error.resolution) {
    return reopenError(projectId, error.documentId, error.fieldName, error.resolution);
  }
  return { success: false, error: "Confira a resposta antes de confirmar." };
}

/**
 * O card de um erro, memoizado: a fila tem centenas deles, e cada tecla da busca
 * redesenhava todos. Por isso os callbacks recebem o erro em vez de fechar sobre
 * ele, e precisam manter a identidade entre renders.
 */
const ErrorRow = memo(function ErrorRow({
  error,
  onDecide,
  onReopen,
  onEditField,
  onMarkEquivalent,
  ...card
}: Pick<ComponentProps<typeof LlmErrorCard>, "error" | "projectId" | "isPending" | "isCoordinator" | "canResolve"> & {
  onDecide: (error: LlmError, decision: ErrorDecision) => void;
  onReopen: (error: LlmError) => void;
  onEditField: (fieldName: string) => void;
  onMarkEquivalent: (error: LlmError) => void;
}) {
  return (
    <LlmErrorCard
      {...card}
      error={error}
      onDecide={(decision) => onDecide(error, decision)}
      onReopen={() => onReopen(error)}
      onEditField={() => onEditField(error.fieldName)}
      onMarkEquivalent={() => onMarkEquivalent(error)}
    />
  );
});

/** Altura de um card, por alto: guarda na rolagem o lugar dos que faltam. Melhor
 *  sobrar do que faltar: quem volta ao fim da lista perderia a posição. */
const CARD_HEIGHT_PX = 400;

/** As ações sobre um erro (decidir, reabrir, marcar equivalente), uma por vez. */
function useErrorDecisions(projectId: string, canResolve: boolean | undefined) {
  const { refresh } = useRouter();
  // O diálogo só enxerga a transição de salvar. Se dividisse a de preparar,
  // abriria de dentro dela com "Salvando…" desabilitado até o render que encerra
  // a preparação, sem nada sendo salvo.
  const [, startTransition] = useTransition();
  const [isSaving, startSaving] = useTransition();
  // O erro cuja ação está em curso, até ela terminar. Só o card dele fica
  // desabilitado: redesenhar as centenas da fila segurava a abertura do diálogo.
  // Nos demais, a ref ignora o clique.
  const [activeError, setActiveError] = useOptimistic<LlmError | null>(null);
  const busy = useRef(false);
  // De layout, para o clique já valer no quadro em que o card volta.
  useLayoutEffect(() => {
    busy.current = activeError !== null;
  }, [activeError]);
  const [pendingDecision, setPendingDecision] = useState<PendingErrorDecision | null>(null);

  // A resposta humana do contexto é escolhida no servidor (#733): a UI só
  // passa a que a arbitragem escolheu, como dica.
  const prepareDecision = useCallback((error: LlmError, decision: ErrorDecision) => {
    if (!canResolve || !error.sourceId || busy.current) return;
    busy.current = true;
    startTransition(async () => {
      setActiveError(error);
      try {
        const result = await prepareErrorResolution({ projectId, documentId: error.documentId,
          fieldName: error.fieldName, llmResponseId: error.llmResponseId,
          preferredHumanResponseId: error.chosenResponseId, sourceKind: error.source, sourceId: error.sourceId!,
          decision, bothCorrectValue: error.bothCorrectValue });
        if (!result.context) { toast.error(result.error ?? "Não foi possível conferir as respostas."); return; }
        setPendingDecision({ error, decision, context: result.context });
      } catch (e) {
        toast.error(withErrorCode(e, "Não foi possível conferir as respostas."));
      }
    });
  }, [projectId, canResolve, setActiveError]);

  const confirmDecision = (note: string, value?: unknown) => {
    if (!canResolve || !pendingDecision) return;
    startSaving(async () => {
      setActiveError(pendingDecision.error);
      try {
        const result = await persistDecision(projectId, pendingDecision, note, value);
        if (!result.success) { toast.error(result.error ?? "Falha ao salvar."); return; }
        toast.success(pendingDecision.decision ? "Decisão salva" : "Caso reaberto");
        setPendingDecision(null);
        refresh();
      } catch (e) {
        toast.error(withErrorCode(e, "Não foi possível confirmar a gravação. Recarregue antes de tentar novamente."));
      }
    });
  };

  const handleMarkEquivalent = useCallback((e: LlmError) => {
    // Mesma fronteira do affordance no card, aqui como fail-closed: gravar
    // `value_equivalences` para um erro de auto-revisão não muda a
    // classificação dele (bdcdo/dataframeitGUI#705).
    if (e.source !== "comparacao") return;
    if (!e.chosenResponseId || busy.current) return;
    busy.current = true;
    startTransition(async () => {
      setActiveError(e);
      const result = await markLlmEquivalent(
        projectId,
        e.documentId,
        e.fieldName,
        e.llmResponseId,
        e.chosenResponseId!,
      );
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success("Respostas marcadas como equivalentes");
        refresh();
      }
    });
  }, [projectId, refresh, setActiveError]);

  const handleReopen = useCallback((error: LlmError) => {
    if (!busy.current) setPendingDecision({ error, decision: null, context: null });
  }, []);

  return {
    pendingDecision, isSaving, activeError, prepareDecision, confirmDecision, handleMarkEquivalent, handleReopen,
    closeDecision: () => setPendingDecision(null),
  };
}

export function LlmInsightsView({
  projectId,
  errors,
  reviewedEntries,
  lapsedDecisions,
  fields,
  schemaEditor,
  isCoordinator,
  canResolve,
  summary,
}: LlmInsightsViewProps) {
  const {
    pendingDecision, isSaving, activeError, prepareDecision, confirmDecision, handleMarkEquivalent, handleReopen,
    closeDecision,
  } = useErrorDecisions(projectId, canResolve);
  const [editingField, setEditingField] = useState<string | null>(null);

  // Error filters + derivation (filtered population, rate, sorting, counts)
  const filtering = useLlmErrorFiltering(errors, reviewedEntries);
  const { measuredErrorCount, filteredErrorRate, sortedErrors } = filtering;
  const shownCount = useProgressiveCount(sortedErrors.length, { initial: 20, step: 40 });
  const missingCount = sortedErrors.length - shownCount;
  const emptyMessage = errors.length === 0 ? "Nenhum erro do LLM encontrado." : "Nenhum erro corresponde aos filtros.";

  return (
    <>
    <div className="space-y-4">

      <ErrorStatsCards
        totalLlmDocs={summary.totalLlmDocs}
        errorCount={measuredErrorCount}
        errorRatePct={filteredErrorRate}
        unreviewedLlmDocs={summary.unreviewedLlmDocs}
      />

      <ErrorFiltersToolbar fields={fields} filtering={filtering} />

      <LapsedDecisionsNotice decisions={lapsedDecisions} />

      {sortedErrors.length === 0 ? (
        <p className="py-12 text-center text-sm text-muted-foreground">
          {emptyMessage}
        </p>
      ) : (
        <div className="space-y-3">
          {sortedErrors.slice(0, shownCount).map((e) => (
            <ErrorRow
              // (documentId, fieldName) é a identidade do erro — é por esse par
              // que resolveError/reopenError o localizam. O índice no fim da
              // chave só mascarava o reorder dos filtros.
              key={`${e.documentId}-${e.fieldName}`}
              error={e}
              projectId={projectId}
              isPending={e === activeError}
              isCoordinator={isCoordinator}
              canResolve={canResolve}
              onDecide={prepareDecision}
              onReopen={handleReopen}
              onEditField={setEditingField}
              onMarkEquivalent={handleMarkEquivalent}
            />
          ))}
          {missingCount > 0 && <ListFillNotice height={missingCount * CARD_HEIGHT_PX} />}
        </div>
      )}
    </div>

    <ErrorDecisionDialog
      pending={pendingDecision} isPending={isSaving}
      onClose={closeDecision}
      onConfirm={confirmDecision}
    />
    {isCoordinator && editingField && schemaEditor && (
      <EditFieldDialog
        projectId={projectId}
        fieldName={editingField}
        allFields={schemaEditor.fields}
        schemaBaseline={schemaEditor.baseline}
        open={!!editingField}
        onOpenChange={(open) => {
          if (!open) setEditingField(null);
        }}
      />
    )}
    </>
  );
}
