"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { plural } from "@/lib/utils";
import type { SchemaImpact } from "@/lib/schema-impact";
import type { SchemaImpactDialogProps } from "./useSchemaImpactGuard";

function ImpactList({ impact }: { impact: SchemaImpact }) {
  const { llmResponses, humanResponses, verdicts, comparisons } = impact;
  return (
    <ul className="list-disc space-y-1 pl-4">
      {llmResponses > 0 && (
        <li>
          {plural(llmResponses, "resposta do LLM fica", "respostas do LLM ficam")} como de antes da
          mudança, até o LLM rodar de novo.
        </li>
      )}
      {humanResponses > 0 && (
        <li>
          {plural(humanResponses, "codificação fica", "codificações ficam")} como de antes da mudança.
        </li>
      )}
      {verdicts > 0 && (
        <li>
          {plural(verdicts, "veredito deixa", "vereditos deixam")} de valer, e a decisão tem de ser refeita.
        </li>
      )}
      {comparisons > 0 && (
        <li>
          {plural(comparisons, "comparação atribuída usa", "comparações atribuídas usam")} essas
          respostas, que continuam contando, com uma marca na pergunta alterada.
        </li>
      )}
    </ul>
  );
}

function ImpactSummary({ preview }: Pick<SchemaImpactDialogProps, "preview">) {
  if (!preview) return <p role="status">Contando as respostas afetadas…</p>;
  if ("impact" in preview) return <ImpactList impact={preview.impact} />;
  return <p>{preview.error} Respostas e vereditos dessas perguntas podem ficar desatualizados.</p>;
}

export function SchemaImpactDialog({
  open,
  questions,
  preview,
  onOpenChange,
  onConfirm,
}: SchemaImpactDialogProps & { open: boolean }) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {preview ? "Esta mudança alcança respostas já dadas" : "Conferindo a mudança"}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p className="break-words">
                {questions.length === 1 ? "Pergunta alterada" : "Perguntas alteradas"}:{" "}
                <span className="font-mono">{questions.join(", ")}</span>
              </p>
              <ImpactSummary preview={preview} />
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancelar</AlertDialogCancel>
          <AlertDialogAction disabled={!preview} onClick={onConfirm}>
            Salvar mesmo assim
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
