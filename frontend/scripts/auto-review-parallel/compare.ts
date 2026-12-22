/**
 * Compara o gabarito e a fila da auto-revisão calculados na leitura
 * (`lib/auto-review-computed.ts`) com o que `final_answers` e `field_reviews`
 * devolvem hoje, em todo projeto que tem ciclo. Só lê um arquivo local.
 *
 *   npx supabase db query --remote=<ref> --read-only \
 *     -f scripts/auto-review-parallel/snapshot.sql -o json > <foto.json>
 *   npx tsx scripts/auto-review-parallel/compare.ts <foto.json>
 *
 * A foto tem dado de pesquisa: guarde fora do repositório, com permissão 600, e
 * apague no fim. A saída daqui só tem contagens.
 */
import { readFileSync } from "node:fs";
import {
  computeAutoReviewCells,
  pendingSelfReviews,
  type AutoReviewCell,
  type AutoReviewDecision,
  type AutoReviewResponse,
} from "@/lib/auto-review-computed";
import { coverageKey } from "@/lib/auto-review-coverage";
import { groupValueEquivalencesByField, type ValueEquivalence } from "@/lib/equivalence";
import {
  assembleExport,
  type ExportFinalAnswer,
  type ExportResponse,
  type ExportReview,
  type ExportSheet,
} from "@/lib/export/assemble";
import { usesAutoReviewSource } from "@/lib/llm-error-metrics";
import { stableStringify } from "@/lib/schema-utils";
import type { PydanticField, SelfVerdict } from "@/lib/types";

/** Linha de `field_reviews`; sem veredito ela é a pendência gravada. */
type Cycle = Omit<AutoReviewDecision, "self_verdict"> & { self_verdict: SelfVerdict | null };

interface ProjectSnapshot {
  name: string;
  automation_mode: string | null;
  min_responses: number | null;
  fields: PydanticField[];
  /** `exported`: o export só deixa de fora a exclusão confirmada. */
  documents: { id: string; active: boolean; exported: boolean }[];
  members: string[];
  responses: (AutoReviewResponse & ExportResponse)[];
  equivalences: ValueEquivalence[];
  reviews: ExportReview[];
  cycles: Cycle[];
  history: Cycle[];
  view_rows: ExportFinalAnswer[];
}

const isDecision = (cycle: Cycle): cycle is AutoReviewDecision => cycle.self_verdict !== null;

function tally(keys: Iterable<string>): [string, number][] {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a.localeCompare(b));
}

function computeCells(project: ProjectSnapshot, decisions: AutoReviewDecision[]): AutoReviewCell[] {
  const submitted = project.responses.filter((response) => !response.is_partial);
  return computeAutoReviewCells({
    fields: project.fields,
    humans: submitted.filter((response) => response.respondent_type === "humano"),
    llms: submitted.filter((response) => response.respondent_type === "llm"),
    equivalencesByField: groupValueEquivalencesByField(project.equivalences),
    decisions,
  });
}

/** "hoje -> calculado", com o que mais mudou na célula. */
function transition(view: ExportFinalAnswer | undefined, ownerChanged: boolean, cell: AutoReviewCell): string {
  const notes: string[] = [];
  if (stableStringify(view?.answer ?? null) !== stableStringify(cell.answer)) notes.push("valor diferente");
  if (ownerChanged) notes.push("outro responsável");
  return [`${view?.provenance ?? "sem linha"} -> ${cell.provenance}`, ...notes].join(", ");
}

// O que o export faria com a célula calculada: `sem_comparacao` não decide nada
// lá, como o "consenso" da view, então a troca de rótulo não muda o arquivo.
function asFinalAnswer(cell: AutoReviewCell): ExportFinalAnswer {
  return {
    document_id: cell.documentId,
    field_name: cell.fieldName,
    provenance: cell.provenance === "sem_comparacao" ? "consenso" : cell.provenance,
    answer: cell.answer,
  };
}

function exportWith(project: ProjectSnapshot, finalAnswers: ExportFinalAnswer[]) {
  return assembleExport({
    projectName: project.name,
    fields: project.fields,
    minResponses: project.min_responses ?? 2,
    documents: project.documents.filter((d) => d.exported).map(({ id }) => ({
      id, external_id: id, title: null, created_at: "", metadata: null,
    })),
    responses: project.responses,
    reviews: project.reviews,
    equivalences: project.equivalences,
    finalAnswers,
  });
}

/** Linhas que só existem num dos dois lados; a que mudou conta uma vez em cada. */
function linesOnlyIn(a: ExportSheet, b: ExportSheet): number {
  const other = new Set(b.rows.map((row) => stableStringify(row)));
  return a.rows.filter((row) => !other.has(stableStringify(row))).length;
}

function sheetDiff(today: ExportSheet, computed: ExportSheet): string {
  return `${linesOnlyIn(today, computed)} linha(s) só hoje, ${linesOnlyIn(computed, today)} só no cálculo, de ${today.rows.length}`;
}

function report(project: ProjectSnapshot): void {
  const { cycles } = project;
  const decisions = cycles.filter(isDecision);
  const active = new Set(project.documents.filter((d) => d.active).map((d) => d.id));
  const viewByCell = new Map(project.view_rows.map((v) => [coverageKey(v.document_id, v.field_name), v]));
  const cycleByCell = new Map(cycles.map((c) => [coverageKey(c.document_id, c.field_name), c]));

  const start = performance.now();
  const cells = computeCells(project, decisions);
  const pending = pendingSelfReviews(cells, new Set(project.members));
  const elapsed = performance.now() - start;

  const ownerByCell = new Map(pending.map((p) => [coverageKey(p.documentId, p.fieldName), p.human?.respondent_id]));

  console.log(`\n## ${project.name} (${project.automation_mode}), ${cells.length} células em ${elapsed.toFixed(0)} ms`);
  const computedKeys = new Set(cells.map((c) => coverageKey(c.documentId, c.fieldName)));
  const viewOnly = [...viewByCell].filter(([key]) => !computedKeys.has(key)).map(([, row]) => `${row.provenance} -> sem linha`);
  for (const [key, count] of tally(viewOnly)) console.log(`  ${count}\t${key}`);
  for (const [scope, subset] of [
    ["documentos ativos", cells.filter((c) => active.has(c.documentId))],
    ["documentos excluídos", cells.filter((c) => !active.has(c.documentId))],
  ] as const) {
    console.log(`\n${scope}:`);
    const keys = subset.map((cell) => {
      const key = coverageKey(cell.documentId, cell.fieldName);
      const today = cycleByCell.get(key)?.self_reviewer_id;
      const owner = cell.decision?.self_reviewer_id ?? ownerByCell.get(key);
      return transition(viewByCell.get(key), Boolean(today && owner && today !== owner), cell);
    });
    for (const [key, count] of tally(keys)) console.log(`  ${count}\t${key}`);
  }

  const queue = pending.filter((c) => active.has(c.documentId));
  const queueToday = cycles.filter((c) => c.self_verdict === null && active.has(c.document_id));
  console.log(`\nfila: hoje ${queueToday.length}, calculada ${queue.length}, sem dono ${queue.filter((c) => !c.human).length}`);

  const archived = new Set(project.history.filter(isDecision));
  const revived = computeCells(project, [...decisions, ...archived]).filter((c) => c.decision && archived.has(c.decision));
  console.log(`decisões do histórico que voltariam a valer: ${revived.length}`);

  if (!usesAutoReviewSource(project.automation_mode)) {
    console.log("export: não lê a auto-revisão neste modo");
    return;
  }
  const today = exportWith(project, project.view_rows);
  const computed = exportWith(project, cells.map(asFinalAnswer));
  console.log(`export, Gabarito: ${sheetDiff(today.verdicts, computed.verdicts)}`);
  console.log(`export, Pendências: ${sheetDiff(today.pending, computed.pending)}`);
}

const path = process.argv[2];
if (!path) {
  console.error("Uso: npx tsx scripts/auto-review-parallel/compare.ts <foto.json>");
  process.exit(2);
}
// A CLI embrulha o resultado em `{ rows }` quando detecta um agente, e imprime a
// lista pura no terminal.
const parsed = JSON.parse(readFileSync(path, "utf8")) as ProjectSnapshot[] | { rows: ProjectSnapshot[] };
(Array.isArray(parsed) ? parsed : parsed.rows).forEach(report);
