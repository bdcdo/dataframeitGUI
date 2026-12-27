import { beforeAll, describe, it, expect, vi, beforeEach } from "vitest";
import { projectIdentityAuthModuleMock } from "@/test-utils/auth-mock";
import { copyWithRef, loggedLine } from "@/test-utils/error-ref";
import {
  makeFilterAwareSupabaseMock,
  type QueryError,
  type RpcCall,
  type RpcResult,
  type WriteCall,
} from "@/test-utils/supabase-mock";

// O que o banco faz com o veredito (comentário de ambiguidade, status, tudo ou
// nada) é provado contra ele em integration/atomic-writes.test.ts. Aqui, o que a
// action confere antes e o que manda à RPC.
let rpcCalls: RpcCall[];
let writeCalls: WriteCall[];
let tableData: Record<string, unknown[]>;
let queryErrors: Record<string, QueryError | null>;
let rpcResults: Record<string, RpcResult | RpcResult[]>;

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/auth", () => projectIdentityAuthModuleMock(async () => "reviewer-1"));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () =>
    makeFilterAwareSupabaseMock({ tableData, writeCalls, queryErrors, rpcCalls, rpcResults }),
}));

const Q1 = { id: "00000000-0000-4000-8000-000000000001", name: "q1", type: "text", options: null, description: "", hash: "aaaaaaaaaaaa" };
const projectRow = (pydanticFields: unknown[], id = "p1") => ({
  id, pydantic_fields: pydanticFields, current_round_id: "round-1", schema_revision: 7,
  schema_version_major: 1, schema_version_minor: 0, schema_version_patch: 0,
});
const CELL = { projectId: "p1", documentId: "doc1", fieldName: "q1" };
const VERDICT_FAILED = "Não foi possível salvar o veredito. Tente novamente.";

beforeEach(() => {
  rpcCalls = [];
  writeCalls = [];
  tableData = { projects: [projectRow([Q1])] };
  queryErrors = {};
  rpcResults = { submit_compare_verdict: { data: { equivalences: [], blocked: null } } };
});

async function loadSubmit() {
  return (await import("@/actions/reviews")).submitVerdict;
}

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/actions/reviews");
}, 30_000);

describe("submitVerdict: gravação", () => {
  it("manda tudo numa RPC só, sem escrita avulsa", async () => {
    const submitVerdict = await loadSubmit();

    expect(await submitVerdict({ ...CELL, verdict: "ambiguo", comment: "  depende do contexto  " })).toEqual({});

    expect(rpcCalls).toEqual([{
      fn: "submit_compare_verdict",
      args: {
        p_project_id: "p1",
        p_document_id: "doc1",
        p_field_name: "q1",
        p_verdict: "ambiguo",
        p_chosen_response_id: null,
        p_comment: "  depende do contexto  ",
        p_response_snapshot: null,
        p_ambiguity_body: "Campo marcado como ambíguo na revisão (aba Comparar): depende do contexto",
        p_equivalences: null,
        // Sem tarefa de comparação deste revisor, não há status a mudar.
        p_comparison: null,
      },
    }]);
    expect(writeCalls).toEqual([]);
  });

  it("com tarefa na rodada, manda os campos que faltam resolver e a leitura de que saíram", async () => {
    const response = (id: string, q1: string) => ({
      id, project_id: "p1", document_id: "doc1", respondent_type: "humano", respondent_id: id, updated_at: `em-${id}`,
      is_latest: true, is_partial: false, answers: { q1 }, answer_field_hashes: null,
      schema_version_major: 1, schema_version_minor: 0, schema_version_patch: 0,
    });
    tableData.assignments = [{
      id: "a1", project_id: "p1", document_id: "doc1", user_id: "reviewer-1", type: "comparacao", round_id: "round-1",
    }];
    tableData.responses = [response("r1", "sim"), response("r2", "não")];
    const submitVerdict = await loadSubmit();

    await submitVerdict({ ...CELL, verdict: "sim", chosenResponseId: "r1" });

    expect(rpcCalls[0].args).toMatchObject({
      p_comparison: { fields_to_resolve: ["q1"], schema_revision: 7, responses: { r1: "em-r1", r2: "em-r2" } },
      p_chosen_response_id: "r1",
    });
  });

  // A aba aberta antes do save do formulário ainda mostra a pergunta (#1128).
  it("pergunta reaberta à espera de resposta nova não recebe voto, e as outras recebem", async () => {
    const q2 = { ...Q1, name: "q2" };
    tableData.projects = [projectRow([Q1, q2])];
    tableData.assignments = [{
      id: "c1", project_id: "p1", document_id: "doc1", user_id: "ana", type: "codificacao", round_id: "round-1",
      reopened_fields: ["q1"],
    }];
    tableData.responses = [{
      id: "r1", project_id: "p1", document_id: "doc1", respondent_type: "humano", respondent_id: "ana", is_latest: true,
      is_partial: false, answers: { q1: "sim", q2: "sim" }, answer_field_hashes: { q1: "velho", q2: q2.hash },
    }];
    const submitVerdict = await loadSubmit();

    expect(await submitVerdict({ ...CELL, verdict: "sim" })).toEqual({ error: expect.stringContaining("ainda vai respondê-la") });
    expect(rpcCalls).toEqual([]);
    expect(await submitVerdict({ ...CELL, fieldName: "q2", verdict: "sim" })).toEqual({});
  });

  // P0R02: o documento ou o schema mudou entre a leitura e a gravação.
  const STALE = { error: { message: "o documento mudou depois da leitura", code: "P0R02" } };

  it("documento que mudou depois da leitura: relê e grava", async () => {
    rpcResults.submit_compare_verdict = [STALE, { data: { equivalences: [], blocked: null } }];
    const submitVerdict = await loadSubmit();

    expect(await submitVerdict({ ...CELL, verdict: "concordo" })).toEqual({});
    expect(rpcCalls).toHaveLength(2);
  });

  it("segunda recusa seguida vira a copy do fluxo", async () => {
    rpcResults.submit_compare_verdict = [STALE, STALE];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const submitVerdict = await loadSubmit();

    expect(await submitVerdict({ ...CELL, verdict: "concordo" })).toEqual({ error: copyWithRef(VERDICT_FAILED) });
    expect(rpcCalls).toHaveLength(2);
    errorSpy.mockRestore();
  });

  it("falha da RPC vira copy pt-BR, com o texto do banco só no log", async () => {
    rpcResults.submit_compare_verdict = { error: { message: "timeout", code: "57014" } };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const submitVerdict = await loadSubmit();

    expect(await submitVerdict({ ...CELL, verdict: "concordo" })).toEqual({ error: copyWithRef(VERDICT_FAILED) });
    expect(errorSpy).toHaveBeenCalledWith(
      loggedLine("[reviews] veredito falhou", { code: "57014", message: "timeout" }),
    );
    errorSpy.mockRestore();
  });

  // Sem o schema, o voto copiado passaria sem a conferência das opções; sem a
  // tarefa, o veredito entraria e o status ficaria para trás.
  it.each(["projects", "assignments"])("falha ao ler %s não grava nada", async (table) => {
    queryErrors = { [`${table}:select`]: { message: "timeout" } };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const submitVerdict = await loadSubmit();

    expect(await submitVerdict({ ...CELL, verdict: "ambiguo" })).toEqual({ error: copyWithRef(VERDICT_FAILED) });
    expect(rpcCalls).toEqual([]);
    errorSpy.mockRestore();
  });
});

// Voto em card copia a resposta. Com o piso de versão `latest_major`, a
// Comparação mostra respostas de versões minor anteriores cujo valor pode ter
// saído das opções; gravar esse voto dava sucesso, mas o veredito nascia fora
// do domínio (`review-validity.ts`), não contava no fecho e a tela recarregada
// o mostrava como anterior à mudança da pergunta.
describe("submitVerdict: voto copiado fora das opções atuais", () => {
  const SINGLE = {
    id: "00000000-0000-4000-8000-000000000002", name: "q2", type: "single",
    options: ["Sim", "Não"], description: "", hash: "bbbbbbbbbbbb",
  };

  it.each([
    ["opção que saiu do formulário", { ...SINGLE }, "Talvez"],
    ["\"Outro: x\" depois de desligar allow_other", { ...SINGLE, allow_other: false }, "Outro: x"],
  ])("%s é recusado sem gravar", async (_label, field, verdict) => {
    tableData = { projects: [projectRow([field])] };
    const submitVerdict = await loadSubmit();

    const result = await submitVerdict({
      projectId: "p1", documentId: "doc1", fieldName: "q2", verdict, chosenResponseId: "r1",
    });

    expect(result.error).toMatch(/não está mais no formulário/);
    expect(rpcCalls).toHaveLength(0);
  });

  // O domínio vem do schema deste projeto, não do primeiro que a query achar.
  it("schema de outro projeto não amplia o domínio", async () => {
    tableData = {
      projects: [
        projectRow([{ ...SINGLE, options: ["Sim", "Não", "Talvez"] }], "p2"),
        projectRow([SINGLE]),
      ],
    };
    const submitVerdict = await loadSubmit();

    const result = await submitVerdict({
      projectId: "p1", documentId: "doc1", fieldName: "q2", verdict: "Talvez", chosenResponseId: "r1",
    });

    expect(result.error).toMatch(/não está mais no formulário/);
    expect(rpcCalls).toHaveLength(0);
  });

  it.each([
    ["opção atual", { ...SINGLE }, "Sim", "r1"],
    ["\"Outro: x\" com allow_other ligado", { ...SINGLE, allow_other: true }, "Outro: x", "r1"],
    // O digitado ("Nenhuma correta") com o hash atual vale fora das opções.
    ["veredito digitado fora das opções", { ...SINGLE }, "Não houve", undefined],
  ])("%s grava", async (_label, field, verdict, chosenResponseId) => {
    tableData = { projects: [projectRow([field])] };
    const submitVerdict = await loadSubmit();

    const result = await submitVerdict({
      projectId: "p1", documentId: "doc1", fieldName: "q2", verdict, chosenResponseId,
    });

    expect(result).toEqual({});
    expect(rpcCalls).toHaveLength(1);
  });
});
