import { Check, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";

/** A resposta anterior inteira, só as opções que a pergunta ainda tem, ou nada. */
export type ConfirmKeeps = "all" | "part" | "blank";

const CONFIRM_LABELS: Record<ConfirmKeeps, { idle: string; done: string }> = {
  all: { idle: "Confirmar resposta", done: "Resposta confirmada" },
  part: { idle: "Confirmar só o que está marcado", done: "Confirmado só o que está marcado" },
  blank: { idle: "Deixar em branco", done: "Vai ficar em branco" },
};

interface ReopenedNoticeProps {
  /** A resposta anterior como foi gravada, mesmo que já não caiba na pergunta. */
  previousAnswer: string;
  /** A pessoa já trocou a resposta, e não há o que confirmar. */
  isChanged: boolean;
  isConfirmed: boolean;
  /** O que confirmar grava. Ausente: obrigatória em branco, nada a confirmar. */
  confirmKeeps?: ConfirmKeeps;
  onConfirm: (confirmed: boolean) => void;
}

/** No card da pergunta alterada: a resposta anterior e o gesto de confirmá-la. */
export function ReopenedNotice({
  previousAnswer,
  isChanged,
  isConfirmed,
  confirmKeeps,
  onConfirm,
}: ReopenedNoticeProps) {
  const { idle, done } = CONFIRM_LABELS[confirmKeeps ?? "all"];
  return (
    <div className="mb-2 flex flex-wrap items-start gap-x-3 gap-y-1.5 rounded-md bg-muted/50 px-2.5 py-1.5 text-xs">
      <p className="min-w-0 flex-1 basis-48">
        <span className="flex items-center gap-1 font-medium">
          <RotateCcw className="size-3" aria-hidden />
          Pergunta alterada
        </span>
        <span className="line-clamp-4 break-words text-muted-foreground">
          Sua resposta anterior: {previousAnswer}
        </span>
      </p>
      {isChanged ? (
        <span className="py-1 text-muted-foreground">Resposta trocada</span>
      ) : (
        confirmKeeps && (
          <Button
            type="button"
            size="sm"
            variant={isConfirmed ? "secondary" : "outline"}
            className="h-6 gap-1 px-2 text-xs"
            aria-pressed={isConfirmed}
            onClick={() => onConfirm(!isConfirmed)}
          >
            {isConfirmed && <Check className="size-3" aria-hidden />}
            {isConfirmed ? done : idle}
          </Button>
        )
      )}
    </div>
  );
}
