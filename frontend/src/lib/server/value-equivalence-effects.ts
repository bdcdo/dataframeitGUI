import "server-only";

import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { loadAutoReviewQueue } from "@/lib/server/auto-review-queue";
import { fetchAllIn, rowsOrThrow, writeIn } from "@/lib/supabase/fetch-all-paged";
import { fetchFieldAnswers, fetchProjectValueEquivalences } from "@/lib/server/value-equivalence-query";
import { fetchFieldDefinition } from "@/lib/server/reviews/field-definition";
import { resyncProjectCompareAssignments } from "@/lib/server/compare-assignment-sync";
import { affectedValueKeys, equivalenceValueKey, type ValueEquivalence } from "@/lib/equivalence";
import { errorMessage } from "@/lib/utils";
import { PostgrestWriteError } from "@/lib/supabase/rls-guard";

// O que muda fora do documento quando uma equivalência de valor nasce ou é
// desfeita. Ela vale no projeto inteiro, então a divergência muda em todo
// documento que tem um dos valores da classe. A auto-revisão é calculada na
// leitura; o que está gravado, e precisa acompanhar, são as tarefas de
// comparação e as contestações à espera de um árbitro.

type AdminClient = ReturnType<typeof createSupabaseAdmin>;

/** Uma equivalência criada ou desfeita: o campo e os valores dela. */
export interface ValueEquivalenceChange {
  fieldName: string;
  values: readonly unknown[];
  /**
   * A equivalência desfeita, que já não está na tabela: entra no cálculo da
   * classe, porque a classe ANTIGA é onde a divergência pode reaparecer.
   */
  removed?: ValueEquivalence;
}

/** Documentos em que alguma resposta vigente ao campo tem um dos valores. */
export async function documentsWithValues(
  admin: AdminClient,
  projectId: string,
  fieldName: string,
  valueKeys: ReadonlySet<string>,
): Promise<string[]> {
  if (valueKeys.size === 0) return [];
  const { data, error } = await fetchFieldAnswers(admin, projectId, fieldName);
  if (error) throw new Error(`responses: ${error.message}`);
  return [
    ...new Set(
      data
        .filter((row) => valueKeys.has(equivalenceValueKey(row.value)))
        .map((row) => row.document_id),
    ),
  ];
}

// Por campo, as chaves afetadas: os valores das mudanças e a classe de cada
// um, com as equivalências atuais mais as desfeitas.
async function affectedKeysByField(
  admin: AdminClient,
  projectId: string,
  changes: readonly ValueEquivalenceChange[],
): Promise<Map<string, Set<string>>> {
  const fieldNames = [...new Set(changes.map((change) => change.fieldName))];
  const [equivalences, ...fields] = await Promise.all([
    fetchProjectValueEquivalences(admin, projectId),
    ...fieldNames.map((fieldName) => fetchFieldDefinition(admin, projectId, fieldName)),
  ]);
  if (equivalences.error) throw new Error(`value_equivalences: ${equivalences.error.message}`);
  const removed = changes.flatMap((change) => (change.removed ? [change.removed] : []));
  const all = [...equivalences.data, ...removed];
  return new Map(
    fieldNames.map((fieldName, index) => [
      fieldName,
      affectedValueKeys(
        all,
        fields[index],
        changes.filter((change) => change.fieldName === fieldName).flatMap((change) => change.values),
      ),
    ]),
  );
}

// Contestação à espera do árbitro cujos dois valores ficaram iguais: não há mais
// o que julgar. Quem diz isso é o cálculo da fila, e a decisão que já não vale
// sai da tabela; o banco a guarda no histórico e fecha a tarefa do árbitro.
async function withdrawSettledContests(
  admin: AdminClient,
  projectId: string,
  documentIds: readonly string[],
): Promise<void> {
  const contests = rowsOrThrow("contestações abertas", await fetchAllIn<{ id: string }>(documentIds, (ids) =>
    admin
      .from("field_reviews")
      .select("id")
      .eq("project_id", projectId)
      .in("document_id", ids)
      .eq("self_verdict", "contesta_llm")
      .is("final_verdict", null)
      .is("superseded_at", null),
  ));
  // O projeto inteiro só é lido quando há contestação que possa ter caído.
  if (contests.length === 0) return;
  const { cells } = await loadAutoReviewQueue(admin, projectId);
  const lapsed = new Set(cells.map((cell) => cell.lapsedDecisionId));
  const settled = contests.map((contest) => contest.id).filter((id) => lapsed.has(id));
  // O voto do árbitro pode ter chegado depois da leitura: a decidida fica.
  const { error } = await writeIn(settled, (ids) =>
    admin.from("field_reviews").delete().eq("project_id", projectId).in("id", ids).is("final_verdict", null).select("id"),
  );
  if (error) throw new PostgrestWriteError(error);
}

/**
 * Pós-commit, fora do caminho da resposta ao clique: retira da arbitragem o que
 * a equivalência resolveu e ressincroniza as comparações, só nos documentos
 * afetados. Admin client porque a RLS de quem clicou não alcança as tarefas dos
 * outros; a autorização da mudança já foi provada pela RPC que a gravou. Falha
 * só é registrada: a equivalência já está gravada.
 *
 * Limite conhecido: sem tudo ou nada entre documentos. Cada tarefa grava sozinha e
 * certa, e a que uma falha deixar para trás é refeita pela próxima ressincronização
 * que a alcance (save do schema, `resync:compare`) ou pelo voto. A contestação que
 * não saiu continua na fila do árbitro, que julga dois valores já equivalentes.
 */
export async function propagateValueEquivalenceChange(input: {
  projectId: string;
  changes: readonly ValueEquivalenceChange[];
}): Promise<void> {
  const { projectId, changes } = input;
  const logFailure = (e: unknown) =>
    console.error(
      `[value-equivalence] ${JSON.stringify({
        event: "propagation_failed",
        projectId,
        fields: changes.map((change) => change.fieldName),
        error: errorMessage(e),
      })}`,
    );
  try {
    if (changes.length === 0) return;
    const admin = createSupabaseAdmin();
    const keysByField = await affectedKeysByField(admin, projectId, changes);
    const perField = await Promise.all(
      [...keysByField].map(([fieldName, keys]) => documentsWithValues(admin, projectId, fieldName, keys)),
    );
    const documentIds = [...new Set(perField.flat())];
    if (documentIds.length === 0) return;
    // Arbitragem e comparação são independentes: as duas correm juntas, e a
    // falha de uma não esconde a outra.
    const results = await Promise.allSettled([
      withdrawSettledContests(admin, projectId, documentIds),
      resyncProjectCompareAssignments(admin, projectId, { documentIds }),
    ]);
    for (const result of results) if (result.status === "rejected") logFailure(result.reason);
  } catch (e) {
    logFailure(e);
  }
}
