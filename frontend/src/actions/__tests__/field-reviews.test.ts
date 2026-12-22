import { beforeAll, describe, it, expect, vi, beforeEach } from "vitest";
import { verdictOfSide } from "@/lib/arbitration-order";
import { copyWithRef, loggedLine } from "@/test-utils/error-ref";
import {
  makeFilterAwareSupabaseMock,
  type RpcCall,
  type RpcResult,
  type WriteCall,
} from "@/test-utils/supabase-mock";
import type { SelfVerdictInput } from "@/actions/field-reviews";

// Mock filter-aware: aplica os filtros da query às linhas de `tableData`, então
// cada linha declara as colunas que submitArbitration filtra (projeto,
// documento, árbitro, superseded_at). Uma linha de outro
// ciclo precisa ser descartada como o Postgres descartaria.
let writeCalls: WriteCall[];
let rpcCalls: RpcCall[];
// Faz uma RPC especifica falhar, por nome — usado para fixar o que sobrevive
// quando o fechamento da fila cai.
let rpcResults: Record<string, RpcResult>;
let tableData: Record<string, unknown[]>;
let projectAccessible: boolean;
let adminFactoryCalls: number;
let actorUserId: string;

const autoSubmitCall = () => rpcCalls.find((call) => call.fn === "submit_auto_review");

function makeClient() {
  return makeFilterAwareSupabaseMock({ tableData, writeCalls, rpcCalls, rpcResults });
}

// O que a tela manda de um campo; cada teste varia só o que julga.
const answered = (overrides: Partial<SelfVerdictInput> = {}): SelfVerdictInput => ({
  fieldName: "q1",
  verdict: "admite_erro",
  fieldHash: "h1",
  humanAnswer: "NI",
  llmAnswer: "Não informado",
  replaces: null,
  ...overrides,
});

async function submit(...verdicts: SelfVerdictInput[]) {
  const { submitAutoReview } = await import("@/actions/field-reviews");
  return submitAutoReview("p1", { documentId: "doc1", humanResponseId: "hr1", llmResponseId: "lr1", verdicts });
}

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
// `after()` só existe dentro de uma request do Next: aqui ele guarda a tarefa
// para o teste conferir o que foi agendado e roda-la quando quiser.
const { afterTasks, propagateValueEquivalenceChange } = vi.hoisted(() => ({
  afterTasks: [] as Array<() => unknown>,
  propagateValueEquivalenceChange: vi.fn(async () => {}),
}));
vi.mock("next/server", () => ({ after: (task: () => unknown) => { afterTasks.push(task); } }));
vi.mock("@/lib/value-equivalence-effects", () => ({ propagateValueEquivalenceChange }));
vi.mock("@/lib/auth", () => ({
  resolveActor: async () => ({
    ok: true,
    user: { id: actorUserId, isMaster: false },
  }),
  getProjectAccessContext: async () => ({
    status: "resolved",
    project: projectAccessible ? { id: "p1" } : null,
  }),
  requireCoordinator: async () => ({ ok: false, error: "não usado" }),
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () => makeClient(),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdmin: () => {
    adminFactoryCalls += 1;
    return makeClient();
  },
}));

beforeEach(() => {
  afterTasks.length = 0;
  propagateValueEquivalenceChange.mockClear();
  writeCalls = [];
  rpcCalls = [];
  rpcResults = {};
  projectAccessible = true;
  actorUserId = "user1";
  adminFactoryCalls = 0;
  tableData = {
    field_reviews: [],
  };
});

async function loadSubmitArbitration() {
  return (await import("@/actions/field-reviews")).submitArbitration;
}

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/actions/field-reviews");
}, 30_000);

describe("submitAutoReview", () => {
  it("sem acesso atual ao projeto → falha antes de usar o admin client", async () => {
    projectAccessible = false;
    expect(await submit(answered())).toEqual({
      success: false,
      error: "Projeto não encontrado ou inacessível.",
    });
    expect(adminFactoryCalls).toBe(0);
  });

  it("envia o que a pessoa viu, na identidade da conta logada", async () => {
    actorUserId = "reviewer-1";
    expect((await submit(answered({ humanAnswer: undefined, replaces: "fr-antiga" }))).success).toBe(true);
    expect(autoSubmitCall()?.args).toEqual({
      p_project_id: "p1",
      p_document_id: "doc1",
      p_reviewer_id: "reviewer-1",
      p_human_response_id: "hr1",
      p_llm_response_id: "lr1",
      p_rows: [{
        field_name: "q1",
        field_hash: "h1",
        human_answer: null,
        llm_answer: "Não informado",
        replaces: "fr-antiga",
        verdict: "admite_erro",
        justification: null,
        comment_body: null,
      }],
    });
    // Tudo é gravado pela RPC, numa transação só.
    expect(writeCalls).toHaveLength(0);
  });

  it.each([
    ["contesta_llm", undefined],
    ["contesta_llm", "   \n\t"],
    ["ambiguo", undefined],
    ["ambiguo", "   \n\t"],
  ] as const)("%s com justificativa %j → erro e nenhuma gravação", async (verdict, justification) => {
    const result = await submit(answered({ verdict, justification }));
    expect(result.success).toBe(false);
    expect(result.error).toContain("justificativa obrigatória");
    expect(rpcCalls).toHaveLength(0);
  });

  it("contesta_llm com justificativa → envia o texto trimado", async () => {
    expect((await submit(answered({ verdict: "contesta_llm", justification: "  confere  " }))).success).toBe(true);
    expect(autoSubmitCall()?.args).toMatchObject({
      p_rows: [{ verdict: "contesta_llm", justification: "confere", comment_body: null }],
    });
  });

  it("contestação sem árbitro elegível vira aviso; com árbitro, a contagem", async () => {
    rpcResults.submit_auto_review = { data: { arbitrated: 0, no_pool: true } };
    const contest = answered({ verdict: "contesta_llm", justification: "discordo" });
    expect((await submit(contest)).warning).toContain("1 campo(s) contestado(s)");

    rpcResults.submit_auto_review = { data: { arbitrated: 1, no_pool: false } };
    expect(await submit(contest)).toEqual({ success: true, arbitrated: 1, warning: undefined });
  });

  it("ambiguo → a nota leva o contraste das respostas e a justificativa", async () => {
    await submit(answered({ verdict: "ambiguo", justification: "  o enunciado não define a unidade  " }));
    const [row] = (autoSubmitCall()?.args as { p_rows: Array<Record<string, unknown>> }).p_rows;
    expect(row.justification).toBe("o enunciado não define a unidade");
    expect(row.comment_body).toContain("ambíguo");
    expect(row.comment_body).toContain('Humano respondeu: "NI"');
    expect(row.comment_body).toContain('LLM respondeu: "Não informado"');
    expect(row.comment_body).toContain("Justificativa do pesquisador: o enunciado não define a unidade");
  });

  // A equivalência de valor vale no projeto inteiro. Só o 'equivalente' agenda,
  // e vários no mesmo envio viram uma propagação, com uma mudança por campo.
  it("equivalente agenda uma propagação só, depois da resposta; os demais vereditos não", async () => {
    await submit(
      answered({ verdict: "equivalente" }),
      answered({ fieldName: "q2" }),
      answered({ fieldName: "q3", verdict: "equivalente", humanAnswer: "a", llmAnswer: "A." }),
    );
    expect(propagateValueEquivalenceChange).not.toHaveBeenCalled();
    expect(afterTasks).toHaveLength(1);
    await afterTasks[0]();
    expect(propagateValueEquivalenceChange).toHaveBeenCalledExactlyOnceWith({
      projectId: "p1",
      changes: [
        { fieldName: "q1", values: ["NI", "Não informado"] },
        { fieldName: "q3", values: ["a", "A."] },
      ],
    });
  });

  // 40001: a resposta, a pergunta ou a geração do LLM mudou desde que a tela
  // abriu. A pessoa precisa conferir de novo, e não só tentar outra vez. O texto
  // do Postgres vai ao log (#502).
  it.each([
    ["40001", "As respostas ou a pergunta mudaram depois que a página abriu. A fila foi atualizada: confira e envie de novo."],
    ["55P03", "Não foi possível enviar a auto-revisão. Tente novamente."],
  ])("RPC que falha com %s vira copy pt-BR e não propaga nada", async (code, copy) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    rpcResults.submit_auto_review = { error: { message: "lock timeout", code } };
    expect(await submit(answered({ verdict: "equivalente" }))).toEqual({ success: false, error: copyWithRef(copy) });
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine("[field-reviews] envio da auto-revisão falhou", { code, message: "lock timeout" }),
    );
    expect(afterTasks).toHaveLength(0);
    consoleError.mockRestore();
  });
});

describe("submitArbitration", () => {
  // O id sorteia os lados: em fr1 o lado A é o que `verdictOfSide` diz.
  const sideOf = (verdict: "humano" | "llm") => (verdictOfSide("fr1", "a") === verdict ? "a" : "b");
  const vote = (verdict: "humano" | "llm", texts: Record<string, string> = {}) => ({
    fieldReviewId: "fr1",
    fieldName: "q1",
    choice: sideOf(verdict),
    ...texts,
  }) as const;
  const review = (overrides: Record<string, unknown> = {}) => ({
    id: "fr1",
    project_id: "p1",
    document_id: "doc1",
    arbitrator_id: "user1",
    superseded_at: null,
    field_name: "q1",
    human_answer_snapshot: "sim",
    llm_answer_snapshot: "não",
    final_verdict: null,
    ...overrides,
  });
  const submittedRow = () => {
    const call = rpcCalls.find(({ fn }) => fn === "submit_final_review_verdicts");
    return (call?.args as { p_rows: Array<Record<string, unknown>> }).p_rows[0];
  };

  it.each([
    ["ausente", null],
    ["de outro projeto", { project_id: "p2" }],
    ["de outro documento", { document_id: "doc2" }],
    ["de outro árbitro", { arbitrator_id: "user2" }],
    ["de ciclo substituído", { superseded_at: "2026-11-01T00:00:00Z" }],
    ["de outro campo", { field_name: "q2" }],
  ])("linha %s falha antes de criar o admin client", async (_, overrides) => {
    tableData.field_reviews = overrides ? [review(overrides)] : [];
    const submitArbitration = await loadSubmitArbitration();
    expect(await submitArbitration("p1", "doc1", [vote("humano")])).toEqual({
      success: false,
      error: 'Campo "q1": linha de revisão não encontrada ou sem permissão.',
    });
    expect(adminFactoryCalls).toBe(0);
  });

  it.each(["humano", "llm"] as const)("traduz o lado para %s, sem exigir sugestão nem abrir nota", async (verdict) => {
    tableData.field_reviews = [review()];
    const submitArbitration = await loadSubmitArbitration();
    expect(await submitArbitration("p1", "doc1", [vote(verdict)])).toEqual({ success: true });
    expect(submittedRow()).toEqual({
      field_review_id: "fr1",
      field_name: "q1",
      verdict,
      question_improvement_suggestion: null,
      arbitrator_comment: null,
      comment_body: null,
    });
    expect(adminFactoryCalls).toBe(1);
  });

  it.each([
    ["humano", "Árbitro manteve humano."],
    ["llm", "Árbitro manteve LLM."],
  ] as const)("com sugestão, a vitória do %s abre a nota de discussão", async (verdict, line) => {
    tableData.field_reviews = [review()];
    const submitArbitration = await loadSubmitArbitration();
    await submitArbitration("p1", "doc1", [
      vote(verdict, { questionImprovementSuggestion: " Clarificar ", arbitratorComment: "obs" }),
    ]);
    const row = submittedRow();
    expect(row.question_improvement_suggestion).toBe("Clarificar");
    expect(row.comment_body).toContain(line);
    expect(row.comment_body).toContain("Sugestão de melhoria: Clarificar");
    expect(row.comment_body).toContain("Comentário: obs");
  });

  it("reenvio do mesmo voto passa; voto diferente do gravado é erro", async () => {
    tableData.field_reviews = [review({ final_verdict: "llm" })];
    const submitArbitration = await loadSubmitArbitration();
    expect((await submitArbitration("p1", "doc1", [vote("llm")])).success).toBe(true);
    expect(await submitArbitration("p1", "doc1", [vote("humano")])).toEqual({
      success: false,
      error: 'Campo "q1": a arbitragem já foi registrada com outro voto.',
    });
  });
});
