"use server";

import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { createSupabaseServer, type SupabaseServerClient } from "@/lib/supabase/server";
import { resolveActor } from "@/lib/auth";
import {
  fieldNamed,
  loadCompareProject,
  readComparison,
  retryStaleComparison,
  logBlockedCompareStatus,
  type BlockedCompareStatus,
  type CompareCell,
  type EquivalencesAfterWrite,
} from "@/lib/server/compare-sync";
import { writeCompareVerdict, type ChangedEquivalence } from "@/lib/server/compare-verdict";
import {
  propagateValueEquivalenceChange,
  type ValueEquivalenceChange,
} from "@/lib/server/value-equivalence-effects";
import {
  fetchFieldAnswers,
  fetchProjectValueEquivalences,
} from "@/lib/server/value-equivalence-query";
import {
  equivalenceUsageByClass,
  type UsageDocument,
} from "@/lib/value-equivalence-usage";
import { PostgrestWriteError, ZeroRowsError } from "@/lib/supabase/rls-guard";
import { caughtErrorCopy } from "@/lib/server-error";
import type { ResponseSnapshotEntry } from "@/actions/reviews";
import type { PydanticField } from "@/lib/types";
import { copiedVerdictInDomain, OUT_OF_DOMAIN_VOTE_MESSAGE } from "@/lib/review-validity";
import { fetchFieldDefinition } from "@/lib/server/reviews/field-definition";

// A equivalência "=" é de VALOR (`value_equivalences`): marcar respostas como
// equivalentes grava "no campo X, na versão atual da pergunta, estes valores
// são a mesma resposta", e isso vale no projeto inteiro. As RPCs tiram os
// valores das próprias respostas e o hash do schema atual (o cliente só diz
// quais respostas o revisor fundiu) e devolvem o que mudou, que a propagação
// usa sem reler nada.

type EquivalenceSource = "comparacao" | "llm_insights";

interface EquivalenceCell {
  projectId: string;
  documentId: string;
  fieldName: string;
  reviewerId: string;
  source: EquivalenceSource;
}

// Uma linha por resposta além da primeira, todas ligadas a ela: basta para o
// fecho transitivo, e o banco ignora o par de valores que já existe.
function equivalenceRows(
  anchorId: string,
  responseIds: readonly string[],
  cell: EquivalenceCell,
) {
  const others = [...new Set(responseIds)].filter((id) => id !== anchorId);
  return others.map((otherId) => ({
    project_id: cell.projectId,
    document_id: cell.documentId,
    field_name: cell.fieldName,
    response_a_id: anchorId,
    response_b_id: otherId,
    reviewer_id: cell.reviewerId,
    source: cell.source,
  }));
}

// As equivalências que `record_value_equivalences` vai gravar, para calcular a
// divergência que sobra depois do voto. Os valores saem das mesmas respostas; a
// RPC recusa as dadas a outra versão da pergunta, e aí nada é gravado.
function withMergedResponses(
  field: PydanticField | undefined,
  anchorId: string,
  responseIds: readonly string[],
): EquivalencesAfterWrite {
  return (current, responses) => {
    const hash = field?.hash;
    if (!field || !hash) return current;
    const valueOf = new Map(responses.map((r) => [r.id, r.answers?.[field.name]]));
    return [
      ...current,
      ...responseIds.filter((id) => id !== anchorId).map((id) => ({
        id: `${anchorId}:${id}`,
        field_name: field.name,
        field_hash: hash,
        value_a: valueOf.get(anchorId),
        value_b: valueOf.get(id),
        reviewer_id: null,
      })),
    ];
  };
}

function changesOf(rows: readonly ChangedEquivalence[] | null): ValueEquivalenceChange[] {
  return (rows ?? []).map((row) => ({ fieldName: row.field_name, values: [row.value_a, row.value_b] }));
}

// A equivalência vale no projeto inteiro: os outros documentos com os mesmos
// valores são reconciliados e ressincronizados depois da resposta ao clique.
// Sem mudança (o par de valores já existia), não há o que propagar.
function schedulePropagation(projectId: string, changes: ValueEquivalenceChange[]) {
  if (changes.length === 0) return;
  after(() => propagateValueEquivalenceChange({ projectId, changes }));
}

function revalidateEquivalenceViews(projectId: string) {
  revalidatePath(`/projects/${projectId}/analyze/compare`);
  revalidatePath(`/projects/${projectId}/analyze/assignments`);
  revalidatePath(`/projects/${projectId}/reviews/llm-insights`);
  revalidatePath(`/projects/${projectId}/reviews/equivalencias`);
}

// Marks two or more responses as equivalent for a field and at the same time
// records the verdict pointing to `gabaritoId` — the response that represents
// the canonical answer in the database. Idempotent: a value pair that already
// exists is ignored by the RPC.
export interface ConfirmEquivalentVerdictInput {
  projectId: string;
  documentId: string;
  fieldName: string;
  responseIds: string[];
  gabaritoId: string;
  verdictDisplay: string;
  comment?: string;
  responseSnapshot?: ResponseSnapshotEntry[];
}

// Erro do Postgres ou PostgREST: o texto vai para o log, e o toast recebe a
// copy pt-BR do fluxo (#502). A exceção é a guarda de `record_value_equivalences`
// contra resposta a outra versão da pergunta, que levanta copy pt-BR própria
// com 23514 (`markFailedCopy`); outro 23514, de CHECK da tabela, é falha real.
const MARK_FAILED = "Não foi possível marcar as respostas como equivalentes. Tente novamente.";
const OTHER_VERSION_GUARD_MESSAGE = "foi dada a outra versão da pergunta";

function markFailedCopy(scope: string, e: unknown): string {
  if (e instanceof PostgrestWriteError && e.code === "23514" && e.message.includes(OTHER_VERSION_GUARD_MESSAGE)) {
    return e.message;
  }
  return caughtErrorCopy(scope, e, MARK_FAILED);
}

export async function confirmEquivalentVerdict({
  projectId,
  documentId,
  fieldName,
  responseIds,
  gabaritoId,
  verdictDisplay,
  comment,
  responseSnapshot,
}: ConfirmEquivalentVerdictInput): Promise<{ error?: string }> {
  if (responseIds.length < 2) {
    return { error: "Marcar como equivalentes exige 2+ respostas." };
  }
  if (!responseIds.includes(gabaritoId)) {
    return { error: "Gabarito precisa estar na lista de respostas selecionadas." };
  }

  const actor = await resolveActor();
  if (!actor.ok) return { error: actor.error };
  const reviewerId = actor.user.id;

  const supabase = await createSupabaseServer();

  const rows = equivalenceRows(gabaritoId, responseIds, {
    projectId, documentId, fieldName, reviewerId, source: "comparacao",
  });

  const cell = { projectId, documentId, reviewerId };

  let recorded: ChangedEquivalence[] | null;
  try {
    recorded = await retryStaleComparison(async () => {
      const project = await loadCompareProject(supabase, projectId);
      const field = fieldNamed(project, fieldName);
      // O veredito copia a resposta do gabarito: fora das opções atuais, nasceria
      // sem validade, como no voto em card de `submitVerdict`.
      if (!copiedVerdictInDomain(verdictDisplay, field)) return null;

      // Equivalência, veredito e status da tarefa: tudo ou nada.
      return writeCompareVerdict(supabase, cell, {
        fieldName,
        verdict: verdictDisplay,
        chosenResponseId: gabaritoId,
        comment,
        responseSnapshot,
        equivalences: rows,
        comparison: await readComparison(
          supabase, project, cell, withMergedResponses(field, gabaritoId, responseIds),
        ),
      });
    });
    if (!recorded) return { error: OUT_OF_DOMAIN_VOTE_MESSAGE };
  } catch (e) {
    return { error: markFailedCopy("[equivalences] confirmação de equivalentes falhou", e) };
  }

  // Os demais documentos com os mesmos valores, depois da resposta ao clique.
  schedulePropagation(projectId, changesOf(recorded));

  revalidateEquivalenceViews(projectId);
  return {};
}

// Lightweight variant for the LLM Insights tab: registers that the LLM value
// and the reviewer-chosen value are equivalent, without touching the existing
// review row (the verdict already points to `chosenResponseId` and remains
// valid). The page recomputes errors with the project's value equivalences.
export async function markLlmEquivalent(
  projectId: string,
  documentId: string,
  fieldName: string,
  llmResponseId: string,
  chosenResponseId: string,
): Promise<{ error?: string }> {
  if (llmResponseId === chosenResponseId) {
    return { error: "Respostas já são as mesmas." };
  }

  const actor = await resolveActor();
  if (!actor.ok) return { error: actor.error };
  const reviewerId = actor.user.id;

  const supabase = await createSupabaseServer();
  const rows = equivalenceRows(chosenResponseId, [llmResponseId], {
    projectId, documentId, fieldName, reviewerId, source: "llm_insights",
  });

  let recorded: ChangedEquivalence[] | null;
  try {
    const { data, error } = await supabase.rpc("record_value_equivalences", { p_rows: rows });
    if (error) throw new PostgrestWriteError(error);
    recorded = data as ChangedEquivalence[] | null;
  } catch (e) {
    return { error: markFailedCopy("[equivalences] equivalência do LLM falhou", e) };
  }

  schedulePropagation(projectId, changesOf(recorded));
  revalidateEquivalenceViews(projectId);
  return {};
}

// A equivalência sai e a tarefa de quem clicou, no documento em que está, reflete
// a divergência que volta, na mesma transação. Devolve as linhas de
// `remove_value_equivalence`.
async function unmarkFromDocument(
  supabase: SupabaseServerClient,
  cell: CompareCell,
  equivalenceId: string,
): Promise<Array<Required<ChangedEquivalence>>> {
  const project = await loadCompareProject(supabase, cell.projectId);
  const { data, error } = await supabase.rpc("unmark_value_equivalence", {
    p_project_id: cell.projectId,
    p_equivalence_id: equivalenceId,
    p_document_id: cell.documentId,
    p_comparison: await readComparison(supabase, project, cell, (current) =>
      current.filter((equivalence) => equivalence.id !== equivalenceId)),
  });
  if (error) throw new PostgrestWriteError(error);
  const { removed, blocked } = data as {
    removed: Required<ChangedEquivalence> | null;
    blocked: BlockedCompareStatus | null;
  };
  logBlockedCompareStatus(cell, blocked);
  return removed ? [removed] : [];
}

async function unmarkInProject(
  supabase: SupabaseServerClient,
  projectId: string,
  equivalenceId: string,
): Promise<Array<Required<ChangedEquivalence>>> {
  const { data, error } = await supabase.rpc("remove_value_equivalence", {
    p_project_id: projectId,
    p_equivalence_id: equivalenceId,
  });
  if (error) throw new PostgrestWriteError(error);
  return data ?? [];
}

// Desfaz uma equivalência de valor no projeto inteiro. Não apaga veredito
// nenhum (decisão de produto, 20261112120000): o voto num valor continua
// válido depois da separação, e só o agrupamento muda daqui em diante. O
// documento cujo campo volta a divergir sem veredito volta à fila pela
// ressincronização.
//
// `documentId`, quando quem desfaz está num documento (a Comparação), faz o
// assignment de quem clicou nesse documento refletir a mudança já; os demais
// documentos e revisores vêm na propagação, depois da resposta.
export async function unmarkEquivalencePair(
  projectId: string,
  equivalenceId: string,
  documentId?: string,
): Promise<{ error?: string }> {
  const actor = await resolveActor();
  if (!actor.ok) return { error: actor.error };

  const supabase = await createSupabaseServer();
  let removed: Required<ChangedEquivalence>;

  try {
    const rows = documentId
      ? await retryStaleComparison(() =>
          unmarkFromDocument(supabase, { projectId, documentId, reviewerId: actor.user.id }, equivalenceId))
      : await unmarkInProject(supabase, projectId, equivalenceId);

    // Conjunto vazio significa linha inexistente OU autoridade que não bate: a
    // RPC não distingue, e nenhum dos dois é sucesso. Sem este guard a action
    // retornaria `{}` sobre nada removido e a revisora veria "desfeito" — o
    // sucesso falso do #178.
    const row = rows[0];
    if (!row?.field_name) {
      throw new ZeroRowsError(
        "value_equivalences",
        "delete",
        "Equivalência não encontrada ou sem permissão para removê-la.",
      );
    }
    removed = row;
  } catch (e) {
    return {
      error: caughtErrorCopy(
        "[equivalences] desfazer equivalência falhou",
        e,
        "Não foi possível desfazer a equivalência. Tente novamente.",
      ),
    };
  }

  // A equivalência desfeita entra no cálculo da classe: a classe ANTIGA é onde
  // a divergência pode reaparecer.
  schedulePropagation(projectId, [{
    fieldName: removed.field_name,
    values: [removed.value_a, removed.value_b],
    removed: { id: equivalenceId, reviewer_id: null, ...removed },
  }]);
  revalidateEquivalenceViews(projectId);
  return {};
}

// "Onde se aplica", sob demanda por campo na aba Equivalências: por classe de
// equivalência, os documentos em que ela funde respostas vigentes dadas à
// versão atual da pergunta. Lê só o valor do campo, com o client do membro
// (RLS de leitura do projeto).
export async function loadEquivalenceUsage(
  projectId: string,
  fieldName: string,
): Promise<{ usage?: Record<string, UsageDocument[]>; error?: string }> {
  const actor = await resolveActor();
  if (!actor.ok) return { error: actor.error };

  const supabase = await createSupabaseServer();
  try {
    const [answers, equivalences, field] = await Promise.all([
      fetchFieldAnswers(supabase, projectId, fieldName),
      fetchProjectValueEquivalences(supabase, projectId),
      fetchFieldDefinition(supabase, projectId, fieldName),
    ]);
    if (answers.error) throw new PostgrestWriteError(answers.error);
    if (equivalences.error) throw new PostgrestWriteError(equivalences.error);
    return { usage: equivalenceUsageByClass(answers.data, equivalences.data, field) };
  } catch (e) {
    return {
      error: caughtErrorCopy(
        "[equivalences] leitura de onde se aplica falhou",
        e,
        "Não foi possível carregar onde a equivalência se aplica. Tente novamente.",
      ),
    };
  }
}
