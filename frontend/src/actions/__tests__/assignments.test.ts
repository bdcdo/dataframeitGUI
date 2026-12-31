import { describe, it, expect, beforeEach, vi } from "vitest";
import { copyWithRef, loggedLine } from "@/test-utils/error-ref";

// Regressão da issue #182: getLotteryDocStats (path de exibição do dialog de
// sorteio) passa a ler a view agregada `lottery_doc_stats` em vez de fazer
// fetch bruto de responses/assignments do projeto inteiro. O teste trava o
// ganho garantindo que essas tabelas não são mais tocadas nesse path.
import {
  makeFilterAwareSupabaseMock,
  type RpcCall,
  type RpcResult,
  type QueryError,
  type WriteCall,
} from "@/test-utils/supabase-mock";

let tableData: Record<string, unknown[]>;
let queryErrors: Record<string, QueryError>;
let fromCalls: string[];
let writeCalls: WriteCall[];
let rpcCalls: RpcCall[];
let rpcResults: Record<string, RpcResult | RpcResult[]>;
let afterRead: (() => void) | undefined;

vi.mock("next/cache", () => ({
  revalidatePath: () => {},
}));
vi.mock("@/lib/auth", () => ({
  getAuthUser: async () => ({ id: "user-1", isMaster: false }),
  requireCoordinator: async () => ({ ok: true, user: { id: "user-1" } }),
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () => {
    const mock = makeFilterAwareSupabaseMock({
      tableData,
      queryErrors,
      writeCalls,
      rpcCalls,
      rpcResults,
      projectColumns: true,
      afterRead: () => afterRead?.(),
    });
    return {
      ...mock,
      from: (table: string) => {
        fromCalls.push(table);
        return mock.from(table);
      },
    };
  },
}));

import {
  clearPendingAssignments,
  cycleAssignment,
  getLotteryDocStats,
  previewLottery,
  restoreAssignments,
  smartRandomize,
  type LotteryParams,
} from "../assignments";
import { LOTTERY_EMPTY_MESSAGES } from "@/lib/lottery-utils";
import { makeHumanResponse, makeProjectRow } from "@/test-utils/comparison-fixtures";

const ROUND_RESULTS: Record<string, unknown[]> = {
  rounds: [{ id: "round-1", project_id: "p1", label: "Rodada inicial" }],
  lottery_round_work_counts: [],
};

// Resposta do pesquisador, na rodada: `answer` diz se o par diverge.
const coding = (documentId: string, userId: string, answer: string, extra: object = {}) =>
  makeHumanResponse(userId, answer, {
    id: `${documentId}-${userId}`, document_id: documentId, round_id: "round-1", updated_at: "2026-01-01T00:00:00Z", ...extra,
  });

beforeEach(() => {
  tableData = {};
  queryErrors = {};
  fromCalls = [];
  writeCalls = [];
  rpcCalls = [];
  rpcResults = {};
  afterRead = undefined;
});

describe("getLotteryDocStats", () => {
  it("mapeia as linhas da view lottery_doc_stats para LotteryDocStats[]", async () => {
    tableData = {
      ...ROUND_RESULTS,
      lottery_doc_stats: [
          {
            id: "d1", project_id: "p1",
            external_id: "EXT-1",
            title: "Doc 1",
            human_coding_count: 2,
            has_llm_response: true,
            active_codificacao: 1,
            active_comparacao: 0,
            has_assignment_in_current_round: true,
            batch_ids: ["b1", "b2"],
          },
          {
            id: "d2", project_id: "p1",
            external_id: null,
            title: "Doc 2",
            human_coding_count: 0,
            has_llm_response: false,
            active_codificacao: 0,
            active_comparacao: 0,
            has_assignment_in_current_round: false,
            batch_ids: null,
          },
          {
            id: "outside", project_id: "other", external_id: null, title: "Outro projeto",
            human_coding_count: 0, has_llm_response: false, active_codificacao: 0,
            active_comparacao: 0, has_assignment_in_current_round: false, batch_ids: [],
          },
        ],
      assignment_batches: [{ id: "b1", project_id: "p1", round_id: "round-1", label: "Lote 1", created_at: "2026-01-01" }],
      projects: [{ id: "p1", min_responses_for_comparison: 2, automation_mode: "compare_llm", current_round_id: "round-1" }],
    };

    const result = await getLotteryDocStats("p1");

    expect(result.error).toBeUndefined();
    expect(result.docs).toEqual([
      {
        id: "d1",
        externalId: "EXT-1",
        title: "Doc 1",
        humanCodingCount: 2,
        hasLlmResponse: true,
        activeAssignments: { codificacao: 1, comparacao: 0 },
        hasAssignmentInCurrentRound: true,
        batchIds: ["b1", "b2"],
      },
      {
        id: "d2",
        externalId: null,
        title: "Doc 2",
        humanCodingCount: 0,
        hasLlmResponse: false,
        activeAssignments: { codificacao: 0, comparacao: 0 },
        hasAssignmentInCurrentRound: false,
        batchIds: [],
      },
    ]);
    expect(result.minResponsesForComparison).toBe(2);
    expect(result.automationMode).toBe("compare_llm");
    expect(result.currentRoundId).toBe("round-1");
    expect(result.currentRoundLabel).toBe("Rodada inicial");
    expect(result.batches).toEqual([{ id: "b1", label: "Lote 1", createdAt: "2026-01-01" }]);
    expect(result.activeOpenAssignmentCount).toBe(0);
    expect(result.pendingScopeAssignmentCount).toBe(0);
  });

  it("separa trabalho ativo de documentos ainda em revisão de escopo", async () => {
    tableData = {
      ...ROUND_RESULTS,
      lottery_doc_stats: [],
      assignment_batches: [],
      projects: [{ id: "p1", min_responses_for_comparison: 2, automation_mode: null, current_round_id: "round-1" }],
      lottery_round_work_counts: [
          { project_id: "p1", round_id: "round-1", assignment_type: "codificacao", scope_state: "active", open_count: 3 },
          { project_id: "p1", round_id: "round-1", assignment_type: "comparacao", scope_state: "active", open_count: 2 },
          { project_id: "p1", round_id: "round-1", assignment_type: "codificacao", scope_state: "pending_scope", open_count: 4 },
        ],
    };

    const result = await getLotteryDocStats("p1");

    expect(result.error).toBeUndefined();
    expect(result.activeOpenAssignmentCount).toBe(5);
    expect(result.pendingScopeAssignmentCount).toBe(4);
  });

  it("não consulta responses nem assignments crus (regressão da issue #182)", async () => {
    tableData = {
      ...ROUND_RESULTS,
      lottery_doc_stats: [],
      assignment_batches: [],
      projects: [{ id: "p1", min_responses_for_comparison: 2, automation_mode: null, current_round_id: "round-1" }],
    };

    await getLotteryDocStats("p1");

    expect(fromCalls).toContain("lottery_doc_stats");
    expect(fromCalls).toContain("lottery_round_work_counts");
    expect(fromCalls).not.toContain("responses");
    expect(fromCalls).not.toContain("assignments");
  });
});

describe("previewLottery", () => {
  it("caminho feliz: distribui documentos elegíveis a partir da view + assignments brutos", async () => {
    tableData = {
      ...ROUND_RESULTS,
      project_members: [{ project_id: "p1", user_id: "u1" }],
      lottery_doc_stats: [
          {
            id: "d1", project_id: "p1",
            external_id: "EXT-1",
            title: "Doc 1",
            human_coding_count: 0,
            has_llm_response: false,
            active_codificacao: 0,
            active_comparacao: 0,
            has_assignment_in_current_round: false,
            batch_ids: [],
          },
        ],
      assignment_batches: [],
      projects: [{ id: "p1", min_responses_for_comparison: 2, automation_mode: null, current_round_id: "round-1" }],
      assignments: [],
      responses: [],
    };

    const result = await previewLottery({
      projectId: "p1",
      type: "codificacao",
      mode: "append",
      balancing: "round",
      researchersPerDoc: 1,
      participantIds: ["u1"],
    });

    expect(result.error).toBeUndefined();
    expect(result.preview?.totalNew).toBe(1);
    expect(result.preview?.eligibleDocs).toBe(1);
    expect(result.preview?.participants).toEqual([
      { userId: "u1", existing: 0, newDocs: 1 },
    ]);
    expect(fromCalls).toContain("lottery_doc_stats");
    expect(fromCalls).toContain("assignments");
  });

  it("falha fechado quando não consegue ler as atribuições existentes", async () => {
    tableData = {
      ...ROUND_RESULTS,
      project_members: [{ project_id: "p1", user_id: "u1" }],
      lottery_doc_stats: [
          {
            id: "d1", project_id: "p1",
            external_id: null,
            title: "Doc 1",
            human_coding_count: 0,
            has_llm_response: false,
            active_codificacao: 0,
            active_comparacao: 0,
            has_assignment_in_current_round: false,
            batch_ids: [],
          },
        ],
      assignment_batches: [],
      projects: [{ id: "p1", min_responses_for_comparison: 2, automation_mode: null, current_round_id: "round-1" }],
      assignments: [],
      responses: [],
    };
    queryErrors["assignments:select"] = { message: "timeout" };

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await previewLottery({
      projectId: "p1",
      type: "codificacao",
      mode: "append",
      balancing: "round",
      researchersPerDoc: 1,
      participantIds: ["u1"],
    });

    // O contexto e o texto do Postgres vão ao log; o toast recebe a copy (#502).
    expect(result.error).toEqual(
      copyWithRef("Não foi possível calcular a prévia do sorteio. Tente novamente."),
    );
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine("[assignments] prévia do sorteio falhou", {
        message: "Erro ao ler as atribuições existentes do sorteio: timeout",
      }),
    );
    consoleError.mockRestore();
    expect(rpcCalls).toHaveLength(0);
  });

  it("explica quando a capacidade total dos participantes já acabou", async () => {
    tableData = {
      ...ROUND_RESULTS,
      project_members: [{ project_id: "p1", user_id: "u1" }],
      lottery_doc_stats: [
          {
            id: "d1", project_id: "p1",
            external_id: null,
            title: "Doc 1",
            human_coding_count: 0,
            has_llm_response: false,
            active_codificacao: 0,
            active_comparacao: 0,
            has_assignment_in_current_round: false,
            batch_ids: [],
          },
          {
            id: "d2", project_id: "p1",
            external_id: null,
            title: "Doc 2",
            human_coding_count: 1,
            has_llm_response: false,
            active_codificacao: 1,
            active_comparacao: 0,
            has_assignment_in_current_round: true,
            batch_ids: ["b0"],
          },
        ],
      assignment_batches: [],
      projects: [{ id: "p1", min_responses_for_comparison: 2, automation_mode: null, current_round_id: "round-1" }],
      assignments: [
          { document_id: "d2", project_id: "p1", user_id: "u1", status: "concluido", type: "codificacao", round_id: "round-1" },
        ],
      responses: [],
    };

    const result = await previewLottery({
      projectId: "p1",
      type: "codificacao",
      mode: "append",
      balancing: "round",
      researchersPerDoc: 1,
      docsPerResearcher: 1,
      participantIds: ["u1"],
    });

    expect(result.error).toBeUndefined();
    expect(result.preview).toMatchObject({
      totalNew: 0,
      emptyReason: "capacity_exhausted",
      unfilledSlots: 1,
    });
  });

  it("atribuições de documentos fora do escopo não consomem capacidade", async () => {
    tableData = {
      ...ROUND_RESULTS,
      project_members: [{ project_id: "p1", user_id: "u1" }],
      lottery_doc_stats: [
          {
            id: "active-doc", project_id: "p1",
            external_id: null,
            title: "Documento ativo",
            human_coding_count: 0,
            has_llm_response: false,
            active_codificacao: 0,
            active_comparacao: 0,
            has_assignment_in_current_round: false,
            batch_ids: [],
          },
        ],
      assignment_batches: [],
      projects: [{ id: "p1", min_responses_for_comparison: 2, automation_mode: null, current_round_id: "round-1" }],
      assignments: [
          { project_id: "p1", document_id: "excluded-doc", user_id: "u1", status: "em_andamento", type: "codificacao", round_id: "round-1" },
          { project_id: "p1", document_id: "pending-scope-doc", user_id: "u1", status: "pendente", type: "codificacao", round_id: "round-1" },
        ],
      responses: [],
    };

    const result = await previewLottery({
      projectId: "p1",
      type: "codificacao",
      mode: "append",
      balancing: "history",
      researchersPerDoc: 1,
      docsPerResearcher: 1,
      participantIds: ["u1"],
    });

    expect(result.error).toBeUndefined();
    expect(result.preview).toMatchObject({
      totalNew: 1,
      totalPreserved: 0,
      participants: [{ userId: "u1", existing: 0, newDocs: 1 }],
    });
  });
});

// Regressão da issue #490: o sorteio de Comparação herdava o default 2 do
// sorteio de Codificação. A regra é um revisor por documento — o veredito é ato
// de desempate único.
describe("sorteio de comparação: um revisor por documento (#490)", () => {
  // Um doc apto à comparação (2 humanos) e três participantes disponíveis: se o
  // número de revisores fosse honrado, sobrariam candidatos para uma 2ª vaga.
  function comparisonFixture(assignments: unknown[] = []): Record<string, unknown[]> {
    return {
      ...ROUND_RESULTS,
      project_members: [{ project_id: "p1", user_id: "u1" }, { project_id: "p1", user_id: "u2" }, { project_id: "p1", user_id: "u3" }],
      lottery_doc_stats: [
          {
            id: "d1", project_id: "p1",
            external_id: "EXT-1",
            title: "Doc 1",
            human_coding_count: 2,
            has_llm_response: false,
            active_codificacao: 0,
            active_comparacao: 0,
            has_assignment_in_current_round: true,
            batch_ids: [],
          },
        ],
      assignment_batches: [],
      projects: [makeProjectRow({ automation_mode: null, current_round_id: "round-1", schema_revision: 3 })],
      assignments,
      responses: [coding("d1", "x1", "sim"), coding("d1", "x2", "não")],
    };
  }

  it("recusa researchersPerDoc forjado no payload de comparação antes de consultar o banco", async () => {
    tableData = comparisonFixture();

    const result = await previewLottery({
      projectId: "p1",
      type: "comparacao",
      mode: "append",
      balancing: "round",
      // A união discriminada proíbe este campo no braço "comparacao": o cast é
      // o teste da validação runtime na fronteira da Server Action.
      researchersPerDoc: 2,
      participantIds: ["u1", "u2", "u3"],
    } as unknown as LotteryParams);

    expect(result.error).toContain("Configuração do sorteio inválida");
    expect(fromCalls).toHaveLength(0);
    expect(rpcCalls).toHaveLength(0);
  });

  it("comparação nunca sorteia o codificador do próprio documento", async () => {
    // Espelho do trigger enforce_comparison_assignment_actor (20260716160100):
    // resposta humana is_latest veta o par no sorteio manual — sem o veto, o
    // RPC transacional abortaria o lote inteiro com 23514.
    tableData = {
      ...comparisonFixture(),
      responses: [
          coding("d1", "u1", "sim"),
          coding("d1", "u2", "não"),
        ],
    };

    const result = await previewLottery({
      projectId: "p1",
      type: "comparacao",
      mode: "append",
      balancing: "round",
      participantIds: ["u1", "u2", "u3"],
    } as unknown as LotteryParams);

    expect(result.error).toBeUndefined();
    expect(result.preview?.totalNew).toBe(1);
    expect(
      result.preview?.participants.find((p) => p.newDocs > 0)?.userId,
    ).toBe("u3");
  });

  it("codificação continua honrando dois pesquisadores por documento", async () => {
    tableData = comparisonFixture();

    const result = await previewLottery({
      projectId: "p1",
      type: "codificacao",
      mode: "append",
      balancing: "round",
      researchersPerDoc: 2,
      participantIds: ["u1", "u2", "u3"],
    });

    expect(result.error).toBeUndefined();
    expect(result.preview?.totalNew).toBe(2);
  });

  it("documento com comparação CONCLUÍDA volta a ser sorteável, mas não para quem já comparou", async () => {
    // Concluída não ocupa a vaga (é o que permite a re-rodada por versão de
    // schema); o par continua bloqueado pelo preservedSet.
    tableData = comparisonFixture([
      { document_id: "d1", project_id: "p1", user_id: "u1", status: "concluido", type: "comparacao" },
    ]);

    const result = await previewLottery({
      projectId: "p1",
      type: "comparacao",
      mode: "append",
      balancing: "round",
      participantIds: ["u1", "u2", "u3"],
    });

    expect(result.error).toBeUndefined();
    expect(result.preview?.totalNew).toBe(1);
    const sorteado = result.preview?.participants.find((p) => p.newDocs > 0);
    expect(sorteado?.userId).not.toBe("u1");
  });

  it("documento com comparação PENDENTE não recebe um segundo revisor", async () => {
    tableData = comparisonFixture([
      { document_id: "d1", project_id: "p1", user_id: "u1", status: "pendente", type: "comparacao" },
    ]);

    const result = await previewLottery({
      projectId: "p1",
      type: "comparacao",
      mode: "append",
      balancing: "round",
      participantIds: ["u1", "u2", "u3"],
    });

    // O documento passa nos filtros (o coordenador não filtrou nada), mas a vaga
    // está ocupada pela comparação ativa: a prévia mostra zero elegíveis em vez
    // de arranjar um segundo revisor.
    expect(result.error).toBeUndefined();
    expect(result.preview?.eligibleDocs).toBe(0);
    expect(result.preview?.totalNew).toBe(0);
    expect(result.preview?.emptyReason).toBe("all_slots_filled");
  });

  it("não chama a RPC quando todas as vagas já estão ocupadas", async () => {
    tableData = comparisonFixture([
      { document_id: "d1", project_id: "p1", user_id: "u1", status: "pendente", type: "comparacao", round_id: "round-1" },
    ]);

    const result = await smartRandomize({
      projectId: "p1",
      type: "comparacao",
      mode: "append",
      balancing: "round",
      participantIds: ["u1", "u2", "u3"],
    });

    expect(result.error).toBe(LOTTERY_EMPTY_MESSAGES.all_slots_filled);
    expect(rpcCalls).toHaveLength(0);
    expect(writeCalls).toHaveLength(0);
  });

  it("explica quando todos os pares disponíveis são vetados", async () => {
    tableData = {
      ...comparisonFixture(),
      project_members: [{ project_id: "p1", user_id: "u1" }],
      responses: [coding("d1", "u1", "sim"), coding("d1", "x2", "não")],
    };

    const result = await previewLottery({
      projectId: "p1",
      type: "comparacao",
      mode: "append",
      balancing: "round",
      participantIds: ["u1"],
    });

    expect(result.error).toBeUndefined();
    expect(result.preview).toMatchObject({
      totalNew: 0,
      emptyReason: "no_available_pairs",
      unfilledSlots: 1,
    });
  });

  it("smartRandomize grava um assignment e registra researchers_per_doc 1 no lote", async () => {
    tableData = comparisonFixture();
    rpcResults = { apply_lottery_assignments: { data: { inserted: 1 } } };

    const result = await smartRandomize({
      projectId: "p1",
      type: "comparacao",
      mode: "append",
      balancing: "round",
      participantIds: ["u1", "u2", "u3"],
    });

    expect(result.error).toBeUndefined();
    expect(result.count).toBe(1);

    const rpc = rpcCalls.find((c) => c.fn === "apply_lottery_assignments");
    expect(rpc?.args).toMatchObject({ p_type: "comparacao" });
    expect((rpc?.args as { p_assignments: unknown[] }).p_assignments).toHaveLength(1);

    expect((rpc?.args as { p_batch: unknown }).p_batch).toMatchObject({ researchers_per_doc: 1 });
  });

  // 98 das 100 comparações paradas do projeto que motivou a regra nasceram assim: o
  // sorteio só contava respostas, e tarefa sem divergência não tem voto que a feche.
  describe("documento sem divergência", () => {
    const lottery: LotteryParams = {
      projectId: "p1", type: "comparacao", mode: "append", balancing: "round", participantIds: ["u1", "u2", "u3"],
    };
    // d1 diverge, d2 concorda, d3 só tem uma resposta entregue.
    const mixed = () => {
      const base = comparisonFixture();
      const [stats] = base.lottery_doc_stats as object[];
      return {
        ...base,
        lottery_doc_stats: ["d1", "d2", "d3"].map((id) => ({ ...stats, id })),
        responses: [
          ...base.responses,
          coding("d2", "x1", "sim"), coding("d2", "x2", "sim"),
          coding("d3", "x1", "sim"), coding("d3", "x2", "não", { is_partial: true }),
        ],
      };
    };

    it("fica fora do sorteio, e a prévia diz quantos", async () => {
      tableData = mixed();
      rpcResults = { apply_lottery_assignments: { data: { inserted: 1 } } };

      const { preview } = await previewLottery(lottery);
      const result = await smartRandomize(lottery);

      expect(preview).toMatchObject({ totalNew: 1, eligibleDocs: 1, nothingToCompare: 2 });
      expect(result).toMatchObject({ count: 1, nothingToCompare: 2 });
      const written = rpcCalls.find((c) => c.fn === "apply_lottery_assignments")?.args as { p_assignments: object[] };
      expect(written.p_assignments).toEqual([expect.objectContaining({ document_id: "d1" })]);
    });

    it("se nenhum diverge, o sorteio diz por quê e não grava", async () => {
      tableData = { ...comparisonFixture(), responses: [coding("d1", "x1", "sim"), coding("d1", "x2", "sim")] };

      expect((await previewLottery(lottery)).preview?.emptyReason).toBe("nothing_to_compare");
      expect((await smartRandomize(lottery)).error).toBe(LOTTERY_EMPTY_MESSAGES.nothing_to_compare);
      expect(rpcCalls).toEqual([]);
    });

    it("equivalência que funde os valores conta como acordo", async () => {
      tableData = {
        ...comparisonFixture(),
        value_equivalences: [{
          id: "e1", project_id: "p1", field_name: "q1", field_hash: "q1-hash", value_a: "sim", value_b: "não", reviewer_id: null,
        }],
      };
      expect((await previewLottery(lottery)).preview?.emptyReason).toBe("nothing_to_compare");
    });

    it("sorteio de codificação não lê as respostas para isso", async () => {
      tableData = mixed();
      const { preview } = await previewLottery({ ...lottery, type: "codificacao", researchersPerDoc: 1 });
      expect(preview).toMatchObject({ totalNew: 3, nothingToCompare: 0 });
      expect(fromCalls).not.toContain("responses");
    });
  });

  it("quem já tem veredito válido, de outra rodada, recebe a tarefa e ela conclui", async () => {
    tableData = comparisonFixture([
      // A linha que o sorteio acabou de gravar; "u1" é o único participante.
      { id: "a1", document_id: "d1", project_id: "p1", user_id: "u1", status: "pendente", type: "comparacao", round_id: "round-1", completed_at: null },
    ]);
    tableData.reviews = [{
      id: "v1", project_id: "p1", document_id: "d1", reviewer_id: "u1", field_name: "q1", verdict: "sim", field_hash: "q1-hash", chosen_response_id: null,
    }];
    rpcResults = { apply_lottery_assignments: { data: { inserted: 1 } }, sync_compare_assignment: { data: null } };

    // `replace`: a pendente não ocupa a vaga.
    await smartRandomize({ projectId: "p1", type: "comparacao", mode: "replace", balancing: "round", participantIds: ["u1"] });

    expect(rpcCalls.map((c) => c.fn)).toEqual(["apply_lottery_assignments", "sync_compare_assignment"]);
    expect(rpcCalls[1].args).toMatchObject({ p_assignment_id: "a1", p_comparison: { fields_to_resolve: ["q1"] } });
  });

  // P0R02: a RPC recusa o lote porque o sorteio mudou desde a prévia. A
  // saída é recarregar, e a copy diz isso; outra falha da RPC vai ao log.
  it.each([
    [
      { code: "P0R02", message: "a rodada atual mudou; recarregue o sorteio" },
      "O sorteio mudou desde que foi aberto (rodada, escopo ou trabalho em aberto). Recarregue o sorteio e tente novamente.",
      false,
    ],
    [
      { code: "P0001", message: "a rodada atual possui 3 trabalhos abertos em documentos ativos" },
      "Não foi possível iniciar a nova rodada: a rodada atual possui 3 trabalhos abertos em documentos ativos. Reabra o sorteio e confirme o trabalho em aberto.",
      false,
    ],
    [
      { code: "XX000", message: "internal error" },
      copyWithRef("Não foi possível gravar o sorteio. Tente novamente."),
      true,
    ],
  ])("smartRandomize com a RPC recusando (%o)", async (rpcError, expected, logged) => {
    tableData = comparisonFixture();
    rpcResults = { apply_lottery_assignments: { error: rpcError } };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await smartRandomize({
      projectId: "p1",
      type: "comparacao",
      mode: "append",
      balancing: "round",
      participantIds: ["u1", "u2", "u3"],
    });

    expect(result.error).toEqual(expected);
    expect(consoleError.mock.calls.length > 0).toBe(logged);
    consoleError.mockRestore();
  });

  it("recusa deliberada do sorteio chega ao toast como foi escrita", async () => {
    tableData = {
      ...comparisonFixture(),
      project_members: [{ project_id: "p1", user_id: "u1" }],
    };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await previewLottery({
      projectId: "p1",
      type: "comparacao",
      mode: "append",
      balancing: "round",
      participantIds: ["u1", "u-desconhecido"],
    });

    expect(result.error).toBe("Necessário ter ao menos um participante válido.");
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("nova rodada envia contagens e confirmações separadas no snapshot transacional", async () => {
    tableData = {
      ...comparisonFixture(),
      project_members: [{ project_id: "p1", user_id: "u1" }],
      lottery_doc_stats: [
          {
            id: "d1", project_id: "p1",
            external_id: "EXT-1",
            title: "Doc 1",
            human_coding_count: 2,
            has_llm_response: false,
            active_codificacao: 1,
            active_comparacao: 0,
            has_assignment_in_current_round: true,
            batch_ids: ["old-batch"],
          },
        ],
      lottery_round_work_counts: [
          { project_id: "p1", round_id: "round-1", assignment_type: "codificacao", scope_state: "active", open_count: 2 },
          { project_id: "p1", round_id: "round-1", assignment_type: "comparacao", scope_state: "pending_scope", open_count: 3 },
        ],
      responses: [],
    };
    rpcResults = {
      apply_lottery_assignments: { data: { inserted: 1, round_id: "round-2" } },
    };

    const result = await smartRandomize({
      projectId: "p1",
      type: "codificacao",
      mode: "append",
      balancing: "round",
      researchersPerDoc: 1,
      participantIds: ["u1"],
      target: {
        kind: "new",
        expectedRoundId: "round-1",
        roundLabel: "Rodada 2",
        confirmActiveWork: true,
        confirmPendingScopeWork: true,
      },
    });

    expect(result).toMatchObject({ count: 1 });
    const rpc = rpcCalls.find((call) => call.fn === "apply_lottery_assignments");
    expect(rpc?.args).toMatchObject({
      p_expected_round_id: "round-1",
      p_new_round_label: "Rodada 2",
      p_confirm_open_work: true,
      p_batch: {
        open_work_snapshot: {
          active_count: 2,
          pending_scope_count: 3,
          confirm_active: true,
          confirm_pending_scope: true,
        },
      },
    });
  });
});

// Regressão da issue #521: o assignment de codificação criado DEPOIS da response
// (documento codificado pelo Explorar, antes de existir atribuição) nascia
// 'pendente' e ficava eternamente pendente na fila: só o save atualiza o
// status, e ele já tinha acontecido.
// O PostgREST corta em 1000 linhas sem erro, e o mock também: o sorteio tem de
// enxergar a linha que passa do corte.
describe("sorteio em projeto com mais de 1000 linhas", () => {
  const pad = (i: number) => String(i).padStart(4, "0");
  const docStats = (id: string) => ({
    id, project_id: "p1", external_id: id, title: null, human_coding_count: 2, has_llm_response: false,
    active_codificacao: 0, active_comparacao: 0, has_assignment_in_current_round: false, batch_ids: [],
  });
  const fixture = (docIds: string[]): Record<string, unknown[]> => ({
    ...ROUND_RESULTS,
    projects: [makeProjectRow({ automation_mode: null, current_round_id: "round-1", schema_revision: 3 })],
    project_members: [{ project_id: "p1", user_id: "u1" }],
    lottery_doc_stats: docIds.map(docStats),
    assignment_batches: [],
    assignments: [],
    responses: [],
  });
  const params: LotteryParams = {
    projectId: "p1", type: "codificacao", mode: "append", balancing: "round", researchersPerDoc: 1, participantIds: ["u1"],
  };
  // Mil linhas de documento fora do sorteio e, depois do corte, a que decide.
  const afterThousand = <T,>(make: (n: string, documentId: string) => T): T[] =>
    Array.from({ length: 1001 }, (_, i) => make(pad(i), i === 1000 ? "alvo" : `outro-${i}`));

  it("não sorteia de novo o par cuja atribuição passa da linha 1000", async () => {
    tableData = fixture(["alvo"]);
    tableData.assignments = afterThousand((n, document_id) => ({
      id: `a${n}`, project_id: "p1", document_id, user_id: "u1", status: "pendente", type: "codificacao", round_id: "round-1",
    }));

    const { error, preview } = await previewLottery(params);

    expect(error).toBeUndefined();
    expect(preview).toMatchObject({ totalNew: 0, totalPreserved: 1, emptyReason: "all_slots_filled" });
  });

  it("não dá a comparação ao codificador cuja resposta passa da linha 1000", async () => {
    tableData = fixture(["alvo"]);
    tableData.responses = [
      ...afterThousand((n, document_id) => coding(document_id, "u1", "sim", { id: `r${n}` })),
      coding("alvo", "x2", "não"),
    ];

    const { error, preview } = await previewLottery({
      projectId: "p1", type: "comparacao", mode: "append", balancing: "round", participantIds: ["u1"],
    });

    expect(error).toBeUndefined();
    expect(preview).toMatchObject({ totalNew: 0, emptyReason: "no_available_pairs" });
  });

  it("sorteia todos os documentos, e a semente repete a prévia mesmo se o banco mudar a ordem", async () => {
    const docIds = Array.from({ length: 1001 }, (_, i) => `d${pad(i)}`);
    tableData = { ...fixture(docIds), project_members: [{ project_id: "p1", user_id: "u1" }, { project_id: "p1", user_id: "u2" }] };
    rpcResults = { apply_lottery_assignments: { data: { inserted: 1001 } } };
    const seeded = { ...params, participantIds: ["u1", "u2"], seed: 7 };
    const drawn = () => (rpcCalls.at(-1)?.args as { p_assignments: unknown[] }).p_assignments;

    await smartRandomize(seeded);
    const first = drawn();
    tableData.lottery_doc_stats = docIds.map(docStats).reverse();
    await smartRandomize(seeded);

    expect(first).toHaveLength(1001);
    expect(drawn()).toEqual(first);
  });
});

describe("status inicial do assignment de codificação (#521)", () => {
  const FIELDS = [
    { name: "q1", type: "single", options: ["a", "b"], description: "" },
    { name: "q2", type: "single", options: ["a", "b"], description: "" },
  ];
  const PROJECT_ROW = {
    min_responses_for_comparison: 2,
    automation_mode: null,
    pydantic_fields: FIELDS,
    round_strategy: "schema_version",
    current_round_id: "round-1",
    schema_version_major: 1,
    schema_version_minor: 0,
    schema_version_patch: 0,
  };
  const CURRENT_VERSION = {
    schema_version_major: 1,
    schema_version_minor: 0,
    schema_version_patch: 0,
  };
  const CODED_AT = "2026-07-20T10:00:00.000Z";

  // Um documento e um participante: o sorteio cria exatamente o par (d1, u1),
  // o mesmo par que já tem response humana.
  function codingFixture(responseRows: Array<Record<string, unknown>>): Record<string, unknown[]> {
    return {
      ...ROUND_RESULTS,
      project_members: [{ project_id: "p1", user_id: "u1" }],
      lottery_doc_stats: [
          {
            id: "d1", project_id: "p1",
            external_id: "EXT-1",
            title: "Doc 1",
            human_coding_count: 1,
            has_llm_response: false,
            active_codificacao: 0,
            active_comparacao: 0,
            has_assignment_in_current_round: false,
            batch_ids: [],
          },
        ],
      assignment_batches: [],
      projects: [{ id: "p1", ...PROJECT_ROW }],
      assignments: [],
      // A projeção do SELECT tira answers na fase 1; a segunda fase lê a
      // mesma linha, filtrada pelo ID, com as respostas completas.
      responses: responseRows.map((row) => ({
        project_id: "p1", respondent_type: "humano", is_latest: true,
        ...row,
      })),
    };
  }

  const lotteryParams: LotteryParams = {
    projectId: "p1",
    type: "codificacao",
    mode: "append",
    balancing: "round",
    researchersPerDoc: 1,
    participantIds: ["u1"],
  };

  function rpcRows() {
    const rpc = rpcCalls.find((c) => c.fn === "apply_lottery_assignments");
    return (rpc?.args as { p_assignments: Record<string, unknown>[] }).p_assignments;
  }

  beforeEach(() => {
    rpcResults = { apply_lottery_assignments: { data: { inserted: 1 } }, create_coding_assignment: { data: null } };
  });

  it("sorteio manda 'concluido' + completed_at quando o sorteado já codificou o documento", async () => {
    tableData = codingFixture(
      [
        {
          id: "r1",
          document_id: "d1", project_id: "p1",
          respondent_id: "u1",
          updated_at: CODED_AT,
          round_id: "round-1",
          is_partial: false,
          ...CURRENT_VERSION,
          answers: { q1: "a", q2: "b" }, answer_field_hashes: {},
        },
      ],
    );

    const result = await smartRandomize(lotteryParams);

    expect(result.error).toBeUndefined();
    expect(rpcRows()).toEqual([
      { document_id: "d1", user_id: "u1", status: "concluido", completed_at: CODED_AT, response_id: "r1", response_updated_at: CODED_AT },
    ]);
  });

  it("codificação parcial do sorteado vira 'em_andamento'", async () => {
    tableData = codingFixture(
      [
        {
          id: "r1",
          document_id: "d1", project_id: "p1",
          respondent_id: "u1",
          updated_at: CODED_AT,
          round_id: "round-1",
          is_partial: true,
          ...CURRENT_VERSION,
          answers: { q1: "a" }, answer_field_hashes: {},
        },
      ],
    );

    await smartRandomize(lotteryParams);

    expect(rpcRows()).toEqual([
      { document_id: "d1", user_id: "u1", status: "em_andamento", completed_at: null, response_id: "r1", response_updated_at: CODED_AT },
    ]);
  });

  it("documento sem response do sorteado vai para a RPC pendente, sem resposta lida", async () => {
    // Response de OUTRO pesquisador não promove o par sorteado.
    tableData = codingFixture(
      [
        {
          id: "r9",
          document_id: "d1", project_id: "p1",
          respondent_id: "u9",
          updated_at: CODED_AT,
          round_id: "round-1",
          is_partial: false,
          ...CURRENT_VERSION,
        },
      ],
    );

    await smartRandomize(lotteryParams);

    expect(rpcRows()).toEqual([
      { document_id: "d1", user_id: "u1", status: "pendente", completed_at: null, response_id: null, response_updated_at: null },
    ]);
  });

  it("falha ao ler o schema aborta o sorteio antes de registrar o lote", async () => {
    // Degradar para 'pendente' em silêncio reintroduziria o próprio bug sem
    // sinal nenhum; e o cálculo vem antes do lote justamente para o erro não
    // deixar um assignment_batches órfão.
    tableData = codingFixture(
        [
          {
            id: "r1",
            document_id: "d1", project_id: "p1",
            respondent_id: "u1",
            updated_at: CODED_AT,
            round_id: "round-1",
            is_partial: false,
            ...CURRENT_VERSION,
            answers: { q1: "a", q2: "b" }, answer_field_hashes: {},
          },
        ],
      );
    // A segunda leitura de projects pede o schema; a primeira já foi feita.
    queryErrors["projects:select:pydantic_fields"] = { message: "boom" };

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await smartRandomize(lotteryParams);

    expect(result.error).toEqual(
      copyWithRef("Não foi possível gravar o sorteio. Tente novamente."),
    );
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine("[assignments] sorteio falhou", {
        message: expect.stringContaining("status inicial"),
      }),
    );
    consoleError.mockRestore();
    expect(writeCalls.some((c) => c.table === "assignment_batches")).toBe(false);
    expect(rpcCalls).toHaveLength(0);
  });

  it("atribuição manual sobre documento já codificado nasce concluída", async () => {
    tableData = {
      assignments: [],
      projects: [{ id: "p1", ...PROJECT_ROW }],
      responses: [{
        id: "r1", project_id: "p1", document_id: "d1", respondent_type: "humano", is_latest: true, respondent_id: "u1",
        updated_at: CODED_AT,
        round_id: "round-1", is_partial: false, ...CURRENT_VERSION,
        answers: { q1: "a", q2: "b" }, answer_field_hashes: {},
      }],
    };

    const result = await cycleAssignment("p1", "d1", "u1");

    expect(result.error).toBeUndefined();
    expect(rpcCalls).toEqual([{ fn: "create_coding_assignment", args: {
      p_project_id: "p1", p_round_id: "round-1", p_assignment: {
        document_id: "d1", user_id: "u1", status: "concluido", completed_at: CODED_AT,
        response_id: "r1", response_updated_at: CODED_AT,
      },
    } }]);
  });

  it("atribuição manual sobre documento nunca codificado nasce pendente", async () => {
    tableData = {
      assignments: [],
      projects: [{ id: "p1", ...PROJECT_ROW }],
      responses: [],
    };

    await cycleAssignment("p1", "d1", "u1");

    expect(rpcCalls[0].args).toMatchObject({ p_assignment: { status: "pendente", completed_at: null, response_id: null } });
  });

  // P0R02: o pesquisador enviou entre a leitura e a escrita.
  it("codificação que mudou depois da leitura: relê e grava uma vez, e a segunda recusa vira erro", async () => {
    const stale = { error: { code: "P0R02", message: "a codificacao mudou depois da leitura" } };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    tableData = codingFixture([]);

    rpcResults = { create_coding_assignment: [stale, { data: null }], apply_lottery_assignments: [stale, { data: { inserted: 1 } }] };
    expect(await cycleAssignment("p1", "d1", "u1")).toEqual({});
    expect((await smartRandomize(lotteryParams)).count).toBe(1);
    expect(rpcCalls).toHaveLength(4);

    rpcResults = { create_coding_assignment: [stale, stale], apply_lottery_assignments: [stale, stale] };
    expect((await cycleAssignment("p1", "d1", "u1")).error)
      .toEqual(copyWithRef("Não foi possível alterar a atribuição. Tente novamente."));
    expect((await smartRandomize(lotteryParams)).error).toMatch(/^O sorteio mudou/);
    warn.mockRestore();
    consoleError.mockRestore();
  });
});

// Autocomparação (20261113120000): o banco recusa com 23514 a comparação dada a
// quem codificou o documento, salvo com a liberação do coordenador. Antes, o
// ciclo manual promovia a codificação pendente sem olhar a autoria e o 23514
// do gatilho chegava cru ao toast — sem caminho para liberar a exceção.
describe("cycleAssignment — documento em que as respostas concordam", () => {
  const coded = (status: string) => ({
    projects: [makeProjectRow({ current_round_id: "round-1", schema_revision: 3 })],
    assignments: [{ id: "a1", project_id: "p1", document_id: "d1", user_id: "u1", round_id: "round-1", status, type: "codificacao" }],
  });
  const agreed = [coding("d1", "x1", "sim"), coding("d1", "x2", "sim")];
  const assignmentWrites = () => writeCalls.filter((c) => c.table === "assignments").map((c) => c.op);

  it("pula a comparação: a codificação pendente sai, com aviso", async () => {
    tableData = { ...coded("pendente"), responses: agreed };
    expect(await cycleAssignment("p1", "d1", "u1")).toEqual({
      notice: expect.stringMatching(/concordam.*removida/),
      removed: [expect.objectContaining({ type: "codificacao", roundId: "round-1" })],
    });
    expect(assignmentWrites()).toEqual(["delete"]);
  });

  it("não oferece a autocomparação", async () => {
    tableData = { ...coded("concluido"), responses: [coding("d1", "u1", "sim"), coding("d1", "x2", "sim")] };
    expect(await cycleAssignment("p1", "d1", "u1")).toEqual({ error: expect.stringMatching(/concordam/) });
    expect(assignmentWrites()).toEqual([]);
  });

  // A comparação do documento esperava a codificação que saiu.
  it.each([
    ["remover a codificação pela tabela", () => cycleAssignment("p1", "d1", "u1")],
    ["limpar as pendentes", () => clearPendingAssignments("p1")],
    // A remoção é da RPC, que aqui não é o ponto: basta a linha ter saído.
    ["sortear a codificação substituindo as pendentes", () => {
      tableData = {
        ...tableData, ...ROUND_RESULTS, assignment_batches: [],
        assignments: tableData.assignments.slice(1),
        lottery_doc_stats: [{
          id: "d9", project_id: "p1", external_id: null, title: null, human_coding_count: 0, has_llm_response: false,
          active_codificacao: 0, active_comparacao: 0, has_assignment_in_current_round: false, batch_ids: [],
        }],
      };
      return smartRandomize({
        projectId: "p1", type: "codificacao", mode: "replace", balancing: "round", researchersPerDoc: 1, participantIds: ["u1"],
      });
    }],
  ])("%s conclui a comparação de outra pessoa", async (_label, run) => {
    const base = coded("pendente");
    tableData = {
      ...base, reviews: [], responses: agreed,
      project_members: ["u1", "u2"].map((user_id) => ({ id: `m-${user_id}`, project_id: "p1", user_id })),
      assignments: [...base.assignments, { ...base.assignments[0], id: "a2", user_id: "u2", type: "comparacao", completed_at: null }],
    };
    // O mock não apaga: a linha sai depois que o DELETE responde, com a contagem.
    const [, comparison] = tableData.assignments;
    afterRead = () => {
      if (writeCalls.some((w) => w.op === "delete")) queueMicrotask(() => { tableData.assignments = [comparison]; });
    };
    rpcResults = { sync_compare_assignment: { data: null }, apply_lottery_assignments: { data: { inserted: 1 } } };

    await run();

    expect(rpcCalls.filter((c) => c.fn === "sync_compare_assignment").map((c) => c.args)).toEqual([expect.objectContaining({ p_assignment_id: "a2" })]);
  });

  it("com divergência, ou antes de haver duas respostas, promove", async () => {
    for (const responses of [[coding("d1", "x1", "sim"), coding("d1", "x2", "não")], [coding("d1", "x1", "sim")]]) {
      writeCalls = [];
      tableData = { ...coded("pendente"), responses };
      expect(await cycleAssignment("p1", "d1", "u1")).toEqual({});
      expect(assignmentWrites()).toEqual(["update"]);
    }
  });
});

describe("cycleAssignment — autocomparação", () => {
  const PROJECT = [{ id: "p1", current_round_id: "round-1" }];
  const pendingCoding = [{ id: "a1", project_id: "p1", document_id: "d1", user_id: "u1", round_id: "round-1", status: "pendente", type: "codificacao" }];
  const doneCoding = [{ ...pendingCoding[0], status: "concluido" }];
  const coder = [{ id: "r1", project_id: "p1", document_id: "d1", respondent_type: "humano", is_latest: true, respondent_id: "u1" }];
  const notCoder: unknown[] = [];
  const assignmentWrites = () => writeCalls.filter((c) => c.table === "assignments");

  it("pede confirmação, sem gravar, antes de dar a comparação a quem codificou", async () => {
    tableData = { projects: PROJECT, assignments: pendingCoding, responses: coder };

    const result = await cycleAssignment("p1", "d1", "u1");

    expect(result).toEqual({ needsSelfComparisonConfirmation: true });
    expect(assignmentWrites()).toHaveLength(0);
  });

  it("com a confirmação, promove e registra quem liberou", async () => {
    tableData = { projects: PROJECT, assignments: pendingCoding, responses: coder };

    const result = await cycleAssignment("p1", "d1", "u1", { allowSelfComparison: true });

    expect(result.error).toBeUndefined();
    expect(assignmentWrites()).toEqual([
      { table: "assignments", op: "update", payload: { type: "comparacao", self_comparison_approved_by: "user-1" }, filters: [["eq", "id", "a1"], ["eq", "status", "pendente"]] },
    ]);
  });

  it("sem codificação do par, promove como sempre, sem liberação", async () => {
    tableData = { projects: PROJECT, assignments: pendingCoding, responses: notCoder };

    const result = await cycleAssignment("p1", "d1", "u1");

    expect(result).toEqual({});
    expect(assignmentWrites()).toEqual([
      { table: "assignments", op: "update", payload: { type: "comparacao" }, filters: [["eq", "id", "a1"], ["eq", "status", "pendente"]] },
    ]);
  });

  it("codificação concluída ganha a comparação da própria codificação, com confirmação", async () => {
    tableData = { projects: PROJECT, assignments: doneCoding, responses: coder };
    expect(await cycleAssignment("p1", "d1", "u1")).toEqual({ needsSelfComparisonConfirmation: true });
    expect(assignmentWrites()).toHaveLength(0);

    tableData = { projects: PROJECT, assignments: doneCoding, responses: coder };
    const result = await cycleAssignment("p1", "d1", "u1", { allowSelfComparison: true });

    expect(result.error).toBeUndefined();
    expect(assignmentWrites()).toEqual([
      {
        table: "assignments",
        op: "insert",
        filters: [],
        payload: {
          project_id: "p1",
          document_id: "d1",
          user_id: "u1",
          type: "comparacao",
          status: "pendente",
          self_comparison_approved_by: "user-1",
        },
      },
    ]);
  });

  it("codificação concluída de quem não codificou segue travada, com aviso", async () => {
    tableData = { projects: PROJECT, assignments: doneCoding, responses: notCoder };

    expect((await cycleAssignment("p1", "d1", "u1")).error).toMatch(/não tem codificação corrente/);
    expect(assignmentWrites()).toHaveLength(0);
  });

  it("confirmação que já não corresponde ao par (passo mudou) não grava nada", async () => {
    // A outra aba concluiu a promoção: o próximo passo seria apagar.
    tableData = {
      projects: PROJECT,
      assignments: [{ ...pendingCoding[0], type: "comparacao" }],
      responses: coder,
    };
    expect((await cycleAssignment("p1", "d1", "u1", { allowSelfComparison: true })).error).toMatch(/mudou/);

    // A codificação sumiu: a promoção deixou de ser autocomparação.
    tableData = { projects: PROJECT, assignments: pendingCoding, responses: notCoder };
    expect((await cycleAssignment("p1", "d1", "u1", { allowSelfComparison: true })).error).toMatch(/mudou/);

    expect(assignmentWrites()).toHaveLength(0);
  });

  it("23514 do gatilho (codificação surgida entre a checagem e a escrita) reabre a confirmação", async () => {
    tableData = {
      projects: PROJECT,
      assignments: pendingCoding,
      responses: notCoder,
    };
    queryErrors["assignments:update"] = { code: "23514", message: "o codificador do documento não pode receber sua comparação" };

    expect(await cycleAssignment("p1", "d1", "u1")).toEqual({ needsSelfComparisonConfirmation: true });
  });

  // guard_self_comparison_approval: quem libera perdeu o papel entre o gate e
  // a escrita. A recusa pt-BR do gatilho chega ao toast como veio.
  it("recusa 42501 da liberação de autocomparação passa como veio", async () => {
    tableData = {
      projects: PROJECT,
      assignments: pendingCoding,
      responses: notCoder,
    };
    queryErrors["assignments:update"] = { code: "42501", message: "só o coordenador pode liberar a autocomparação" };

    const result = await cycleAssignment("p1", "d1", "u1");

    expect(result.error).toBe("só o coordenador pode liberar a autocomparação");
  });

  it("outro 23514 em assignments é erro real, não pedido de confirmação", async () => {
    tableData = {
      projects: PROJECT,
      assignments: pendingCoding,
      responses: notCoder,
    };
    queryErrors["assignments:update"] = { code: "23514", message: "violates check constraint \"assignments_self_comparison_approval_shape\"" };

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await cycleAssignment("p1", "d1", "u1");

    expect(result.needsSelfComparisonConfirmation).toBeUndefined();
    expect(result.error).toEqual(
      copyWithRef("Não foi possível alterar a atribuição. Tente novamente."),
    );
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine("[assignments] ciclo da atribuição falhou", {
        code: "23514",
        message: expect.stringMatching(/assignments_self_comparison_approval_shape/),
      }),
    );
    consoleError.mockRestore();
  });
});

// O texto do Postgres ia cru, em inglês, ao toast pt-BR: vai ao log do
// servidor, e a action devolve a copy do fluxo (#502).
describe("desfazer a remoção de um clique", () => {
  const comparisonRow = {
    id: "a1", project_id: "p1", document_id: "d1", user_id: "u1", round_id: "round-1", type: "comparacao",
    status: "pendente", batch_id: "b1", self_comparison_approved_by: null,
  };
  const removedComparison = { type: "comparacao" as const, roundId: "round-1", batchId: "b1", selfComparison: false };
  const removedCoding = { ...removedComparison, type: "codificacao" as const };
  const written = (op: string) => writeCalls.filter((c) => c.table === "assignments" && c.op === op).map((c) => c.payload);

  beforeEach(() => {
    tableData = {
      projects: [makeProjectRow({ id: "p1", current_round_id: "round-1", schema_revision: 3 })],
      assignments: [comparisonRow],
      responses: [],
    };
    rpcResults = { create_coding_assignment: { data: null } };
  });

  it("o clique que apaga devolve o que apagou, e o desfazer regrava a comparação no mesmo lote", async () => {
    const { removed } = await cycleAssignment("p1", "d1", "u1");
    expect(removed).toEqual([removedComparison]);

    expect(await restoreAssignments("p1", "d1", "u1", removed!)).toEqual({});
    expect(written("insert")).toEqual([{
      project_id: "p1", round_id: "round-1", document_id: "d1", user_id: "u1",
      type: "comparacao", status: "pendente", batch_id: "b1",
    }]);
  });

  it("a autocomparação volta liberada", async () => {
    await restoreAssignments("p1", "d1", "u1", [{ ...removedComparison, selfComparison: true }]);
    expect(written("insert")).toEqual([expect.objectContaining({ self_comparison_approved_by: "user-1" })]);
  });

  it("a codificação volta pela função que confere a resposta vigente, com o lote", async () => {
    expect(await restoreAssignments("p1", "d1", "u1", [removedCoding])).toEqual({});
    expect(rpcCalls).toEqual([expect.objectContaining({ fn: "create_coding_assignment" })]);
    expect(written("update")).toEqual([{ batch_id: "b1" }]);
  });

  it("não grava nada se a rodada mudou", async () => {
    expect((await restoreAssignments("p1", "d1", "u1", [{ ...removedCoding, roundId: "round-0" }])).error).toMatch(/rodada/);
    expect(rpcCalls).toEqual([]);
    expect(writeCalls).toEqual([]);
  });

  it("diz por que não desfaz quando a vaga já foi ocupada", async () => {
    queryErrors = { "assignments:insert": { code: "23505", message: "duplicate key" } };
    expect((await restoreAssignments("p1", "d1", "u1", [removedComparison])).error).toMatch(/já tem um revisor/);

    queryErrors = {};
    rpcResults = { create_coding_assignment: { error: { code: "23505", message: "duplicate key" } } };
    expect((await restoreAssignments("p1", "d1", "u1", [removedCoding])).error).toMatch(/já tem a codificação/);
  });
});

describe("clearPendingAssignments — erro do banco", () => {
  it("devolve copy pt-BR e loga o texto cru", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const pgError = { code: "57014", message: "canceling statement due to statement timeout" };
    tableData = {
      projects: [{ id: "p1", current_round_id: "round-1" }],
      assignments: [],
    };
    queryErrors["assignments:delete"] = pgError;

    const result = await clearPendingAssignments("p1");

    expect(result).toEqual({
      error: copyWithRef("Não foi possível limpar as atribuições pendentes. Tente novamente."),
    });
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine("[assignments] limpeza das pendentes falhou", pgError),
    );
    consoleError.mockRestore();
  });
});

describe("rodada atual que não se conseguiu ler", () => {
  it.each([
    ["cycleAssignment", () => cycleAssignment("p1", "d1", "u1")],
    ["clearPendingAssignments", () => clearPendingAssignments("p1")],
  ])("%s devolve a falha, e não projeto sem rodada", async (_name, run) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    tableData = { projects: [{ id: "p1", current_round_id: "round-1" }], assignments: [] };
    queryErrors["projects:select"] = { message: "timeout" };

    expect(await run()).toEqual({
      error: copyWithRef("Não foi possível ler a rodada atual do projeto. Tente novamente."),
    });
    expect(writeCalls).toEqual([]);
    consoleError.mockRestore();
  });
});
