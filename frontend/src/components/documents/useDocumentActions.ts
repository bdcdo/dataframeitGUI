import { useCallback, useMemo, useState, useTransition } from "react";
import {
  excludeDocuments,
  restoreDocuments,
  hardDeleteDocuments,
} from "@/actions/documents";
import type { DocumentSummary } from "@/components/documents/DocumentList";
import { toast } from "sonner";
import { toggleInSet } from "@/lib/utils";

export type ExcludeTarget = { ids: string[]; totalResponses: number };
export type RestoreTarget = { ids: string[] };
export type HardDeleteTarget = { ids: string[] };

// Seleção de documentos + os 3 fluxos de exclude/restore/hard-delete
// (targets dos AlertDialogs, motivo da exclusão, submit e reset). Extraído
// do DocumentsPageClient para que o corpo do componente fique abaixo do
// limiar de useState do react-doctor.
export function useDocumentActions(
  projectId: string | undefined,
  documents: DocumentSummary[],
) {
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [checkedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // Ação em massa que para no meio tira da lista os que já foram: eles saem da
  // seleção junto, para a próxima ação não os alcançar.
  const selectedIds = useMemo(
    () => new Set(documents.flatMap((d) => (checkedIds.has(d.id) ? [d.id] : []))),
    [documents, checkedIds],
  );
  const [excludeTarget, setExcludeTarget] = useState<ExcludeTarget | null>(null);
  const [excludeReason, setExcludeReason] = useState("");
  const [restoreTarget, setRestoreTarget] = useState<RestoreTarget | null>(null);
  const [hardDeleteTarget, setHardDeleteTarget] =
    useState<HardDeleteTarget | null>(null);
  const [isPending, startTransition] = useTransition();

  // Os quatro callbacks de linha são estáveis porque `DocumentRow` é memoizada:
  // um que mudasse a cada render redesenharia a lista inteira.
  const toggleSelect = useCallback((docId: string) => {
    setSelectedIds((prev) => toggleInSet(prev, docId));
  }, []);

  function toggleMany(docIds: string[], checked: boolean) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of docIds) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  function clearSelection() {
    setSelectedIds(new Set());
  }

  const requestExcludeSingle = useCallback((doc: DocumentSummary) => {
    const full = documents.find((d) => d.id === doc.id);
    setExcludeTarget({
      ids: [doc.id],
      totalResponses: full?.responseCount ?? 0,
    });
    setExcludeReason("");
  }, [documents]);

  function requestExcludeSelected() {
    const totalResponses = documents
      .filter((d) => selectedIds.has(d.id))
      .reduce((sum, d) => sum + (d.responseCount ?? 0), 0);
    setExcludeTarget({ ids: Array.from(selectedIds), totalResponses });
    setExcludeReason("");
  }

  function closeExclude() {
    setExcludeTarget(null);
    setExcludeReason("");
  }

  function confirmExclude() {
    if (!excludeTarget || !projectId) return;
    if (!excludeReason.trim()) {
      toast.error("Informe o motivo da exclusão");
      return;
    }
    const { ids } = excludeTarget;
    const count = ids.length;
    startTransition(async () => {
      const result = await excludeDocuments(projectId, ids, excludeReason);
      if (result?.error) {
        toast.error(result.error);
      } else {
        toast.success(
          count === 1
            ? "Documento excluído (reversível)"
            : `${count} documentos excluídos (reversíveis)`,
        );
        setSelectedIds(new Set());
        closeExclude();
      }
    });
  }

  const requestRestoreSingle = useCallback((doc: DocumentSummary) => {
    setRestoreTarget({ ids: [doc.id] });
  }, []);

  function requestRestoreSelected() {
    setRestoreTarget({ ids: Array.from(selectedIds) });
  }

  function closeRestore() {
    setRestoreTarget(null);
  }

  function confirmRestore() {
    if (!restoreTarget || !projectId) return;
    const { ids } = restoreTarget;
    const count = ids.length;
    startTransition(async () => {
      const result = await restoreDocuments(projectId, ids);
      if (result?.error) {
        toast.error(result.error);
      } else {
        toast.success(
          count === 1 ? "Documento restaurado" : `${count} documentos restaurados`,
        );
        setSelectedIds(new Set());
        closeRestore();
      }
    });
  }

  const requestHardDeleteSingle = useCallback((doc: DocumentSummary) => {
    setHardDeleteTarget({ ids: [doc.id] });
  }, []);

  function requestHardDeleteSelected() {
    setHardDeleteTarget({ ids: Array.from(selectedIds) });
  }

  function closeHardDelete() {
    setHardDeleteTarget(null);
  }

  function confirmHardDelete() {
    if (!hardDeleteTarget || !projectId) return;
    const { ids } = hardDeleteTarget;
    const count = ids.length;
    startTransition(async () => {
      const result = await hardDeleteDocuments(projectId, ids);
      if (result?.error) {
        toast.error(result.error);
      } else {
        toast.success(
          count === 1
            ? "Documento apagado permanentemente"
            : `${count} documentos apagados permanentemente`,
        );
        setSelectedIds(new Set());
        closeHardDelete();
      }
    });
  }

  return {
    selectedDocId,
    setSelectedDocId,
    selectedIds,
    toggleSelect,
    toggleMany,
    clearSelection,
    excludeTarget,
    excludeReason,
    setExcludeReason,
    restoreTarget,
    hardDeleteTarget,
    isPending,
    requestExcludeSingle,
    requestExcludeSelected,
    closeExclude,
    confirmExclude,
    requestRestoreSingle,
    requestRestoreSelected,
    closeRestore,
    confirmRestore,
    requestHardDeleteSingle,
    requestHardDeleteSelected,
    closeHardDelete,
    confirmHardDelete,
  };
}
