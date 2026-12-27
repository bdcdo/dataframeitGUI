"use client";

import { useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import {
  Bot,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Link2,
  X,
} from "lucide-react";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@/components/ui/tooltip";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from "@/components/ui/popover";
import { readOnlyTitle } from "./compare-types";
import { OUT_OF_DOMAIN_VOTE_MESSAGE } from "@/lib/review-validity";

export interface EquivalentVariant {
  pairId: string; // value_equivalences.id
  reviewerId: string | null;
  answerDisplay: string;
}

interface GabaritoAffordance {
  isGabarito: boolean;
  onSetGabarito: () => void;
}

// Discriminated union over `selected`: encodes the invariant "gabarito never
// without selection" in the type. The `gabarito` affordance only exists in the
// `selected: true` branch, so an impossible state (gabarito on an unselected
// card) is unrepresentable. `undefined` ⇒ equivalence not allowed (no checkbox).
// Exportado porque o único consumidor (AgreementGroup) monta o objeto numa
// função fora do JSX: sem o tipo anotado, `selected: true` seria inferido como
// `boolean` e a união discriminada — que é o que torna o gabarito num card não
// selecionado irrepresentável — se perderia na inferência.
//
// O terceiro ramo é o card cujas respostas foram todas dadas a outra versão da
// pergunta: a RPC recusaria o par, então não há o que alternar, e a razão vai
// escrita no card.
export type EquivalenceMode =
  | { selected: false; onToggle: () => void }
  | { selected: false; unavailableReason: string }
  | {
      selected: true;
      onToggle: () => void;
      gabarito: GabaritoAffordance | null;
    };

interface AnswerCardProps {
  readOnly: boolean;
  index: number;
  displayAnswer: string;
  respondentNames: string[];
  respondentCount: number;
  hasLlm: boolean;
  llmJustification?: string;
  staleCount: number;
  isChosen: boolean;
  isPending: boolean;
  versions: string[];
  /**
   * A resposta saiu das opções atuais da pergunta: o voto gravaria um
   * veredito sem validade (`submitVerdict` o recusa). O card fica marcado e
   * sem o alvo de voto; continua legível e disponível para equivalência.
   */
  outOfDomain: boolean;
  onVote: () => void;

  // Confirmação do rascunho, renderizada DENTRO do card quando ele é o que
  // produziu o rascunho — o segundo passo nasce junto do primeiro em vez de no
  // rodapé do painel (#610). Só é consumida quando `isPending`.
  confirmSlot?: ReactNode;

  // Selection / equivalence affordances (only present when allowEquivalence).
  // Discriminated union: `gabarito` is only reachable on the selected branch.
  equivalenceMode?: EquivalenceMode;

  // When this card represents 2+ responses fused via equivalence pairs.
  equivalentVariants?: EquivalentVariant[];
  onUnmarkPair?: (pairId: string) => void;
  canUnmarkPair?: (variant: EquivalentVariant) => boolean;
}

export function AnswerCard({
  readOnly,
  index,
  displayAnswer,
  respondentNames,
  respondentCount,
  hasLlm,
  llmJustification,
  staleCount,
  isChosen,
  isPending,
  versions,
  outOfDomain,
  onVote,
  confirmSlot,
  equivalenceMode,
  equivalentVariants,
  onUnmarkPair,
  canUnmarkPair,
}: AnswerCardProps) {
  const voteTitle = readOnlyTitle(readOnly);
  const unmarkTitle = readOnlyTitle(
    readOnly,
    "Desfazer a equivalência em todo o projeto (nenhum veredito é apagado)",
  );

  return (
    <div
      data-testid="answer-card"
      // Contrato de teste para "este é o card preparado". A asserção anterior
      // lia `parentElement.className` atrás de uma classe de borda — sobrevivia
      // por acidente da estrutura e quebraria em qualquer wrapper novo.
      data-pending={isPending || undefined}
      className={cn(
        "relative isolate w-full rounded-lg border p-2.5 text-left transition-colors hover:bg-accent/50",
        "has-[[data-vote-target]:focus-visible]:outline-none has-[[data-vote-target]:focus-visible]:ring-2 has-[[data-vote-target]:focus-visible]:ring-ring has-[[data-vote-target]:focus-visible]:ring-offset-2",
        cardStateClass({ isChosen, isPending, equivalenceMode }),
      )}
    >
      <VoteOverlay
        displayAnswer={displayAnswer}
        readOnly={readOnly}
        outOfDomain={outOfDomain}
        onVote={onVote}
        title={voteTitle}
      />
      <div className="flex items-start gap-2">
        <EquivalenceCheckbox mode={equivalenceMode} readOnly={readOnly} />
        <span className="flex size-5 shrink-0 items-center justify-center rounded bg-muted text-xs font-medium">
          {index + 1}
        </span>
        <AnswerBody
          outOfDomain={outOfDomain}
          displayAnswer={displayAnswer}
          respondentNames={respondentNames}
          respondentCount={respondentCount}
          hasLlm={hasLlm}
          llmJustification={llmJustification}
          staleCount={staleCount}
          versions={versions}
          readOnly={readOnly}
          unmarkTitle={unmarkTitle}
          equivalentVariants={equivalentVariants}
          onUnmarkPair={onUnmarkPair}
          canUnmarkPair={canUnmarkPair}
        />

        <GabaritoRadio mode={equivalenceMode} readOnly={readOnly} />
      </div>

      <EquivalenceUnavailableNote mode={equivalenceMode} />

      <PendingConfirmSlot isPending={isPending} slot={confirmSlot} />
    </div>
  );
}

/**
 * A confirmação do rascunho, só no card preparado. `relative z-[2]` pela mesma
 * regra do overlay de voto: filho interativo precisa ficar ACIMA do botão que
 * cobre o card inteiro. Sem isso, clicar em "Confirmar" acertaria o overlay e
 * apenas re-prepararia o rascunho.
 */
function PendingConfirmSlot({ isPending, slot }: { isPending: boolean; slot?: ReactNode }) {
  if (!isPending || !slot) return null;
  return <div className="relative z-[2]">{slot}</div>;
}

/**
 * A razão escrita no card quando o "=" não está disponível (todas as respostas
 * do grupo foram dadas a outra versão da pergunta).
 */
function EquivalenceUnavailableNote({ mode }: { mode?: EquivalenceMode }) {
  if (!mode || !("unavailableReason" in mode)) return null;
  return (
    <p className="mt-1 pl-7 text-[11px] leading-tight text-muted-foreground">
      {mode.unavailableReason}
    </p>
  );
}

/**
 * A coluna central do card: a resposta, a linha de metadados e a justificativa
 * do LLM. Tudo que não é affordance de seleção (checkbox à esquerda, gabarito à
 * direita) nem o overlay que cobre o card.
 */
function AnswerBody({
  outOfDomain,
  displayAnswer,
  respondentNames,
  respondentCount,
  hasLlm,
  llmJustification,
  staleCount,
  versions,
  readOnly,
  unmarkTitle,
  equivalentVariants,
  onUnmarkPair,
  canUnmarkPair,
}: {
  outOfDomain: boolean;
  displayAnswer: string;
  respondentNames: string[];
  respondentCount: number;
  hasLlm: boolean;
  llmJustification?: string;
  staleCount: number;
  versions: string[];
  readOnly: boolean;
  unmarkTitle: string | undefined;
  equivalentVariants?: EquivalentVariant[];
  onUnmarkPair?: (pairId: string) => void;
  canUnmarkPair?: (variant: EquivalentVariant) => boolean;
}) {
  return (
    <div className="min-w-0 flex-1">
      <p className="text-sm">{displayAnswer}</p>
      {outOfDomain && (
        <p className="text-xs font-medium text-amber-700 dark:text-amber-400" title={OUT_OF_DOMAIN_VOTE_MESSAGE}>
          Fora das opções atuais
        </p>
      )}

      <AnswerMetaRow
        respondentNames={respondentNames}
        respondentCount={respondentCount}
        hasLlm={hasLlm}
        staleCount={staleCount}
        versions={versions}
        readOnly={readOnly}
        unmarkTitle={unmarkTitle}
        equivalentVariants={equivalentVariants}
        onUnmarkPair={onUnmarkPair}
        canUnmarkPair={canUnmarkPair}
      />

      {hasLlm && llmJustification && (
        <LlmJustification text={llmJustification} />
      )}
    </div>
  );
}

/**
 * Alvo de voto: um <button> transparente cobrindo o card inteiro.
 *
 * O card é uma <div> simples justamente para que os controles interativos
 * (checkbox, popover, radio do gabarito, barra de confirmação) sejam IRMÃOS
 * deste botão em vez de filhos — interativo aninhado é HTML inválido. Todo
 * filho interativo ou com hover precisa subir acima deste overlay com
 * `relative z-[2]`; conteúdo não-interativo fica abaixo e clicar nele vota
 * (padrão stretched-link). O <button> nativo cuida de Enter/Espaço.
 */
function VoteOverlay({
  displayAnswer,
  readOnly,
  outOfDomain,
  onVote,
  title,
}: {
  displayAnswer: string;
  readOnly: boolean;
  /** Resposta fora das opções atuais: o card não tem alvo de voto. */
  outOfDomain: boolean;
  onVote: () => void;
  title: string | undefined;
}) {
  if (outOfDomain) return null;
  return (
    <button
      type="button"
      data-vote-target
      onClick={onVote}
      disabled={readOnly}
      aria-label={`Selecionar esta resposta para confirmar: ${displayAnswer || "(vazia)"}`}
      title={title}
      className={cn(
        "absolute inset-0 z-[1] rounded-lg focus:outline-none",
        readOnly ? "cursor-default" : "cursor-pointer",
      )}
    />
  );
}

/**
 * A cor de borda e de fundo que comunica o estado do card. Um estado só, em
 * ordem de precedência: o veredito já gravado vence o rascunho, que vence a
 * seleção de equivalência. Fora do JSX porque era a única cadeia de ternários
 * aninhados do corpo do componente, e ali a precedência ficava legível apenas
 * pela indentação.
 */
function cardStateClass({
  isChosen,
  isPending,
  equivalenceMode,
}: {
  isChosen: boolean;
  isPending: boolean;
  equivalenceMode?: EquivalenceMode;
}): string {
  if (isChosen) return "border-green-500/50 bg-green-500/5";
  if (isPending) return "border-brand bg-brand/10";
  if (equivalenceMode?.selected) return "border-brand/60 bg-brand/5";
  return "border-muted";
}

/**
 * Caixa de seleção para marcar este card como equivalente a outro. Ausente
 * quando o modo de equivalência não está permitido — `undefined` é o próprio
 * sinal disso, e a leitura fica com quem já recebe o modo.
 */
function EquivalenceCheckbox({
  mode,
  readOnly,
}: {
  mode?: EquivalenceMode;
  readOnly: boolean;
}) {
  if (!mode) return null;
  if ("unavailableReason" in mode) {
    return (
      <div className="relative z-[2] flex h-5 shrink-0 items-center">
        <Checkbox
          checked={false}
          disabled
          aria-label={mode.unavailableReason}
          title={mode.unavailableReason}
        />
      </div>
    );
  }
  return (
    <div className="relative z-[2] flex h-5 shrink-0 items-center">
      <Checkbox
        checked={mode.selected}
        onCheckedChange={() => mode.onToggle()}
        disabled={readOnly}
        aria-label="Selecionar para marcar como equivalente"
        title={readOnlyTitle(readOnly, "Selecionar para marcar como equivalente")}
      />
    </div>
  );
}

/**
 * A linha de metadados do card: quem respondeu, se houve LLM, o que está
 * desatualizado, as variantes fundidas e a versão do schema.
 *
 * Extraída porque era o maior aglomerado de ramos do corpo do `AnswerCard` —
 * seis condições que nada decidem sobre a resposta em si, só sobre quais
 * marcadores acompanham. Nenhuma delas é interativa exceto o popover de
 * variantes, que carrega o próprio `z-[2]`.
 */
function AnswerMetaRow({
  respondentNames,
  respondentCount,
  hasLlm,
  staleCount,
  versions,
  readOnly,
  unmarkTitle,
  equivalentVariants,
  onUnmarkPair,
  canUnmarkPair,
}: {
  respondentNames: string[];
  respondentCount: number;
  hasLlm: boolean;
  staleCount: number;
  versions: string[];
  readOnly: boolean;
  unmarkTitle: string | undefined;
  equivalentVariants?: EquivalentVariant[];
  onUnmarkPair?: (pairId: string) => void;
  canUnmarkPair?: (variant: EquivalentVariant) => boolean;
}) {
  const fusedCount = equivalentVariants?.length ?? 0;
  // Sem a conta quando TODAS são antigas: dizer "2 de 2" para um grupo inteiro
  // velho é ruído, não informação.
  const allStale = staleCount > 0 && staleCount === respondentCount;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="relative z-[2] cursor-default underline decoration-dotted underline-offset-2">
            {respondentCount}{" "}
            {respondentCount === 1 ? "respondente" : "respondentes"}
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">
          {respondentNames.map((name) => (
            <div key={name}>{name}</div>
          ))}
        </TooltipContent>
      </Tooltip>

      {hasLlm && (
        <span className="inline-flex items-center gap-1 text-brand">
          <Bot className="size-3" />
          LLM
        </span>
      )}

      {staleCount > 0 && (
        <span className="inline-flex items-center gap-1 text-amber-600">
          <AlertTriangle className="size-3" />
          {allStale
            ? "respondida antes da mudança da pergunta"
            : `${staleCount} de ${respondentCount} respondidas antes da mudança da pergunta`}
        </span>
      )}

      {fusedCount > 0 && (
        <FusedVariantsPopover
          variants={equivalentVariants!}
          readOnly={readOnly}
          unmarkTitle={unmarkTitle}
          onUnmarkPair={onUnmarkPair}
          canUnmarkPair={canUnmarkPair}
        />
      )}

      <SchemaVersionsBadge versions={versions} />
    </div>
  );
}

/**
 * Versão do schema em que a resposta foi salva. Uma versão vira texto direto;
 * várias (respostas do mesmo grupo salvas em versões diferentes) viram um
 * tooltip com a lista, porque enfileirá-las na linha estouraria a largura do
 * card. Nenhuma versão — resposta legada sem carimbo — não rende marcador.
 */
function SchemaVersionsBadge({ versions }: { versions: string[] }) {
  if (versions.length === 0) return null;
  if (versions.length === 1) {
    return (
      <span
        className="relative z-[2] font-mono text-[10px] text-muted-foreground"
        title="Versão do schema em que esta resposta foi salva"
      >
        v{versions[0]}
      </span>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="relative z-[2] cursor-default font-mono text-[10px] text-muted-foreground underline decoration-dotted underline-offset-2">
          {versions.length} versões
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">
        {versions.map((v) => (
          <div key={v}>v{v}</div>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Marcador do gabarito de um grupo de respostas equivalentes. Extraído do corpo
 * do card para pagar a complexidade que o `confirmSlot` acrescentou — o
 * `AnswerCard` já estava acima do limiar, então acrescentar sem devolver
 * empurraria o débito adiante.
 */
function GabaritoRadio({
  mode,
  readOnly,
}: {
  mode?: EquivalenceMode;
  readOnly: boolean;
}) {
  // A decisão mora aqui, e não no `AnswerCard`: o tipo já garante que
  // `gabarito` só existe no ramo selecionado, então quem pergunta "há gabarito
  // a mostrar?" é quem sabe respondê-la. No card, a mesma pergunta virava um
  // ternário sobre uma união discriminada mais um teste de nulidade.
  const gabarito = mode?.selected ? mode.gabarito : null;
  if (!gabarito) return null;
  return (
    <label
      className="relative z-[2] flex shrink-0 cursor-pointer items-center gap-1 rounded border border-brand/30 bg-background px-1.5 py-0.5 text-[10px] hover:bg-brand/5"
      title="Esta é a resposta que será registrada como gabarito"
    >
      <input
        type="radio"
        checked={gabarito.isGabarito}
        onChange={() => gabarito.onSetGabarito()}
        disabled={readOnly}
        className="size-3 accent-brand"
      />
      <span className={cn(gabarito.isGabarito && "font-medium text-brand")}>
        Gabarito
      </span>
    </label>
  );
}

/**
 * Variantes que foram marcadas como equivalentes e por isso aparecem fundidas
 * neste card. Extraído junto do `GabaritoRadio` para devolver a complexidade
 * que o `confirmSlot` acrescentou ao corpo do `AnswerCard` — o componente já
 * estava acima do limiar antes desta mudança.
 */
function FusedVariantsPopover({
  variants,
  readOnly,
  unmarkTitle,
  onUnmarkPair,
  canUnmarkPair,
}: {
  variants: EquivalentVariant[];
  readOnly: boolean;
  unmarkTitle: string | undefined;
  onUnmarkPair?: (pairId: string) => void;
  canUnmarkPair?: (variant: EquivalentVariant) => boolean;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="relative z-[2] inline-flex items-center gap-1 rounded bg-brand/10 px-1.5 py-0.5 text-[10px] text-brand hover:bg-brand/15"
          title="Valores marcados como equivalentes"
        >
          <Link2 className="size-3" />
          {variants.length} variante{variants.length === 1 ? "" : "s"}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-2">
        <p className="px-1 pb-1.5 text-xs font-medium">Valores equivalentes</p>
        <ul className="space-y-1">
          {variants.map((v) => {
            const showUnmark = !!onUnmarkPair && (canUnmarkPair?.(v) ?? true);
            return (
              <li
                key={v.pairId}
                className="flex items-center justify-between gap-2 rounded px-1.5 py-1 text-xs hover:bg-muted"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate">{v.answerDisplay}</p>
                  <p className="truncate text-[10px] text-muted-foreground">
                    Vale em todo o projeto, neste campo
                  </p>
                </div>
                {showUnmark && (
                  <button
                    type="button"
                    onClick={() => onUnmarkPair!(v.pairId)}
                    disabled={readOnly}
                    className="rounded p-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                    title={unmarkTitle}
                    aria-label="Desfazer equivalência em todo o projeto"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Justificativa do LLM, colapsável. Leva junto o único `useState` que existia no
 * corpo do `AnswerCard`: o estado é local a este trecho e não influencia mais
 * nada do card.
 */
function LlmJustification({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="relative z-[2] text-xs text-muted-foreground hover:text-foreground"
      >
        {open ? (
          <ChevronDown className="inline size-3" />
        ) : (
          <ChevronRight className="inline size-3" />
        )}{" "}
        Justificativa
      </button>
      {open && <p className="mt-1 text-xs text-muted-foreground">{text}</p>}
    </div>
  );
}
