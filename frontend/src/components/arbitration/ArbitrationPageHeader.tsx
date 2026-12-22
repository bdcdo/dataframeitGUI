import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DocPager } from "@/components/shared/DocPager";

interface ArbitrationPageHeaderProps {
  docIndex: number;
  docsLength: number;
  submitting: boolean;
  /** Todos os campos do documento têm voto. */
  complete: boolean;
  onNavigate: (index: number) => void;
  onSubmit: () => void;
}

export function ArbitrationPageHeader({
  docIndex,
  docsLength,
  submitting,
  complete,
  onNavigate,
  onSubmit,
}: ArbitrationPageHeaderProps) {
  return (
    <div className="flex h-10 shrink-0 items-center justify-between border-b px-4 text-sm">
      <span className="truncate font-medium">Arbitragem humano vs LLM</span>
      <div className="flex shrink-0 items-center gap-2">
        <Badge variant="secondary" className="text-xs">
          {docsLength} doc{docsLength === 1 ? "" : "s"}
        </Badge>
        <DocPager index={docIndex} total={docsLength} onNavigate={onNavigate} />
        <Button size="sm" onClick={onSubmit} disabled={!complete || submitting}>
          {submitting ? "Enviando…" : "Enviar arbitragem"}
        </Button>
      </div>
    </div>
  );
}
