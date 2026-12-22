/**
 * Regras das invariantes que cruzam uma linha com o status da atribuição do
 * mesmo (documento, usuário), em scripts/invariants/check-invariants.ts:
 * `codificacao-completa-marcada-pendente` e
 * `arbitragem-contestada-tem-assignment-aberto`. Separadas da leitura do banco
 * para poder ser testadas.
 *
 * O par (documento, usuário) não identifica uma atribuição: a chave única é
 * (documento, usuário, tipo, rodada), e a troca de rodada deixa a atribuição da
 * rodada anterior onde estava, inclusive aberta (o coordenador confirma esse
 * trabalho aberto em `start_project_round`). Um mapa chaveado só por
 * (documento, usuário) guardava a última linha lida e escondia a outra. Em
 * 2026-12-22 isso fabricou 97 violações em produção: 95 codificações da
 * rodada corrente, concluídas, lidas como 'pendente' pela atribuição da rodada
 * anterior, e 2 contestações com arbitragem aberta na rodada corrente lidas
 * como 'concluido' pela da rodada anterior.
 */

interface Violation {
  key: string;
  detail: string;
}

interface RoundAssignment {
  document_id: string;
  user_id: string;
  round_id: string;
  status: string | null;
}

/**
 * Responses humanas submetidas cuja atribuição de codificação da MESMA rodada
 * existe e não está concluída, com o status dela. A response `is_latest` é da
 * rodada corrente (a troca de rodada rebaixa as anteriores), então a
 * atribuição que ela deveria ter concluído é a dessa rodada; a de uma rodada
 * anterior é trabalho que o coordenador deixou para trás.
 *
 * É só a fase 1 da invariante: a régua de completude roda depois, sobre os
 * candidatos, com os campos pesados.
 */
export function pendingCodingCandidates<
  R extends { document_id: string; respondent_id: string | null; round_id: string },
>(
  responses: readonly R[],
  codingAssignments: readonly RoundAssignment[],
  activeDocIds: ReadonlySet<string>,
): (R & { assignmentStatus: string | null })[] {
  const statusOf = new Map(
    codingAssignments.map((a) => [`${a.document_id}|${a.user_id}|${a.round_id}`, a.status]),
  );
  return responses.flatMap((r) => {
    if (!activeDocIds.has(r.document_id)) return [];
    const key = `${r.document_id}|${r.respondent_id}|${r.round_id}`;
    if (!statusOf.has(key)) return [];
    const assignmentStatus = statusOf.get(key) ?? null;
    return assignmentStatus === "concluido" ? [] : [{ ...r, assignmentStatus }];
  });
}

export interface ContestedArbitrationInput {
  /** Contestações pendentes com árbitro designado. */
  pending: readonly { id: string; document_id: string; arbitrator_id: string }[];
  /** Atribuições `type = 'arbitragem'`, de todas as rodadas. */
  arbitrationAssignments: readonly Omit<RoundAssignment, "round_id">[];
  activeDocIds: ReadonlySet<string>;
}

/**
 * Contestação pendente sem atribuição de arbitragem aberta do mesmo par. Vale
 * a aberta de qualquer rodada porque a fila de arbitragem também não filtra
 * por rodada (`openArbitrationAssignmentsQuery`): ela mostra o documento
 * enquanto houver alguma atribuição não concluída.
 */
export function contestedArbitrationViolations({
  pending,
  arbitrationAssignments,
  activeDocIds,
}: ContestedArbitrationInput): Violation[] {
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
