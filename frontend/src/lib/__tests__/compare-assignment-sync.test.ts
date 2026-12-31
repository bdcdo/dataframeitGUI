// Ressincronização dos assignments de comparação do projeto inteiro: roda
// depois de gravar o schema e pelo script de pós-deploy. O caso que a motivou:
// a pergunta muda, o veredito perde a validade, e o assignment ficava
// "concluido" com o campo pendente até alguém votar de novo no documento.
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { PydanticField } from "@/lib/types";
import {
  makeFilterAwareSupabaseMock,
  type QueryError,
  type RpcCall,
  type RpcResult,
  type WriteCall,
} from "@/test-utils/supabase-mock";
import { refreshComparisons, resyncProjectCompareAssignments } from "@/lib/server/compare-assignment-sync";
import { parseResyncArgs, resyncProjects } from "../../../scripts/compare-assignments/resync";

const HASH = "aaaaaaaaaaaa";
const FIELDS: PydanticField[] = [{
  id: "00000000-0000-4000-8000-000000000001", name: "decisao", type: "single",
  options: ["proc", "improc"], description: "", target: "all", hash: HASH,
}];

let writeCalls: WriteCall[];
let tableData: Record<string, unknown[]>;
let queryErrors: Record<string, QueryError | null>;

let rpcCalls: RpcCall[];
let syncResults: RpcResult | RpcResult[];

const client = () => makeFilterAwareSupabaseMock({
  tableData, writeCalls, queryErrors, rpcCalls, rpcResults: { sync_compare_assignment: syncResults },
}) as never;
const synced = () => rpcCalls.map((call) => (call.args as { p_assignment_id: string }).p_assignment_id);

const resp = (id: string, documentId: string, decisao: string) => ({
  id, project_id: "p1", document_id: documentId, respondent_type: "humano", respondent_id: id,
  is_latest: true, is_partial: false,
  schema_version_major: 2, schema_version_minor: 0, schema_version_patch: 0,
  answers: { decisao }, answer_field_hashes: null, updated_at: "2026-09-01T00:00:00Z",
});

const review = (id: string, documentId: string, fieldHash: string, reviewer = "rev1") => ({
  id, project_id: "p1", document_id: documentId, reviewer_id: reviewer, field_name: "decisao",
  verdict: "proc", field_hash: fieldHash, chosen_response_id: `${documentId}-a`,
});

const RODADA_ATUAL = "rodada-atual";

const assignment = (id: string, documentId: string, status: string, userId = "rev1", roundId = RODADA_ATUAL) => ({
  id, project_id: "p1", document_id: documentId, user_id: userId, type: "comparacao", round_id: roundId,
  status, completed_at: status === "concluido" ? "2026-09-01T00:00:00Z" : null,
});

beforeEach(() => {
  writeCalls = [];
  rpcCalls = [];
  syncResults = { data: null };
  queryErrors = {};
  tableData = {
    projects: [{
      id: "p1", name: "Projeto", pydantic_fields: FIELDS,
      schema_version_major: 2, schema_version_minor: 0, schema_version_patch: 0,
      current_round_id: RODADA_ATUAL, schema_revision: 7,
    }],
    project_members: ["rev1", "rev2", "u3"].map((user_id) => ({ id: `m-${user_id}`, project_id: "p1", user_id })),
    assignments: [assignment("a-doc1", "doc1", "concluido"), assignment("a-doc2", "doc2", "concluido")],
    // Os dois documentos divergem em `decisao`.
    responses: [resp("doc1-a", "doc1", "proc"), resp("doc1-b", "doc1", "improc"),
      resp("doc2-a", "doc2", "proc"), resp("doc2-b", "doc2", "improc")],
    // doc1: veredito sobre a pergunta atual; doc2: sobre a versão anterior.
    reviews: [review("r1", "doc1", HASH), review("r2", "doc2", "ffffffffffff")],
  };
});

describe("resyncProjectCompareAssignments", () => {
  it("reabre o assignment cujo veredito perdeu a validade e deixa o válido concluído", async () => {
    const report = await resyncProjectCompareAssignments(client(), "p1");

    expect(report).toEqual({
      checked: 2,
      changes: [{ assignmentId: "a-doc2", documentId: "doc2", userId: "rev1", from: "concluido", to: "pendente" }],
    });
    // O banco recebe a leitura, e é ele que decide o status.
    expect(rpcCalls).toEqual([{ fn: "sync_compare_assignment", args: {
      p_assignment_id: "a-doc2",
      p_comparison: {
        fields_to_resolve: ["decisao"], schema_revision: 7,
        responses: { "doc2-a": "2026-09-01T00:00:00Z", "doc2-b": "2026-09-01T00:00:00Z" },
      },
    } }]);
    expect(writeCalls).toEqual([]);
  });

  it("dryRun lista o que mudaria sem gravar", async () => {
    const report = await resyncProjectCompareAssignments(client(), "p1", { dryRun: true });

    expect(report.changes.map((c) => c.assignmentId)).toEqual(["a-doc2"]);
    expect(rpcCalls).toEqual([]);
  });

  it("é idempotente: com os status já certos, não grava nada", async () => {
    tableData.assignments = [assignment("a-doc1", "doc1", "concluido"), assignment("a-doc2", "doc2", "pendente")];

    const report = await resyncProjectCompareAssignments(client(), "p1");

    expect(report.changes).toEqual([]);
    expect(rpcCalls).toEqual([]);
  });

  it("conclui o assignment cujo veredito válido nunca tinha fechado o documento", async () => {
    tableData.assignments = [assignment("a-doc1", "doc1", "em_andamento")];

    const report = await resyncProjectCompareAssignments(client(), "p1");

    expect(report.changes).toEqual([expect.objectContaining({ assignmentId: "a-doc1", to: "concluido" })]);
  });

  it("lê além da primeira página do PostgREST", async () => {
    // 1000 reviews de outros revisores antes da que decide o doc1: sem
    // paginar, a do rev1 ficaria de fora e o documento pareceria sem veredito.
    tableData.assignments = [assignment("a-doc1", "doc1", "pendente")];
    tableData.reviews = [
      ...Array.from({ length: 1000 }, (_, i) => review(`x${i}`, "doc1", HASH, `outro${i}`)),
      review("z-final", "doc1", HASH),
    ];

    const report = await resyncProjectCompareAssignments(client(), "p1", { dryRun: true });

    expect(report.changes).toEqual([expect.objectContaining({ assignmentId: "a-doc1", to: "concluido" })]);
  });

  // Só uma comparação pode estar ativa por documento e rodada (índice parcial
  // assignments_one_active_comparacao_per_doc_round): a ordem decide quem reabre,
  // e a recusa da seguinte só vai ao log.
  it("com duas concluídas no mesmo documento, reabre a mais recente primeiro e não conta a recusada", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    tableData.assignments = [
      { ...assignment("a-antiga", "doc2", "concluido", "rev1"), completed_at: "2026-08-01T00:00:00Z" },
      { ...assignment("a-recente", "doc2", "concluido", "rev2"), completed_at: "2026-09-10T00:00:00Z" },
    ];
    syncResults = [{ data: null }, { data: {
      assignmentId: "a-antiga", previousStatus: "concluido", intendedStatus: "pendente", errorCode: "23505",
    } }];

    const report = await resyncProjectCompareAssignments(client(), "p1");

    expect(synced()).toEqual(["a-recente", "a-antiga"]);
    expect(report.changes.map((change) => change.assignmentId)).toEqual(["a-recente"]);
    expect(warn.mock.calls).toEqual([[expect.stringContaining("regression_blocked_by_active_assignment")]]);
    warn.mockRestore();
  });

  describe("documento que muda entre a leitura e a gravação", () => {
    const stale = { error: { code: "P0R02", message: "o documento mudou depois da leitura" } };
    beforeEach(() => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      return () => warn.mockRestore();
    });

    it("é relido e refeito uma vez, sem repetir os outros", async () => {
      tableData.reviews = [];
      syncResults = [stale, { data: null }, { data: null }];

      const report = await resyncProjectCompareAssignments(client(), "p1");

      expect(synced()).toEqual(["a-doc1", "a-doc2", "a-doc1"]);
      expect(report.checked).toBe(2);
      expect(report.changes.map((change) => change.assignmentId).sort()).toEqual(["a-doc1", "a-doc2"]);
    });

    it("se muda de novo, a ressincronização falha", async () => {
      syncResults = [stale, stale];
      await expect(resyncProjectCompareAssignments(client(), "p1")).rejects.toThrow(/mudaram de novo.*doc2/);
    });
  });

  it("falha do banco que não é recusa esperada lança", async () => {
    syncResults = { error: { code: "XX000", message: "caiu" } };
    await expect(resyncProjectCompareAssignments(client(), "p1")).rejects.toThrow("caiu");
  });

  // Comparação de rodada antiga é histórico. Reabri-la chamaria um segundo
  // revisor para a célula que a rodada corrente já rearbitra, e o gatilho
  // contra autoarbitragem recusa a reabertura quando o revisor antigo
  // codificou o documento na rodada corrente.
  it("só lê e grava assignments da rodada corrente", async () => {
    tableData.reviews.push(review("r3", "doc2", "ffffffffffff", "rev2"));
    tableData.assignments.push(assignment("a-antiga", "doc2", "concluido", "rev2", "rodada-antiga"));

    const report = await resyncProjectCompareAssignments(client(), "p1");

    expect(report).toEqual({
      checked: 2,
      changes: [{ assignmentId: "a-doc2", documentId: "doc2", userId: "rev1", from: "concluido", to: "pendente" }],
    });
    expect(synced()).toEqual(["a-doc2"]);
  });

  it("projeto sem rodada corrente não tem o que ressincronizar", async () => {
    (tableData.projects[0] as { current_round_id: string | null }).current_round_id = null;
    queryErrors["assignments:select"] = { message: "não deveria ler assignments" };

    const report = await resyncProjectCompareAssignments(client(), "p1");

    expect(report).toEqual({ checked: 0, changes: [] });
    expect(rpcCalls).toEqual([]);
  });

  it("não mexe em assignment de outro tipo", async () => {
    tableData.assignments = [{ ...assignment("a-doc2", "doc2", "concluido"), type: "codificacao" }];

    const report = await resyncProjectCompareAssignments(client(), "p1");

    expect(report).toEqual({ checked: 0, changes: [] });
    expect(rpcCalls).toEqual([]);
  });
});

describe("refreshComparisons", () => {
  it("conclui a pendente cujas respostas concordam; das concluídas que voltaram a divergir, reabre só a sem voto", async () => {
    tableData.assignments = [assignment("a-doc1", "doc1", "pendente"), assignment("a-doc2", "doc2", "concluido"),
      assignment("a-doc3", "doc3", "concluido")];
    // O voto de doc2 é sobre outra versão da pergunta, e mesmo assim é voto.
    tableData.reviews = [review("r2", "doc2", "ffffffffffff")];
    tableData.responses = [resp("doc1-a", "doc1", "proc"), resp("doc1-b", "doc1", "proc"),
      resp("doc2-a", "doc2", "proc"), resp("doc2-b", "doc2", "improc"),
      resp("doc3-a", "doc3", "proc"), resp("doc3-b", "doc3", "improc")];

    await refreshComparisons(client(), "p1", ["doc1", "doc2", "doc3"]);

    expect(synced()).toEqual(["a-doc1", "a-doc3"]);
    expect(rpcCalls[0].args).toMatchObject({ p_comparison: { fields_to_resolve: [] } });
  });

  it("espera a codificação ainda aberta no documento: ela pode divergir", async () => {
    tableData.responses = [resp("doc1-a", "doc1", "proc"), resp("doc1-b", "doc1", "proc")];
    const open = { ...assignment("cod", "doc1", "em_andamento", "u3"), type: "codificacao" };
    tableData.assignments = [assignment("a-doc1", "doc1", "pendente"), open];
    await refreshComparisons(client(), "p1", ["doc1"]);
    // Vale também para o save do schema e a equivalência.
    await resyncProjectCompareAssignments(client(), "p1");
    expect(rpcCalls).toEqual([]);

    tableData.assignments = [assignment("a-doc1", "doc1", "pendente"), { ...open, status: "concluido" }];
    await refreshComparisons(client(), "p1", ["doc1"]);
    expect(synced()).toEqual(["a-doc1"]);
  });

  it("codificação começada por quem saiu do projeto não segura a comparação", async () => {
    tableData.responses = [resp("doc1-a", "doc1", "proc"), resp("doc1-b", "doc1", "proc")];
    tableData.assignments = [assignment("a-doc1", "doc1", "pendente"),
      { ...assignment("cod", "doc1", "em_andamento", "u3"), type: "codificacao" }];
    tableData.project_members = tableData.project_members.filter((m) => (m as { user_id: string }).user_id !== "u3");
    await refreshComparisons(client(), "p1");
    expect(synced()).toEqual(["a-doc1"]);
  });

  it("a comparação concluída por quem saiu do projeto não reabre", async () => {
    tableData.assignments = [assignment("a-saiu", "doc2", "concluido", "rev2"), assignment("a-fica", "doc2", "concluido")];
    tableData.project_members = [{ id: "m1", project_id: "p1", user_id: "rev1" }];
    await resyncProjectCompareAssignments(client(), "p1");
    expect(synced()).toEqual(["a-fica"]);
  });

  it("a comparação aberta de quem saiu ainda se conclui", async () => {
    tableData.responses = [resp("doc1-a", "doc1", "proc"), resp("doc1-b", "doc1", "proc")];
    tableData.assignments = [assignment("a-saiu", "doc1", "em_andamento", "rev2")];
    tableData.project_members = [{ id: "m1", project_id: "p1", user_id: "rev1" }];
    await refreshComparisons(client(), "p1");
    expect(synced()).toEqual(["a-saiu"]);
  });

  it("não conclui sem duas respostas a comparar", async () => {
    tableData.assignments = [assignment("a-doc1", "doc1", "pendente")];
    tableData.responses = [resp("doc1-a", "doc1", "proc")];
    await refreshComparisons(client(), "p1", ["doc1"]);
    expect(rpcCalls).toEqual([]);
  });

  it("a repetição do documento que mudou também não reabre a votada", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    tableData.assignments = [assignment("a-doc1", "doc1", "pendente"),
      { ...assignment("a-outra", "doc1", "concluido", "rev2") }];
    syncResults = [{ error: { code: "P0R02", message: "o documento mudou depois da leitura" } }, { data: null }];
    await refreshComparisons(client(), "p1", ["doc1"]);
    expect(synced()).toEqual(["a-doc1", "a-doc1"]);
    warn.mockRestore();
  });

  it("falha vai ao log: a gravação que a antecedeu já valeu", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    queryErrors["assignments:select"] = { message: "caiu" };
    await expect(refreshComparisons(client(), "p1", ["doc1"])).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("caiu"));
    error.mockRestore();
  });
});

describe("resyncProjects (o script de pós-deploy)", () => {
  it("falha num projeto sai com código 1, relatada, sem parar os outros", async () => {
    queryErrors["assignments:select"] = { message: "tempo esgotado" };
    tableData.projects.push({ id: "p2", name: "Outro", pydantic_fields: [], current_round_id: "rodada-p2" });
    const lines: string[] = [];

    const code = await resyncProjects(client(), ["p1", "p2"], false, (line) => lines.push(line));

    expect(code).toBe(1);
    expect(lines.filter((l) => l.includes("falhou: assignments: tempo esgotado"))).toHaveLength(2);
  });
});

describe("parseResyncArgs (uso do script)", () => {
  it.each([
    ["--project X --dryrun", null],
    ["--project X --force", null],
    ["--project a --project b", null],
    ["--project --dry-run", null],
    ["--all --project X", null],
    ["", null],
    ["--project X", { projectId: "X", dryRun: false }],
    ["--project X --dry-run", { projectId: "X", dryRun: true }],
    ["--all", { dryRun: false }],
    ["--all --dry-run", { dryRun: true }],
  ])("%j -> %j", (args, expected) => {
    expect(parseResyncArgs(args.split(" ").filter(Boolean))).toEqual(expected);
  });
});
