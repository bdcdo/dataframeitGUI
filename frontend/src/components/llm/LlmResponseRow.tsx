"use client";

import { memo, useState } from "react";
import Link from "next/link";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Badge } from "@/components/ui/badge";
import { ChevronRight, ExternalLink } from "lucide-react";
import { getLlmResponseContent, type LlmResponseContent } from "@/actions/llm";
import { useOnDemand } from "@/hooks/useOnDemand";
import { formatModelLabel } from "@/lib/model-registry";
import { formatDateTime } from "@/lib/date-format";
import type { LlmResponseListItem, ResponseStatus } from "./classify";

function StatusBadge({ status }: { status: ResponseStatus }) {
  if (status === "complete")
    return (
      <Badge className="bg-emerald-600 hover:bg-emerald-600 text-white">
        Completa
      </Badge>
    );
  if (status === "partial")
    return (
      <Badge className="bg-amber-600 hover:bg-amber-600 text-white">
        Parcial
      </Badge>
    );
  return <Badge variant="destructive">Vazia</Badge>;
}

function formatValue(v: unknown): string {
  if (v == null) return "—";
  if (typeof v === "string") return v.trim() === "" ? "—" : v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v))
    return v.length === 0 ? "—" : v.map((x) => formatValue(x)).join(", ");
  if (typeof v === "object") return JSON.stringify(v, null, 2);
  return String(v);
}

function ResponseContent({
  content,
  status,
  fieldLabels,
}: {
  content: LlmResponseContent;
  status: ResponseStatus;
  fieldLabels: Record<string, string>;
}) {
  const entries = Object.entries(content.answers);
  return (
    <>
      {/* Diagnostico do backend: aparece sempre que llm_error estiver
          preenchido — pode ser erro real do dataframeit, prune de
          condicionais zerou os campos, ou cobertura baixa. Substitui o
          texto generico "Veja a aba Execucoes" anterior. */}
      {content.llm_error && (
        <div className="rounded-md border border-destructive/30 bg-destructive/5 p-2">
          <p className="text-xs font-medium text-destructive">
            Motivo {status === "empty" ? "da resposta vazia" : "do alerta"}
          </p>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs text-destructive/80 font-mono">
            {content.llm_error}
          </pre>
        </div>
      )}
      {entries.length === 0 ? (
        !content.llm_error && (
          <p className="text-sm text-muted-foreground">
            Resposta vazia: o LLM não retornou nenhum campo para este
            documento.
          </p>
        )
      ) : (
        <dl className="grid gap-2 text-sm">
          {entries.map(([field, value]) => (
            <div
              key={field}
              className="grid grid-cols-[minmax(0,200px)_1fr] gap-3 border-b pb-2 last:border-0"
            >
              <dt className="text-xs font-medium text-muted-foreground">
                {fieldLabels[field] ?? field}
                {fieldLabels[field] && (
                  <div className="font-mono text-[10px] opacity-60">
                    {field}
                  </div>
                )}
              </dt>
              <dd className="whitespace-pre-wrap break-words">
                {formatValue(value)}
              </dd>
            </div>
          ))}
        </dl>
      )}

      {content.justifications && Object.keys(content.justifications).length > 0 && (
        <details className="rounded-md bg-muted/40 p-2 text-xs">
          <summary className="cursor-pointer font-medium">
            Justificativas
          </summary>
          <dl className="mt-2 space-y-2">
            {Object.entries(content.justifications).map(([k, v]) => (
              <div key={k}>
                <dt className="font-medium text-muted-foreground">
                  {fieldLabels[k] ?? k}
                </dt>
                <dd className="whitespace-pre-wrap">{v}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </>
  );
}

interface LlmResponseRowProps {
  projectId: string;
  response: LlmResponseListItem;
  fieldLabels: Record<string, string>;
}

/** Memoizada: a busca da tela não redesenha as centenas de respostas que continuam à vista. */
export const LlmResponseRow = memo(function LlmResponseRow({
  projectId,
  response: r,
  fieldLabels,
}: LlmResponseRowProps) {
  const { status, filledCount } = r;
  const [open, setOpen] = useState(false);
  const [content, requestContent] = useOnDemand(() => getLlmResponseContent(projectId, r.id));
  const docTitle =
    r.document?.title?.trim() ||
    r.document?.external_id ||
    r.document_id.slice(0, 8);

  const modelLabel = r.respondent_name
    ? formatModelLabel(r.respondent_name)
    : "—";

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) requestContent();
      }}
    >
      <div className="rounded-md border">
        <CollapsibleTrigger className="group flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-muted/50">
          <ChevronRight className="size-3.5 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
          <StatusBadge status={status} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium">{docTitle}</div>
            <div className="text-xs text-muted-foreground">
              {modelLabel} · {formatDateTime(r.created_at)}
            </div>
          </div>
          <div className="text-xs text-muted-foreground">
            {filledCount} pergunta{filledCount !== 1 ? "s" : ""} respondida
            {filledCount !== 1 ? "s" : ""}
          </div>
        </CollapsibleTrigger>
        {/* Só montado aberto: fechado, o do Radix mede o layout da página ao
            montar, uma vez por linha. */}
        {open && <CollapsibleContent>
          <div className="space-y-3 border-t px-4 py-3">
            {content.status === "loaded" ? (
              <ResponseContent content={content.value} status={status} fieldLabels={fieldLabels} />
            ) : content.status === "error" ? (
              <p role="alert" className="text-sm text-destructive">{content.message}</p>
            ) : (
              <p role="status" className="text-sm text-muted-foreground">Carregando a resposta…</p>
            )}

            <div className="flex flex-wrap gap-2 pt-1 text-xs">
              {r.document && (
                <Link
                  href={`/projects/${projectId}/analyze/code?doc=${r.document_id}`}
                  className="inline-flex items-center gap-1 rounded-md border px-2 py-1 hover:bg-muted"
                >
                  <ExternalLink className="size-3" /> Abrir documento
                </Link>
              )}
              {r.llm_job_id && (
                <span className="rounded-md bg-muted px-2 py-1 font-mono">
                  job {r.llm_job_id.slice(0, 8)}
                </span>
              )}
            </div>
          </div>
        </CollapsibleContent>}
      </div>
    </Collapsible>
  );
});
