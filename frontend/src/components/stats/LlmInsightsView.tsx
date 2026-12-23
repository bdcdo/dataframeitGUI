"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { LlmErrorCard } from "./LlmErrorCard";
import { EditFieldDialog } from "@/components/shared/field-editor/EditFieldDialog";
import { ErrorStatsCards } from "./ErrorStatsCards";
import { ErrorFiltersToolbar } from "./ErrorFiltersToolbar";
import { ErrorDecisionDialog, type PendingErrorDecision } from "./ErrorDecisionDialog";
import { LapsedDecisionsNotice } from "./LapsedDecisionsNotice";
import { choosesValue, type ErrorDecision, type ErrorResolutionInput } from "@/lib/error-resolution";
import { useLlmErrorFiltering } from "@/hooks/useLlmErrorFiltering";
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
  const { refresh } = useRouter();
  // Duas transições: o diálogo de decisão só enxerga a de salvar. Se dividisse
  // a de preparar, abriria de dentro dela com "Salvando…" desabilitado até o
  // render que encerra a preparação, sem nada sendo salvo. Os cards bloqueiam
  // durante qualquer uma das duas.
  const [isPending, startTransition] = useTransition();
  const [isSaving, startSaving] = useTransition();
  const [editingField, setEditingField] = useState<string | null>(null);
  const [pendingDecision, setPendingDecision] = useState<PendingErrorDecision | null>(null);

  // Error filters + derivation (filtered population, rate, sorting, counts)
  const filtering = useLlmErrorFiltering(errors, reviewedEntries);
  const { measuredErrorCount, filteredErrorRate, sortedErrors } = filtering;
  const emptyMessage = errors.length === 0 ? "Nenhum erro do LLM encontrado." : "Nenhum erro corresponde aos filtros.";

  // A resposta humana do contexto é escolhida no servidor (#733): a UI só
  // passa a que a arbitragem escolheu, como dica.
  const prepareDecision = (error: LlmError, decision: ErrorDecision) => {
    if (!canResolve || !error.sourceId) return;
    startTransition(async () => {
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
  };

  const confirmDecision = (note: string, value?: unknown) => {
    if (!canResolve || !pendingDecision) return;
    startSaving(async () => {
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

  const handleMarkEquivalent = (e: LlmError) => {
    // Mesma fronteira do affordance no card, aqui como fail-closed: gravar
    // `value_equivalences` para um erro de auto-revisão não muda a
    // classificação dele (bdcdo/dataframeitGUI#705).
    if (e.source !== "comparacao") return;
    if (!e.chosenResponseId) return;
    startTransition(async () => {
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
  };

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
          {sortedErrors.map((e) => (
            <LlmErrorCard
              // (documentId, fieldName) é a identidade do erro — é por esse par
              // que resolveError/reopenError o localizam. O índice no fim da
              // chave só mascarava o reorder dos filtros.
              key={`${e.documentId}-${e.fieldName}`}
              error={e}
              projectId={projectId}
              isPending={isPending || isSaving}
              isCoordinator={isCoordinator}
              canResolve={canResolve}
              onDecide={(decision) => prepareDecision(e, decision)}
              onReopen={() => setPendingDecision({ error: e, decision: null, context: null })}
              onEditField={() => setEditingField(e.fieldName)}
              onMarkEquivalent={() => handleMarkEquivalent(e)}
            />
          ))}
        </div>
      )}
    </div>

    <ErrorDecisionDialog
      pending={pendingDecision} isPending={isSaving}
      onClose={() => setPendingDecision(null)}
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
