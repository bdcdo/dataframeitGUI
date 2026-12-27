import { Button } from "@/components/ui/button";
import { plural } from "@/lib/utils";
import type { ReopenedCoding } from "./useReopenedQuestions";

interface QuestionsPanelHeaderProps {
  requiredCount: number;
  answeredRequiredCount: number;
  /** Presente quando só as perguntas alteradas estão em aberto. */
  reopened: ReopenedCoding | undefined;
  /** Perguntas fora do recorte; sem nenhuma, não há o que mostrar a mais. */
  hiddenCount: number;
  showsAll: boolean;
  onShowsAllChange: (showsAll: boolean) => void;
}

export function QuestionsPanelHeader({
  requiredCount,
  answeredRequiredCount,
  reopened,
  hiddenCount,
  showsAll,
  onShowsAllChange,
}: QuestionsPanelHeaderProps) {
  if (!reopened) {
    return (
      <p className="text-xs font-medium text-muted-foreground">
        Perguntas ({answeredRequiredCount}/{requiredCount} obrigatórias respondidas)
      </p>
    );
  }
  const reopenedCount = Object.keys(reopened.previousAnswers).length;
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      <p className="font-medium">
        {plural(reopenedCount, "pergunta alterada", "perguntas alteradas")} depois do seu envio
      </p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>Confirme a resposta anterior ou troque-a. As outras respostas ficam como estão.</span>
        {hiddenCount > 0 && (
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs"
            aria-expanded={showsAll}
            onClick={() => onShowsAllChange(!showsAll)}
          >
            {showsAll ? "Mostrar só as alteradas" : "Mostrar todas as perguntas"}
          </Button>
        )}
      </div>
    </div>
  );
}
