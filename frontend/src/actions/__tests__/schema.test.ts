import { beforeEach, describe, expect, it, vi } from "vitest";
import { copyWithRef, loggedLine } from "@/test-utils/error-ref";
import {
  makeFilterAwareSupabaseMock,
  type ReadCall,
  type RpcCall,
  type RpcResult,
  type QueryError,
  type WriteCall,
} from "@/test-utils/supabase-mock";
import { EMPTY_BASELINE, FIELD, projectRow } from "./schema-test-fixtures";
import { planSchemaPersistence } from "@/lib/schema-utils";
import type { PydanticField } from "@/lib/types";
import { LLM_AMBIGUITIES_FIELD } from "@/lib/standard-questions";
import { revalidatePath } from "next/cache";

const state = vi.hoisted(() => ({
  writes: [] as WriteCall[],
  rpcs: [] as RpcCall[],
  reads: [] as ReadCall[],
  tableData: {} as Record<string, unknown[]>,
  queryErrors: {} as Record<string, QueryError>,
  afterRead: undefined as ((source: string) => void) | undefined,
  rpcResults: {} as Record<string, RpcResult | RpcResult[]>,
}));
// Espião na fronteira: a regra da ressincronização tem teste próprio
// (compare-assignment-sync.test.ts); aqui só interessa QUE o save a dispara.
const resyncMock = vi.hoisted(() => vi.fn(async () => ({ checked: 0, changes: [] })));
vi.mock("@/lib/server/compare-assignment-sync", () => ({ resyncProjectCompareAssignments: resyncMock }));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser: async () => ({ id: "userCoord" }) }));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () =>
    makeFilterAwareSupabaseMock({
      tableData: state.tableData,
      queryErrors: state.queryErrors,
      writeCalls: state.writes,
      rpcCalls: state.rpcs,
      readCalls: state.reads,
      rpcResults: state.rpcResults,
      afterRead: state.afterRead,
      projectColumns: true,
    }),
}));

import {
  publishMajorVersion,
  saveLlmConfig,
  savePrompt,
  saveSchemaFromGUI,
  toggleLlmField,
} from "../schema";

function commitRow(overrides: Record<string, unknown> = {}) {
  return {
    status: "saved",
    schema_revision: 1,
    pydantic_fields: [{ ...FIELD, hash: "field-hash" }],
    schema_version_major: 0,
    schema_version_minor: 2,
    schema_version_patch: 0,
    ...overrides,
  };
}

beforeEach(() => {
  state.writes = [];
  state.rpcs = [];
  state.reads = [];
  state.tableData = {};
  state.queryErrors = {};
  state.afterRead = undefined;
  state.rpcResults = {};
  resyncMock.mockClear();
  vi.mocked(revalidatePath).mockClear();
});

describe("toggleLlmField — retry CAS no servidor", () => {
  it("recalcula sobre a revisão atual após conflito inicial e faz um único commit", async () => {
    state.tableData = { projects: [projectRow({ schema_revision: 3 })] };
    state.rpcResults = { commit_schema_and_reopen: { data: commitRow({ schema_revision: 4 }) } };

    const result = await toggleLlmField("p1", LLM_AMBIGUITIES_FIELD, true, EMPTY_BASELINE);

    expect(result.status).toBe("saved");
    expect(state.rpcs.filter((rpc) => rpc.fn === "commit_schema_and_reopen")).toHaveLength(1);
    expect(state.rpcs.find((rpc) => rpc.fn === "commit_schema_and_reopen")?.args).toMatchObject({ p_expected_revision: 3 });
  });

  it("segunda colisão devolve conflito sem repetir UPDATE", async () => {
    state.tableData = { projects: [projectRow({ schema_revision: 3 })] };
    state.rpcResults = { commit_schema_and_reopen: { data: commitRow({ status: "conflict", schema_revision: 4 }) } };

    const result = await toggleLlmField("p1", LLM_AMBIGUITIES_FIELD, true, EMPTY_BASELINE);

    expect(result.status).toBe("conflict");
    expect(state.rpcs.filter((rpc) => rpc.fn === "commit_schema_and_reopen")).toHaveLength(1);
  });

  it("toggle já aplicado volta saved sem RPC e revalida as props", async () => {
    state.tableData = { projects: [projectRow({ pydantic_fields: [{ ...LLM_AMBIGUITIES_FIELD, id: FIELD.id }] })] };

    const result = await toggleLlmField("p1", LLM_AMBIGUITIES_FIELD, true, EMPTY_BASELINE);

    expect(result.status).toBe("saved");
    expect(state.rpcs.filter((rpc) => rpc.fn === "commit_schema_and_reopen")).toHaveLength(0);
    expect(revalidatePath).toHaveBeenCalledWith("/projects/p1/llm/configure");
  });
});

// Uma mudança de schema pode tirar a validade de vereditos (hash da pergunta,
// opções) e mudar a divergência (piso de versão). O status do assignment de
// comparação só era recalculado no voto, e o parecer ficava "concluido" com
// campos pendentes.
describe("gravar o schema ressincroniza os assignments de comparação", () => {
  it("save gravado dispara a ressincronização do projeto", async () => {
    state.tableData = { projects: [projectRow()] };
    state.rpcResults = { commit_schema_and_reopen: { data: commitRow() } };

    const result = await saveSchemaFromGUI("p1", [FIELD], EMPTY_BASELINE);

    expect(result.status).toBe("saved");
    expect(resyncMock).toHaveBeenCalledTimes(1);
    expect(resyncMock).toHaveBeenCalledWith(expect.anything(), "p1");
  });

  it("falha da ressincronização não desfaz o save", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    resyncMock.mockRejectedValueOnce(new Error("rede"));
    state.tableData = { projects: [projectRow()] };
    state.rpcResults = { commit_schema_and_reopen: { data: commitRow() } };

    const result = await saveSchemaFromGUI("p1", [FIELD], EMPTY_BASELINE);

    expect(result.status).toBe("saved");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("rede"));
    error.mockRestore();
  });

  it.each([
    ["conflito", { data: commitRow({ status: "conflict", schema_revision: 4 }) }],
    ["erro", { error: { message: "histórico indisponível" } }],
  ])("save com %s não ressincroniza", async (_label, rpcResult) => {
    state.tableData = { projects: [projectRow()] };
    state.rpcResults = { commit_schema_and_reopen: rpcResult };

    await saveSchemaFromGUI("p1", [FIELD], EMPTY_BASELINE);

    expect(resyncMock).not.toHaveBeenCalled();
  });

  // A reconstrução do histórico reatribui a versão das respostas, e o piso de
  // versão da Comparação passa a contar outras respostas.
  it("publicar MAJOR ressincroniza: o piso de versão muda a divergência", async () => {
    state.tableData = {
      projects: [projectRow({
        pydantic_fields: [FIELD],
        schema_revision: 7,
      })],
    };
    state.rpcResults = { commit_project_schema: { data: commitRow({ schema_revision: 8, schema_version_major: 1 }) } };

    const result = await publishMajorVersion("p1", { revision: 7 });

    expect(result.status).toBe("saved");
    expect(resyncMock).toHaveBeenCalledWith(expect.anything(), "p1");
  });
});

describe("saveSchemaFromGUI", () => {
  it("persiste schema e histórico numa única RPC e devolve snapshot canônico", async () => {
    state.tableData = { projects: [projectRow()] };
    state.rpcResults = { commit_schema_and_reopen: { data: commitRow() } };

    const result = await saveSchemaFromGUI("p1", [FIELD], EMPTY_BASELINE);

    expect(result).toEqual({
      status: "saved",
      snapshot: {
        revision: 1,
        version: "0.2.0",
        fields: [{ ...FIELD, hash: "field-hash" }],
      },
    });
    expect(state.rpcs).toHaveLength(1);
    expect(state.rpcs[0]).toMatchObject({
      fn: "commit_schema_and_reopen",
      args: {
        p_project_id: "p1",
        p_expected_revision: 0,
        p_version_major: 0,
        p_version_minor: 2,
        p_version_patch: 0,
        p_change_type: "minor",
        p_changed_by: "userCoord",
        p_log_entries: [expect.objectContaining({ field_name: "q1" })],
      },
    });
    expect(state.writes).toHaveLength(0);
  });

  it("permite o primeiro save quando o projeto parte do schema vazio canônico", async () => {
    state.tableData = {
      projects: [projectRow({ pydantic_fields: [] })],
    };
    state.rpcResults = { commit_schema_and_reopen: { data: commitRow() } };

    const result = await saveSchemaFromGUI("p1", [FIELD], EMPTY_BASELINE);

    expect(result.status).toBe("saved");
    expect(state.rpcs).toHaveLength(1);
  });

  it("baseline antigo retorna conflito antes de calcular ou escrever", async () => {
    state.tableData = {
      projects: [projectRow({
        schema_revision: 2,
        schema_version_minor: 3,
        pydantic_fields: [FIELD],
      })],
    };

    const result = await saveSchemaFromGUI("p1", [FIELD], EMPTY_BASELINE);

    expect(result).toEqual({
      status: "conflict",
      current: { fields: [FIELD], version: "0.3.0", revision: 2 },
    });
    expect(state.rpcs).toHaveLength(0);
  });

  it("corrida depois da leitura mapeia o snapshot remoto retornado pela RPC", async () => {
    const remote = { ...FIELD, description: "Mudança remota" };
    state.tableData = { projects: [projectRow()] };
    state.rpcResults = {
      commit_schema_and_reopen: {
        data: commitRow({
          status: "conflict",
          schema_revision: 4,
          schema_version_minor: 3,
          pydantic_fields: [remote],
        }),
      },
    };

    const result = await saveSchemaFromGUI("p1", [FIELD], EMPTY_BASELINE);

    expect(result).toEqual({
      status: "conflict",
      current: { fields: [remote], version: "0.3.0", revision: 4 },
    });
  });

  it("falha transacional só pode retornar error, nunca saved + error", async () => {
    state.tableData = { projects: [projectRow()] };
    state.rpcResults = {
      commit_schema_and_reopen: { error: { message: "histórico indisponível" } },
    };

    const result = await saveSchemaFromGUI("p1", [FIELD], EMPTY_BASELINE);

    expect(result.status).toBe("error");
    expect("snapshot" in result).toBe(false);
  });

  // Violação de contrato (payload malformado, log vazio, semver incompatível) é
  // diagnóstico de desenvolvedor: o usuário não tem ação possível e a UI é
  // pt-BR. A mensagem crua do Postgres vai para o log do servidor, não ao toast.
  it("erro de contrato da RPC não vaza a mensagem do Postgres", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    state.tableData = { projects: [projectRow()] };
    state.rpcResults = {
      commit_schema_and_reopen: {
        error: {
          code: "22023",
          message: "p_log_entries must be a non-empty JSON array",
        },
      },
    };

    const result = await saveSchemaFromGUI("p1", [FIELD], EMPTY_BASELINE);

    expect(result).toEqual({
      status: "error",
      message: copyWithRef("Não foi possível salvar o schema. Tente novamente."),
    });
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine("[schema] commit_project_schema falhou", { code: "22023" }),
    );
    consoleError.mockRestore();
  });

  it("recusa schema vazio na fronteira canônica", async () => {
    state.tableData = {
      projects: [projectRow({ pydantic_fields: [FIELD] })],
    };
    const result = await saveSchemaFromGUI("p1", [], {
      revision: 0,
    });
    expect(result).toMatchObject({ status: "error", message: expect.stringMatching(/inválido/i) });
    expect(state.rpcs).toHaveLength(0);
  });

  it("save sem mudanças mantém a revisão e não chama a RPC", async () => {
    state.tableData = {
      projects: [projectRow({ pydantic_fields: [FIELD] })],
    };
    const result = await saveSchemaFromGUI("p1", [FIELD], EMPTY_BASELINE);
    expect(result).toEqual({
      status: "saved",
      snapshot: { fields: [FIELD], version: "0.1.0", revision: 0 },
    });
    expect(state.rpcs).toHaveLength(0);
  });

  it("rejeita propriedades desconhecidas recebidas do cliente", async () => {
    state.tableData = { projects: [projectRow()] };
    const malformed = [{ ...FIELD, unexpected: "client input" }] as unknown as PydanticField[];
    const result = await saveSchemaFromGUI("p1", malformed, EMPTY_BASELINE);
    expect(result).toMatchObject({ status: "error", message: expect.stringMatching(/inválido/i) });
    expect(state.rpcs).toHaveLength(0);
  });

  // #502: o superRefine já nomeia o campo culpado, mas a action devolvia só a
  // copy genérica. Num projeto com um campo legado que passa no contrato de
  // persistência e falha no de save, editar QUALQUER outro campo pelo
  // EditFieldDialog falhava sem apontar qual campo corrigir.
  it("erro de validação do save nomeia o campo culpado", async () => {
    const legacy = {
      ...FIELD,
      id: "00000000-0000-4000-8000-000000000002",
      name: "q2",
      description: "",
    };
    state.tableData = {
      projects: [projectRow({ pydantic_fields: [FIELD, legacy] })],
    };

    const result = await saveSchemaFromGUI(
      "p1",
      [{ ...FIELD, description: "Pergunta 1 revisada" }, legacy],
      EMPTY_BASELINE,
    );

    expect(result).toEqual({
      status: "error",
      message:
        'O schema enviado é inválido. Campo 2 ("q2"): descrição não pode ser vazia',
    });
    expect(state.rpcs).toHaveLength(0);
  });

  // Erro estrutural do Zod vem com texto em inglês ("Unrecognized key"): não
  // vai ao toast pt-BR, mas o número do campo sim.
  it("erro estrutural nomeia o campo sem expor o texto do Zod", async () => {
    state.tableData = { projects: [projectRow()] };
    const malformed = [{ ...FIELD, unexpected: "client input" }] as unknown as PydanticField[];

    const result = await saveSchemaFromGUI("p1", malformed, EMPTY_BASELINE);

    expect(result).toEqual({
      status: "error",
      message: 'O schema enviado é inválido. Campo 1 ("q1"): formato inválido em unexpected',
    });
  });

  it("toast lista no máximo três erros e conta o resto", async () => {
    state.tableData = { projects: [projectRow()] };
    const blank = (n: number): PydanticField => ({
      ...FIELD,
      id: `00000000-0000-4000-8000-00000000000${n}`,
      name: `q${n}`,
      description: "",
    });

    const result = await saveSchemaFromGUI(
      "p1",
      [1, 2, 3, 4, 5].map(blank),
      EMPTY_BASELINE,
    );

    expect(result).toEqual({
      status: "error",
      message:
        'O schema enviado é inválido. Campo 1 ("q1"): descrição não pode ser vazia; ' +
        'Campo 2 ("q2"): descrição não pode ser vazia; Campo 3 ("q3"): descrição não pode ser vazia (e mais 2)',
    });
  });

  it("não tenta salvar quando o schema persistido viola o contrato", async () => {
    state.tableData = {
      projects: [projectRow({ pydantic_fields: [FIELD, { ...FIELD, description: "Duplicado" }] })],
    };

    const result = await saveSchemaFromGUI("p1", [FIELD], EMPTY_BASELINE);

    expect(result).toMatchObject({
      status: "error",
      message: expect.stringMatching(/persistido.*inválido/i),
    });
    expect(state.rpcs).toHaveLength(0);
  });
});

describe("salvar o formulário pede de novo a pergunta alterada (#1128)", () => {
  const saved = planSchemaPersistence([], [FIELD], { major: 0, minor: 1, patch: 0 }).fieldsWithHash;
  const edited = [{ ...FIELD, description: "Pergunta reescrita" }];
  const TASK = { id: "a1", project_id: "p1", document_id: "d1", user_id: "ana", type: "codificacao" };

  beforeEach(() => {
    state.tableData = {
      projects: [projectRow({ pydantic_fields: saved, current_round_id: "atual" })],
      assignments: [
        { ...TASK, round_id: "atual", reopened_fields: [], documents: { excluded_at: null } },
        { ...TASK, id: "a0", round_id: "antiga", reopened_fields: [], documents: { excluded_at: null } },
      ],
      responses: [{
        id: "r1", project_id: "p1", document_id: "d1", respondent_type: "humano", respondent_id: "ana", round_id: "atual",
        is_latest: true, is_partial: false, answers: { q1: "resposta" }, answer_field_hashes: { q1: saved[0].hash },
        updated_at: "em-r1",
      }],
      project_members: [{ id: "m1", project_id: "p1", user_id: "ana" }],
    };
    state.rpcResults = { commit_schema_and_reopen: { data: commitRow() } };
  });

  const reopenOf = (index = 0) => (state.rpcs[index].args as { p_reopen: unknown }).p_reopen;

  it("por padrão, só na rodada corrente, na mesma RPC do save", async () => {
    expect((await saveSchemaFromGUI("p1", edited, EMPTY_BASELINE)).status).toBe("saved");
    expect(state.rpcs).toHaveLength(1);
    expect(reopenOf()).toEqual({
      read: { a1: ["em-r1", []] },
      updates: [{ id: "a1", reopened_fields: ["q1"] }],
    });
  });

  it("desmarcada no aviso, não reabre, e o histórico registra a escolha", async () => {
    await saveSchemaFromGUI("p1", edited, EMPTY_BASELINE, ["q1"]);
    expect(reopenOf()).toBeNull();
    expect(state.rpcs[0].args).toMatchObject({
      p_log_entries: [expect.objectContaining({ change_summary: expect.stringContaining("respostas anteriores mantidas") })],
    });
  });

  it("desmarcada depois de já pedida, o pedido é retirado", async () => {
    state.tableData.assignments = [{ ...TASK, round_id: "atual", reopened_fields: ["q1"], documents: { excluded_at: null } }];
    await saveSchemaFromGUI("p1", edited, EMPTY_BASELINE, ["q1"]);
    expect(reopenOf()).toEqual({ read: { a1: ["em-r1", ["q1"]] }, updates: [{ id: "a1", reopened_fields: [] }] });
  });

  it("mudança que não altera a pergunta não reabre", async () => {
    await saveSchemaFromGUI("p1", [{ ...FIELD, help_text: "Só esclarece" }], EMPTY_BASELINE);
    expect(reopenOf()).toBeNull();
  });

  it("codificação enviada no meio do save: relê e tenta de novo", async () => {
    state.rpcResults = {
      commit_schema_and_reopen: [{ error: { code: "P0R02", message: "mudou" } }, { data: commitRow() }],
    };
    expect((await saveSchemaFromGUI("p1", edited, EMPTY_BASELINE)).status).toBe("saved");
    expect(state.rpcs).toHaveLength(2);
  });
});

describe("publishMajorVersion", () => {
  it("publica MAJOR e histórico na mesma RPC", async () => {
    state.tableData = {
      projects: [projectRow({
        pydantic_fields: [FIELD],
        schema_version_minor: 18,
        schema_revision: 7,
      })],
    };
    state.rpcResults = {
      commit_project_schema: {
        data: commitRow({
          schema_revision: 8,
          schema_version_major: 1,
          schema_version_minor: 0,
          pydantic_fields: [FIELD],
        }),
      },
    };

    const result = await publishMajorVersion("p1", {
      revision: 7,
    });

    expect(result).toMatchObject({
      status: "saved",
      snapshot: { revision: 8, version: "1.0.0" },
    });
    expect(state.rpcs[0]).toMatchObject({
      fn: "commit_project_schema",
      args: {
        p_expected_revision: 7,
        p_change_type: "major",
        p_version_major: 1,
        p_version_minor: 0,
        p_version_patch: 0,
        p_log_entries: [expect.objectContaining({ field_name: "(projeto)" })],
      },
    });
    expect(state.writes).toHaveLength(0);
  });

  it("recusa publicar MAJOR em projeto sem pergunta", async () => {
    state.tableData = {
      projects: [projectRow({
        pydantic_fields: [],
        schema_revision: 7,
      })],
    };

    const result = await publishMajorVersion("p1", { revision: 7 });

    expect(result).toMatchObject({
      status: "error",
      message: expect.stringMatching(/schema salvo/i),
    });
    expect(state.rpcs).toHaveLength(0);
  });

  it("não publica sobre uma revisão que o usuário nunca viu", async () => {
    state.tableData = {
      projects: [projectRow({
        schema_revision: 8,
        schema_version_minor: 19,
      })],
    };
    const result = await publishMajorVersion("p1", {
      revision: 7,
    });
    expect(result).toMatchObject({
      status: "conflict",
      current: { revision: 8, version: "0.19.0" },
    });
    expect(state.rpcs).toHaveLength(0);
  });
});

// O texto do Postgres e o da falha de rede iam crus, em inglês, ao toast pt-BR:
// vão para o log, e o toast recebe a copy do fluxo.
describe("erro de servidor não chega cru ao toast", () => {
  const postgresError = { code: "57014", message: "canceling statement due to statement timeout" };

  it.each([
    ["savePrompt", () => savePrompt("p1", "prompt"), "Não foi possível salvar o prompt. Tente novamente."],
    [
      "saveLlmConfig",
      () => saveLlmConfig("p1", { llm_provider: "google_genai", llm_model: "gemini-3.7-flash", llm_kwargs: {} }),
      "Não foi possível salvar a configuração do LLM. Tente novamente.",
    ],
  ])("%s", async (_, run, copy) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    state.queryErrors["projects:update"] = postgresError;

    const result = await run();

    expect(result).toEqual({ error: copyWithRef(copy) });
    expect(consoleError).toHaveBeenCalledWith(
      // O `code` do Postgres é o que diferencia timeout de violação no log:
      // `updateOrThrow` o descartava, e o log saía com `code: undefined`.
      loggedLine(/\[schema\] save d[oa] (?:prompt|configuração do LLM) falhou/, { code: postgresError.code, message: postgresError.message }),
    );
    consoleError.mockRestore();
  });
});

describe("savePrompt / saveLlmConfig", () => {
  it("mantém as mensagens específicas quando RLS filtra o update", async () => {
    state.tableData = { projects: [] };
    await expect(savePrompt("p1", "prompt")).resolves.toEqual({
      error: "Não foi possível salvar o prompt: sem permissão para alterar este projeto.",
    });
    // Config válida de propósito: com provider ou modelo fora do registry a
    // action recusa antes de tocar no banco, e este teste passaria a medir a
    // validação em vez do caminho de RLS que ele existe para cobrir.
    state.tableData = { projects: [] };
    await expect(saveLlmConfig("p1", {
      llm_provider: "google_genai",
      llm_model: "gemini-3.7-flash",
      llm_kwargs: {},
    })).resolves.toEqual({ error: "Não foi possível salvar a configuração do LLM: sem permissão para alterar este projeto." });
    expect(state.writes.map((write) => write.filters)).toEqual([
      [["eq", "id", "p1"]],
      [["eq", "id", "p1"]],
    ]);
  });

  // A coluna `llm_model` ia crua ao provider, sem validação em ponto algum do
  // caminho: foi um ID inexistente gravado aqui que queimou 26 chamadas em
  // produção. Recusar na escrita torna o valor ruim impossível de persistir.
  it("recusa provider fora do registry sem tocar no banco", async () => {
    const result = await saveLlmConfig("p1", {
      llm_provider: "google",
      llm_model: "gemini-3.7-flash",
      llm_kwargs: {},
    });
    expect(result.error).toMatch(/provedor de llm desconhecido/i);
    expect(state.writes).toEqual([]);
  });

  it("recusa modelo que o provider não oferece sem tocar no banco", async () => {
    const result = await saveLlmConfig("p1", {
      llm_provider: "google_genai",
      llm_model: "gemini-3-flash",
      llm_kwargs: {},
    });
    // A mensagem nomeia as opções válidas: quem cair aqui está com uma UI
    // dessincronizada do registry e precisa saber para onde ir.
    expect(result.error).toMatch(/gemini-3-flash/);
    expect(result.error).toMatch(/gemini-3\.7-flash/);
    expect(state.writes).toEqual([]);
  });

  it("descarta o kwarg que o modelo escolhido não aceita", async () => {
    // Cenário real: o projeto trocou de um Gemini 3.x para o 2.5 Flash Lite.
    // `buildKwargsForCapabilities` só roda nos handlers de troca da UI, nunca
    // no mount, então sem esta limpeza o thinking_level herdado sobreviveria na
    // coluna e o provider responderia 400 em todo documento da run.
    state.tableData = { projects: [{ id: "p1" }] };
    const result = await saveLlmConfig("p1", {
      llm_provider: "google_genai",
      llm_model: "gemini-2.5-flash-lite",
      llm_kwargs: { thinking_level: "high", include_justifications: true },
    });
    expect(result.error).toBeUndefined();
    expect(state.writes).toEqual([
      {
        table: "projects",
        op: "update",
        filters: [["eq", "id", "p1"]],
        payload: {
          llm_provider: "google_genai",
          llm_model: "gemini-2.5-flash-lite",
          // Sem temperature: a higienização não injeta valor que o
          // coordenador não escolheu.
          llm_kwargs: { include_justifications: true },
        },
      },
    ]);
  });
});
