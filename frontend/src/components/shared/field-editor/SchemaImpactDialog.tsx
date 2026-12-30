"use client";

import { useState } from "react";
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
import { AskAgainList } from "@/components/shared/field-editor/AskAgainList";
import { plural } from "@/lib/utils";
import type { SchemaImpact } from "@/lib/schema-impact";
import type { SchemaImpactDialogProps } from "./useSchemaImpactGuard";

function ImpactList({ impact, leaving }: { impact: SchemaImpact; leaving: string[] }) {
  const { llmResponses, humanResponses, verdicts, comparisons, leavingExport } = impact;
  return (
    <ul className="list-disc space-y-1 pl-4">
      {leavingExport > 0 && (
        <li>
          {plural(leavingExport, "resposta perde", "respostas perdem")}, no arquivo exportado,{" "}
          {leaving.length === 1 ? "a coluna" : "as colunas"}{" "}
          <span className="font-mono">{leaving.join(", ")}</span>. O que foi respondido continua no
          banco, mas o app deixa de mostrar.
        </li>
      )}
      {llmResponses > 0 && (
        <li>
          {plural(llmResponses, "resposta do LLM fica", "respostas do LLM ficam")} como de antes da
          mudança, até o LLM rodar de novo.
        </li>
      )}
      {humanResponses > 0 && (
        <li>
          {plural(humanResponses, "codificação foi feita", "codificações foram feitas")} antes da
          mudança.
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
          respostas. A pergunta pedida de novo só volta a ser decidida depois das respostas novas; na
          que não for, a resposta anterior continua contando, com uma marca.
        </li>
      )}
    </ul>
  );
}

function ImpactSummary({ preview, leaving }: Pick<SchemaImpactDialogProps, "preview" | "leaving">) {
  if (!preview) return <p role="status">Contando as respostas afetadas…</p>;
  if ("impact" in preview) return <ImpactList impact={preview.impact} leaving={leaving} />;
  return (
    <p>
      {preview.error} Respostas e vereditos dessas perguntas podem ficar desatualizados
      {leaving.length > 0 && ", e o que foi respondido nas perguntas que saem do formulário deixa de sair no arquivo exportado"}.
    </p>
  );
}

export function SchemaImpactDialog({
  open,
  questions,
  askable,
  leaving,
  preview,
  onOpenChange,
  onConfirm,
}: SchemaImpactDialogProps & { open: boolean }) {
  const [asked, setAsked] = useState<ReadonlySet<string>>(() => new Set(askable));
  const codings = preview && "impact" in preview ? preview.impact.reopenable : null;
  const listed = askable.filter((name) => preview && (!codings || codings[name]));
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
              <ImpactSummary preview={preview} leaving={leaving} />
            </div>
          </AlertDialogDescription>
          {listed.length > 0 && (
            <AskAgainList
              legend="Pedir de novo a quem já codificou"
              questions={listed.map((name) => ({ name, codings: codings?.[name] }))}
              asked={asked}
              onAskedChange={setAsked}
              hint="A pergunta marcada volta a ficar em aberto, só ela, com a resposta anterior à vista para confirmar ou trocar. Desmarcada, a resposta anterior fica como está, e um pedido já feito é retirado."
            />
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancelar</AlertDialogCancel>
          <AlertDialogAction disabled={!preview} onClick={() => onConfirm(askable.filter((name) => !asked.has(name)))}>
            Salvar mesmo assim
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
