import { Check, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";

interface ReopenedNoticeProps {
  /** A resposta anterior como foi gravada, mesmo que já não caiba na pergunta. */
  previousAnswer: string;
  /** A pessoa já trocou a resposta, e não há o que confirmar. */
  isChanged: boolean;
  isConfirmed: boolean;
  /** Falso quando a pergunta é obrigatória e está em branco. */
  canConfirm: boolean;
  onConfirm: (confirmed: boolean) => void;
}

/** No card da pergunta alterada: a resposta anterior e o gesto de confirmá-la. */
export function ReopenedNotice({
  previousAnswer,
  isChanged,
  isConfirmed,
  canConfirm,
  onConfirm,
}: ReopenedNoticeProps) {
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
        canConfirm && (
          <Button
            type="button"
            size="sm"
            variant={isConfirmed ? "secondary" : "outline"}
            className="h-6 gap-1 px-2 text-xs"
            aria-pressed={isConfirmed}
            onClick={() => onConfirm(!isConfirmed)}
          >
            {isConfirmed && <Check className="size-3" aria-hidden />}
            {isConfirmed ? "Resposta confirmada" : "Confirmar resposta"}
          </Button>
        )
      )}
    </div>
  );
}
