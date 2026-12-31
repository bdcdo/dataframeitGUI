"use client";

import { useMemo } from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { SavedCoding } from "@/actions/responses";
import { CODING_DRAFT_NOTES_KEY, diffShownAnswers, type CodingSnapshot } from "@/lib/coding-draft";
import { formatAnswerDisplay, formatFieldAnswer } from "@/lib/format-answer";
import type { PydanticField } from "@/lib/types";

/** Um envio recusado porque a resposta gravada já não é a que o formulário abriu. */
export interface SaveConflict {
  sent: CodingSnapshot;
  current: SavedCoding;
}

function comparedRows({ sent, current }: SaveConflict, fields: PydanticField[]) {
  const byName = new Map(fields.map((field) => [field.name, field]));
  return diffShownAnswers(sent, current, fields).map((name) => {
    const field = byName.get(name);
    if (name === CODING_DRAFT_NOTES_KEY || !field) {
      return {
        name,
        label: "Notas e sugestões",
        sent: formatAnswerDisplay(sent.notes),
        saved: formatAnswerDisplay(current.notes),
      };
    }
    return {
      name,
      label: field.description?.trim() || name,
      sent: formatFieldAnswer(field, sent.answers[name]),
      saved: formatFieldAnswer(field, current.answers[name]),
    };
  });
}

interface SaveConflictNoticeProps {
  conflict: SaveConflict | null;
  fields: PydanticField[];
  disabled: boolean;
  /** Fica com o formulário como está; o próximo envio substitui o que foi gravado. */
  onKeepMine: () => void;
  /** Descarta o formulário e mostra o que está gravado. */
  onUseSaved: () => void;
}

/**
 * Compara o que se tentou enviar com o que outra aba ou outro computador gravou
 * depois que o formulário abriu. Nada muda até a pessoa escolher.
 */
export function SaveConflictNotice({ conflict, fields, disabled, onKeepMine, onUseSaved }: SaveConflictNoticeProps) {
  const rows = useMemo(() => (conflict ? comparedRows(conflict, fields) : []), [conflict, fields]);
  if (!conflict) return null;
  return (
    <section
      aria-label="Respostas alteradas em outra aba"
      className="flex flex-col gap-2 border-b bg-amber-50 px-4 py-2.5 text-sm dark:bg-amber-950/30"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
        <p role="alert" className="flex-1">
          As respostas deste documento mudaram depois que ele foi aberto aqui: em outra aba, em outro
          computador ou num envio seu que terminou em erro. Este envio não foi gravado, e o que você
          digitou continua no formulário.
        </p>
        <Button size="sm" variant="outline" onClick={onUseSaved} disabled={disabled}>
          Usar as gravadas
        </Button>
        <Button size="sm" onClick={onKeepMine} disabled={disabled}>
          Manter as minhas
        </Button>
      </div>
      {rows.length === 0 && (
        <p className="pl-6 text-muted-foreground">
          As perguntas deste formulário estão iguais nas duas. A diferença está em pergunta que ele
          não mostra: recarregue a página para vê-la.
        </p>
      )}
      {rows.length > 0 && (
        <div className="max-h-56 overflow-y-auto pl-6">
          <table className="w-full table-fixed text-left">
            <thead>
              <tr className="text-xs text-muted-foreground">
                <th scope="col" className="pr-3 font-medium">Pergunta</th>
                <th scope="col" className="pr-3 font-medium">No seu envio</th>
                <th scope="col" className="font-medium">Gravada</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ name, label, sent, saved }) => (
                <tr key={name} className="border-t align-top">
                  <th scope="row" className="break-words py-1 pr-3 font-medium">{label}</th>
                  <td className="whitespace-pre-wrap break-words py-1 pr-3">{sent}</td>
                  <td className="whitespace-pre-wrap break-words py-1">{saved}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="pl-6 text-xs text-muted-foreground">
        “Manter as minhas” não envia: confira o formulário e clique em Enviar, o que substitui as
        gravadas. “Usar as gravadas” descarta o que está no formulário.
      </p>
    </section>
  );
}
