"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { getCompareDocumentTexts } from "@/actions/compare-document-text";
import { StableDocumentReader } from "@/components/shared/StableDocumentReader";
import { Button } from "@/components/ui/button";
import { ACTION_TIMEOUT_MESSAGE, ActionTimeoutError, withActionTimeout } from "@/lib/action-timeout";
import type { CompareDocument, CompareDocumentText } from "./compare-types";

interface ReaderProps {
  projectId: string;
  showingAll: boolean;
  viewAsUser?: string;
  documents: readonly CompareDocument[];
  docIndex: number;
  initialText: CompareDocumentText | null;
}

type Entry = { status: "ready"; text: string; pdfUrl: string | null } | { status: "unavailable" | "error" };
type TextCache = Map<string, Entry>;

function entriesFor(cache: TextCache, ids: ReadonlySet<string>) {
  return [...cache].filter(([id]) => ids.has(id));
}

async function loadWindow(request: Parameters<typeof getCompareDocumentTexts>[0]): Promise<TextCache | null> {
  const entries: TextCache = new Map();
  try {
    const rows = await withActionTimeout(getCompareDocumentTexts(request));
    for (const id of request.documentIds) entries.set(id, { status: "unavailable" });
    for (const { id, text, pdfUrl } of rows) entries.set(id, { status: "ready", text, pdfUrl });
  } catch (error) {
    if (error instanceof ActionTimeoutError) return null;
    for (const id of request.documentIds) entries.set(id, { status: "error" });
  }
  return entries;
}

export function CompareDocumentReader({
  projectId, showingAll, viewAsUser, documents, docIndex, initialText,
}: ReaderProps) {
  const [cache, setCache] = useState<TextCache>(() => new Map());
  const [timedOut, setTimedOut] = useState(false);
  const pending = useRef<Set<string> | null>(null);
  const documentId = documents[docIndex].id;
  const nextId = documents[docIndex + 1]?.id;
  const previousId = documents[docIndex - 1]?.id;
  const seedId = initialText?.id;
  const wanted = useMemo(
    () => new Set([documentId, nextId, previousId].filter(
      (id): id is string => id !== undefined && id !== seedId,
    )),
    [documentId, nextId, previousId, seedId],
  );

  const retained = entriesFor(cache, wanted);
  if (retained.length !== cache.size) setCache(new Map(retained));

  useEffect(() => {
    if (pending.current) {
      for (const id of pending.current) {
        if (!wanted.has(id)) pending.current.delete(id);
      }
      return;
    }
    if (timedOut) return;
    const documentIds = [...wanted].filter((id) => !cache.has(id));
    if (!documentIds.length) return;

    const accepted = new Set(documentIds);
    pending.current = accepted;
    void loadWindow({ projectId, documentIds, showingAll, viewAsUser }).then((result) => {
      pending.current = null;
      if (!result) setTimedOut(true);
      else setCache((previous) => new Map([...previous, ...entriesFor(result, accepted)]));
    });
  }, [projectId, showingAll, viewAsUser, wanted, cache, timedOut]);

  const current = initialText?.id === documentId
    ? { status: "ready" as const, text: initialText.text, pdfUrl: initialText.pdfUrl }
    : cache.get(documentId);
  if (current?.status === "ready") {
    return <StableDocumentReader key={documentId} text={current.text} pdfUrl={current.pdfUrl} />;
  }
  if (timedOut) return <p role="alert" className="p-6 text-sm">{ACTION_TIMEOUT_MESSAGE}</p>;
  if (!current) {
    return <p role="status" className="p-6 text-sm text-muted-foreground">Carregando documento…</p>;
  }

  function retry() {
    const remaining = new Map(cache);
    remaining.delete(documentId);
    setCache(remaining);
  }

  return (
    <div className="space-y-3 p-6 text-sm">
      <p role="alert">
        {current.status === "unavailable"
          ? "Este documento não está disponível para comparação."
          : "Não foi possível carregar o texto do documento."}
      </p>
      <Button type="button" variant="outline" size="sm" onClick={retry}>Tentar novamente</Button>
    </div>
  );
}
