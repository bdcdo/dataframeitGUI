"use client";

import { useState } from "react";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { AlertCircle, ChevronRight, Copy, X, Check } from "lucide-react";
import { toast } from "sonner";

export interface LlmErrorInfo {
  message: string;
  type: string | null;
  traceback: string | null;
}

interface LlmErrorCardProps {
  id?: string;
  error: LlmErrorInfo;
  onDismiss: () => void;
}

export function LlmErrorCard({ id, error, onDismiss }: LlmErrorCardProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const parts: string[] = [];
    if (error.type) parts.push(`Tipo: ${error.type}`);
    parts.push(`Mensagem: ${error.message}`);
    if (error.traceback) parts.push("", "Traceback:", error.traceback);
    try {
      await navigator.clipboard.writeText(parts.join("\n"));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Não foi possível copiar para a área de transferência.");
    }
  };

  return (
    <Card
      id={id}
      className="border-destructive/40 bg-destructive/5"
    >
      <CardHeader className="flex flex-row items-start justify-between gap-3 pb-3">
        <div className="flex items-start gap-2">
          <AlertCircle className="size-5 shrink-0 text-destructive" />
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Badge variant="destructive">{error.type ?? "Erro"}</Badge>
            </div>
            <p className="text-sm font-medium leading-snug">
              Falha ao rodar o LLM
            </p>
          </div>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          onClick={onDismiss}
          aria-label="Fechar"
        >
          <X className="size-4" />
        </Button>
      </CardHeader>

      <CardContent className="space-y-3">
        <pre className="whitespace-pre-wrap rounded-md border bg-background p-3 text-xs font-mono">
          {error.message}
        </pre>

        {error.traceback && (
          <Collapsible>
            <CollapsibleTrigger className="group flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground">
              <ChevronRight className="size-3 transition-transform group-data-[state=open]:rotate-90" />
              Stack trace completo
            </CollapsibleTrigger>
            <CollapsibleContent>
              <pre className="mt-2 max-h-72 overflow-auto rounded-md border bg-background p-3 text-[11px] font-mono text-muted-foreground">
                {error.traceback}
              </pre>
            </CollapsibleContent>
          </Collapsible>
        )}

        <div className="flex gap-2 pt-1">
          <Button size="sm" variant="outline" onClick={() => void handleCopy()}>
            {copied ? (
              <>
                <Check className="mr-1.5 size-3.5" /> Copiado
              </>
            ) : (
              <>
                <Copy className="mr-1.5 size-3.5" /> Copiar diagnóstico
              </>
            )}
          </Button>
          <Button size="sm" variant="ghost" onClick={onDismiss}>
            Fechar
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
