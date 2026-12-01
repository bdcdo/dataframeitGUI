/**
 * check-invariants.ts — asserções de consistência READ-ONLY contra o banco.
 *
 * Verifica ESTADO, não código: pega drift que nenhum gate estático vê (dado
 * inconsistente deixado por corrida, script de manutenção ou canal de escrita
 * que contorna uma regra da UI). Rodar: `npm run invariants` (cwd frontend/;
 * o alias @/ do import de coding-completeness resolve pelo tsconfig daqui).
 * Precisa de NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY no
 * .env.local (ou SUPABASE_ENV_PATH). Só SELECTs; um FAIL é evidência para
 * investigação — nunca gatilho de correção automática de dado.
 *
 * Quando rodar: após mudança em write path de codificação/comparação, após
 * migration aplicada no remoto, e ao investigar relato de "não salvou".
 *
 * Cada invariante nomeia o bug histórico que a motivou — se ela falhar, a
 * regressão é da mesma família. Origem: diagnóstico de 2026-07-23, em que a
 * primeira execução (então em harness local) encontrou 4 codificações
 * completas presas em "em_andamento" após o dedup de documentos de 2026-06-23.
 */

import { createClient } from "@supabase/supabase-js";
import { isCodingComplete } from "@/lib/coding-completeness";
import {
  buildTimelineFromPersistedVersions,
  type PersistedLogEntryRow,
} from "@/lib/schema-backfill";
import { computeFieldHash, stableStringify } from "@/lib/schema-utils";
import { fieldHashesFromChangeLog, type FieldChangeLogRow } from "@/lib/field-hash-universe";
import { fieldReviewIsCurrent, reviewIsValid, type ValidatableReview } from "@/lib/review-validity";
import {
  blankAnswerFor,
  decisionDependsOnSource,
  isBlankAnswer,
  isConditionalField,
  type ErrorDecision,
  type ErrorResolutionContext,
} from "@/lib/error-resolution";
import { draftBackedComparisonViolations } from "@/lib/draft-backed-comparison";
import { concludedCodingDraftViolations } from "@/lib/concluded-coding-draft";
import {
  latestResponseUniquenessViolations,
  type LatestResponseRow,
} from "@/lib/latest-response-uniqueness";
import { verdictMatchesAnswer } from "@/lib/llm-error-metrics";
import {
  autoReviewCoverageCandidates,
  autoReviewCoverageViolations,
  autoReviewDivergences,
  coverageKey,
  type CoverageResponseMeta,
} from "@/lib/auto-review-coverage";
import {
  groupValueEquivalencesByField,
  VALUE_EQUIVALENCE_SELECT,
  type ValueEquivalence,
} from "@/lib/equivalence";
// Mesma primitiva de igualdade que o produto usa para decidir divergência
// (`lib/compare-divergence.ts`, `lib/equivalence.ts`): se as duas réguas
// divergirem, é bug de contrato e a invariante deve enxergar.
import { groupBy, normalizeForComparison } from "@/lib/utils";
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";
import { loadEnv } from "../comentarios-relatorio/load-env";

loadEnv();

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error(
    "Faltam NEXT_PUBLIC_SUPABASE_URL e/ou SUPABASE_SERVICE_ROLE_KEY (frontend/.env.local ou SUPABASE_ENV_PATH).",
  );
  process.exit(2);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false },
});

// Paginação manual: PostgREST corta em 1000 linhas por default; sem isso uma
// tabela grande passaria "limpa" por truncamento silencioso. `responses`,
// `assignments` e `reviews` já cruzam a página, então este caminho roda sempre.
//
// O `.order("id")` é requisito da paginação, não estética: sem ORDER BY o
// Postgres não garante a mesma ordem entre a consulta da página 1 e a da
// página 2, e as duas quebras conhecidas produzem FALSO POSITIVO, o pior
// resultado possível aqui (a regra do framework é "FAIL vira issue no mesmo
// dia"). Uma linha pulada entre páginas some do mapa `docOf` e vira
// "chosen_response de doc INEXISTENTE"; uma linha lida duas vezes vira
// "2 responses is_latest: X, X", com o mesmo id repetido. Medido em
// 2026-07-23: 15 passadas sem ORDER BY devolveram o conjunto completo — hoje a
// leitura cai em seq scan de tabela pequena e quiescente, cuja ordem física é
// estável na prática. É hazard latente, não defeito ativo: passa a morder sob
// UPDATE concorrente (que move a versão da linha) — justamente o cenário de
// rodar o checker enquanto pesquisadores codificam — e quando a tabela crescer
// o bastante para o synchronize_seqscans fazer varreduras concorrentes
// começarem em posições diferentes.
//
// O builder fica `any` de propósito: o PostgrestFilterBuilder muda de tipo a
// cada método encadeado e, num helper genérico por nome de tabela, o tsc
// estoura em TS2589 (instanciação excessivamente profunda) antes de qualquer
// checagem útil. A tipagem do resultado vem do parâmetro T de cada chamada.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type UntypedSelectBuilder = any;

async function fetchAll<T>(
  table: string,
  columns: string,
  filter?: (q: UntypedSelectBuilder) => UntypedSelectBuilder,
  // Nem toda tabela chaveia por `id`: `auto_review_reconciliation_requests` tem
  // PK em `document_id`. O default cobre o resto do arquivo; o que a coluna
  // precisa ser é ÚNICA, senão o ORDER BY volta a não desempatar e o hazard
  // descrito acima reaparece por outro caminho.
  orderColumn = "id",
): Promise<T[]> {
  const PAGE = 1000;
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    let q: UntypedSelectBuilder = supabase
      .from(table)
      .select(columns)
      .order(orderColumn, { ascending: true })
      .range(from, from + PAGE - 1);
    if (filter) q = filter(q);
    const { data, error } = await q;
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...((data ?? []) as T[]));
    if (!data || data.length < PAGE) return rows;
  }
}

/**
 * Busca linhas por um conjunto conhecido de ids, em lotes. Existe para as
 * colunas JSONB volumosas (`answers`, `response_snapshot`), em que varrer a
 * tabela inteira com `fetchAll` traria megabytes que a invariante descarta.
 *
 * O lote é de 100 e não maior porque o `.in()` do PostgREST vai na URL: ~500
 * UUIDs estouram o limite e a query volta como erro de request, não de dados.
 */
async function fetchByIds<T>(
  table: string,
  columns: string,
  ids: readonly string[],
): Promise<T[]> {
  const CHUNK = 100;
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const batch = ids.slice(i, i + CHUNK);
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .in("id", batch);
    if (error) {
      throw new Error(`${table} por id (lote de ${batch.length}): ${error.message}`);
    }
    rows.push(...((data ?? []) as T[]));
  }
  return rows;
}

// Documentos soft-deletados ficam fora das invariantes de fila/status: o dedup
// de 2026-06 deixa de propósito, na cópia excluída, linhas que conflitariam
// com UNIQUE na sobrevivente (ver pipeline-processos/dedup, local). Elas são
// inertes — a UI não as mostra — e não são violação.
async function activeDocIds(): Promise<Set<string>> {
  const docs = await fetchAll<{ id: string }>("documents", "id", (q) => q.is("excluded_at", null));
  return new Set(docs.map((d) => d.id));
}

type Violation = { key: string; detail: string };
type Invariant = { name: string; motivation: string; run: () => Promise<Violation[]> };

/** Linha de `error_resolutions` lida pelas invariantes de validade do veredito. */
interface DecisionRow {
  id: string;
  project_id: string;
  document_id: string;
  field_name: string;
  decision: ErrorDecision | null;
  context: ErrorResolutionContext | null;
  approved_value: unknown;
}

interface ReviewValidityRow extends ValidatableReview {
  id: string;
  project_id: string;
}

async function decisionsWithContext(): Promise<DecisionRow[]> {
  return fetchAll<DecisionRow>(
    "error_resolutions",
    "id, project_id, document_id, field_name, decision, context, approved_value",
    (q) => q.not("context", "is", null),
  );
}

// As decisões do LLM Insights que dependem do veredito de origem ("Ambos
// corretos", "Em discussão", legado) e o apontam, com a validade dessa fonte
// pelas DUAS cópias da regra: `reviewIsValid` (TS, a que Gabarito, export e
// fila usam) e `review_is_valid` (SQL, a que `read_error_resolutions` usa para
// decidir se a decisão continua aplicada). O service_role não consegue
// avaliar `current_context` (`llm_error_context` exige usuário Clerk), então a
// invariante confere o mecanismo: as duas cópias precisam concordar em toda
// fonte de decisão que dependa dela. Decisão que grava valor próprio ("Erro
// humano", "Erro do LLM", "Todos errados") vale mesmo com a fonte inválida e
// fica de fora.
async function scanSourceDependentDecisions(): Promise<
  { decision: DecisionRow; sourceId: string; tsValid: boolean; sqlValid: boolean }[]
> {
  const [decisions, projects] = await Promise.all([
    decisionsWithContext(),
    fetchAll<{ id: string; pydantic_fields: PydanticField[] | null }>("projects", "id, pydantic_fields"),
  ]);
  const anchored = decisions.flatMap((decision) => {
    const source = decision.context?.source;
    if (!decisionDependsOnSource(decision) || source?.kind !== "comparacao") return [];
    return typeof source.id === "string" ? [{ decision, sourceId: source.id }] : [];
  });
  const reviews = new Map(
    (await fetchByIds<ReviewValidityRow>(
      "reviews",
      "id, project_id, field_name, verdict, field_hash, chosen_response_id",
      [...new Set(anchored.map((a) => a.sourceId))],
    )).map((r) => [r.id, r]),
  );
  const fieldsOf = new Map(
    projects.map((p) => [p.id, new Map((p.pydantic_fields ?? []).map((f) => [f.name, f]))]),
  );
  const result = [];
  for (const { decision, sourceId } of anchored) {
    const review = reviews.get(sourceId);
    const tsValid = !!review && reviewIsValid(review, fieldsOf.get(review.project_id)?.get(review.field_name));
    const { data, error } = await supabase.rpc("review_is_valid", { p_review_id: sourceId });
    if (error) throw new Error(`review_is_valid(${sourceId}): ${error.message}`);
    result.push({ decision, sourceId, tsValid, sqlValid: data === true });
  }
  return result;
}

// As duas invariantes de fonte leem a mesma varredura, feita uma vez só: ela
// chama `review_is_valid` uma vez por decisão, em série.
let sourceScan: ReturnType<typeof scanSourceDependentDecisions> | undefined;
function sourceDependentDecisions() {
  return (sourceScan ??= scanSourceDependentDecisions());
}

const invariants: Invariant[] = [
  {
    name: "responses-is-latest-unica",
    motivation:
      "espelha, com a chave exata de cada um, os índices responses_one_latest_llm_per_document (project_id, document_id) e responses_one_latest_human_per_document (#609; project_id, round_id, document_id, respondent_id); até a #609 a regra humana vivia só na aplicação, e a família de duplicatas por corrida/re-import (#490, dedup Zolgensma) nascia daí. Com os dois índices no lugar ela não tem como falhar: FAIL aqui = índice dropado ou recriado com outra chave, ou canal de escrita que o contorna. Regra e histórico da chave (#715) em lib/latest-response-uniqueness.ts. Resposta viva presa em rodada anterior sem par na corrente (o resíduo medido na #715), ou humana viva em rodada anterior, que o índice humano permite, é achado de response-is-latest-na-rodada-corrente",
    run: async () =>
      latestResponseUniquenessViolations(
        await fetchAll<LatestResponseRow>(
          "responses",
          "id, project_id, round_id, document_id, respondent_type, respondent_id",
          (q) => q.eq("is_latest", true),
        ),
      ),
  },
  {
    name: "response-is-latest-na-rodada-corrente",
    motivation:
      "a troca de rodada (#642/#645) arquiva a rodada anterior com is_latest = false no mesmo passo em que ativa a nova. Até 2026-08-04 esse UPDATE abortava com 42501 — SECURITY INVOKER contra o WITH CHECK de \"Users manage own responses\", que exige autoria do chamador — e nenhuma transição chegou a commitar. Com o arquivamento movido para start_project_round (SECURITY DEFINER), FAIL aqui = transição parcial: rodada nova ativa e resposta da anterior ainda corrente, que é o estado que faria a Comparação ler a rodada errada",
    run: async () => {
      const projects = await fetchAll<{ id: string; current_round_id: string | null }>(
        "projects",
        "id, current_round_id",
      );
      const currentRoundOf = new Map(projects.map((p) => [p.id, p.current_round_id]));
      const rows = await fetchAll<{ id: string; project_id: string; round_id: string | null }>(
        "responses",
        "id, project_id, round_id",
        (q) => q.eq("is_latest", true),
      );
      return rows
        .filter((r) => r.round_id !== currentRoundOf.get(r.project_id))
        .map((r) => ({
          key: r.id,
          detail: `is_latest na rodada ${r.round_id ?? "NULL"}; corrente do projeto ${r.project_id} é ${currentRoundOf.get(r.project_id) ?? "NULL"}`,
        }));
    },
  },
  {
    name: "comparacao-ativa-unica-por-documento",
    motivation:
      "invariante do índice assignments_one_active_comparacao_per_doc (#490/PR #496); FAIL aqui = índice dropado ou canal de escrita que o contorna",
    run: async () => {
      const rows = await fetchAll<{ id: string; document_id: string; status: string | null }>(
        "assignments",
        "id, document_id, status",
        (q) => q.eq("type", "comparacao"),
      );
      // inclui status NULL, como o predicado IS DISTINCT FROM do índice
      const active = rows.filter((r) => r.status !== "concluido");
      const byDoc = new Map<string, string[]>();
      for (const r of active) byDoc.set(r.document_id, [...(byDoc.get(r.document_id) ?? []), r.id]);
      return [...byDoc.entries()]
        .filter(([, ids]) => ids.length > 1)
        .map(([doc, ids]) => ({ key: doc, detail: `${ids.length} comparações ativas: ${ids.join(", ")}` }));
    },
  },
  {
    name: "review-chosen-response-do-mesmo-documento",
    motivation:
      "FK garante existência mas não coerência: chosen_response_id apontando para response de OUTRO documento é corrupção silenciosa do write path (família #425/#427 de identidade trocada)",
    run: async () => {
      const [reviews, responses] = await Promise.all([
        fetchAll<{ id: string; document_id: string; chosen_response_id: string | null }>(
          "reviews",
          "id, document_id, chosen_response_id",
          (q) => q.not("chosen_response_id", "is", null),
        ),
        fetchAll<{ id: string; document_id: string }>("responses", "id, document_id"),
      ]);
      const docOf = new Map(responses.map((r) => [r.id, r.document_id]));
      return reviews
        .filter((rv) => docOf.get(rv.chosen_response_id!) !== rv.document_id)
        .map((rv) => ({
          key: rv.id,
          detail: `review do doc ${rv.document_id} escolheu response do doc ${docOf.get(rv.chosen_response_id!) ?? "INEXISTENTE"}`,
        }));
    },
  },
  {
    name: "codificacao-concluida-tem-response",
    motivation:
      "discriminador escrita-vs-exibição (#425): assignment de codificação 'concluido' em doc ATIVO sem response humana do mesmo usuário = ou escrita perdida, ou status gravado por canal que não exige response",
    run: async () => {
      const active = await activeDocIds();
      const [assignments, responses] = await Promise.all([
        fetchAll<{ id: string; document_id: string; user_id: string }>(
          "assignments",
          "id, document_id, user_id",
          (q) => q.eq("type", "codificacao").eq("status", "concluido"),
        ),
        fetchAll<{ document_id: string; respondent_id: string | null }>(
          "responses",
          "document_id, respondent_id",
          (q) => q.eq("respondent_type", "humano"),
        ),
      ]);
      const has = new Set(responses.map((r) => `${r.document_id}|${r.respondent_id}`));
      return assignments
        .filter((a) => active.has(a.document_id) && !has.has(`${a.document_id}|${a.user_id}`))
        .map((a) => ({ key: a.id, detail: `assignment concluído sem response (doc ${a.document_id}, user ${a.user_id})` }));
    },
  },
  {
    name: "codificacao-completa-marcada-pendente",
    motivation:
      "inversa da anterior — o sintoma que o pesquisador vê como 'não salvou' (caso Naomi/dedup 2026-07-23): response submetida (is_partial=false) e completa pelo critério real do produto (isCodingComplete), em doc ativo, com assignment != concluido. Foi o estado deixado pelo dedup nos 4 casos reparados em 2026-07-23",
    run: async () => {
      const active = await activeDocIds();
      const [projects, responses, assignments] = await Promise.all([
        fetchAll<{ id: string; pydantic_fields: PydanticField[] | null }>("projects", "id, pydantic_fields"),
        fetchAll<{ id: string; project_id: string; document_id: string; respondent_id: string | null }>(
          "responses",
          "id, project_id, document_id, respondent_id",
          (q) => q.eq("respondent_type", "humano").eq("is_latest", true).eq("is_partial", false),
        ),
        fetchAll<{ document_id: string; user_id: string; status: string | null }>(
          "assignments",
          "document_id, user_id, status",
          (q) => q.eq("type", "codificacao"),
        ),
      ]);
      const fieldsOf = new Map(projects.map((p) => [p.id, p.pydantic_fields ?? []]));
      const statusOf = new Map(assignments.map((a) => [`${a.document_id}|${a.user_id}`, a.status]));

      // Fase 1 (metadados leves): candidato = doc ativo + assignment existente não-concluído.
      const candidates = responses.filter((r) => {
        if (!active.has(r.document_id)) return false;
        const st = statusOf.get(`${r.document_id}|${r.respondent_id}`);
        return st !== undefined && st !== "concluido";
      });

      // Fase 2 (campos pesados só dos candidatos): answers/hashes para o replay
      // da regra real de completude do produto — a mesma que gateia o submit.
      // Em lote, não uma consulta por candidato. O bloco é pequeno porque o
      // filtro `in` viaja na query string e cada id é um UUID de 36 caracteres:
      // com 500 a URL passa de 18 mil chars e o fetch falha (medido em
      // 2026-07-23, mutando o filtro de candidatos para exercitar este caminho).
      // 100 ids ≈ 3,7 kB de URL, com folga confortável.
      const CHUNK = 100;
      const heavyOf = new Map<
        string,
        { answers: unknown; answer_field_hashes: unknown }
      >();
      for (let i = 0; i < candidates.length; i += CHUNK) {
        const ids = candidates.slice(i, i + CHUNK).map((c) => c.id);
        const { data, error } = await supabase
          .from("responses")
          .select("id, answers, answer_field_hashes")
          .in("id", ids);
        if (error) throw new Error(`responses(lote de ${ids.length}): ${error.message}`);
        for (const row of data ?? []) heavyOf.set(row.id as string, row);
      }

      const violations: Violation[] = [];
      for (const c of candidates) {
        const data = heavyOf.get(c.id);
        if (!data) throw new Error(`responses(${c.id}): sumiu entre as duas fases`);
        const fields = fieldsOf.get(c.project_id) ?? [];
        if (
          fields.length > 0 &&
          isCodingComplete(
            fields,
            (data.answers ?? {}) as Record<string, unknown>,
            (data.answer_field_hashes ?? undefined) as AnswerFieldHashes | undefined,
          )
        ) {
          violations.push({
            key: c.id,
            detail: `codificação completa com assignment '${statusOf.get(`${c.document_id}|${c.respondent_id}`)}' (doc ${c.document_id}, user ${c.respondent_id})`,
          });
        }
      }
      return violations;
    },
  },
  {
    name: "codificacao-concluida-response-so-rascunho",
    motivation:
      "vão entre as duas invariantes pareadas acima (#552): assignment 'concluido' em doc ATIVO cuja response humana is_latest do par nunca foi submetida (is_partial=true). 'concluida-tem-response' só vê ausência de response; 'completa-marcada-pendente' só olha response submetida (is_partial=false) — nenhuma cobre o rascunho promovido a concluído. Estado que o guard do #538 fechou na criação e do qual keepCodingAssignmentInProgress não regride; FAIL aqui = canal de escrita futuro reintroduziu o vão. Envio incompleto pós-conclusão (#608/#626) é isento — ver lib/concluded-coding-draft",
    run: async () => {
      const active = await activeDocIds();
      const [assignments, responses] = await Promise.all([
        fetchAll<{ id: string; document_id: string; user_id: string; completed_at: string | null }>(
          "assignments",
          "id, document_id, user_id, completed_at",
          (q) => q.eq("type", "codificacao").eq("status", "concluido"),
        ),
        fetchAll<{
          document_id: string;
          respondent_id: string | null;
          is_partial: boolean | null;
          updated_at: string;
        }>(
          "responses",
          "document_id, respondent_id, is_partial, updated_at",
          // Só rascunho/incompleta é candidata: a submetida não trafega.
          (q) => q.eq("respondent_type", "humano").eq("is_latest", true).eq("is_partial", true),
        ),
      ]);
      // A regra (e o envio incompleto pós-conclusão que ela isenta desde o
      // #608) mora em lib/concluded-coding-draft, testada sem banco.
      return concludedCodingDraftViolations({
        assignments,
        activeDocIds: active,
        humanLatest: responses,
      });
    },
  },
  {
    name: "comparacao-apoiada-so-em-rascunho",
    motivation:
      "#678: `is_partial` humano é o veredito da régua de completude sobre o conjunto gravado (true também nas linhas do auto-save removido no #608), mas sorteio e comparação usavam `is_latest` como proxy de 'codificou' — 21 dos 194 documentos ativos do Zolgensma entraram na fila de comparação apoiados numa codificação parcial. Corrigido em duas fronteiras (view lottery_doc_stats e regra 2 de responseQualifiesForVersion); FAIL aqui = alguma delas voltou a contar rascunho, ou um canal de escrita novo criou comparação sem checar submissão. A lista REOPENED_FOR_RECODING isenta, pelo id, as comparações feitas sobre codificação submetida que o reparo do #584 reabriu depois (#597), mais uma de origem incerta que o comentário da lista explica; a entrada que deixa de violar vira FAIL até ser removida",
    run: async () => {
      // Quase todas são comparações feitas em junho e julho sobre codificações
      // já submetidas, que o reparo do #584 (fase 2, 2026-07-24) reabriu depois
      // (is_partial=true + assignment em_andamento) para o pesquisador preencher
      // o campo em branco: resposta apagada pela regravação em lote de junho ou,
      // num caso, campo criado depois da codificação (#597). Não é o defeito do
      // #678: a comparação nasceu apoiada numa codificação enviada, e as reviews
      // que a escolheram seguem válidas. Fica de fora a entrada de NT-2068-DF,
      // que tem comentário próprio. Triagem de 2026-09-26, todas do Zolgensma
      // 0c6394da; cada entrada sai quando o pesquisador reenviar a codificação,
      // e a invariante acusa a que ficar para trás.
      const REOPENED_FOR_RECODING = new Map([
        ["1461d1f7-9e2d-4ed6-b1fe-70be86c05f40", "NT-857457256-SP"], // falta q12_mencao_parecer_conitec
        ["2ee5c9bf-541f-4837-9372-be97da472599", "NT-100352616-SP"], // falta medicamento, criado depois da codificação
        ["37d64783-668b-4bdd-937f-fca70eca2529", "NT-497533544-SP"], // falta q12_mencao_parecer_conitec
        ["4329e7a7-e353-4e9f-a18a-9998b08e56dc", "NT-1145-DF"], // dois rascunhos, a cada um falta q12_mencao_parecer_conitec
        ["46fef0a6-387e-4b4b-8364-77a2cb0ca38a", "NT-456999528-SP"], // falta q12_mencao_parecer_conitec
        ["9725d194-9fd5-4907-a7a8-7744c4064ad6", "NT-3590-DF"], // falta q12_mencao_parecer_conitec
        ["a89db7dc-192a-4682-a60a-7dffba18d94b", "NT-322781800-SP"], // falta q12_mencao_parecer_conitec
        ["bc22be10-3bab-4439-942d-0b0d14973225", "NT-982499944-SP"], // falta q12_mencao_parecer_conitec
        ["c18d8345-d5b3-4746-a959-f7f87f8228d8", "NT-663143016-SP"], // falta q12_mencao_parecer_conitec
        ["d8a6b76e-da04-4c27-ab73-398ccd428293", "NT-798966376-SP"], // falta q12_mencao_parecer_conitec
        ["d8bcfc39-a4c2-43d9-93d4-b0850e2a3332", "NT-916865640-SP"], // falta q12_mencao_parecer_conitec
        ["d8fec23c-e6ed-46cd-8f7a-f09ff484fd21", "NT-3946-DF"], // falta q12_mencao_parecer_conitec; comparação pendente
        ["e50bd66d-0410-4565-a486-75f997de9198", "NT-105038440-SP"], // falta q12_mencao_parecer_conitec; comparação pendente
        // Origem incerta. Faltam três campos do fim do formulário (q20, q21 e
        // q25), fora do padrão de um ou dois campos da #597, e nada prova que a
        // codificação estava enviada antes da reabertura de 2026-07-24: pode ter
        // sido reaberta pelo reparo do #584 ou ter sido rascunho desde sempre,
        // com a comparação criada sobre ele (#678). A comparação foi concluída
        // em 2026-07-14, com vereditos, e apagar a atribuição destruiria esse
        // trabalho; nos dois casos o desfecho é a pesquisadora completar os
        // campos e reenviar, e a entrada sai quando a codificação for reenviada.
        ["eb5354a8-7ad0-43df-9a7d-defafae96d87", "NT-2068-DF"],
        ["ecf1ebea-1fd5-4209-9476-e7874a92cfee", "NT-394707560-SP"], // falta q12_mencao_parecer_conitec
        ["f5d9ae1d-abaa-4013-a503-be51dd5a1392", "NT-518505064-SP"], // falta q12_mencao_parecer_conitec
      ]);
      const [active, comparisons, humanLatest] = await Promise.all([
        activeDocIds(),
        fetchAll<{ id: string; document_id: string }>(
          "assignments",
          "id, document_id",
          (q) => q.eq("type", "comparacao"),
        ),
        fetchAll<{ document_id: string; is_partial: boolean | null }>(
          "responses",
          "document_id, is_partial",
          (q) => q.eq("respondent_type", "humano").eq("is_latest", true),
        ),
      ]);
      return draftBackedComparisonViolations({
        comparisons,
        activeDocIds: active,
        humanLatest,
        exceptions: REOPENED_FOR_RECODING,
      });
    },
  },
  {
    name: "versao-carimbada-tem-hash-da-propria-epoca",
    motivation:
      "família #529/#573 (medição #574/#579): antes do #573, o auto-save promovia schema_version_* sem revisão. Sob o critério do #573, carimbar a versão V no save ao vivo exige revisão real sob V — que grava ao menos um hash de V em answer_field_hashes. Uma response live_save cujo carimbo não é sustentado por NENHUM hash da própria época foi promovida por canal que pulou essa regra (ou o log de versões foi reescrito sob os pés dela — também vale investigação)",
    run: async () => {
      const activeDocs = await activeDocIds();
      const projects = await fetchAll<{
        id: string;
        pydantic_fields: PydanticField[] | null;
        schema_version_major: number | null;
        schema_version_minor: number | null;
        schema_version_patch: number | null;
      }>(
        "projects",
        "id, pydantic_fields, schema_version_major, schema_version_minor, schema_version_patch",
      );
      const violations: Violation[] = [];
      for (const p of projects) {
        const fields = p.pydantic_fields ?? [];
        if (fields.length === 0) continue;
        const log = await fetchAll<PersistedLogEntryRow>(
          "schema_change_log",
          "id, field_name, before_value, after_value, created_at, change_type, version_major, version_minor, version_patch",
          (q) => q.eq("project_id", p.id),
        );
        // fetchAll pagina por id; a auditoria de ordem e a síntese do prefixo
        // em buildTimelineFromPersistedVersions exigem ordem (created_at, id).
        log.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
        if (log.length === 0) continue;
        const timeline = buildTimelineFromPersistedVersions(log, fields, {
          major: p.schema_version_major ?? 0,
          minor: p.schema_version_minor ?? 0,
          patch: p.schema_version_patch ?? 0,
        });
        // A timeline inconsistente é achado do projeto, não das responses:
        // reconstruir por cima dela produziria snapshots errados e marcaria em
        // massa linhas honestas — falso positivo, que aqui é o pior resultado.
        if (timeline.status !== "ok") {
          violations.push({ key: p.id, detail: `${timeline.status}: ${timeline.detail}` });
          continue;
        }
        const { hashesByVersion } = timeline;

        // Só `live_save` (actions/responses.ts) carimba a versão como
        // afirmação de revisão real sob ela — é o carimbo que o critério do
        // #573 governa e o único sobre o qual esta invariante tem o que dizer.
        // Os outros três valores de version_inferred_from são inferência
        // retroativa do backfill, e dois deles tornariam a asserção degenerada:
        // `hashes` escolhe a versão MAXIMIZANDO hashes que batem
        // (findBestHashMatch exige score > 0), então nunca pode violar; e
        // `fallback_created_at` é o ramo alcançado justamente porque NENHUMA
        // versão compatível pontuou, então violaria por construção — a
        // condição que ativaria esse falso positivo é rodar o Backfill pela UI
        // num projeto com hashes legados que não batem com versão alguma.
        // `created_at` foi atribuído em bloco pela migration 20260421 a tudo
        // que era NULL, e também não afirma revisão.
        const rows = await fetchAll<{
          id: string;
          document_id: string;
          answer_field_hashes: AnswerFieldHashes | null;
          schema_version_major: number;
          schema_version_minor: number | null;
          schema_version_patch: number | null;
        }>(
          "responses",
          "id, document_id, answer_field_hashes, schema_version_major, schema_version_minor, schema_version_patch",
          (q) =>
            q
              .eq("project_id", p.id)
              .eq("is_latest", true)
              .eq("version_inferred_from", "live_save")
              .not("schema_version_major", "is", null),
        );

        for (const r of rows) {
          // Mesma exclusão de documento soft-deletado das invariantes de
          // fila/status: a cópia excluída do dedup de 2026-06 carrega carimbo e
          // hashes da época e é inerte.
          if (!activeDocs.has(r.document_id)) continue;
          // Sem hash não-nulo não há evidência de época — o sentinela {} das
          // linhas legadas (#528) e mapas só-null ficam fora, não são violação.
          const nonNull = Object.entries(r.answer_field_hashes ?? {}).filter(([, h]) => h !== null);
          if (nonNull.length === 0) continue;
          const stampedKey = `${r.schema_version_major}.${r.schema_version_minor ?? 0}.${r.schema_version_patch ?? 0}`;
          const snap = hashesByVersion.get(stampedKey);
          if (!snap) {
            violations.push({
              key: r.id,
              detail: `carimbo ${stampedKey} não existe na timeline do schema_change_log`,
            });
            continue;
          }
          const epochHashes = nonNull.filter(([name, h]) => snap[name] === h).length;
          if (epochHashes === 0) {
            violations.push({
              key: r.id,
              detail: `carimbo ${stampedKey} sem nenhum hash da própria época (0/${nonNull.length})`,
            });
          }
        }
      }
      return violations;
    },
  },
  {
    name: "arbitragem-contestada-tem-assignment-aberto",
    motivation:
      "a brecha #582: contestação pendente (contesta_llm, final_verdict NULL, superseded NULL) com árbitro designado exige assignment de arbitragem NÃO-concluído do mesmo par — o outbox trocou o DO UPDATE de reabertura por DO NOTHING e a contestação nova ficava gravada mas invisível na fila (a página filtra status <> 'concluido')",
    run: async () => {
      const active = await activeDocIds();
      const [pending, assignments] = await Promise.all([
        fetchAll<{ id: string; document_id: string; arbitrator_id: string }>(
          "field_reviews",
          "id, document_id, arbitrator_id",
          (q) =>
            q
              .eq("self_verdict", "contesta_llm")
              .is("final_verdict", null)
              .is("superseded_at", null)
              .not("arbitrator_id", "is", null),
        ),
        fetchAll<{ document_id: string; user_id: string; status: string | null }>(
          "assignments",
          "document_id, user_id, status",
          (q) => q.eq("type", "arbitragem"),
        ),
      ]);
      const statusOf = new Map(assignments.map((a) => [`${a.document_id}|${a.user_id}`, a.status]));
      return pending
        .filter((fr) => {
          if (!active.has(fr.document_id)) return false;
          const st = statusOf.get(`${fr.document_id}|${fr.arbitrator_id}`);
          return st === undefined || st === "concluido";
        })
        .map((fr) => ({
          key: fr.id,
          detail: `contestação pendente com assignment ${statusOf.get(`${fr.document_id}|${fr.arbitrator_id}`) === "concluido" ? "'concluido'" : "INEXISTENTE"} (doc ${fr.document_id}, árbitro ${fr.arbitrator_id})`,
        }));
    },
  },
  {
    name: "arbitragem-aberta-tem-contestacao-pendente",
    motivation:
      "inversa da anterior (invariantes nascem em pares): assignment de arbitragem aberto em doc ativo sem NENHUMA contestação pendente daquele árbitro é fila fantasma — o árbitro vê o doc na fila, abre, e não há nada a decidir; denunciaria fecho perdido ou rotação de ciclo que resetou arbitrator_id sem sincronizar o assignment",
    run: async () => {
      const active = await activeDocIds();
      const [assignments, pending] = await Promise.all([
        fetchAll<{ id: string; document_id: string; user_id: string; status: string | null }>(
          "assignments",
          "id, document_id, user_id, status",
          (q) => q.eq("type", "arbitragem"),
        ),
        fetchAll<{ document_id: string; arbitrator_id: string }>(
          "field_reviews",
          "document_id, arbitrator_id",
          (q) =>
            q
              .eq("self_verdict", "contesta_llm")
              .is("final_verdict", null)
              .is("superseded_at", null)
              .not("arbitrator_id", "is", null),
        ),
      ]);
      const hasPending = new Set(pending.map((fr) => `${fr.document_id}|${fr.arbitrator_id}`));
      // inclui status NULL, como a invariante de comparação ativa
      return assignments
        .filter(
          (a) =>
            a.status !== "concluido" &&
            active.has(a.document_id) &&
            !hasPending.has(`${a.document_id}|${a.user_id}`),
        )
        .map((a) => ({
          key: a.id,
          detail: `assignment de arbitragem aberto sem contestação pendente (doc ${a.document_id}, árbitro ${a.user_id})`,
        }));
    },
  },
  {
    name: "submetida-mas-incompleta",
    motivation:
      "inversa fina de 'codificacao-completa-marcada-pendente' (causa (d) da auditoria de 2026-07-23): response submetida (is_partial=false) que NÃO passa na régua real do produto (isCodingComplete staleness-aware) indica canal de escrita que pulou o gate de submit — o guard existe desde 61412dc, mas nenhum estado o assere. Responses com proveniência legacy (answer_field_hashes null/{}) ficam fora: sem o mapa não dá para saber sob qual schema foram codificadas, e cobrá-las pelo schema atual fabricaria falso positivo. O corte temporal do legado recarimbado (#520) saiu em 2026-07-24, junto com o reparo que o justificava: chaves recarimbadas removidas por prova de nascimento no schema_change_log, parciais mal rotuladas rebaixadas a is_partial=true e codificações com valor perdido reabertas para recodificação — ver o desfecho da issue #584",
    run: async () => {
      const active = await activeDocIds();
      const [projects, responses] = await Promise.all([
        fetchAll<{ id: string; pydantic_fields: PydanticField[] | null }>("projects", "id, pydantic_fields"),
        fetchAll<{ id: string; project_id: string; document_id: string; respondent_id: string | null }>(
          "responses",
          "id, project_id, document_id, respondent_id",
          (q) =>
            q
              .eq("respondent_type", "humano")
              .eq("is_latest", true)
              .eq("is_partial", false),
        ),
      ]);
      const fieldsOf = new Map(projects.map((p) => [p.id, p.pydantic_fields ?? []]));
      const candidates = responses.filter(
        (r) => active.has(r.document_id) && (fieldsOf.get(r.project_id) ?? []).length > 0,
      );

      // Mesmo fetch em 2 fases (e mesmo teto de 100 ids/lote) da invariante
      // 'codificacao-completa-marcada-pendente' — ver o comentário de lá.
      const CHUNK = 100;
      const violations: Violation[] = [];
      for (let i = 0; i < candidates.length; i += CHUNK) {
        const ids = candidates.slice(i, i + CHUNK).map((c) => c.id);
        const { data, error } = await supabase
          .from("responses")
          .select("id, project_id, document_id, respondent_id, answers, answer_field_hashes")
          .in("id", ids);
        if (error) throw new Error(`responses(lote de ${ids.length}): ${error.message}`);
        for (const row of data ?? []) {
          const hashes = row.answer_field_hashes as AnswerFieldHashes | null;
          if (!hashes || Object.keys(hashes).length === 0) continue; // sentinela legacy
          const fields = fieldsOf.get(row.project_id as string) ?? [];
          if (
            !isCodingComplete(fields, (row.answers ?? {}) as Record<string, unknown>, hashes)
          ) {
            violations.push({
              key: row.id as string,
              detail: `submetida (is_partial=false) mas incompleta pela régua do produto (doc ${row.document_id}, user ${row.respondent_id})`,
            });
          }
        }
      }
      return violations;
    },
  },
  {
    name: "equivalencia-de-valor-na-versao-atual-da-pergunta",
    motivation:
      "a equivalência \"=\" é de VALOR dentro da versão da pergunta (value_equivalences, 20261112120000): ela vale enquanto o hash gravado for o hash atual do campo, e o save do schema (archive_question_changed_field_reviews) leva ao histórico toda equivalência cujo campo saiu do schema ou mudou de hash. Equivalência operacional com campo inexistente ou hash diferente = save que escapou do gatilho (ex.: escrita com session_replication_role = replica) ou guarda dropada por migration futura. A leitura em TS já a ignora (currentValueEquivalences), então o FAIL não muda tela — mas o banco ficou incoerente e o próximo save a arquivará e reenfileirará documentos",
    run: async () => {
      const [equivalences, projects] = await Promise.all([
        fetchAll<{ id: string; project_id: string; field_name: string; field_hash: string }>(
          "value_equivalences",
          "id, project_id, field_name, field_hash",
        ),
        fetchAll<{ id: string; pydantic_fields: PydanticField[] | null }>("projects", "id, pydantic_fields"),
      ]);
      const hashOf = new Map<string, string | undefined>();
      for (const project of projects) {
        for (const field of project.pydantic_fields ?? []) {
          hashOf.set(`${project.id}:${field.name}`, field.hash);
        }
      }
      const violations: Violation[] = [];
      for (const equivalence of equivalences) {
        const key = `${equivalence.project_id}:${equivalence.field_name}`;
        if (!hashOf.has(key)) {
          violations.push({
            key: equivalence.id,
            detail: `campo '${equivalence.field_name}' não está no schema do projeto ${equivalence.project_id}`,
          });
        } else if (hashOf.get(key) !== equivalence.field_hash) {
          violations.push({
            key: equivalence.id,
            detail: `campo '${equivalence.field_name}' tem hash ${hashOf.get(key) ?? "AUSENTE"}, a equivalência é de ${equivalence.field_hash}`,
          });
        }
      }
      return violations;
    },
  },
  {
    name: "answer-field-hashes-do-universo-do-projeto",
    motivation:
      "versão fraca-mas-honesta da causa (c) (recarimbo #520): todo hash em answer_field_hashes deve ser derivável do schema do projeto — campos atuais ou qualquer versão registrada em schema_change_log, seja lado completo (before/after) ou versão reconstruída aplicando as entradas parciais sobre o último lado completo (#777). Hash fora do universo = mapa estampado com conteúdo que nunca existiu no projeto (corrupção, cruzamento de projeto, ou re-stamp com conteúdo errado). LIMITE DOCUMENTADO: o estado exato do #520 (recarimbo com hashes do schema corrente) é indistinguível de revisão per-campo legítima — a garantia contra ele é o write path (#528/#573/#575) e seus testes, não esta invariante. Também valida o shape (12 hex minúsculos). A allowlist enumera os 6 hashes de versões do Zolgensma anteriores à criação do schema_change_log (2026-04-01), fora do universo reconstruível por definição (triagem de 2026-07-23)",
    run: async () => {
      // Versões de campo editadas antes de o schema_change_log existir não são
      // reconstruíveis — allowlist explícita e datada, não baseline silencioso.
      // Todos do projeto Zolgensma 0c6394da; campo ainda existe com hash novo.
      const PRE_LOG_LEGACY_HASHES = new Set([
        "ecbb97ef88f7", // q12_mencao_parecer_conitec (34 responses)
        "0dba9f18145a", // q6_data_nascimento_paciente (30)
        "06a656f50dcf", // q25_conclusao_evidencias (27)
        "ed1026407a89", // q21_relatorio_recomenda (7)
        "56e24ccd8992", // q25_conclusao_evidencias, outra versão (7)
        "8ec4b5335e4a", // q9_indicacao_conforme_anvisa (7)
      ]);
      const [projects, log] = await Promise.all([
        fetchAll<{ id: string; pydantic_fields: PydanticField[] | null }>("projects", "id, pydantic_fields"),
        fetchAll<FieldChangeLogRow & { project_id: string }>(
          "schema_change_log",
          "id, project_id, field_name, before_value, after_value, created_at",
        ),
      ]);

      const hashOf = (f: Partial<PydanticField> | null): string | null => {
        if (!f || typeof f.name !== "string" || typeof f.type !== "string") return null;
        return computeFieldHash(
          f.name,
          f.type,
          f.options ?? null,
          f.description ?? "",
          f.question_revision,
        );
      };
      const universe = new Map<string, Set<string>>();
      const add = (projectId: string, hash: string | null) => {
        if (!hash) return;
        universe.set(projectId, (universe.get(projectId) ?? new Set()).add(hash));
      };
      for (const p of projects) for (const f of p.pydantic_fields ?? []) add(p.id, hashOf(f));
      // Além dos lados completos, as versões que o log só registra como
      // entrada parcial (a versão de 6 minutos de #777 carregava um hash que só
      // existe reconstruído).
      const logByProject = new Map<string, FieldChangeLogRow[]>();
      for (const entry of log) {
        const entries = logByProject.get(entry.project_id) ?? [];
        entries.push(entry);
        logByProject.set(entry.project_id, entries);
      }
      for (const [projectId, entries] of logByProject) {
        for (const hash of fieldHashesFromChangeLog(entries)) add(projectId, hash);
      }

      const responses = await fetchAll<{
        id: string;
        project_id: string;
        answer_field_hashes: Record<string, unknown> | null;
      }>(
        "responses",
        "id, project_id, answer_field_hashes",
        (q) => q.eq("is_latest", true).not("answer_field_hashes", "is", null),
      );
      const violations: Violation[] = [];
      for (const r of responses) {
        const entries = Object.entries(r.answer_field_hashes ?? {});
        if (entries.length === 0) continue; // sentinela legacy {}
        const known = universe.get(r.project_id) ?? new Set();
        for (const [field, hash] of entries) {
          if (typeof hash !== "string" || !/^[0-9a-f]{12}$/.test(hash)) {
            violations.push({
              key: r.id,
              detail: `hash malformado em '${field}': ${JSON.stringify(hash)}`,
            });
          } else if (!known.has(hash) && !PRE_LOG_LEGACY_HASHES.has(hash)) {
            violations.push({
              key: r.id,
              detail: `hash de '${field}' (${hash}) fora do universo do projeto ${r.project_id}`,
            });
          }
        }
      }
      return violations;
    },
  },
  {
    name: "arbitragem-perdida-exige-sugestao",
    motivation:
      "regra de fluxo da migration 20260513000001: final_verdict='llm' (humano perdeu) exige question_improvement_suggestion; violação = canal de escrita pulando a regra da UI (família 'regra duplicada por fronteira', #486)",
    run: async () => {
      const rows = await fetchAll<{ id: string; question_improvement_suggestion: string | null }>(
        "field_reviews",
        "id, question_improvement_suggestion",
        (q) => q.eq("final_verdict", "llm"),
      );
      return rows
        .filter((r) => !r.question_improvement_suggestion?.trim())
        .map((r) => ({ key: r.id, detail: "final_verdict=llm sem question_improvement_suggestion" }));
    },
  },
  {
    name: "review-verdict-do-campo-declarado",
    motivation:
      "#613: card do campo ANTERIOR sobrevivia à troca de campo e o clique gravava aquele valor no campo atual — 2 casos provados em 1.016 reviews com chosen_response_id. A régua é a `response_snapshot`, gravada no MESMO closure que decide `field_name`: se o veredito não bate com o que a tela mostrava para a resposta escolhida, e o valor pertence a outro campo dela, a decisão foi tomada num campo e gravada em outro. As violações conhecidas em 2026-07-27 estão rastreadas na #623; elas NÃO são resíduo antigo — foram gravadas no mesmo dia, com o defeito ainda ativo em produção, então uma contagem que SOBE aqui é sinal de que a causa voltou",
    run: async () => {
      const [reviews, projects] = await Promise.all([
        fetchAll<ReviewVerdictRow>(
          "reviews",
          "id, project_id, field_name, verdict, chosen_response_id",
          (q) => q.not("chosen_response_id", "is", null),
        ),
        fetchAll<{ id: string; pydantic_fields: PydanticField[] | null }>(
          "projects",
          "id, pydantic_fields",
        ),
      ]);
      const fieldsOf = new Map(projects.map((p) => [p.id, p.pydantic_fields ?? []]));

      // `answers` é JSONB da codificação inteira: buscar só as respostas de fato
      // ESCOLHIDAS por algum veredito faz o custo escalar com `reviews`, não com
      // o corpus de `responses` (mesmo motivo da fase 2 abaixo).
      const chosenIds = [
        ...new Set(reviews.map((rv) => rv.chosen_response_id!)),
      ];
      const answersOf = new Map<string, Record<string, unknown>>();
      for (const row of await fetchByIds<{
        id: string;
        answers: Record<string, unknown> | null;
      }>("responses", "id, answers", chosenIds)) {
        answersOf.set(row.id, row.answers ?? {});
      }

      // Fase 1 (metadados): candidato = divergência crua num campo `single` com
      // opções. O recorte por TIPO é o que exclui as duas famílias de ruído
      // medidas em 2026-07-27 sobre produção — 196 casos de subcampo (família
      // #607) e 11 de data/texto reformatados, nenhum deles campo trocado.
      const candidates = reviews.filter((rv) => {
        if (rv.verdict === "ambiguo" || rv.verdict === "pular") return false;
        const t = rv.verdict.trim();
        if (t.startsWith("[") || t.startsWith("{")) return false;
        const field = fieldsOf
          .get(rv.project_id)
          ?.find((f) => f.name === rv.field_name);
        if (!field || field.type !== "single" || !field.options?.length) return false;
        const answers = answersOf.get(rv.chosen_response_id!);
        if (!answers) return false; // coberto por review-chosen-response-do-mesmo-documento
        return (
          normalizeForComparison(rv.verdict) !==
          normalizeForComparison(answers[rv.field_name])
        );
      });

      // Fase 2: `response_snapshot` é JSONB volumoso — só dos candidatos.
      const snapshotOf = new Map<string, unknown>();
      for (const row of await fetchByIds<{ id: string; response_snapshot: unknown }>(
        "reviews",
        "id, response_snapshot",
        candidates.map((c) => c.id),
      )) {
        snapshotOf.set(row.id, row.response_snapshot);
      }

      const violations: Violation[] = [];
      for (const rv of candidates) {
        const snap = snapshotOf.get(rv.id);
        // Sem snapshot (review anterior à migration 20260401210000) o caso é
        // NÃO AVALIÁVEL, não violação: sem a régua do instante do veredito, uma
        // recodificação posterior é explicação igualmente suficiente. Medido:
        // os 2 casos de 2026-03-27 que a #613 listava caem aqui, e as respostas
        // que eles escolheram foram editadas em 2026-06-17 — quase três meses
        // depois. A cobertura dessa faixa é a invariante inversa abaixo.
        if (!Array.isArray(snap)) continue;
        const entry = (snap as { id?: string; answer?: unknown }[]).find(
          (e) => e?.id === rv.chosen_response_id,
        );
        if (!entry) continue;
        // Bate com o que a tela mostrava: a codificação mudou DEPOIS do
        // veredito (família #607). O veredito estava certo quando foi dado.
        if (normalizeForComparison(rv.verdict) === normalizeForComparison(entry.answer)) {
          continue;
        }
        // Discriminador: o valor pertence a OUTRO campo da MESMA resposta.
        //
        // NÃO morde hoje — medido por mutação em 2026-07-27: remover esta
        // conjunção mantém as mesmas 2 violações. A razão é de construção do
        // produtor: a resposta customizada ("Nenhuma correta" + texto livre)
        // grava `chosen_response_id = null` (voto sempre carrega o id; custom
        // nunca), então o filtro `not.is.null` lá em cima já a excluiu.
        //
        // Fica assim mesmo, com a condição de ativação nomeada: passa a importar
        // quando o veredito for um valor de EXIBIÇÃO que não é igual a nenhuma
        // resposta crua — caso de `confirmEquivalentVerdict`, que grava o
        // `displayAnswer` formatado do grupo gabarito. Hoje isso não diverge em
        // campo `single` (formatação é identidade para string), mas passaria a
        // divergir se a formatação de `single` mudar. Sem esta conjunção, essa
        // mudança de formatação faria a invariante acusar o projeto inteiro.
        const answers = answersOf.get(rv.chosen_response_id!) ?? {};
        const dono = Object.keys(answers).find(
          (k) =>
            k !== rv.field_name &&
            normalizeForComparison(answers[k]) === normalizeForComparison(rv.verdict),
        );
        if (!dono) continue;
        violations.push({
          key: rv.id,
          detail: `veredito de '${rv.field_name}' vale ${JSON.stringify(rv.verdict)}, que pertence a '${dono}' na resposta escolhida`,
        });
      }
      return violations;
    },
  },
  {
    name: "review-com-escolha-tem-snapshot-da-escolhida",
    motivation:
      "inversa da anterior: sem uma entry da resposta escolhida em `response_snapshot`, o par (escolha, veredito) é INAUDITÁVEL — a regra acima não tem régua e passa em silêncio. Ausência aqui significa gravação por canal que não passa pelo `submitVerdict` do produto. Medido em 2026-07-27: 0 em 970 reviews posteriores ao corte",
    run: async () => {
      // Corte = migration 20260401210000_review_response_snapshot.sql. Reviews
      // anteriores não têm a coluna preenchida por construção (46 hoje).
      const CUTOFF = "2026-04-02T00:00:00Z";
      const rows = await fetchAll<{
        id: string;
        created_at: string;
        chosen_response_id: string | null;
        response_snapshot: unknown;
      }>("reviews", "id, created_at, chosen_response_id, response_snapshot", (q) =>
        q.not("chosen_response_id", "is", null).gte("created_at", CUTOFF),
      );
      return rows
        .filter((rv) => {
          const snap = rv.response_snapshot;
          if (!Array.isArray(snap)) return true;
          return !(snap as { id?: string }[]).some((e) => e?.id === rv.chosen_response_id);
        })
        .map((rv) => ({
          key: rv.id,
          detail: `review de ${rv.created_at.slice(0, 10)} escolheu ${rv.chosen_response_id} mas o snapshot não tem entry dessa resposta`,
        }));
    },
  },
  {
    name: "outbox-de-auto-revisao-drena",
    motivation:
      "#670: a fila de reconciliação não tem limite de tentativas, TTL nem dead-letter — request que o worker não consegue satisfazer envelhece para sempre com o backoff no teto de 1h, e nada denuncia (o outcome `deferred` não conta como `failed`, e a rota interna só devolve 503 em `failed`). Foi assim que 25 linhas insatisfazíveis passaram dias em retry silencioso no Zolgensma-Judiciário. Com o produtor corrigido, toda request é satisfazível, então FAIL aqui deixou de significar 'estado impossível' e passa a significar CONSUMIDOR parado: worker morto, segredo rotacionado, ou reconcile_auto_review_cycles falhando em série",
    run: async () => {
      // Os dois limiares medem coisas diferentes e nenhum cobre o outro.
      // `attempt_count` pega o loop rápido: o backoff é 5s, 10s, 20s..., então 5
      // tentativas ≈ 2,5 min de falha contínua — alto o bastante para não morder
      // um erro transitório isolado (a RPC rejeita input stale por desenho, e
      // uma rejeição sozinha é normal sob edição concorrente). `requested_at`
      // pega o caso em que ninguém sequer TENTA: worker parado não incrementa
      // attempt_count, e a linha ficaria invisível para o primeiro limiar.
      //
      // Cuidado ao ler o número: `requested_at` e `attempt_count` são zerados
      // pelo ON CONFLICT DO UPDATE do trigger a cada nova submissão humana no
      // mesmo documento. Não medem a idade da fila — medem quanto tempo faz que
      // o último evento sujo daquele documento está sem drenar, que é o que
      // interessa aqui.
      const MAX_ATTEMPTS = 5;
      const MAX_IDADE_MS = 6 * 60 * 60 * 1000;
      const rows = await fetchAll<{
        document_id: string;
        project_id: string;
        attempt_count: number;
        requested_at: string;
        last_error: string | null;
      }>(
        "auto_review_reconciliation_requests",
        "document_id, project_id, attempt_count, requested_at, last_error",
        undefined,
        "document_id",
      );
      const corte = Date.now() - MAX_IDADE_MS;
      return rows
        .filter((r) => r.attempt_count >= MAX_ATTEMPTS || Date.parse(r.requested_at) < corte)
        .map((r) => ({
          key: r.document_id,
          detail: `${r.attempt_count} tentativa(s) desde ${r.requested_at} (projeto ${r.project_id}): ${r.last_error ?? "nenhuma tentativa registrada"}`,
        }));
    },
  },
  {
    name: "divergencia-de-auto-revisao-tem-ciclo-ou-request",
    motivation:
      "#683, inversa da anterior: aquela pega a fila que não drena, esta pega o trabalho que sumiu. Em projeto auto_review_llm, documento ativo cujo replay do reconciliador (computeBacklogRows com as equivalências de valor) dá divergência humano×LLM num campo sem ciclo operacional em field_reviews para o (documento, campo) e sem request pendente para a geração LLM corrente. Nesse estado final_answers não acha ciclo e exporta a resposta do LLM como 'consenso'. FAIL = algum caminho deixou de reenfileirar quando devia (inclusive a premissa do #670 de que nada se perde sem LLM), o ACK apagou um reenfileiramento (#682), a RPC recusou criar o ciclo, ou o projeto entrou em auto_review_llm com codificações já feitas e ninguém usou 'Regenerar backlog'. Regra em lib/auto-review-coverage.ts",
    run: async () => {
      const projects = await fetchAll<{ id: string; pydantic_fields: PydanticField[] | null }>(
        "projects",
        "id, pydantic_fields",
        (q) => q.eq("automation_mode", "auto_review_llm"),
      );
      if (projects.length === 0) return [];
      const projectIds = projects.map((p) => p.id);
      const inProjects = (q: UntypedSelectBuilder) => q.in("project_id", projectIds);

      // Fase 1 (metadados leves): respostas correntes e completas, membros e
      // documentos ativos dos projetos em auto-revisão, para saber de quem
      // buscar `answers`.
      const [documents, responses, members, equivalences] = await Promise.all([
        fetchAll<{ id: string }>("documents", "id", (q) => inProjects(q).is("excluded_at", null)),
        fetchAll<CoverageResponseMeta>(
          "responses",
          "id, project_id, document_id, respondent_type, respondent_id",
          (q) => inProjects(q).eq("is_latest", true).eq("is_partial", false),
        ),
        fetchAll<{ project_id: string; user_id: string }>("project_members", "project_id, user_id", inProjects),
        fetchAll<ValueEquivalence & { project_id: string }>(
          "value_equivalences",
          `project_id, ${VALUE_EQUIVALENCE_SELECT}`,
          inProjects,
        ),
      ]);
      const membersOf = new Map(
        [...groupBy(members, (m) => m.project_id)].map(([id, rows]) => [id, new Set(rows.map((m) => m.user_id))]),
      );
      const candidates = autoReviewCoverageCandidates(responses, new Set(documents.map((d) => d.id)), membersOf);

      // Fase 2 (campos pesados só dos candidatos) e o replay.
      const heavyOf = new Map(
        (await fetchByIds<{ id: string; answers: Record<string, unknown> | null; answer_field_hashes: AnswerFieldHashes }>(
          "responses",
          "id, answers, answer_field_hashes",
          candidates.flatMap((c) => [c.llm, ...c.humans].map((r) => r.id)),
        )).map((r) => [r.id, r]),
      );
      const withAnswers = (r: CoverageResponseMeta) => {
        const heavy = heavyOf.get(r.id);
        if (!heavy) throw new Error(`responses(${r.id}): sumiu entre as duas fases`);
        return { id: r.id, document_id: r.document_id, answers: heavy.answers ?? {}, answer_field_hashes: heavy.answer_field_hashes };
      };
      const candidatesOf = groupBy(candidates, (c) => c.llm.project_id);
      const equivalencesOf = groupBy(equivalences, (e) => e.project_id);
      const divergences = projects.flatMap((project) => {
        const docs = candidatesOf.get(project.id) ?? [];
        return autoReviewDivergences({
          projectId: project.id,
          fields: project.pydantic_fields ?? [],
          humans: docs.flatMap((c) => c.humans.map((h) => ({ ...withAnswers(h), respondent_id: h.respondent_id }))),
          llmByDocId: new Map(docs.map((c) => [c.llm.document_id, withAnswers(c.llm)])),
          equivalencesByField: groupValueEquivalencesByField(equivalencesOf.get(project.id)),
        });
      });

      // Outbox e ciclos só dos documentos divergentes, lidos DEPOIS das
      // respostas e nesta ordem, para não fabricar falso positivo com o dreno
      // correndo: o save grava resposta e request na mesma transação, e o
      // worker grava os ciclos antes de apagar a request. Uma request que
      // existia quando as respostas foram lidas ou ainda aparece, ou já foi
      // apagada, e aí os ciclos gravados antes do ACK aparecem. Sobra o caso de
      // um save novo e um dreno completo depois da fase 2, que some na execução
      // seguinte. Ler por documento, e não a tabela paginada, também evita o
      // salto de página: o worker apaga ciclos e troca o `id` dos que rotaciona.
      const divergentDocs = [...new Set(divergences.map((d) => d.documentId))];
      // Mesmo teto de URL do `fetchByIds`; aqui com paginação dentro do lote,
      // porque 100 documentos podem ter mais de 1000 ciclos.
      const CHUNK = 100;
      const inDivergentDocs = async <T,>(
        table: string,
        columns: string,
        filter?: (q: UntypedSelectBuilder) => UntypedSelectBuilder,
        orderColumn?: string,
      ) => {
        const batches = [];
        for (let i = 0; i < divergentDocs.length; i += CHUNK) batches.push(divergentDocs.slice(i, i + CHUNK));
        const pages = await Promise.all(
          batches.map((batch) =>
            fetchAll<T>(table, columns, (q) => (filter ? filter(q.in("document_id", batch)) : q.in("document_id", batch)), orderColumn),
          ),
        );
        return pages.flat();
      };
      const pendingLlmOf = new Map(
        (await inDivergentDocs<{ document_id: string; llm_response_id: string }>(
          "auto_review_reconciliation_requests",
          "document_id, llm_response_id",
          undefined,
          "document_id",
        )).map((r) => [r.document_id, r.llm_response_id]),
      );
      const openCycles = new Set(
        (await inDivergentDocs<{ document_id: string; field_name: string }>(
          "field_reviews",
          "document_id, field_name",
          (q) => q.is("superseded_at", null),
        )).map((c) => coverageKey(c.document_id, c.field_name)),
      );

      return autoReviewCoverageViolations({ divergences, openCycles, pendingLlmOf });
    },
  },
];

invariants.push(
  {
    name: "decisao-aplicada-tem-fonte-valida",
    motivation:
      "#758: decisão do LLM Insights que depende do veredito de origem (Ambos corretos, Em discussão) só vale enquanto ele vale. `read_error_resolutions` a derruba quando `review_is_valid` (SQL) reprova a fonte; o veredito de Gabarito, export e fila vale pela cópia TS (`reviewIsValid`). FAIL aqui = a fonte é inválida pela regra do produto e o banco ainda a aceita, logo a decisão continuaria aplicada ao gabarito sobre um veredito dado para outra versão da pergunta",
    run: async () =>
      (await sourceDependentDecisions())
        .filter((d) => !d.tsValid && d.sqlValid)
        .map((d) => ({
          key: d.decision.id,
          detail: `decisão '${d.decision.decision}' em ${d.decision.document_id}/${d.decision.field_name}: fonte ${d.sourceId} inválida pela regra TS, válida para o banco`,
        })),
  },
  {
    name: "fonte-valida-mantem-decisao-aplicada",
    motivation:
      "inversa da anterior: fonte válida pela regra do produto que o banco reprova derrubaria do gabarito uma decisão legítima, em silêncio (o revisor veria 'Fontes alteradas' sem nada ter mudado). FAIL = as duas cópias da regra divergem no sentido oposto",
    run: async () =>
      (await sourceDependentDecisions())
        .filter((d) => d.tsValid && !d.sqlValid)
        .map((d) => ({
          key: d.decision.id,
          detail: `decisão '${d.decision.decision}' em ${d.decision.document_id}/${d.decision.field_name}: fonte ${d.sourceId} válida pela regra TS, inválida para o banco`,
        })),
  },
);

invariants.push(
  {
    name: "ciclo-operacional-e-da-pergunta-atual",
    motivation:
      "o save do schema encerra, na mesma transação, todo ciclo de `field_reviews` aberto sob outra versão da pergunta ou de campo renomeado/removido (gatilho archive_judgments_on_question_change), e o reconciliador encerra o que escapar. Ciclo operacional de outra versão fica na fila de auto-revisão e de arbitragem, que não conferem o carimbo. FAIL = caminho de escrita de schema que pulou o gatilho",
    run: async () => {
      const [cycles, projects] = await Promise.all([
        fetchAll<{ id: string; project_id: string; document_id: string; field_name: string; field_hash: string | null }>(
          "field_reviews",
          "id, project_id, document_id, field_name, field_hash",
        ),
        fetchAll<{ id: string; pydantic_fields: PydanticField[] | null }>("projects", "id, pydantic_fields"),
      ]);
      const fieldsOf = new Map(
        projects.map((p) => [p.id, new Map((p.pydantic_fields ?? []).map((f) => [f.name, f]))]),
      );
      return cycles
        .filter((c) => !fieldReviewIsCurrent(c.field_hash, fieldsOf.get(c.project_id)?.get(c.field_name)))
        .map((c) => ({
          key: c.id,
          detail: `ciclo em ${c.document_id}/${c.field_name} carimbado ${c.field_hash}, campo atual ${fieldsOf.get(c.project_id)?.get(c.field_name)?.hash ?? "ausente"}`,
        }));
    },
  },
);

invariants.push(
  {
    name: "ambos-corretos-com-valor-so-com-fonte-divergente",
    motivation:
      "#758: 'Ambos corretos' grava o valor comum só quando o veredito da Comparação diverge da resposta do LLM e os pesquisadores concordam com ela; o valor é a resposta do LLM (ou o branco canônico de condicional). A fila calcula o valor, e o RPC confere fonte, resposta escolhida e valor, mas não lê o texto do veredito. FAIL = valor gravado fora dessa regra: fonte que não é Comparação, veredito que já era a resposta do LLM, ou valor que não é o do LLM",
    run: async () =>
      (await decisionsWithContext()).flatMap((d) => {
        if (d.decision !== "both_correct" || d.approved_value === null || d.approved_value === undefined) return [];
        // Só o que o contexto congelado prova, pela regra da métrica
        // (`verdictMatchesAnswer`). O contexto não guarda os pares "=", e dos
        // demais pesquisadores guarda só o hash das codificações
        // (`cell_answers_hash`), que não se lê de volta; o que depende deles
        // fica de fora de propósito.
        const c = d.context!;
        const field = (c.field_definition ?? {}) as PydanticField;
        const llm = c.llm_value.present ? c.llm_value.value : undefined;
        const verdict = typeof c.source.verdict === "string" ? c.source.verdict : "";
        const verdictIsLlm = c.source.chosen_response_id === c.llm_response_id || verdictMatchesAnswer(field, verdict, llm);
        const fromComparison = c.source.kind === "comparacao";
        const expected = isBlankAnswer(llm) ? (isConditionalField(field) ? blankAnswerFor(field) : undefined) : llm;
        const problem = !fromComparison ? "fonte não é a Comparação"
          : verdictIsLlm ? "o veredito já era a resposta do LLM"
          : expected === undefined ? "LLM em branco fora de pergunta condicional"
          : stableStringify(expected) !== stableStringify(d.approved_value) ? `valor ${JSON.stringify(d.approved_value)} não é o do LLM (${JSON.stringify(expected)})`
          : null;
        return problem ? [{ key: d.id, detail: `${d.document_id}/${d.field_name}: ${problem}` }] : [];
      }),
  },
);

/** Linhas de `reviews` usadas pela invariante de coerência veredito×campo. */
interface ReviewVerdictRow {
  id: string;
  project_id: string;
  field_name: string;
  verdict: string;
  chosen_response_id: string | null;
}

async function main() {
  let failures = 0;
  // No Actions (workflow db-vigia.yml) o log é público, porque o repositório é:
  // lá saem só nome e contagem de cada invariante. Detalhe e mensagem de erro
  // trazem ids, valores de resposta e textos de erro gravados no banco, e se
  // leem rodando o script local.
  const redact = process.env.GITHUB_ACTIONS === "true";
  console.log(`Invariantes contra ${SUPABASE_URL}\n`);
  if (redact) console.log("(detalhes omitidos no Actions; rode `npm run invariants` localmente para vê-los)\n");
  for (const inv of invariants) {
    try {
      const violations = await inv.run();
      if (violations.length === 0) {
        console.log(`PASS  ${inv.name}`);
      } else {
        failures++;
        console.log(`FAIL  ${inv.name} — ${violations.length} violação(ões)`);
        console.log(`      motivação: ${inv.motivation}`);
        if (redact) continue;
        for (const v of violations.slice(0, 10)) console.log(`      - [${v.key}] ${v.detail}`);
        if (violations.length > 10) console.log(`      ... e mais ${violations.length - 10}`);
      }
    } catch (err) {
      failures++;
      console.log(`ERRO  ${inv.name}${redact ? "" : ` — ${err instanceof Error ? err.message : String(err)}`}`);
    }
  }
  console.log(`\n${invariants.length - failures}/${invariants.length} invariantes OK`);
  process.exit(failures > 0 ? 1 : 0);
}

void main();
