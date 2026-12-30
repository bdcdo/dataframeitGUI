import { beforeAll, describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { PydanticField } from "@/lib/types";
import {
  makeFilterAwareSupabaseMock,
  type QueryError,
} from "@/test-utils/supabase-mock";
import { makeEquivalenceRow } from "@/test-utils/comparison-fixtures";
import { logBlockedCompareStatus } from "@/lib/server/compare-assignment-sync";
import type { EquivalencesAfterWrite } from "@/lib/server/compare-sync";

// compare-sync.ts abre com `import "server-only"`, que LANÇA fora de um Server
// Component. Mocká-lo para no-op deixa o módulo importável no Vitest (node).
vi.mock("server-only", () => ({}));

let tableData: Record<string, unknown[]>;
let queryErrors: Record<string, QueryError | null>;

function makeClient() {
  return makeFilterAwareSupabaseMock({ tableData, writeCalls: [], queryErrors });
}

const FIELDS: PydanticField[] = [
  {
    id: "00000000-0000-4000-8000-000000000001",
    name: "decisao",
    type: "single",
    options: ["proc", "improc"],
    description: "",
    target: "all",
  },
];

// Resposta da MAJOR corrente (qualifica sob o piso latest_major). `extra`
// sobrescreve para emular rodadas antigas / pré-versionamento.
const resp = (
  id: string,
  decisao: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  project_id: "p1",
  document_id: "doc1",
  respondent_type: "humano",
  is_latest: true,
  is_partial: false,
  schema_version_major: 2,
  schema_version_minor: 0,
  schema_version_patch: 0,
  answers: { decisao },
  answer_field_hashes: null,
  ...extra,
});

const projectRow = (over: Record<string, unknown> = {}) => ({
  id: "p1",
  pydantic_fields: FIELDS,
  schema_version_major: 2,
  schema_version_minor: 0,
  schema_version_patch: 0,
  current_round_id: "r-atual",
  ...over,
});

const assignment = (status: string) => ({
  id: "a1",
  project_id: "p1",
  document_id: "doc1",
  user_id: "rev1",
  type: "comparacao",
  round_id: "r-atual",
  status,
});

beforeEach(() => {
  queryErrors = {};
  tableData = {
    projects: [projectRow()],
    assignments: [assignment("pendente")],
    responses: [],
    value_equivalences: [],
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/lib/server/compare-sync");
}, 30_000);

const CELL = { projectId: "p1", documentId: "doc1", reviewerId: "rev1" };

async function fieldsToResolve(after?: EquivalencesAfterWrite) {
  const { loadCompareState, readComparison } = await import("@/lib/server/compare-sync");
  const client = makeClient() as never;
  return (await readComparison(client, await loadCompareState(client, CELL), CELL, after))?.fields_to_resolve ?? null;
}

const withHash = () => [projectRow({ pydantic_fields: [{ ...FIELDS[0], hash: "decisao-hash" }] })];

describe("readComparison: o que falta resolver no documento", () => {
  // Acoplamento visão==fecho (#247/#286): reverter para o piso 'all' faria a
  // codificação da major antiga voltar a contar, e o documento nunca fecharia.
  it("aplica o piso latest_major: codificação de major anterior não diverge", async () => {
    tableData.responses = [
      resp("a", "proc"),
      resp("b", "proc"),
      resp("c", "improc", { schema_version_major: 1 }),
    ];
    expect(await fieldsToResolve()).toEqual([]);
  });

  it("resposta de minor anterior conta: salvar o formulário não a tira da comparação", async () => {
    tableData.projects = [projectRow({ schema_version_major: 0, schema_version_minor: 7 })];
    tableData.responses = [
      resp("a", "proc", { schema_version_major: 0, schema_version_minor: 7 }),
      resp("llm", "improc", { schema_version_major: 0, schema_version_minor: 5, respondent_type: "llm" }),
    ];
    expect(await fieldsToResolve()).toEqual(["decisao"]);
  });

  it("divergência na major corrente é o que falta", async () => {
    tableData.responses = [resp("a", "proc"), resp("b", "improc")];
    expect(await fieldsToResolve()).toEqual(["decisao"]);
  });

  // A equivalência é de valor, no projeto inteiro: a decidida em outro
  // documento funde este; e a de outra versão da pergunta não funde.
  it.each([
    ["decidida em outro documento", "decisao-hash", []],
    ["de outra versão da pergunta", "decisao-hash-antiga", ["decisao"]],
  ])("equivalência de valor %s", async (_label, fieldHash, expected) => {
    tableData.projects = withHash();
    tableData.responses = [resp("a", "proc"), resp("b", "improc")];
    tableData.value_equivalences = [
      { ...makeEquivalenceRow("decisao", { id: "x", answer: "PROC" }, { id: "y", answer: "improc" }, fieldHash), origin_document_id: "doc9" },
    ];
    expect(await fieldsToResolve()).toEqual(expected);
  });

  it("calcula sobre as equivalências como ficam depois da ação", async () => {
    tableData.projects = withHash();
    tableData.responses = [resp("a", "proc"), resp("b", "improc")];
    tableData.value_equivalences = [
      makeEquivalenceRow("decisao", { id: "a", answer: "proc" }, { id: "b", answer: "improc" }),
    ];
    expect(await fieldsToResolve(() => [])).toEqual(["decisao"]);
  });
});

// `null` deixa o status como está: não é "nada a resolver", que concluiria um
// documento que ninguém comparou na versão corrente (#286).
describe("readComparison: sem o que decidir", () => {
  it("menos de 2 respostas que contam", async () => {
    tableData.responses = [resp("a", "proc"), resp("b", "proc", { schema_version_major: null })];
    expect(await fieldsToResolve()).toBeNull();
  });

  it("projeto sem rodada corrente não lê as respostas", async () => {
    tableData.projects = [projectRow({ current_round_id: null })];
    queryErrors["responses:select"] = { message: "leitura inesperada", code: "XX000" };
    expect(await fieldsToResolve()).toBeNull();
  });

  it("comparação só em rodada antiga não lê as respostas", async () => {
    tableData.assignments = [{ ...assignment("concluido"), round_id: "r-antiga" }];
    queryErrors["responses:select"] = { message: "leitura inesperada", code: "XX000" };
    expect(await fieldsToResolve()).toBeNull();
  });
});

// Sem uma das leituras, o status sairia calculado sobre nada: a ação falha antes
// de gravar.
describe("readComparison: leitura que falha", () => {
  it.each(["projects", "assignments", "responses", "value_equivalences"])("%s lança", async (table) => {
    tableData.responses = [resp("a", "proc"), resp("b", "improc")];
    queryErrors[`${table}:select`] = { message: `falhou ${table}` };
    await expect(fieldsToResolve()).rejects.toThrow(`falhou ${table}`);
  });
});

describe("logBlockedCompareStatus", () => {
  it.each([
    ["23505", "regression_blocked_by_active_assignment"],
    ["23514", "regression_blocked_by_own_coding"],
  ])("%s registra %s numa linha", async (errorCode, event) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const blocked = { assignmentId: "a1", previousStatus: "concluido", intendedStatus: "pendente", errorCode };

    logBlockedCompareStatus(CELL, blocked);
    logBlockedCompareStatus(CELL, null);

    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.parse((warn.mock.calls[0][0] as string).slice("[compare-sync] ".length))).toEqual({
      event, projectId: "p1", documentId: "doc1", userId: "rev1", ...blocked,
    });
  });
});
