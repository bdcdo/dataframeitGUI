"use client";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { ArbitrationDraft } from "@/hooks/useArbitrationDoc";
import type { ArbitrationField } from "@/lib/arbitration-types";
import { formatAnswerDisplay } from "@/lib/format-answer";
import { cn } from "@/lib/utils";

const SIDES = ["a", "b"] as const;

interface ArbitrationFieldCardProps {
  field: ArbitrationField;
  draft: ArbitrationDraft | undefined;
  onDraft: (patch: ArbitrationDraft) => void;
}

// Nada aqui diz qual lado é o LLM, nem depois do voto. A justificativa fica fora
// do botão para poder ser selecionada e procurada no documento.
export function ArbitrationFieldCard({ field, draft, onDraft }: ArbitrationFieldCardProps) {
  const suggestionId = `sug-${field.fieldReviewId}`;
  const commentId = `com-${field.fieldReviewId}`;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="font-mono text-sm">{field.fieldName}</CardTitle>
        {field.description ? <p className="text-sm text-muted-foreground">{field.description}</p> : null}
      </CardHeader>
      <CardContent className="space-y-4">
        <div role="group" aria-label={`Voto em ${field.fieldName}`} className="grid grid-cols-2 gap-3">
          {SIDES.map((side) => {
            const { answer, justification } = field[side];
            const chosen = draft?.choice === side;
            return (
              <div key={side} className="space-y-2">
                <button
                  type="button"
                  aria-pressed={chosen}
                  onClick={() => onDraft({ choice: side })}
                  className={cn(
                    "flex w-full flex-col items-start rounded-md border p-3 text-left transition",
                    chosen ? "border-primary bg-primary/5" : "hover:bg-muted/50",
                  )}
                >
                  <span className="mb-1 text-xs uppercase tracking-wide text-muted-foreground">
                    Resposta {side.toUpperCase()}
                  </span>
                  <span className="text-sm font-medium">{formatAnswerDisplay(answer)}</span>
                </button>
                <p className="whitespace-pre-wrap border-l-2 border-muted pl-2 text-xs text-muted-foreground">
                  {justification ?? "Sem justificativa registrada."}
                </p>
              </div>
            );
          })}
        </div>
        <div className="space-y-2">
          <Label htmlFor={suggestionId} className="text-sm text-muted-foreground">
            O que na pergunta causou a divergência? (opcional)
          </Label>
          <Textarea
            id={suggestionId}
            rows={2}
            value={draft?.questionImprovementSuggestion ?? ""}
            onChange={(e) => onDraft({ questionImprovementSuggestion: e.target.value })}
            placeholder="Como reformular a pergunta para evitar essa divergência no futuro?"
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={commentId} className="text-sm text-muted-foreground">
            Comentário (opcional)
          </Label>
          <Textarea
            id={commentId}
            rows={2}
            value={draft?.arbitratorComment ?? ""}
            onChange={(e) => onDraft({ arbitratorComment: e.target.value })}
          />
        </div>
      </CardContent>
    </Card>
  );
}
