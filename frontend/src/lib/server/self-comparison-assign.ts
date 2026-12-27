// Autocomparação em lote, pela linha de comando
// (`scripts/self-comparison/assign.ts`): cria a comparação, liberada pelo
// coordenador, de documentos que o próprio pesquisador codificou. É mais
// estrita que o ciclo da tabela de atribuições, de propósito: em lote não há
// quem olhe cada célula, então rascunho não conta como codificação e
// codificação ainda aberta na rodada fica de fora em vez de ser promovida. Quem valida a liberação é o banco
// (guard_self_comparison_approval, 20261113120000): o aprovador precisa ser
// coordenador ou criador do projeto.

import { fetchAllIn, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import type { SupabaseServerClient } from "@/lib/supabase/server";
import { concludeSettledComparisons, readComparisonStates } from "@/lib/server/compare-assignment-sync";

export interface SelfComparisonArgs {
  projectId: string;
  userId: string;
  approverId: string;
  documentIds: string[];
  dryRun: boolean;
}

const SELF_COMPARISON_USAGE =
  "uso: npm run assign:self-comparison -- --project <id> --user <id> --approved-by <id> " +
  "--documents <id,id,...> [--dry-run]";

const VALUE_FLAGS = ["--project", "--user", "--approved-by", "--documents"] as const;

/**
 * Lê os argumentos, ou `null` para uso inválido. Argumento desconhecido
 * invalida o uso, como no `resync:compare`: um `--dryrun` digitado errado não
 * pode virar gravação.
 */
export function parseSelfComparisonArgs(argv: readonly string[]): SelfComparisonArgs | null {
  const values = new Map<string, string>();
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") dryRun = true;
    else if ((VALUE_FLAGS as readonly string[]).includes(arg)) {
      const value = argv[i + 1];
      if (!value || value.startsWith("--") || values.has(arg)) return null;
      values.set(arg, value);
      i += 1;
    } else return null;
  }
  const projectId = values.get("--project");
  const userId = values.get("--user");
  const approverId = values.get("--approved-by");
  const documentIds = (values.get("--documents") ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  if (!projectId || !userId || !approverId || documentIds.length === 0) return null;
  return { projectId, userId, approverId, documentIds, dryRun };
}

type SkipReason =
  | "documento fora da base"
  | "não codificou"
  | "codificação em aberto na rodada"
  | "comparação ativa na rodada"
  | "já tem comparação nesta rodada"
  | "respostas concordam";

interface SelfComparisonPlan {
  assign: string[];
  skipped: { documentId: string; reason: SkipReason }[];
}

/**
 * Quais documentos recebem a autocomparação, na ordem das razões de recusa:
 * documento arquivado ou em revisão de escopo; documento sem codificação
 * entregue do pesquisador (rascunho não conta: não haveria o que comparar);
 * codificação dele ainda aberta na rodada (a tela também não oferece); outra
 * comparação ativa na rodada (um revisor por documento por rodada);
 * comparação dele já existente na rodada (a UNIQUE da rodada recusaria); e
 * respostas que concordam (não haveria o que comparar).
 */
export function planSelfComparisons(input: {
  documentIds: readonly string[];
  inBase: ReadonlySet<string>;
  codedByUser: ReadonlySet<string>;
  openCodingThisRound: ReadonlySet<string>;
  activeComparisonThisRound: ReadonlySet<string>;
  userComparisonThisRound: ReadonlySet<string>;
  responsesAgree: ReadonlySet<string>;
}): SelfComparisonPlan {
  const skipReason = (id: string): SkipReason | null => {
    if (!input.inBase.has(id)) return "documento fora da base";
    if (!input.codedByUser.has(id)) return "não codificou";
    if (input.openCodingThisRound.has(id)) return "codificação em aberto na rodada";
    if (input.activeComparisonThisRound.has(id)) return "comparação ativa na rodada";
    if (input.userComparisonThisRound.has(id)) return "já tem comparação nesta rodada";
    if (input.responsesAgree.has(id)) return "respostas concordam";
    return null;
  };
  const plan: SelfComparisonPlan = { assign: [], skipped: [] };
  for (const documentId of new Set(input.documentIds)) {
    const reason = skipReason(documentId);
    if (reason) plan.skipped.push({ documentId, reason });
    else plan.assign.push(documentId);
  }
  return plan;
}

/** As linhas que o script imprime: o total e cada documento, com a razão. */
export function formatSelfComparisonPlan(plan: SelfComparisonPlan, dryRun: boolean): string[] {
  const [verb, suffix] = dryRun ? ["atribuiria", ", nada gravado"] : ["atribuiu", ""];
  return [
    `${verb} ${plan.assign.length} autocomparação(ões)${suffix}`,
    ...plan.assign.map((id) => `  + ${id}`),
    ...plan.skipped.map(({ documentId, reason }) => `  - ${documentId}: ${reason}`),
  ];
}

/** Planeja e, fora do `dryRun`, grava as autocomparações num único INSERT. */
export async function assignSelfComparisons(
  client: SupabaseServerClient,
  args: SelfComparisonArgs,
): Promise<SelfComparisonPlan> {
  const { data: project, error: projectError } = await client
    .from("projects")
    .select("current_round_id")
    .eq("id", args.projectId)
    .single<{ current_round_id: string | null }>();
  if (projectError) throw new Error(`projects: ${projectError.message}`);
  const roundId = project?.current_round_id;
  if (!roundId) throw new Error("O projeto não possui uma rodada atual.");
  const { documentIds } = args;

  const [documentsResult, codedResult, assignmentsResult, states] = await Promise.all([
    fetchAllIn(documentIds, (ids) =>
      client
        .from("documents")
        .select("id")
        .eq("project_id", args.projectId)
        .is("excluded_at", null)
        .is("exclusion_pending_at", null)
        .in("id", ids),
    ),
    fetchAllIn(documentIds, (ids) =>
      client
        .from("responses")
        .select("id, document_id")
        .eq("project_id", args.projectId)
        .eq("respondent_id", args.userId)
        .eq("respondent_type", "humano")
        .eq("is_latest", true)
        .eq("is_partial", false)
        .in("document_id", ids),
    ),
    fetchAllIn(documentIds, (ids) =>
      client
        .from("assignments")
        .select("id, document_id, user_id, type, status")
        .eq("project_id", args.projectId)
        .eq("round_id", roundId)
        .in("type", ["codificacao", "comparacao"])
        .in("document_id", ids),
    ),
    readComparisonStates(client, args.projectId, documentIds),
  ]);
  const assignments = rowsOrThrow("assignments", assignmentsResult);
  const ids = (rows: { document_id: string }[]) => new Set(rows.map((r) => r.document_id));
  const plan = planSelfComparisons({
    documentIds,
    inBase: new Set(rowsOrThrow("documents", documentsResult).map((d) => d.id)),
    codedByUser: ids(rowsOrThrow("responses", codedResult)),
    openCodingThisRound: ids(
      assignments.filter((a) => a.type === "codificacao" && a.user_id === args.userId && a.status !== "concluido"),
    ),
    activeComparisonThisRound: ids(assignments.filter((a) => a.type === "comparacao" && a.status !== "concluido")),
    userComparisonThisRound: ids(assignments.filter((a) => a.type === "comparacao" && a.user_id === args.userId)),
    responsesAgree: new Set(documentIds.filter((id) => states.get(id) === "concordam")),
  });
  if (args.dryRun || plan.assign.length === 0) return plan;

  // Um INSERT só: o lote entra inteiro ou nada entra, e rodar de novo é seguro.
  const { error } = await client.from("assignments").insert(
    plan.assign.map((documentId) => ({
      project_id: args.projectId,
      document_id: documentId,
      user_id: args.userId,
      type: "comparacao",
      status: "pendente",
      self_comparison_approved_by: args.approverId,
    })),
  );
  if (error?.code === "23505") {
    throw new Error(
      "Outro revisor recebeu a comparação de algum destes documentos entre o plano e a gravação. Nada foi gravado; rode de novo.",
    );
  }
  if (error) throw new Error(`assignments: ${error.message}`);
  await concludeSettledComparisons(client, args.projectId, plan.assign);
  return plan;
}

/**
 * O `main` do script: 2 para uso inválido ou ambiente sem credenciais, 1 para
 * falha, 0 para sucesso. Cliente e saída entram por parâmetro para o teste.
 */
export async function runSelfComparisonCli(
  argv: readonly string[],
  makeClient: () => SupabaseServerClient | null,
  out: { log: (line: string) => void; error: (line: string) => void; missingEnv: string },
): Promise<number> {
  const args = parseSelfComparisonArgs(argv);
  if (!args) {
    out.error(SELF_COMPARISON_USAGE);
    return 2;
  }
  const client = makeClient();
  if (!client) {
    out.error(out.missingEnv);
    return 2;
  }
  try {
    const plan = await assignSelfComparisons(client, args);
    for (const line of formatSelfComparisonPlan(plan, args.dryRun)) out.log(line);
    return 0;
  } catch (e) {
    out.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}
