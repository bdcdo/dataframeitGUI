/**
 * Regras das invariantes que cruzam uma linha com a atribuição do mesmo
 * (documento, usuário), em scripts/invariants/check-invariants.ts:
 * `codificacao-concluida-tem-response`, `codificacao-completa-marcada-pendente`
 * e `arbitragem-contestada-tem-assignment-aberto`. Separadas da leitura do banco
 * para poder ser testadas.
 *
 * O par (documento, usuário) não identifica uma atribuição nem uma response
 * humana viva: as duas são únicas por rodada, e a troca de rodada deixa as da
 * rodada anterior no lugar, inclusive a atribuição aberta (o coordenador
 * confirma esse trabalho aberto em `start_project_round`). Um mapa chaveado só
 * pelo par guarda a última linha lida e esconde a outra; por isso as regras de
 * codificação chaveiam por `roundKey`.
 */

interface Violation {
  key: string;
  detail: string;
}

/** Chave de (documento, usuário, rodada), a unidade de atribuição e de response viva. */
export function roundKey(documentId: string, userId: string | null, roundId: string): string {
  return `${documentId}|${userId}|${roundId}`;
}

interface HumanResponseRow {
  document_id: string;
  respondent_id: string | null;
  round_id: string;
}

/**
 * Atribuição de codificação concluída, em doc ativo, sem response humana do
 * mesmo usuário na rodada dela. A response de rodada anterior não sustenta a
 * conclusão: sobre ela a atribuição nasce `pendente` (`resolveInitialCodingStatus`).
 */
export function concludedCodingWithoutResponseViolations({
  concludedCoding,
  humanResponses,
  activeDocIds,
}: {
  concludedCoding: readonly { id: string; document_id: string; user_id: string; round_id: string }[];
  humanResponses: readonly HumanResponseRow[];
  activeDocIds: ReadonlySet<string>;
}): Violation[] {
  const has = new Set(humanResponses.map((r) => roundKey(r.document_id, r.respondent_id, r.round_id)));
  return concludedCoding
    .filter((a) => activeDocIds.has(a.document_id) && !has.has(roundKey(a.document_id, a.user_id, a.round_id)))
    .map((a) => ({ key: a.id, detail: `assignment concluído sem response (doc ${a.document_id}, user ${a.user_id})` }));
}

/**
 * Responses humanas submetidas cuja atribuição de codificação da mesma rodada
 * existe e não está concluída, com o status dela. Só a fase 1 da invariante: a
 * régua de completude roda depois, sobre os candidatos. Tarefa reaberta por
 * pergunta alterada fica de fora: ela está em aberto com a resposta completa.
 */
export function pendingCodingCandidates<R extends HumanResponseRow>({
  submitted,
  codingAssignments,
  activeDocIds,
}: {
  submitted: readonly R[];
  codingAssignments: readonly {
    document_id: string;
    user_id: string;
    round_id: string;
    status: string | null;
    reopened_fields: string[];
  }[];
  activeDocIds: ReadonlySet<string>;
}): (R & { assignmentStatus: string | null })[] {
  const statusOf = new Map(
    codingAssignments
      .filter((a) => a.reopened_fields.length === 0)
      .map((a) => [roundKey(a.document_id, a.user_id, a.round_id), a.status]),
  );
  return submitted.flatMap((r) => {
    if (!activeDocIds.has(r.document_id)) return [];
    const assignmentStatus = statusOf.get(roundKey(r.document_id, r.respondent_id, r.round_id));
    if (assignmentStatus === undefined || assignmentStatus === "concluido") return [];
    return [{ ...r, assignmentStatus }];
  });
}

/**
 * Contestação pendente sem atribuição de arbitragem aberta do mesmo par, em
 * qualquer rodada: a fila (`openArbitrationAssignmentsQuery`) também não filtra
 * por rodada e mostra o documento enquanto houver alguma não concluída.
 */
export function contestedArbitrationViolations({
  pending,
  arbitrationAssignments,
  activeDocIds,
}: {
  pending: readonly { id: string; document_id: string; arbitrator_id: string }[];
  arbitrationAssignments: readonly { document_id: string; user_id: string; status: string | null }[];
  activeDocIds: ReadonlySet<string>;
}): Violation[] {
  const existing = new Set<string>();
  const open = new Set<string>();
  for (const a of arbitrationAssignments) {
    const pair = `${a.document_id}|${a.user_id}`;
    existing.add(pair);
    if (a.status !== "concluido") open.add(pair);
  }
  return pending.flatMap((fr) => {
    const pair = `${fr.document_id}|${fr.arbitrator_id}`;
    if (!activeDocIds.has(fr.document_id) || open.has(pair)) return [];
    return [
      {
        key: fr.id,
        detail: `contestação pendente com assignment ${existing.has(pair) ? "'concluido'" : "INEXISTENTE"} (doc ${fr.document_id}, árbitro ${fr.arbitrator_id})`,
      },
    ];
  });
}
