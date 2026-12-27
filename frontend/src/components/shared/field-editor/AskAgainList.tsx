import { Checkbox } from "@/components/ui/checkbox";
import { plural, toggleInSet } from "@/lib/utils";

interface AskAgainListProps {
  legend: string;
  hint: string;
  questions: { name: string; description?: string; codings?: number; open?: number }[];
  /** As marcadas: voltam a ficar em aberto para quem já codificou. */
  asked: ReadonlySet<string>;
  onAskedChange: (asked: ReadonlySet<string>) => void;
}

/** Quais perguntas alteradas pedir de novo a quem já codificou (#1128). */
export function AskAgainList({ legend, hint, questions, asked, onAskedChange }: AskAgainListProps) {
  return (
    <fieldset className="space-y-2 rounded-md border p-3 text-left text-sm">
      <legend className="px-1 font-medium">{legend}</legend>
      <div className="max-h-60 space-y-1.5 overflow-y-auto">
        {questions.map(({ name, description, codings, open = 0 }) => (
          <label key={name} className="flex cursor-pointer items-start gap-2">
            <Checkbox
              className="mt-0.5"
              checked={asked.has(name)}
              onCheckedChange={(checked) => onAskedChange(toggleInSet(asked, name, checked === true))}
            />
            <span className="min-w-0 break-words">
              <span className="font-mono text-xs">{name}</span>
              {codings !== undefined && (
                <span className="text-muted-foreground"> · {plural(codings, "codificação", "codificações")}</span>
              )}
              {open > 0 && <span className="text-muted-foreground">, {open} já em aberto</span>}
              {description && <span className="block text-xs text-muted-foreground">{description}</span>}
            </span>
          </label>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">{hint}</p>
    </fieldset>
  );
}
