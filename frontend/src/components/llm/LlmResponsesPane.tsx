"use client";

import { useId, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { LlmRunRecord } from "@/actions/llm";
import { formatModelLabel } from "@/lib/model-registry";
import { formatDate } from "@/lib/date-format";
import { LlmResponseRow } from "./LlmResponseRow";
import { ListFillNotice } from "@/components/shared/ListFillNotice";
import { useProgressiveCount } from "@/hooks/useProgressiveCount";
import type { LlmResponseListItem, ResponseStatus } from "./classify";

type StatusFilter = "all" | ResponseStatus;

interface LlmResponsesPaneProps {
  projectId: string;
  responses: LlmResponseListItem[];
  runs: LlmRunRecord[];
  fieldLabels: Record<string, string>;
  activeJobId: string | null;
}

/** Altura de uma linha fechada: guarda na rolagem o lugar das que faltam. */
const ROW_HEIGHT_PX = 72;

export function LlmResponsesPane({
  projectId,
  responses,
  runs,
  fieldLabels,
  activeJobId,
}: LlmResponsesPaneProps) {
  const { replace } = useRouter();
  const statusFilterId = useId();
  const [isPending, startTransition] = useTransition();

  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [search, setSearch] = useState("");

  const counts = useMemo(() => {
    let complete = 0,
      partial = 0,
      empty = 0;
    for (const r of responses) {
      if (r.status === "complete") complete++;
      else if (r.status === "partial") partial++;
      else empty++;
    }
    return { complete, partial, empty };
  }, [responses]);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return responses.filter((r) => {
      if (statusFilter !== "all" && r.status !== statusFilter)
        return false;
      if (!term) return true;
      const title = (r.document?.title ?? "").toLowerCase();
      const ext = (r.document?.external_id ?? "").toLowerCase();
      return title.includes(term) || ext.includes(term);
    });
  }, [responses, statusFilter, search]);

  const shownCount = useProgressiveCount(filtered.length, { initial: 40, step: 150 });
  const missingCount = filtered.length - shownCount;

  const setJobFilter = (jobId: string) => {
    const url = new URL(window.location.href);
    if (jobId === "all") url.searchParams.delete("job");
    else url.searchParams.set("job", jobId);
    startTransition(() => {
      replace(`${url.pathname}${url.search}`);
    });
  };

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-6">
      <header className="space-y-2">
        <h1 className="text-lg font-medium">Respostas do LLM</h1>
        <p className="text-sm text-muted-foreground">
          {responses.length} resposta{responses.length !== 1 ? "s" : ""}
          {" — "}
          <span className="text-emerald-600">
            {counts.complete} completa{counts.complete !== 1 ? "s" : ""}
          </span>
          , <span className="text-amber-600">
            {counts.partial} parcia{counts.partial !== 1 ? "is" : "l"}
          </span>
          , <span className="text-destructive">
            {counts.empty} vazia{counts.empty !== 1 ? "s" : ""}
          </span>
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2" aria-busy={isPending}>
          {/* `span` + `aria-labelledby`, não `label` + `htmlFor`: o gatilho do
              Select do Radix é um `button`, que `htmlFor` não associa. */}
          <span
            id="llm-run-filter-label"
            className="flex items-center gap-1.5 text-xs text-muted-foreground"
          >
            Execução
            {isPending && <Loader2 className="size-3 animate-spin" />}
          </span>
          <Select
            value={activeJobId ?? "all"}
            onValueChange={setJobFilter}
            disabled={isPending}
          >
            <SelectTrigger
              aria-labelledby="llm-run-filter-label"
              className="h-8 w-64 text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todas as execuções</SelectItem>
              {runs.map((r) => {
                const model =
                  r.llm_provider && r.llm_model
                    ? formatModelLabel(`${r.llm_provider}/${r.llm_model}`)
                    : "—";
                return (
                  <SelectItem key={r.id} value={r.job_id}>
                    {formatDate(r.started_at)} · {model}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-center gap-2">
          <label htmlFor={statusFilterId} className="text-xs text-muted-foreground">Status</label>
          <Select
            value={statusFilter}
            onValueChange={(v) => setStatusFilter(v as StatusFilter)}
          >
            <SelectTrigger id={statusFilterId} className="h-8 w-36 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todas</SelectItem>
              <SelectItem value="complete">Completas</SelectItem>
              <SelectItem value="partial">Parciais</SelectItem>
              <SelectItem value="empty">Vazias</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Buscar por título ou ID externo do documento…"
          className="h-8 max-w-sm text-xs"
        />
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
          {responses.length === 0
            ? "Nenhuma resposta LLM registrada para este projeto."
            : "Nenhuma resposta corresponde aos filtros atuais."}
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.slice(0, shownCount).map((r) => (
            <LlmResponseRow
              key={r.id}
              projectId={projectId}
              response={r}
              fieldLabels={fieldLabels}
            />
          ))}
          {missingCount > 0 && <ListFillNotice height={missingCount * ROW_HEIGHT_PX} />}
        </div>
      )}
    </div>
  );
}
