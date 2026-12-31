"use client";

import { useEffect, useMemo, useRef } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Button } from "@/components/ui/button";
import { WarningNote } from "@/components/shared/WarningNote";
import { cn } from "@/lib/utils";
import { isDisputed, startingChoices, type OptionStat } from "@/lib/compare-multi-choices";
import { multiOptionKey, multiSelectionSet } from "@/lib/compare-multi-options";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  TooltipProvider,
} from "@/components/ui/tooltip";
import { OWN_ENTER, ownsEnter } from "./enter-owner";
import { readOnlyTitle, type FieldResponse, type MultiPicks } from "./compare-types";

type MultiOptionResponse = Pick<
  FieldResponse,
  "id" | "respondent_type" | "respondent_name" | "answer" | "is_latest" | "isFieldStale" | "isApplicable"
>;

interface ExistingVerdict {
  verdict: string;
  chosenResponseId: string | null;
  comment: string | null;
}

interface MultiOptionReviewProps {
  readOnly: boolean;
  options: string[];
  responses: MultiOptionResponse[];
  existingVerdict: ExistingVerdict | null;
  isSubmitting: boolean;
  onSubmit: (verdictJson: string) => void;
  /** Se há "Ambíguo" ou "Pular" à espera de confirmação, que o Enter confirma. */
  hasPendingVerdict: boolean;
  picks: MultiPicks;
}

type OptionStatWithNames = OptionStat & {
  selectedNames: string[];
  notSelectedNames: string[];
  isDivergent: boolean;
};

/** Quem marcou e quem não marcou cada opção. */
function countByOption(options: string[], responses: MultiOptionResponse[]): OptionStatWithNames[] {
  // Quem viu a pergunta e não respondeu conta como "não marcou", como na regra
  // de divergência: sem ele, a opção em disputa pareceria unânime. A resposta
  // a uma pergunta que não se aplicava fica de fora, também como na regra.
  const activeResponses = responses
    .filter((r) => r.isApplicable)
    .map((r) => ({ name: r.respondent_name, marked: multiSelectionSet(r.answer) }));
  const totalRespondents = activeResponses.length;

  return options.map((opt) => {
    const key = multiOptionKey(opt);
    const selected = activeResponses.filter((r) => r.marked.has(key));
    const notSelected = activeResponses.filter((r) => !r.marked.has(key));
    const counts = { option: opt, selectedCount: selected.length, totalRespondents };

    return {
      ...counts,
      selectedNames: selected.map((r) => r.name),
      notSelectedNames: notSelected.map((r) => r.name),
      isDivergent: isDisputed(counts),
    };
  });
}

type GridAccess = "readOnly" | "saving" | "open";

function gridAccess(readOnly: boolean, isSubmitting: boolean): GridAccess {
  if (readOnly) return "readOnly";
  return isSubmitting ? "saving" : "open";
}

const ROW_ACCESS: Record<GridAccess, string> = {
  readOnly: "cursor-default",
  saving: "cursor-not-allowed opacity-60",
  open: "hover:bg-accent/50",
};

const CONFIRM_LABEL: Record<GridAccess, string> = {
  readOnly: "Somente leitura",
  saving: "Salvando...",
  open: "[Enter] Confirmar",
};

interface GridShortcuts {
  canSubmit: boolean;
  onSubmit: () => void;
  onToggle: (index: number) => void;
}

/**
 * 1 a 9 alternam a opção (sem valor vira "Sim") e o Enter confirma. O listener é
 * registrado uma vez; os handlers do último render chegam pela ref.
 */
function useGridShortcuts(shortcuts: GridShortcuts): void {
  const latest = useRef(shortcuts);
  useEffect(() => {
    latest.current = shortcuts;
  });

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const { canSubmit, onSubmit, onToggle } = latest.current;
      if (e.key === "Enter") {
        if (!canSubmit || ownsEnter(e.target)) return;
        e.preventDefault();
        onSubmit();
        return;
      }
      const num = parseInt(e.key);
      if (num >= 1) onToggle(num - 1);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);
}

export function MultiOptionReview({
  readOnly,
  options,
  responses,
  existingVerdict,
  isSubmitting,
  onSubmit,
  hasPendingVerdict,
  picks: { picked, onPick, onDiscard },
}: MultiOptionReviewProps) {
  const optionStats = useMemo(() => countByOption(options, responses), [options, responses]);

  const staleNames = responses
    .filter((r) => r.answer !== undefined && r.isFieldStale)
    .map((r) => r.respondent_name);

  // Só o que o revisor mexeu é estado; o resto sai do veredito e das respostas a
  // cada render, e a opção que entra depois na grade já vem com o valor dela.
  const choices = { ...startingChoices(existingVerdict?.verdict, optionStats), ...picked };
  const undecided = options.filter((opt) => choices[opt] === undefined);
  const hasPicked = Object.keys(picked).length > 0;
  // "Ambíguo" ou "Pular", à espera ou já gravado: não falta nada até o revisor
  // começar a decidir opção por opção.
  const isSetAside =
    hasPendingVerdict || (!hasPicked && ["ambiguo", "pular"].includes(existingVerdict?.verdict ?? ""));
  const access = gridAccess(readOnly, isSubmitting);

  const choose = (opt: string, marked: boolean) => {
    if (access !== "open") return;
    onPick(opt, marked);
  };

  const canSubmit = access === "open" && !hasPendingVerdict && undecided.length === 0;
  const handleSubmit = () => {
    // O veredito cobre TODA opção exibida: `isAnswerCorrect` compara conjuntos,
    // e a opção sem chave faria errar quem a marcou (#484).
    onSubmit(JSON.stringify(Object.fromEntries(options.map((opt) => [opt, choices[opt]]))));
  };

  useGridShortcuts({
    canSubmit,
    onSubmit: handleSubmit,
    onToggle: (index) => {
      const option = options[index];
      if (option !== undefined) choose(option, !choices[option]);
    },
  });

  return (
    <TooltipProvider delayDuration={200}>
      <div className="space-y-1">
        {/* Opção criada depois da resposta aparece como "não marcou"; sem este
            aviso, passaria por erro de quem não a tinha. */}
        {staleNames.length > 0 && (
          <WarningNote>Respondida antes da mudança da pergunta: {staleNames.join(", ")}</WarningNote>
        )}
        {optionStats.map((stat, i) => (
          <OptionRow
            key={stat.option}
            stat={stat}
            shortcut={i < 9 ? i + 1 : null}
            choice={choices[stat.option]}
            access={access}
            onChoose={(marked) => choose(stat.option, marked)}
          />
        ))}

        <GridActions
          access={access}
          missing={isSetAside ? [] : undecided}
          canSubmit={canSubmit}
          onSubmit={handleSubmit}
          onDiscard={hasPicked && !hasPendingVerdict ? onDiscard : null}
        />
      </div>
    </TooltipProvider>
  );
}

/** O que falta decidir e os botões de descartar (quando há o quê) e confirmar. */
function GridActions({
  access,
  missing,
  canSubmit,
  onSubmit,
  onDiscard,
}: {
  access: GridAccess;
  missing: string[];
  canSubmit: boolean;
  onSubmit: () => void;
  onDiscard: (() => void) | null;
}) {
  return (
    <>
      <p role="status" className="text-xs text-amber-700 dark:text-amber-400">
        {access !== "readOnly" && missing.length > 0 && `Falta decidir: ${missing.join(", ")}`}
      </p>

      <div className="mt-2 flex gap-2">
        {onDiscard && (
          <Button {...OWN_ENTER} variant="ghost" size="sm" disabled={access === "saving"} onClick={onDiscard}>
            Descartar
          </Button>
        )}
        <Button
          size="sm"
          className="flex-1"
          disabled={!canSubmit}
          onClick={onSubmit}
          title={readOnlyTitle(access === "readOnly")}
        >
          {CONFIRM_LABEL[access]}
        </Button>
      </div>
    </>
  );
}

/** A linha de uma opção: a decisão, quantos marcaram (e quem) e a tecla. */
function OptionRow({
  stat,
  shortcut,
  choice,
  access,
  onChoose,
}: {
  stat: OptionStatWithNames;
  shortcut: number | null;
  choice: boolean | undefined;
  access: GridAccess;
  onChoose: (marked: boolean) => void;
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-2.5 rounded-lg border p-2.5 transition-colors",
        ROW_ACCESS[access],
        stat.isDivergent
          ? "border-amber-500/30 bg-amber-500/5"
          : "border-muted",
      )}
    >
      <OptionChoice
        option={stat.option}
        isDivergent={stat.isDivergent}
        choice={choice}
        disabled={access !== "open"}
        onChoose={onChoose}
      />
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            className={cn(
              "shrink-0 cursor-default text-xs underline decoration-dotted underline-offset-2",
              stat.isDivergent
                ? "text-amber-600"
                : "text-muted-foreground",
            )}
          >
            {stat.selectedCount}/{stat.totalRespondents}
          </span>
        </TooltipTrigger>
        <TooltipContent side="left">
          {stat.selectedCount > 0 && (
            <div>
              <span className="font-medium">Marcaram:</span>{" "}
              {stat.selectedNames.join(", ")}
            </div>
          )}
          {stat.notSelectedNames.length > 0 && (
            <div>
              <span className="font-medium">Não marcaram:</span>{" "}
              {stat.notSelectedNames.join(", ")}
            </div>
          )}
        </TooltipContent>
      </Tooltip>
      {shortcut !== null && (
        <span className="w-5 shrink-0 text-center text-xs text-muted-foreground">
          {shortcut}
        </span>
      )}
    </div>
  );
}

/**
 * A decisão de uma opção: caixa já marcada (ou não) quando todos concordam, e
 * "Sim"/"Não" sem valor inicial quando há disputa, porque a caixa vazia não
 * distingue "não" de "ainda não decidi".
 */
function OptionChoice({
  option,
  isDivergent,
  choice,
  disabled,
  onChoose,
}: {
  option: string;
  isDivergent: boolean;
  choice: boolean | undefined;
  disabled: boolean;
  onChoose: (marked: boolean) => void;
}) {
  if (!isDivergent) {
    return (
      <label className={cn("flex min-w-0 flex-1 items-center gap-2.5", !disabled && "cursor-pointer")}>
        <Checkbox checked={choice ?? false} disabled={disabled} onCheckedChange={(checked) => onChoose(checked === true)} />
        <span className="min-w-0 text-sm">{option}</span>
      </label>
    );
  }
  return (
    <>
      <span className="min-w-0 flex-1 text-sm">{option}</span>
      <RadioGroup
        aria-label={option}
        className="flex shrink-0 gap-3"
        value={choice === undefined ? "" : choice ? "sim" : "nao"}
        disabled={disabled}
        onValueChange={(value) => onChoose(value === "sim")}
      >
        {[["sim", "Sim"], ["nao", "Não"]].map(([value, label]) => (
          <label key={value} className={cn("flex items-center gap-1 text-xs", !disabled && "cursor-pointer")}>
            <RadioGroupItem value={value} />
            {label}
          </label>
        ))}
      </RadioGroup>
    </>
  );
}
