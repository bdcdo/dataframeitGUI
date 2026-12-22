"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, FileClock } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  CODING_DRAFT_NOTES_KEY,
  type CodingDraftRecovery,
  type UnplacedAnswer,
} from "@/lib/coding-draft";
import {
  DRAFT_TTL_DAYS,
  MAX_DRAFTS_PER_USER,
  type CodingDraftsApi,
} from "@/lib/coding-draft-storage";
import { formatAnswerDisplay } from "@/lib/format-answer";
import type { PydanticField } from "@/lib/types";

// Faixa de recuperação do rascunho local (#608).
//
// É uma faixa, e não um toast, de propósito: o requisito é que a oferta continue
// disponível até ser resolvida. Um toast some sozinho, e um rascunho que a
// pesquisadora não viu passar é indistinguível de rascunho nenhum.
//
// O formulário abaixo dela mostra os valores DO SERVIDOR. Nada é aplicado até
// que "Retomar" seja clicado — é o que separa esta feature do auto-save que ela
// substitui, que gravava sem pedir e sem avisar.

function fieldLabel(name: string, fields: PydanticField[]): string {
  if (name === CODING_DRAFT_NOTES_KEY) return "Notas e sugestões";
  const field = fields.find((f) => f.name === name);
  return field?.description?.trim() || name;
}

// "há N minutos/horas/dias". O instante exato não ajuda a decidir; a ordem de
// grandeza sim — um rascunho de dez minutos atrás é a sessão interrompida, um de
// duas semanas provavelmente já foi superado.
function humanizeAge(updatedAt: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - updatedAt) / 60_000);
  if (minutes < 1) return "agora há pouco";
  if (minutes < 60) return `há ${minutes} minuto${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `há ${hours} hora${hours === 1 ? "" : "s"}`;
  const days = Math.floor(hours / 24);
  return `há ${days} dia${days === 1 ? "" : "s"}`;
}

type DraftOffer = Extract<CodingDraftRecovery, { kind: "resumable" | "diverged" }>;

function DraftAge({ offer, reference }: { offer: DraftOffer; reference: number }) {
  return (
    <span>
      Você tem alterações não enviadas neste documento, salvas neste navegador{" "}
      {humanizeAge(offer.updatedAt, reference)}.
    </span>
  );
}

const MAX_LISTED_QUESTIONS = 3;

// De que perguntas é o rascunho. O formulário abaixo mostra o que o servidor tem:
// sem os nomes, quem responde de novo uma delas não sabe que está substituindo o
// que tinha escrito.
function DraftScope({ offer, fields }: { offer: DraftOffer; fields: PydanticField[] }) {
  const names = offer.changedFields;
  const extra = names.length - MAX_LISTED_QUESTIONS;
  return (
    <span>
      {" "}
      Alterado:{" "}
      {names
        .slice(0, MAX_LISTED_QUESTIONS)
        .map((name) => `“${fieldLabel(name, fields)}”`)
        .join(", ")}
      {extra > 0 && ` e mais ${extra}`}. Responder de novo no formulário substitui o que está no
      rascunho.
    </span>
  );
}

function OverwriteWarning({
  offer,
  fields,
  hidden,
}: {
  offer: DraftOffer;
  fields: PydanticField[];
  /** Fora da árvore de acessibilidade: a cópia visível, que o leitor já ouve
   *  pela região live. */
  hidden?: boolean;
}) {
  // Só o que retomar de fato sobrescreve — ver `overwrittenFields`, que é a
  // interseção e não tudo que o servidor mudou.
  const overwritten = offer.kind === "diverged" ? offer.overwrittenFields : [];
  if (overwritten.length === 0) return null;
  return (
    <div
      className="flex items-start gap-2 text-amber-800 dark:text-amber-200"
      aria-hidden={hidden || undefined}
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>
        Este documento foi salvo depois que o rascunho foi criado. Retomar
        substitui{" "}
        {overwritten.length === 1
          ? "a resposta de "
          : `as respostas de ${overwritten.length} perguntas: `}
        <strong>
          {overwritten.map((name) => fieldLabel(name, fields)).join(", ")}
        </strong>
        .
      </span>
    </div>
  );
}

// As respostas do rascunho que o formulário não aceita mais (#633). O texto delas
// aparece porque não há outro lugar em que a pesquisadora possa lê-lo: retomar não
// as traz de volta, e o servidor nunca as recebeu.
function UnplacedSummary({ count, hasOffer }: { count: number; hasOffer: boolean }) {
  const [subject, verb, pronoun] =
    count === 1 ? ["1 resposta não enviada", "cabe", "a"] : [`${count} respostas não enviadas`, "cabem", "as"];
  return (
    <span>
      {subject} não {verb} mais neste formulário: a pergunta, as opções ou a condição para ela
      aparecer mudaram.{" "}
      {hasOffer
        ? `Retomar não ${pronoun} traz de volta: copie daqui o que ainda servir.`
        : "Copie daqui o que ainda servir e depois descarte."}
    </span>
  );
}

function UnplacedList({
  unplaced,
  fields,
}: {
  unplaced: UnplacedAnswer[];
  fields: PydanticField[];
}) {
  if (unplaced.length === 0) return null;
  return (
    <ul className="max-h-32 list-disc overflow-y-auto pl-10 pr-2">
      {unplaced.map(({ name, value }) => (
        <li key={name} className="whitespace-pre-wrap break-words">
          <strong>{fieldLabel(name, fields)}</strong>: {formatAnswerDisplay(value)}
        </li>
      ))}
    </ul>
  );
}

interface DraftBandProps {
  offer: DraftOffer | null;
  unplaced: UnplacedAnswer[];
  fields: PydanticField[];
  onRestore: () => void;
  onDiscard: () => void;
  /** Envio em voo: o formulário está congelado, e a oferta também. Retomar aqui
   *  misturaria o rascunho a uma versão que o servidor ainda não confirmou. */
  disabled: boolean;
  /** Instante contra o qual a idade do rascunho é medida. */
  reference: number;
}

// A cópia visível. As frases ficam fora da árvore de acessibilidade porque o
// leitor já as ouve pela região live, o que devolve o layout de antes do #634: a
// frase ao lado dos botões e o resto em linhas próprias, em largura total.
function DraftBand({
  offer,
  unplaced,
  fields,
  onRestore,
  onDiscard,
  disabled,
  reference,
}: DraftBandProps) {
  const summary = unplaced.length > 0 && (
    <UnplacedSummary count={unplaced.length} hasOffer={offer !== null} />
  );
  return (
    <div className="flex flex-col gap-2 border-b bg-amber-50 px-4 py-2.5 text-sm dark:bg-amber-950/30">
      <div className="flex items-start gap-2">
        <FileClock className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
        <div className="flex-1" aria-hidden>
          {offer ? (
            <>
              <DraftAge offer={offer} reference={reference} />
              <DraftScope offer={offer} fields={fields} />
            </>
          ) : (
            summary
          )}
        </div>

        {offer && (
          <Button size="sm" variant="default" onClick={onRestore} disabled={disabled}>
            Retomar rascunho
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onDiscard} disabled={disabled}>
          Descartar
        </Button>
      </div>
      {offer && <OverwriteWarning offer={offer} fields={fields} hidden />}
      {offer && summary && (
        <div className="pl-6" aria-hidden>
          {summary}
        </div>
      )}
      <UnplacedList unplaced={unplaced} fields={fields} />
    </div>
  );
}

// Quanto a região live espera, vazia, depois do mount antes de aceitar a
// primeira oferta, que chega no primeiro effect após o mount: criada e
// preenchida no mesmo frame, ela "nasce populada" (#635). Só a primeira oferta
// espera; a faixa visível, nunca.
export const LIVE_REGION_SETTLE_MS = 250;

// Instante contra o qual a faixa visível mede a idade do rascunho: anda enquanto
// há oferta, e fica parado com a aba escondida.
function useOfferClock(offeredAt: number, hasOffer: boolean): number {
  const [clock, setClock] = useState(offeredAt);
  useEffect(() => {
    if (!hasOffer) return;
    const refreshClock = () => {
      if (document.visibilityState === "visible") setClock(Date.now());
    };
    const timer = setInterval(refreshClock, 60_000);
    document.addEventListener("visibilitychange", refreshClock);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshClock);
    };
  }, [hasOffer]);
  return Math.max(offeredAt, clock);
}

// O que o leitor de tela ouve quando a oferta chega: as mesmas frases da faixa.
function DraftAnnouncement({
  offer,
  unplaced,
  fields,
  offeredAt,
}: Pick<DraftBandProps, "offer" | "unplaced" | "fields"> & { offeredAt: number }) {
  return (
    <>
      {offer && (
        <>
          <DraftAge offer={offer} reference={offeredAt} />
          <DraftScope offer={offer} fields={fields} />
          <OverwriteWarning offer={offer} fields={fields} />
        </>
      )}
      {unplaced.length > 0 && (
        <UnplacedSummary count={unplaced.length} hasOffer={offer !== null} />
      )}
    </>
  );
}

interface CodingDraftBannerProps {
  recovery: CodingDraftRecovery;
  fields: PydanticField[];
  onRestore: () => void;
  onDiscard: () => void;
  disabled?: boolean;
  /** Instante em que a oferta chegou à tela (`recoveryAt` de
   *  `useCodingDrafts`): a idade do rascunho é medida dele, e não do mount da
   *  página, que pode ter sido horas antes de a pesquisadora abrir este
   *  documento. */
  offeredAt: number;
}

export function CodingDraftBanner({
  recovery,
  fields,
  onRestore,
  onDiscard,
  disabled = false,
  offeredAt,
}: CodingDraftBannerProps) {
  const [regionSettled, setRegionSettled] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setRegionSettled(true), LIVE_REGION_SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);

  const offer =
    recovery.kind === "resumable" || recovery.kind === "diverged" ? recovery : null;
  const unplaced = "unplaced" in recovery ? recovery.unplaced : [];
  const visible = offer !== null || unplaced.length > 0;
  const reference = useOfferClock(offeredAt, offer !== null);
  return (
    <>
      {/* A região live fica FORA da faixa e montada sempre, vazia enquanto não
          há oferta (#635). Leitor de tela anuncia mudanças numa região que já
          existia; uma que é inserida já populada costuma ser lida como conteúdo
          estático — e a faixa, que só existe quando há oferta, nascia assim.
          Por que não resolver dentro da faixa:
          - deixar a faixa sempre montada devolve os botões para a região, ou
            obriga a região a ser só a coluna de texto, que some junto com ela;
          - `hidden` enquanto não há oferta tira a região da árvore de
            acessibilidade, e sair dele equivale a inserção;
          - uma região por frase troca o anúncio atômico das duas por dois
            anúncios em ordem imprevisível.
          O preço é o texto duplicado no DOM, e a cópia visível sai da árvore
          de acessibilidade (`aria-hidden`) para o leitor não lê-la duas vezes —
          esta vem logo antes dos botões, que é onde a visível estava. Os
          controles ficam fora daqui pelo mesmo motivo do #634: dentro de live
          region, botão é ruído reanunciado.
          O conteúdo é keyed pela chegada da oferta (`offeredAt`): de um
          documento para outro, a mesma frase ("há 2 horas") não mudaria o
          DOM, e o leitor não anunciaria a oferta nova. Com a key, os nós são
          trocados e a chegada é anunciada. */}
      <div role="status" className="sr-only">
        {regionSettled && visible && (
          <div key={offeredAt}>
            <DraftAnnouncement
              offer={offer}
              unplaced={unplaced}
              fields={fields}
              offeredAt={offeredAt}
            />
          </div>
        )}
      </div>

      {visible && (
        <DraftBand
          offer={offer}
          unplaced={unplaced}
          fields={fields}
          onRestore={onRestore}
          onDiscard={onDiscard}
          disabled={disabled}
          reference={reference}
        />
      )}
    </>
  );
}

// Rascunhos que a limpeza do navegador apagou (#633). Fica até ser dispensado: é
// a única notícia que a pesquisadora terá de que aquele trabalho saiu daqui.
function CodingDraftRemovedBanner({
  count,
  onDismiss,
}: {
  count: number;
  onDismiss: () => void;
}) {
  if (count === 0) return null;
  return (
    <div
      role="alert"
      className="flex items-center gap-2 border-b bg-amber-50 px-4 py-2 text-sm dark:bg-amber-950/30"
    >
      <AlertTriangle className="size-4 shrink-0 text-amber-600" aria-hidden />
      <span className="flex-1">
        {count === 1
          ? "1 rascunho de codificação foi apagado"
          : `${count} rascunhos de codificação foram apagados`}{" "}
        deste navegador: mais de {DRAFT_TTL_DAYS} dias sem edição, mais de{" "}
        {MAX_DRAFTS_PER_USER} rascunhos guardados ou formato que esta versão não lê.
      </span>
      <Button size="sm" variant="ghost" onClick={onDismiss}>
        Entendi
      </Button>
    </div>
  );
}

// Aviso separado, e permanente enquanto durar: o rascunho local não está
// funcionando neste navegador. Distinto do indicador de "não enviado", que vem
// da sujeira em memória — a tela precisa poder dizer "há trabalho pendente" E
// "não consegui guardá-lo aqui" ao mesmo tempo.
//
// Cobre duas causas com a mesma consequência: o storage não responde (janela
// anônima, quota estourada) ou o slot pertence a outra aba / a um formato que
// este build não sabe ler. Um texto só porque a ação da pesquisadora é a mesma
// nos dois casos — enviar antes de fechar; distinguir a causa na tela seria
// precisão que não muda decisão nenhuma.
function CodingDraftUnavailableBanner({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <div
      role="alert"
      className="flex items-center gap-2 border-b bg-destructive/10 px-4 py-2 text-sm"
    >
      <AlertTriangle className="size-4 shrink-0 text-destructive" aria-hidden />
      <span>
        Não foi possível guardar uma cópia local das suas respostas neste
        navegador. Envie o documento antes de fechar a aba.
      </span>
    </div>
  );
}

// Indicador permanente de "há alterações não enviadas" (#608). Fica aqui, junto
// das outras superfícies do rascunho local, e não inline no `QuestionsPanel`:
// esse painel já é grande e o JSX condicional a mais o empurrava sobre o limiar
// de complexidade do gate.
//
// O sinal que o alimenta vem da sujeira em memória, nunca do storage — ver
// `useDirtyDocs`.
export function UnsentChangesBadge({ visible }: { visible: boolean }) {
  // A região live é o próprio contêiner da linha, montado sempre e vazio sem
  // pendência, pelo mesmo motivo da faixa do rascunho (#635, #898): inserida
  // já populada, costuma ser lida como conteúdo estático, e a primeira edição
  // não era anunciada. Vazio, o contêiner não tem classe nem altura.
  return (
    <div
      role="status"
      className={visible ? "flex items-center gap-2 border-b px-4 py-1.5" : undefined}
    >
      {visible && (
        <span className="flex items-center gap-1.5 whitespace-nowrap rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          <span className="size-1.5 rounded-full bg-amber-500" aria-hidden />
          Alterações não enviadas
        </span>
      )}
    </div>
  );
}

interface CodingDraftNoticesProps extends CodingDraftBannerProps {
  drafts: Pick<
    CodingDraftsApi,
    "storageAvailable" | "removedDraftCount" | "dismissRemovedDrafts"
  >;
  /** O documento aberto tem edição que não foi enviada. */
  unsent: boolean;
}

// Tudo o que a tela diz sobre o rascunho local (#608), acima das duas views e
// também em fullscreen, que é modo de trabalho corrente (#633). Fica aqui, e não
// dentro do painel de perguntas, porque o sinal é da PÁGINA (o documento aberto):
// duplicá-lo por modo obrigava cada view a repassá-lo.
export function CodingDraftNotices({ drafts, unsent, ...offer }: CodingDraftNoticesProps) {
  return (
    <>
      <UnsentChangesBadge visible={unsent} />
      <CodingDraftBanner {...offer} />
      <CodingDraftUnavailableBanner visible={!drafts.storageAvailable && unsent} />
      <CodingDraftRemovedBanner
        count={drafts.removedDraftCount}
        onDismiss={drafts.dismissRemovedDrafts}
      />
    </>
  );
}
