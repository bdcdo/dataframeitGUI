"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { ChevronDown, Plus, Minus, ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  detectFieldChangeKind,
  diffPydanticField,
  type FieldChangeKind,
  type FieldPropertyDiff,
} from "@/lib/schema-change-diff";
import {
  formatCondition,
  formatTarget,
  formatType,
  propertyLabel,
} from "@/lib/schema-change-format";
import { isProjectScopedLogEntry, keptAnswers } from "@/lib/schema-utils";
import {
  resolveAllowOther,
  resolveRequired,
  resolveSubfieldRequired,
  resolveSubfieldRule,
  resolveTarget,
  type PydanticField,
} from "@/lib/pydantic-field";
import type { SchemaChangeEntry, FieldCondition, SubfieldDef } from "@/lib/types";

interface FieldChangeDiffProps {
  entry: SchemaChangeEntry;
  defaultExpanded?: boolean;
}

const SUBFIELD_RULE_LABELS: Record<string, string> = {
  all: "Todos obrigatórios",
  at_least_one: "Pelo menos um",
};

// `null` é o lado vazio de um campo adicionado ou removido (`diffPydanticField`),
// e não "Não": mostra "—", como `formatType` e `formatTarget`.
const yesNo = (v: unknown) => (v == null ? "—" : v ? "Sim" : "Não");
const formatSubfieldRule = (v: unknown) => SUBFIELD_RULE_LABELS[v as string] ?? "—";

// Propriedades de valor curto e enumerável: o diff é um par de pílulas
// antes → depois, e só o formatador muda.
const PILL_FORMATTERS: Partial<
  Record<FieldPropertyDiff["property"], (v: unknown) => string>
> = {
  type: formatType,
  target: formatTarget,
  required: yesNo,
  allow_other: yesNo,
  subfield_rule: formatSubfieldRule,
};

// Entradas de escopo de projeto — `(ordem)` e `(projeto)` — não descrevem o
// estado de campo nenhum: seus before/after são `{order: [...]}` e
// `{major, minor, patch}`. `diffPydanticField` não reconhece nenhuma dessas
// chaves e devolve `[]`, e o corpo do diff então não abre — a mudança existia no
// banco, era auditável, e a tela mostrava uma linha vazia com o nome e mais
// nada. É o `change_summary` que as descreve.
function ProjectScopedChange({ entry }: { entry: SchemaChangeEntry }) {
  const before = entry.beforeValue?.order;
  const after = entry.afterValue?.order;
  const isOrder = Array.isArray(before) && Array.isArray(after);

  return (
    <div className="flex items-start gap-2 rounded-md p-1">
      <span
        className="flex size-4 shrink-0 items-center justify-center text-muted-foreground"
        aria-label="Mudança no projeto"
      >
        •
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <span className="text-xs text-foreground">{entry.changeSummary}</span>
        {/* A ordem precisa da SEQUÊNCIA, não do conjunto: numa reordenação pura
            os dois lados têm exatamente os mesmos nomes, e um diff por
            adicionados/removidos (como o de `options`) não teria o que mostrar. */}
        {isOrder && (
          <div className="font-mono text-[11px]">
            <InlineDiff
              before={(before as string[]).join(" → ")}
              after={(after as string[]).join(" → ")}
            />
          </div>
        )}
      </div>
    </div>
  );
}

export function FieldChangeDiff({ entry, defaultExpanded = true }: FieldChangeDiffProps) {
  const kind = detectFieldChangeKind(entry);
  const diffs = diffPydanticField(entry.beforeValue, entry.afterValue);
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (isProjectScopedLogEntry(entry.fieldName)) {
    return <ProjectScopedChange entry={entry} />;
  }

  const bodyVisible = expanded && (diffs.length > 0 || kind === "added" || kind === "removed");

  return (
    <div className="group">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 rounded-md p-1 text-left hover:bg-muted/40"
      >
        <KindIcon kind={kind} />
        <FieldChangeName entry={entry} kind={kind} />
        <div className="flex flex-1 flex-wrap items-center gap-1">
          {diffs.map((d) => (
            <Badge
              key={d.property}
              variant="outline"
              className="h-4 px-1.5 py-0 text-[10px] font-normal"
            >
              {propertyLabel(d.property)}
            </Badge>
          ))}
          {kind === "added" && diffs.length === 0 && (
            <Badge variant="outline" className="h-4 px-1.5 py-0 text-[10px] font-normal">
              novo campo
            </Badge>
          )}
          {kind === "removed" && diffs.length === 0 && (
            <Badge variant="outline" className="h-4 px-1.5 py-0 text-[10px] font-normal">
              removido
            </Badge>
          )}
          {keptAnswers(entry.changeSummary) && (
            <span className="text-[11px] text-muted-foreground">
              respostas anteriores mantidas, sem pedir de novo
            </span>
          )}
        </div>
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            expanded && "rotate-180",
          )}
        />
      </button>

      {bodyVisible && (
        <div className="ml-6 mt-1 space-y-2 rounded-md border bg-muted/20 px-3 py-2 text-xs">
          {kind === "added" && (
            <FieldSnapshot data={entry.afterValue} variant="added" />
          )}
          {kind === "removed" && (
            <FieldSnapshot data={entry.beforeValue} variant="removed" />
          )}
          {diffs.map((d) => (
            <PropertyDiff key={d.property} diff={d} />
          ))}
        </div>
      )}
    </div>
  );
}

function FieldChangeName({
  entry,
  kind,
}: {
  entry: SchemaChangeEntry;
  kind: FieldChangeKind;
}) {
  const beforeName =
    (entry.beforeValue?.name as string | undefined) ?? entry.fieldName;
  const afterName =
    (entry.afterValue?.name as string | undefined) ?? entry.fieldName;

  if (kind === "renamed") {
    return (
      <span className="font-mono text-xs">
        <span className="text-muted-foreground line-through">{beforeName}</span>
        <ArrowRight className="mx-1 inline size-3 text-muted-foreground" />
        <span className="font-medium text-foreground">{afterName}</span>
      </span>
    );
  }
  return (
    <span className="font-mono text-xs font-medium text-foreground">
      {kind === "added" ? afterName : beforeName}
    </span>
  );
}

function KindIcon({ kind }: { kind: FieldChangeKind }) {
  if (kind === "added") {
    return (
      <span
        className={cn(
          "flex size-4 shrink-0 items-center justify-center rounded-full",
          "bg-green-500/15 text-green-700",
        )}
        aria-label="Campo novo"
      >
        <Plus className="size-3" />
      </span>
    );
  }
  if (kind === "removed") {
    return (
      <span
        className={cn(
          "flex size-4 shrink-0 items-center justify-center rounded-full",
          "bg-red-500/15 text-red-700",
        )}
        aria-label="Campo removido"
      >
        <Minus className="size-3" />
      </span>
    );
  }
  if (kind === "renamed") {
    return (
      <span
        className={cn(
          "flex size-4 shrink-0 items-center justify-center rounded-full",
          "bg-blue-500/15 text-blue-700",
        )}
        aria-label="Campo renomeado"
      >
        <ArrowRight className="size-3" />
      </span>
    );
  }
  return (
    <span
      className="flex size-4 shrink-0 items-center justify-center text-muted-foreground"
      aria-label="Campo modificado"
    >
      •
    </span>
  );
}

function PropertyDiff({ diff }: { diff: FieldPropertyDiff }) {
  const label = propertyLabel(diff.property);

  if (diff.property === "options") {
    return (
      <DiffSection label={label}>
        <OptionsListDiff
          before={diff.before as string[] | null}
          after={diff.after as string[] | null}
        />
      </DiffSection>
    );
  }
  if (diff.property === "subfields") {
    return (
      <DiffSection label={label}>
        <SubfieldsDiff
          before={diff.before as SubfieldDef[] | null}
          after={diff.after as SubfieldDef[] | null}
        />
      </DiffSection>
    );
  }
  if (
    diff.property === "help_text" ||
    diff.property === "justification_prompt"
  ) {
    return (
      <DiffSection label={label}>
        <HelpTextDiff
          before={(diff.before as string | null) ?? ""}
          after={(diff.after as string | null) ?? ""}
        />
      </DiffSection>
    );
  }
  if (diff.property === "condition") {
    return (
      <DiffSection label={label}>
        <InlineDiff
          before={formatCondition(diff.before as FieldCondition | null)}
          after={formatCondition(diff.after as FieldCondition | null)}
        />
      </DiffSection>
    );
  }
  const formatPill = PILL_FORMATTERS[diff.property];
  if (formatPill) {
    return (
      <DiffSection label={label}>
        <PillDiff before={formatPill(diff.before)} after={formatPill(diff.after)} />
      </DiffSection>
    );
  }
  // name, description (texto curto)
  return (
    <DiffSection label={label}>
      <InlineDiff
        before={String(diff.before ?? "")}
        after={String(diff.after ?? "")}
      />
    </DiffSection>
  );
}

function DiffSection({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </span>
      <div>{children}</div>
    </div>
  );
}

function emptyMark(value: string): string {
  return value.length > 0 ? value : "(vazio)";
}

function InlineDiff({ before, after }: { before: string; after: string }) {
  return (
    <div className="leading-relaxed break-words">
      <del className="text-muted-foreground">{emptyMark(before)}</del>
      <span className="mx-1.5 text-muted-foreground">→</span>
      <ins className="font-medium text-foreground no-underline">
        {emptyMark(after)}
      </ins>
    </div>
  );
}

function HelpTextDiff({ before, after }: { before: string; after: string }) {
  return (
    <div className="grid gap-1">
      <div className="rounded border border-dashed bg-background/40 px-2 py-1">
        <span className="text-[10px] font-medium text-muted-foreground">Antes</span>
        <del className="block whitespace-pre-wrap break-words text-muted-foreground">
          {emptyMark(before)}
        </del>
      </div>
      <div className="rounded border border-dashed border-brand/40 bg-brand/5 px-2 py-1">
        <span className="text-[10px] font-medium text-brand">Depois</span>
        <ins className="block whitespace-pre-wrap break-words font-medium text-foreground no-underline">
          {emptyMark(after)}
        </ins>
      </div>
    </div>
  );
}

function PillDiff({ before, after }: { before: string; after: string }) {
  return (
    <div className="flex items-center gap-1.5">
      <Badge
        variant="outline"
        className="h-5 px-1.5 py-0 text-[10px] font-normal text-muted-foreground"
      >
        <del className="no-underline">{before}</del>
      </Badge>
      <ArrowRight className="size-3 text-muted-foreground" />
      <Badge className="h-5 bg-brand/10 px-1.5 py-0 text-[10px] font-medium text-brand hover:bg-brand/10">
        {after}
      </Badge>
    </div>
  );
}

function OptionsListDiff({
  before,
  after,
}: {
  before: string[] | null;
  after: string[] | null;
}) {
  const beforeArr = before ?? [];
  const afterArr = after ?? [];
  const afterSet = new Set(afterArr);
  const beforeSet = new Set(beforeArr);
  const removed = beforeArr.filter((o) => !afterSet.has(o));
  const added = afterArr.filter((o) => !beforeSet.has(o));
  const kept = beforeArr.filter((o) => afterSet.has(o));

  if (removed.length === 0 && added.length === 0 && kept.length === 0) {
    return <span className="italic text-muted-foreground">(sem opções)</span>;
  }

  return (
    <div className="flex flex-wrap items-center gap-1">
      {kept.map((o) => (
        <Badge
          key={`kept-${o}`}
          variant="outline"
          className="text-[10px] px-1.5 py-0 font-normal break-words"
        >
          {o}
        </Badge>
      ))}
      {removed.map((o) => (
        <Badge
          key={`rem-${o}`}
          aria-label={`Opção removida: ${o}`}
          className={cn(
            "text-[10px] px-1.5 py-0 font-normal break-words",
            "bg-red-500/10 text-red-700 hover:bg-red-500/10",
          )}
        >
          <del className="no-underline">− {o}</del>
        </Badge>
      ))}
      {added.map((o) => (
        <Badge
          key={`add-${o}`}
          aria-label={`Opção adicionada: ${o}`}
          className={cn(
            "text-[10px] px-1.5 py-0 font-normal break-words",
            "bg-green-500/10 text-green-700 hover:bg-green-500/10",
          )}
        >
          <ins className="no-underline">+ {o}</ins>
        </Badge>
      ))}
    </div>
  );
}

// Asterisco pelo mesmo criterio do `FieldRenderer`, resolvido pelo canonico —
// `sf.required` ausente e opcional, o oposto do default de campo.
function subfieldText(s: SubfieldDef): string {
  return `${s.label || s.key}${resolveSubfieldRequired(s.required) ? " *" : ""}`;
}

function subfieldRequiredLabel(required: boolean | undefined): string {
  return resolveSubfieldRequired(required) ? "obrigatório" : "opcional";
}

function SubfieldsDiff({
  before,
  after,
}: {
  before: SubfieldDef[] | null;
  after: SubfieldDef[] | null;
}) {
  const beforeArr = before ?? [];
  const afterArr = after ?? [];
  const afterMap = new Map(afterArr.map((s) => [s.key, s]));
  const beforeMap = new Map(beforeArr.map((s) => [s.key, s]));
  const removed = beforeArr.filter((s) => !afterMap.has(s.key));
  const added = afterArr.filter((s) => !beforeMap.has(s.key));
  // Um subcampo que continua existindo mas mudou de obrigatoriedade e a unica
  // alteracao que o particionamento kept/removed/added nao enxerga: sem esta
  // separacao o log gravava a mudanca, o versionamento bumpava minor e o
  // historico renderizava um badge identico ao de antes (issue #491).
  const kept = beforeArr
    .filter((s) => afterMap.has(s.key))
    .map((s) => ({ before: s, after: afterMap.get(s.key)! }))
    .map((pair) => ({
      ...pair,
      requiredChanged:
        resolveSubfieldRequired(pair.before.required) !==
        resolveSubfieldRequired(pair.after.required),
    }));

  return (
    <div className="flex flex-wrap items-center gap-1">
      {kept.map(({ before: b, after: a, requiredChanged }) =>
        requiredChanged ? (
          <Badge
            key={`kept-${b.key}`}
            className={cn(
              "text-[10px] px-1.5 py-0 font-normal break-words gap-0.5",
              "bg-amber-500/10 text-amber-700 hover:bg-amber-500/10",
            )}
          >
            {b.label || b.key}: {subfieldRequiredLabel(b.required)}
            <ArrowRight className="h-2.5 w-2.5 shrink-0" />
            {subfieldRequiredLabel(a.required)}
          </Badge>
        ) : (
          <Badge
            key={`kept-${b.key}`}
            variant="outline"
            className="text-[10px] px-1.5 py-0 font-normal break-words"
          >
            {subfieldText(b)}
          </Badge>
        ),
      )}
      {removed.map((s) => (
        <Badge
          key={`rem-${s.key}`}
          className={cn(
            "text-[10px] px-1.5 py-0 font-normal break-words",
            "bg-red-500/10 text-red-700 hover:bg-red-500/10",
          )}
        >
          <del className="no-underline">− {subfieldText(s)}</del>
        </Badge>
      ))}
      {added.map((s) => (
        <Badge
          key={`add-${s.key}`}
          className={cn(
            "text-[10px] px-1.5 py-0 font-normal break-words",
            "bg-green-500/10 text-green-700 hover:bg-green-500/10",
          )}
        >
          <ins className="no-underline">+ {subfieldText(s)}</ins>
        </Badge>
      ))}
    </div>
  );
}

type SnapshotField = Partial<PydanticField>;
const isChoice = (f: SnapshotField) => f.type === "single" || f.type === "multi";
// Payload legado não passou pelo Zod: lista só é lista se de fato for array.
const listOf = <T,>(v: T[] | null | undefined): T[] => (Array.isArray(v) ? v : []);

// Uma entrada por propriedade do diff, na ordem das linhas: propriedade nova em
// `FieldPropertyDiff` sem entrada aqui não compila — foi assim que o snapshot
// ficou sem `allow_other`, `subfields` e `subfield_rule`. `null` na entrada é
// "sem linha" (o nome já está no cabeçalho); `null` no retorno, "linha omitida
// neste campo". Rótulo de `propertyLabel` e formatadores do diff abaixo do
// snapshot: a mesma propriedade não ganha dois nomes nem duas grafias. Alvo,
// obrigatoriedade, "permite outro" e regra de subcampos têm default implícito
// (ausente no payload é um valor, e não "sem valor"): pelo resolvedor, como no
// diff de propriedades, para o campo legado mostrar o mesmo que o explícito.
const SNAPSHOT_ROWS: Record<
  FieldPropertyDiff["property"],
  ((f: SnapshotField) => string | null) | null
> = {
  name: null,
  question_revision: null,
  description: (f) => f.description || null,
  type: (f) => (f.type ? formatType(f.type) : null),
  target: (f) => formatTarget(resolveTarget(f.target)),
  required: (f) => yesNo(resolveRequired(f.required)),
  help_text: (f) => f.help_text || null,
  options: (f) => listOf(f.options).join(", ") || null,
  // "Outro" é controle dos campos de escolha (o editor só o mostra neles), e
  // num texto livre a linha "Não" seria ruído. Ligado, aparece em qualquer
  // tipo, como no diff, que não olha o tipo.
  allow_other: (f) => {
    const allowOther = resolveAllowOther(f.allow_other);
    return allowOther || isChoice(f) ? yesNo(allowOther) : null;
  },
  subfields: (f) => listOf(f.subfields).map(subfieldText).join(", ") || null,
  subfield_rule: (f) =>
    listOf(f.subfields).length > 0 ? formatSubfieldRule(resolveSubfieldRule(f.subfield_rule)) : null,
  condition: (f) => (f.condition ? formatCondition(f.condition) : null),
  justification_prompt: (f) => f.justification_prompt || null,
};

function FieldSnapshot({
  data,
  variant,
}: {
  data: Record<string, unknown>;
  variant: "added" | "removed";
}) {
  const tone =
    variant === "added"
      ? "border-green-500/30 bg-green-500/5"
      : "border-red-500/30 bg-red-500/5";

  // O payload gravado é o campo serializado: as chaves que faltam são o
  // default implícito, que os resolvedores cobrem.
  const field = data as SnapshotField;
  const rows = Object.entries(SNAPSHOT_ROWS).flatMap(([property, format]) => {
    const value = format?.(field);
    return value == null
      ? []
      : [{ label: propertyLabel(property as FieldPropertyDiff["property"]), value }];
  });

  return (
    <div className={cn("space-y-0.5 rounded border px-2 py-1.5", tone)}>
      {rows.map((r) => (
        <div key={r.label} className="flex gap-2 text-[11px] leading-snug">
          <span className="shrink-0 text-muted-foreground">{r.label}:</span>
          <span className="break-words text-foreground">{r.value}</span>
        </div>
      ))}
    </div>
  );
}
