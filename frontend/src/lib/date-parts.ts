// Pure helpers for the partial-date format used by `date` fields.
// Storage shape: `DD/MM/AAAA` with `XX`/`XXXX` in slots the document doesn't
// inform (e.g. `XX/03/2024` when only month+year are known). UI exposes
// these as empty inputs; storage round-trip is preserved by buildDateValue.

import { NOT_INFORMED } from "@/lib/sentinels";

export type DateParts = [day: string, month: string, year: string];
export type DatePartName = "day" | "month" | "year";

const PARTIAL_DATE_RE = /^[\dX]+\/[\dX]+\/[\dX]+$/i;
const PART_NAMES: readonly DatePartName[] = ["day", "month", "year"] as const;

export function parseDatePartsForUI(val: string): DateParts {
  if (!val || val === NOT_INFORMED) return ["", "", ""];
  const parts = val.split("/");
  if (parts.length !== 3) return ["", "", ""];
  const normalize = (p: string) => (/^X+$/i.test(p) ? "" : p);
  return [normalize(parts[0]), normalize(parts[1]), normalize(parts[2])];
}

export function buildDateValue(day: string, month: string, year: string): string {
  if (!day && !month && !year) return "";
  return `${day || "XX"}/${month || "XX"}/${year || "XXXX"}`;
}

// True only when the part is COMPLETE (length matches the slot) AND out of range.
// Partial inputs ("3" while typing "30") are NOT flagged — the user is mid-type.
export function isPartOutOfRange(v: string, part: DatePartName): boolean {
  if (!v) return false;
  const expectedLen = part === "year" ? 4 : 2;
  if (v.length !== expectedLen) return false;
  const n = Number.parseInt(v, 10);
  if (part === "day") return n < 1 || n > 31;
  if (part === "month") return n < 1 || n > 12;
  return n < 1000 || n > 9999;
}

export interface DateProblem {
  part: DatePartName;
  message: string;
  /** A parte ainda pode estar sendo digitada ("20" a caminho de "2024"). */
  incomplete: boolean;
}

const MONTHS = [
  "janeiro", "fevereiro", "março", "abril", "maio", "junho",
  "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
];

const PART_PROBLEMS: Record<DatePartName, { outOfRange: string; incomplete: string }> = {
  day: { outOfRange: "Dia inválido: use de 1 a 31.", incomplete: "Dia inválido: use de 1 a 31." },
  month: { outOfRange: "Mês inválido: use de 1 a 12.", incomplete: "Mês inválido: use de 1 a 12." },
  year: { outOfRange: "Ano inválido: use de 1000 a 9999.", incomplete: "Ano incompleto: use quatro dígitos." },
};

function partProblem(value: string, part: DatePartName): DateProblem | null {
  if (!value) return null;
  const padded = padDatePart(value, part);
  if (!/^\d+$/.test(padded) || isPartOutOfRange(padded, part)) {
    return { part, message: PART_PROBLEMS[part].outOfRange, incomplete: false };
  }
  return padded.length === (part === "year" ? 4 : 2)
    ? null
    : { part, message: PART_PROBLEMS[part].incomplete, incomplete: true };
}

const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

// O dia que não existe no mês. Sem ano, 29/02 é possível.
function dayOfMonthProblem([day, month, year]: DateParts): DateProblem | null {
  if (!day || !month) return null;
  const monthNumber = Number(month);
  const leap = !year || isLeapYear(Number(year));
  // O dia 0 do mês seguinte é o último deste; 2024 é bissexto e 2023 não.
  const lastDay = new Date(Date.UTC(leap ? 2024 : 2023, monthNumber, 0)).getUTCDate();
  if (Number(day) <= lastDay) return null;
  const where = monthNumber === 2 && year ? `fevereiro de ${year}` : MONTHS[monthNumber - 1];
  return { part: "day", message: `Data inválida: ${where} só vai até o dia ${lastDay}.`, incomplete: false };
}

/**
 * O que impede a data de valer como resposta; `null` quando ela vale, inclusive a
 * parcial. Texto que não tem a forma `DD/MM/AAAA` (sentinela, resposta legada)
 * não é julgado: o controle de data não o produz.
 */
export function dateProblem(value: unknown): DateProblem | null {
  if (typeof value !== "string" || !PARTIAL_DATE_RE.test(value)) return null;
  const parts = parseDatePartsForUI(value);
  for (const [i, part] of PART_NAMES.entries()) {
    const problem = partProblem(parts[i], part);
    if (problem) return problem;
  }
  return dayOfMonthProblem(parts);
}

/**
 * A data parcial por extenso ("março de 2024, sem dia"), para quem envia ver o que
 * deixou de fora. `null` para data completa, inválida ou que não é data.
 */
export function describePartialDate(value: unknown): string | null {
  if (typeof value !== "string" || !PARTIAL_DATE_RE.test(value) || dateProblem(value)) return null;
  const [day, month, year] = parseDatePartsForUI(value);
  const missing = [!day && "sem dia", !month && "sem mês", !year && "sem ano"].filter(Boolean);
  if (missing.length === 0 || missing.length === 3) return null;
  const known = [
    day && (month ? String(Number(day)) : `dia ${Number(day)}`),
    month && MONTHS[Number(month) - 1],
    year && (month ? year : `ano ${year}`),
  ].filter(Boolean);
  return `${known.join(month ? " de " : ", ")}, ${missing.join(" e ")}`;
}

// Pads day/month from 1 digit to 2 ("5" -> "05"). Year is left as-is — auto-padding
// "5" -> "0005" would invent an unintended year.
export function padDatePart(v: string, part: DatePartName): string {
  if (part === "year") return v;
  if (v.length === 1 && /^[1-9]$/.test(v)) return `0${v}`;
  return v;
}

// "XX/03/2024" -> "—/03/2024". Used only for display in compare cards.
// Strings that don't match the date shape pass through unchanged.
export function formatPartialDate(s: string): string {
  if (!PARTIAL_DATE_RE.test(s)) return s;
  if (!/X/i.test(s)) return s;
  return s.replace(/X+/gi, "—");
}
