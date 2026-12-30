"use client";

import { memo, useCallback, useLayoutEffect, useMemo, useOptimistic, useRef, useState, useTransition } from "react";
import { cycleAssignment, restoreAssignments, type RemovedAssignment } from "@/actions/assignments";
import { useProgressiveCount } from "@/hooks/useProgressiveCount";
import { planAssignmentCycle } from "@/lib/assignment-cycle";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { SelfComparisonDialog, type SelfComparisonRequest } from "./SelfComparisonDialog";
import { ListFillNotice } from "@/components/shared/ListFillNotice";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { Document, ProjectMember, Assignment as AssignmentRecord } from "@/lib/types";

type Assignment = Pick<AssignmentRecord, "id" | "document_id" | "user_id" | "status" | "type" | "self_comparison_approved_by">;

interface AssignmentTableProps {
  projectId: string;
  documents: Pick<Document, "id" | "external_id">[];
  researchers: (ProjectMember & { profiles: { first_name: string | null; email: string } })[];
  assignments: Assignment[];
  readOnly?: boolean;
}

type OptimisticAction = { docId: string; userId: string };

/**
 * As linhas são sempre as do servidor; `saving` marca a célula cujo passo
 * do ciclo só o servidor decide. A codificação criada nasce `concluido` se o
 * pesquisador já codificou o documento (#538), e a promoção a comparação de
 * quem codificou pede a confirmação do coordenador sem gravar nada (#880). A
 * tabela não tem como saber nenhum dos dois: a célula mostra "salvando", sem
 * afirmar "pendente" nem "R", até o `revalidatePath` trazer a linha real
 * (#551), e o rodapé segue contando só linhas reais.
 */
type OptimisticState = {
  /** Por documento, para o clique numa célula só trocar a lista da linha dela:
   *  as demais mantêm a identidade e não se redesenham. */
  byDoc: ReadonlyMap<string, readonly Assignment[]>;
  saving: OptimisticAction | null;
};

/** Mais que o padrão do sonner: dá tempo de notar a célula vazia e desfazer. */
const UNDO_TOAST_MS = 10_000;

const NO_ASSIGNMENTS: readonly Assignment[] = [];

function groupByDoc(assignments: Assignment[]): OptimisticState["byDoc"] {
  const byDoc = new Map<string, Assignment[]>();
  for (const a of assignments) {
    const rows = byDoc.get(a.document_id);
    if (rows) rows.push(a);
    else byDoc.set(a.document_id, [a]);
  }
  return byDoc;
}

/**
 * Próximo estado após um ciclo na célula, pelo mesmo planner da action. Só a
 * remoção é otimista; criação e promoção marcam a célula como salvando, e a
 * célula travada (ou a autocomparação, que pede confirmação) fica como está.
 */
function cycleOptimistic(
  current: OptimisticState,
  { docId, userId }: OptimisticAction,
): OptimisticState {
  const rows = current.byDoc.get(docId) ?? NO_ASSIGNMENTS;
  const step = planAssignmentCycle(rows.filter((a) => a.user_id === userId));
  if (step.kind === "insertCoding" || step.kind === "promote") {
    return { ...current, saving: { docId, userId } };
  }
  if (step.kind === "delete") {
    const byDoc = new Map(current.byDoc);
    byDoc.set(docId, rows.filter((a) => a.user_id !== userId));
    return { ...current, byDoc };
  }
  return current;
}

/** Altura de uma linha: guarda na rolagem o lugar das que faltam. */
const ROW_HEIGHT_PX = 41;

const docLabel = (doc: AssignmentTableProps["documents"][number]) =>
  doc.external_id || doc.id.slice(0, 8);
const researcherName = (r: AssignmentTableProps["researchers"][number]) =>
  r.profiles?.first_name || r.profiles?.email?.split("@")[0] || "";

/**
 * Memoizada: com centenas de documentos e a equipe inteira nas colunas, a tabela
 * tem milhares de células, e o clique numa delas redesenhava todas. As props têm
 * de manter a identidade entre renders para isso valer.
 */
const AssignmentRow = memo(function AssignmentRow({
  doc,
  researchers,
  assignments,
  savingUserId,
  readOnly,
  onCycle,
}: Pick<AssignmentTableProps, "researchers"> & {
  doc: AssignmentTableProps["documents"][number];
  assignments: readonly Assignment[];
  savingUserId: string | null;
  readOnly: boolean;
  onCycle: (request: SelfComparisonRequest) => void;
}) {
  // Um revisor ativo por documento (assignments_one_active_comparacao_per_doc):
  // documento já em comparação não oferece a autocomparação.
  const inComparison = assignments.some(
    (a) => a.type === "comparacao" && a.status !== "concluido",
  );

  return (
    <tr className="border-b">
      <td className="px-3 py-1.5 font-mono text-xs">{docLabel(doc)}</td>
      {researchers.map((r) => {
        const own = assignments.filter((a) => a.user_id === r.user_id);
        const cod = own.findLast((a) => a.type === "codificacao");
        const comp = own.findLast((a) => a.type !== "codificacao");
        const hasAny = !!(cod || comp);

        // Prioridade para status visual: concluído > em_andamento > pendente
        const statusOrder = { concluido: 3, em_andamento: 2, pendente: 1 } as const;
        const cellRows = [cod, comp].filter((a): a is Assignment => !!a);
        const dominant = cellRows
          .reduce<Assignment | undefined>(
            (best, a) =>
              !best ||
              (statusOrder[a.status] || 0) > (statusOrder[best.status] || 0)
                ? a
                : best,
            undefined,
          );
        const status = dominant?.status;
        // Criação ou promoção em curso: o desfecho ainda é do servidor.
        const saving = savingUserId === r.user_id;

        const isNonRemovable = status === "concluido" || status === "em_andamento";
        // Codificação entregue ainda aceita a comparação da própria
        // codificação, mediante confirmação — o mesmo planner da action.
        const canAddSelfComparison =
          planAssignmentCycle(cellRows).kind ===
            "selfComparisonBesideDone" && !inComparison;
        const isLocked = readOnly || (isNonRemovable && !canAddSelfComparison);

        // Cor base pelo status
        const baseColor = saving
          ? "border-dashed border-brand text-foreground"
          : status === "concluido"
          ? "bg-green-500 border-green-600 text-white"
          : status === "em_andamento"
          ? "bg-yellow-400 border-yellow-500 text-white"
          : cod && !comp
          ? "bg-brand border-brand text-brand-foreground"
          : comp && !cod
          ? "bg-amber-500 border-amber-600 text-white"
          : cod && comp
          ? "bg-brand border-brand text-brand-foreground"
          : "border-muted-foreground/30 hover:border-brand/50";

        // Badge de tipo (C / R / C·R)
        const badgeText =
          cod && comp ? "C·R" : cod || saving ? "C" : comp ? "R" : null;

        const statusIcon =
          status === "concluido" ? "✓" : status === "em_andamento" ? "…" : null;

        const cell = (
          <button
            type="button"
            onClick={() =>
              onCycle({
                docId: doc.id,
                userId: r.user_id,
                docLabel: docLabel(doc),
                researcherName: researcherName(r),
              })
            }
            disabled={isLocked}
            aria-busy={saving || undefined}
            className={cn(
              "relative size-6 rounded border transition-colors",
              baseColor,
              isLocked && "cursor-default",
            )}
            aria-label={
              saving
                ? "Salvando a atribuição…"
                : !hasAny
                ? "Atribuir codificação"
                : canAddSelfComparison
                ? "Codificação concluída (clique para atribuir a comparação da própria codificação)"
                : cod && !comp
                ? "Atribuição de codificação (clique para trocar por comparação)"
                : comp && !cod
                ? "Atribuição de comparação (clique para remover)"
                : "Atribuição de codificação e comparação"
            }
          >
            {statusIcon && (
              <span className="text-xs leading-none">{statusIcon}</span>
            )}
            {badgeText && !statusIcon && (
              <span className="text-[9px] font-semibold leading-none">
                {badgeText}
              </span>
            )}
            {badgeText && statusIcon && (
              <span className="absolute -right-1 -top-1 rounded-sm bg-foreground/80 px-0.5 text-[8px] font-semibold leading-tight text-background">
                {badgeText}
              </span>
            )}
          </button>
        );

        const tooltipParts: string[] = [];
        if (saving) tooltipParts.push("Codificação (salvando…)");
        else if (cod) tooltipParts.push(`Codificação (${cod.status})`);
        if (comp) tooltipParts.push(`Comparação (${comp.status})`);
        if (comp?.self_comparison_approved_by) tooltipParts.push("Autocomparação liberada pelo coordenador");

        return (
          <td key={r.user_id} className="px-3 py-1.5 text-center">
            {tooltipParts.length > 0 ? (
              <Tooltip>
                <TooltipTrigger asChild>{cell}</TooltipTrigger>
                <TooltipContent side="top" className="text-xs">
                  {tooltipParts.map((p, i) => (
                    <div key={i}>{p}</div>
                  ))}
                </TooltipContent>
              </Tooltip>
            ) : (
              cell
            )}
          </td>
        );
      })}
    </tr>
  );
});

export function AssignmentTable({ projectId, documents, researchers, assignments, readOnly = false }: AssignmentTableProps) {
  const [isPending, startTransition] = useTransition();

  const fromServer = useMemo<OptimisticState>(
    () => ({ byDoc: groupByDoc(assignments), saving: null }),
    [assignments],
  );
  const [{ byDoc, saving }, applyOptimistic] = useOptimistic<
    OptimisticState,
    OptimisticAction
  >(fromServer, cycleOptimistic);
  const shownAssignments = [...byDoc.values()].flat();

  // Par em que o passo seguinte daria a comparação a quem codificou o
  // documento: a action não grava e pede a confirmação do coordenador.
  const [selfComparison, setSelfComparison] = useState<SelfComparisonRequest | null>(null);

  // Um passo por vez: o clique em qualquer célula é ignorado até a anterior
  // voltar do servidor. É uma ref, e não `disabled` nos botões, porque desabilitar
  // e reabilitar milhares deles a cada clique era boa parte da espera.
  const cycling = useRef(false);
  // De layout, para o clique já valer no quadro em que o resultado aparece.
  useLayoutEffect(() => {
    if (!isPending) cycling.current = false;
  }, [isPending]);

  const offerUndo = useCallback((
    { docId, userId, docLabel, researcherName }: SelfComparisonRequest,
    removed: RemovedAssignment[],
    notice: string | undefined,
  ) => {
    toast.info(notice ?? `Atribuição de ${researcherName} em ${docLabel} removida.`, {
      duration: UNDO_TOAST_MS,
      action: {
        label: "Desfazer",
        onClick: () => {
          cycling.current = true;
          startTransition(async () => {
            const result = await restoreAssignments(projectId, docId, userId, removed);
            if (result.error) toast.error(result.error);
          });
        },
      },
    });
  }, [projectId, startTransition]);

  const handleCycle = useCallback((request: SelfComparisonRequest) => {
    if (cycling.current) return;
    cycling.current = true;
    startTransition(async () => {
      applyOptimistic({ docId: request.docId, userId: request.userId });
      const result = await cycleAssignment(projectId, request.docId, request.userId);
      if (result.needsSelfComparisonConfirmation) setSelfComparison(request);
      else if (result.error) toast.error(result.error);
      else if (result.removed) offerUndo(request, result.removed, result.notice);
      else if (result.notice) toast.info(result.notice);
    });
  }, [projectId, applyOptimistic, startTransition, setSelfComparison, offerUndo]);

  const shownCount = useProgressiveCount(documents.length, { initial: 40, step: 60 });
  const missingCount = documents.length - shownCount;

  return (
    <TooltipProvider delayDuration={200}>
      <div className="relative">
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50">
                <th className="px-3 py-2 text-left font-medium">Documento</th>
                {researchers.map((r) => (
                  <th key={r.user_id} className="px-3 py-2 text-center font-medium">
                    {researcherName(r)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {documents.slice(0, shownCount).map((doc) => (
                <AssignmentRow
                  key={doc.id}
                  doc={doc}
                  researchers={researchers}
                  assignments={byDoc.get(doc.id) ?? NO_ASSIGNMENTS}
                  savingUserId={saving?.docId === doc.id ? saving.userId : null}
                  readOnly={readOnly}
                  onCycle={handleCycle}
                />
              ))}
              {missingCount > 0 && (
                <tr aria-hidden="true" className="[overflow-anchor:none]">
                  <td colSpan={researchers.length + 1} style={{ height: missingCount * ROW_HEIGHT_PX }} />
                </tr>
              )}
            </tbody>
            <tfoot>
              <tr className="bg-muted/30">
                <td className="px-3 py-1.5 font-medium">Total</td>
                {researchers.map((r) => {
                  const forUser = shownAssignments.filter((a) => a.user_id === r.user_id);
                  const codTotal = forUser.filter((a) => a.type === "codificacao").length;
                  const codDone = forUser.filter(
                    (a) => a.type === "codificacao" && a.status === "concluido",
                  ).length;
                  const compTotal = forUser.filter((a) => a.type === "comparacao").length;
                  const compDone = forUser.filter(
                    (a) => a.type === "comparacao" && a.status === "concluido",
                  ).length;
                  return (
                    <td key={r.user_id} className="px-3 py-1.5 text-center text-xs font-medium">
                      <div className="flex flex-col gap-0.5">
                        <span className="text-brand">
                          C: {codDone}/{codTotal}
                        </span>
                        <span className="text-amber-600">
                          R: {compDone}/{compTotal}
                        </span>
                      </div>
                    </td>
                  );
                })}
              </tr>
            </tfoot>
          </table>
        </div>
        {/* Por cima da tabela, e não numa célula: a rolagem horizontal dela
            impediria o aviso de acompanhar a da página. */}
        {missingCount > 0 && (
          <ListFillNotice
            height={missingCount * ROW_HEIGHT_PX}
            className="pointer-events-none absolute inset-x-0 bottom-10"
          />
        )}
      </div>
      <SelfComparisonDialog
        projectId={projectId}
        request={selfComparison}
        onClose={() => setSelfComparison(null)}
      />
    </TooltipProvider>
  );
}
