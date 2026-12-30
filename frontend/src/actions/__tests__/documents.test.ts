import { beforeAll, describe, it, expect, beforeEach, vi } from "vitest";
import { copyWithRef, loggedLine } from "@/test-utils/error-ref";
import { TEXT_CHANGE_WITH_RESPONSES_MESSAGE } from "@/lib/upload-chunking";

// Testa o filtro de conflito com o indice unico parcial
// documents_project_external_id_active_uniq (migration 20260623130000):
// uploadDocuments nao pode mais inserir external_id ja ATIVO no projeto nem
// repetido no proprio lote, senao o INSERT em lote falharia inteiro. O mock de
// documents usa linhas filtradas no SELECT e erro por operação no INSERT.
import {
  makeFilterAwareSupabaseMock,
  type QueryError,
  type RpcResult,
  type WriteCall,
  type RpcCall,
  type ReadCall,
} from "@/test-utils/supabase-mock";

let writeCalls: WriteCall[];
let rpcCalls: RpcCall[];
let readCalls: ReadCall[];
let tableData: Record<string, unknown[]>;
let queryErrors: Record<string, QueryError>;
let queryErrorForCall: Parameters<typeof makeFilterAwareSupabaseMock>[0]["queryErrorForCall"];
let serverRpcResults: Record<string, RpcResult>;

// vi.fn() (não arrow fixa) para permitir override por teste nos guards de
// exclude/restore/hardDelete — mesmo padrão de comparisons-retry.test.ts.
const hoisted = vi.hoisted(() => ({
  getUser: vi.fn<() => Promise<{ id: string } | null>>(async () => ({
    id: "userCoord",
  })),
  isCoord: vi.fn<() => Promise<boolean>>(async () => true),
  // Espiões, e não no-ops: QUAIS rotas são revalidadas é contrato observável —
  // a fila de Atribuições depende do path para não servir do Router Cache um
  // documento já excluído (#664).
  revalidatePath: vi.fn<(path: string) => void>(),
  removePdfs: vi.fn<(pdfs: { projectId: string; documentId: string; pdfHash: string }[]) => Promise<{ message: string } | null>>(async () => null),
}));
vi.mock("@/lib/server/document-pdfs", () => ({ removeDocumentPdfs: hoisted.removePdfs }));

vi.mock("next/cache", () => ({
  revalidatePath: (path: string) => hoisted.revalidatePath(path),
}));
vi.mock("@/lib/auth", () => ({
  getAuthUser: () => hoisted.getUser(),
  resolveActor: async () => {
    const user = await hoisted.getUser();
    if (!user) {
      return { ok: false, code: "unauthenticated", error: "Não autenticado" };
    }
    return { ok: true, user };
  },
  // Reimplementa a lógica real de requireCoordinator sobre os mesmos mocks
  // hoisted, para excludeDocuments/restoreDocuments/hardDeleteDocuments
  // e mantém os mesmos estados discriminados do helper real.
  requireCoordinator: async (_projectId: string, deniedMessage: string) => {
    const user = await hoisted.getUser();
    if (!user) {
      return { ok: false, code: "unauthenticated", error: "Não autenticado" };
    }
    if (!(await hoisted.isCoord())) {
      return { ok: false, code: "forbidden", error: deniedMessage };
    }
    return { ok: true, user };
  },
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () =>
    makeFilterAwareSupabaseMock({
      tableData,
      queryErrors,
      queryErrorForCall,
      writeCalls,
      readCalls,
      rpcCalls,
      rpcResults: serverRpcResults,
      projectColumns: true,
    }),
}));

beforeEach(() => {
  writeCalls = [];
  rpcCalls = [];
  readCalls = [];
  tableData = {};
  queryErrors = {};
  queryErrorForCall = undefined;
  serverRpcResults = {};
  hoisted.getUser.mockResolvedValue({ id: "userCoord" });
  hoisted.isCoord.mockResolvedValue(true);
  hoisted.revalidatePath.mockClear();
});

async function loadUpload() {
  return (await import("@/actions/documents")).uploadDocuments;
}

async function loadGetDocumentText() {
  return (await import("@/actions/documents")).getDocumentText;
}

async function loadCheck() {
  return (await import("@/actions/documents")).checkDuplicates;
}

async function loadExclude() {
  return (await import("@/actions/documents")).excludeDocuments;
}

async function loadRestore() {
  return (await import("@/actions/documents")).restoreDocuments;
}

async function loadHardDelete() {
  return (await import("@/actions/documents")).hardDeleteDocuments;
}

async function loadBrowse() {
  return (await import("@/actions/documents")).getDocumentsForBrowse;
}

async function loadRevalidateCache() {
  return (await import("@/actions/documents")).revalidateProjectDocumentsCache;
}

function insertedExternalIds(): (string | null)[] {
  const call = writeCalls.find(
    (c) => c.table === "documents" && c.op === "insert",
  );
  return ((call?.payload as { external_id: string | null }[]) ?? []).map(
    (r) => r.external_id,
  );
}

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/actions/documents");
}, 30_000);

describe("getDocumentsForBrowse — identidade", () => {
  it("reconhece como própria a resposta da própria conta", async () => {
    tableData = {
      documents: [
        {
          id: "doc-1", project_id: "project-1", excluded_at: null,
          external_id: "EXT-1", title: "Documento", created_at: "2026-07-15T00:00:00Z", exclusion_pending_at: null,
        },
        {
          id: "doc-excluded", project_id: "project-1", excluded_at: "2026-07-16T00:00:00Z",
          external_id: "EXT-2", title: "Excluído", created_at: "2026-07-16T00:00:00Z", exclusion_pending_at: null,
        },
      ],
      responses: [{ project_id: "project-1", respondent_type: "humano", document_id: "doc-1", respondent_id: "userCoord" }],
      project_comments: [],
    };
    const browse = await loadBrowse();

    const result = await browse("project-1");

    expect(result).toHaveLength(1);
    expect(result[0]?.userAlreadyResponded).toBe(true);
  });

  it("lista e conta tudo acima do corte de 1000 linhas do PostgREST, na ordem do envio", async () => {
    const pad = (i: number) => String(i).padStart(4, "0");
    const indexes = Array.from({ length: 1001 }, (_, i) => i);
    // Mesmo envio, mesmo `created_at`: a ordem é a do identificador, não a da PK.
    tableData = {
      documents: indexes.map((i) => ({
        id: `d${pad(1000 - i)}`, project_id: "project-1", excluded_at: null, external_id: `${i}`, title: null,
        created_at: "2026-07-15T00:00:00Z", exclusion_pending_at: "2026-07-16T00:00:00Z",
      })),
      responses: indexes.map((i) => ({
        id: `r${pad(i)}`, project_id: "project-1", respondent_type: "humano", document_id: `d${pad(i)}`, respondent_id: "userCoord",
      })),
      project_comments: indexes.map((i) => ({
        id: `c${pad(i)}`, project_id: "project-1", document_id: `d${pad(i)}`, author_id: "userCoord", kind: "exclusion_request",
        resolved_at: null, rejected_at: null,
      })),
    };
    const browse = await loadBrowse();

    const result = await browse("project-1");

    expect(result.map((d) => d.external_id)).toEqual(indexes.map(String));
    expect(result.filter((d) => d.responseCount !== 1 || !d.userAlreadyResponded || !d.exclusionPendingMine)).toEqual([]);
  });

  it("falha na leitura das respostas é erro, e não lista sem respostas", async () => {
    tableData = { documents: [] };
    queryErrors["responses:select"] = { message: "timeout" };
    const browse = await loadBrowse();
    await expect(browse("project-1")).rejects.toThrow(/timeout/);
  });
});

function insertedRows(): { metadata: unknown; external_id: string | null }[] {
  const call = writeCalls.find(
    (c) => c.table === "documents" && c.op === "insert",
  );
  return (
    (call?.payload as { metadata: unknown; external_id: string | null }[]) ?? []
  );
}

describe("uploadDocuments — filtro do indice unico (add_all)", () => {
  it("pula external_id ja ATIVO no projeto e insere os demais", async () => {
    tableData = {
      documents: [
        { project_id: "proj-1", excluded_at: null, external_id: "DOC-1" },
        { project_id: "proj-1", excluded_at: "2026-01-01", external_id: "DOC-2" },
        { project_id: "another", excluded_at: null, external_id: "DOC-3" },
      ],
    };
    const uploadDocuments = await loadUpload();

    const r = await uploadDocuments(
      "proj-1",
      [
        { external_id: "DOC-1", text: "ja existe" },
        { external_id: "DOC-2", text: "novo a" },
        { external_id: "DOC-3", text: "novo b" },
      ],
      false,
    );

    expect(r.error).toBeUndefined();
    expect(r.count).toBe(2);
    expect(r.skipped).toBe(1);
    expect(insertedExternalIds()).toEqual(["DOC-2", "DOC-3"]);
  });

  it("envio grande: nenhuma leitura leva mais de 100 valores na URL, e nada escapa", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => i);
    const document = (i: number, over: Record<string, unknown>) => ({
      id: `d${i}`, project_id: "proj-1", excluded_at: null, external_id: null, text_hash: null, ...over,
    });
    tableData = {
      documents: [
        ...rows.map((i) => document(i, { external_id: `E${i}`, text_hash: "velho" })),
        ...rows.map((i) => document(1000 + i, { text_hash: `h${1000 + i}` })),
      ],
      responses: [...rows, ...rows.map((i) => 1000 + i)].map((i) => ({
        id: `r${i}`, project_id: "proj-1", document_id: `d${i}`,
      })),
    };
    const [checkDuplicates, uploadDocuments] = [await loadCheck(), await loadUpload()];

    const check = await checkDuplicates("proj-1", [
      ...rows.map((i) => ({ external_id: `E${i}`, text_hash: `h${i}` })),
      ...rows.map((i) => ({ text_hash: `h${1000 + i}` })),
    ]);
    const upload = await uploadDocuments("proj-1", rows.map((i) => ({ external_id: `E${i}`, text: "x" })), false);

    expect(check.duplicates).toHaveLength(500);
    expect(check).toMatchObject({ duplicatesWithResponses: 500, respondedDuplicatesWithNewText: 250 });
    expect(upload).toMatchObject({ count: 0, skipped: 250 });
    const listSizes = readCalls.flatMap((call) =>
      call.filters.flatMap(([kind, , values]) => (kind === "in" ? [(values as unknown[]).length] : [])),
    );
    expect(Math.max(...listSizes)).toBeLessThanOrEqual(100);
  });

  it("falha na leitura dos IDs ativos interrompe o envio, sem INSERT", async () => {
    queryErrors["documents:select"] = { message: "timeout" };
    const uploadDocuments = await loadUpload();

    await expect(uploadDocuments("proj-1", [{ external_id: "DOC-1", text: "x" }], false)).rejects.toThrow(/timeout/);
    expect(insertedExternalIds()).toEqual([]);
  });

  it("pula repeticao do mesmo external_id dentro do lote (mantem a 1a)", async () => {
    const uploadDocuments = await loadUpload();

    const r = await uploadDocuments(
      "proj-1",
      [
        { external_id: "DOC-A", text: "primeira" },
        { external_id: "DOC-A", text: "duplicata no arquivo" },
        { external_id: "DOC-B", text: "outra" },
      ],
      false,
    );

    expect(r.count).toBe(2);
    expect(r.skipped).toBe(1);
    expect(insertedExternalIds()).toEqual(["DOC-A", "DOC-B"]);
  });

  it("nunca filtra documentos sem external_id", async () => {
    // Sem external_ids no lote, o SELECT é pulado.
    const uploadDocuments = await loadUpload();

    const r = await uploadDocuments(
      "proj-1",
      [
        { text: "sem id 1" },
        { text: "sem id 2" },
      ],
      false,
    );

    expect(r.count).toBe(2);
    expect(r.skipped).toBe(0);
    expect(insertedExternalIds()).toEqual([null, null]);
    expect(readCalls.filter((call) => call.table === "documents")).toEqual([]);
  });
});

describe("uploadDocuments — contagem em add_new_only", () => {
  it("conta os duplicados do duplicateMap em skipped (count + skipped == total)", async () => {
    // SELECT do filtro não acha nada ativo; INSERT do DOC-2 ok.
    const uploadDocuments = await loadUpload();

    const r = await uploadDocuments(
      "proj-1",
      [
        { external_id: "DOC-1", text: "ja existe no projeto" },
        { external_id: "DOC-2", text: "novo" },
      ],
      false,
      {
        mode: "add_new_only",
        duplicateMap: [
          { csvIndex: 0, existingDocId: "id-1", matchType: "external_id" },
        ],
      },
    );

    expect(r.error).toBeUndefined();
    expect(r.count).toBe(1);
    expect(r.skipped).toBe(1);
    expect(insertedExternalIds()).toEqual(["DOC-2"]);
  });

  it("todos duplicados -> 0 importados e skipped == total", async () => {
    // Early return: nenhuma query e disparada.
    const uploadDocuments = await loadUpload();

    const r = await uploadDocuments(
      "proj-1",
      [
        { external_id: "DOC-1", text: "x" },
        { external_id: "DOC-2", text: "y" },
      ],
      false,
      {
        mode: "add_new_only",
        duplicateMap: [
          { csvIndex: 0, existingDocId: "id-1", matchType: "external_id" },
          { csvIndex: 1, existingDocId: "id-2", matchType: "external_id" },
        ],
      },
    );

    expect(r.count).toBe(0);
    expect(r.skipped).toBe(2);
  });
});

describe("uploadDocuments — replace_and_add delega à RPC transacional", () => {
  // O caminho replace_and_add deixou de fazer 5 chamadas PostgREST separadas
  // (delete reviews/responses + reset assignments + update duplicados + insert)
  // e passou a chamar a RPC replace_and_add_documents, que roda os 5 passos numa
  // transação (issue #284 — falha parcial não apaga respostas/revisões). O
  // pré-filtro read-only de external_id (SELECT em documents) continua no TS.
  function rpcArgs(): Record<string, unknown> {
    const call = rpcCalls.find((c) => c.fn === "replace_and_add_documents");
    return (call?.args as Record<string, unknown>) ?? {};
  }

  it("chama a RPC com dup + novo e não emite writes diretos", async () => {
    // O filtro do novo doc consulta documents (SELECT, sem conflito ativo).
    const uploadDocuments = await loadUpload();

    const r = await uploadDocuments(
      "proj-1",
      [
        { external_id: "DOC-1", text: "casa por hash com doc existente" },
        { external_id: "DOC-2", text: "novo" },
      ],
      false,
      {
        mode: "replace_and_add",
        deleteResponses: true,
        duplicateMap: [
          { csvIndex: 0, existingDocId: "id-1", matchType: "text_hash" },
        ],
      },
    );

    expect(r.error).toBeUndefined();
    expect(r.count).toBe(2);
    expect(r.skipped).toBe(0);

    // Uma única RPC com o payload transacional; nenhum delete/update/insert solto.
    expect(rpcCalls).toHaveLength(1);
    expect(writeCalls).toHaveLength(0);

    const args = rpcArgs();
    expect(args.p_existing_doc_ids).toEqual(["id-1"]);
    expect(args.p_delete_responses).toBe(true);
    expect(args.p_duplicate_updates).toHaveLength(1);
    expect((args.p_duplicate_updates as { id: string }[])[0].id).toBe("id-1");
    expect((args.p_duplicate_updates as { text_hash: string }[])[0].text_hash)
      .toBeTruthy();
    expect(args.p_new_documents).toHaveLength(1);
    expect((args.p_new_documents as { external_id: string }[])[0].external_id)
      .toBe("DOC-2");
  });

  async function replaceOneDuplicate() {
    const uploadDocuments = await loadUpload();
    return uploadDocuments(
      "proj-1",
      [{ external_id: "DOC-1", text: "casa por hash com outro doc" }],
      false,
      {
        mode: "replace_and_add",
        deleteResponses: true,
        duplicateMap: [
          { csvIndex: 0, existingDocId: "id-1", matchType: "text_hash" },
        ],
      },
    );
  }

  // O texto do Postgres vai ao log com o code e o details redigido; o toast
  // recebe a copy pt-BR (#502).
  it("erro inesperado da RPC (ex.: 23505) vira copy pt-BR, sem fallout parcial", async () => {
    // newDocs vazio (o único doc é duplicado) -> sem SELECT de filtro; só a RPC.
    serverRpcResults = {
      replace_and_add_documents: {
        error: {
          message: "duplicate key value violates unique constraint",
          code: "23505",
        },
      },
    };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const r = await replaceOneDuplicate();

    expect(r.error).toEqual(
      copyWithRef("Não foi possível gravar os documentos. Tente novamente."),
    );
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine("[documents] substituição de documentos falhou", {
        code: "23505",
        message: "duplicate key value violates unique constraint",
      }),
    );
    consoleError.mockRestore();
    // Nenhuma escrita direta — a atomicidade (rollback) é responsabilidade da RPC.
    expect(writeCalls).toHaveLength(0);
    expect(rpcCalls).toHaveLength(1);
  });

  // A guarda de texto de documento já respondido levanta copy pt-BR própria
  // com 55000: ela chega ao toast como veio, e não vai ao log.
  it("a guarda de documento já respondido (55000) passa como veio", async () => {
    serverRpcResults = {
      replace_and_add_documents: {
        error: { message: TEXT_CHANGE_WITH_RESPONSES_MESSAGE, code: "55000" },
      },
    };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const r = await replaceOneDuplicate();

    expect(r.error).toBe(TEXT_CHANGE_WITH_RESPONSES_MESSAGE);
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe("uploadDocuments — persiste a linha original (metadata)", () => {
  const meta = {
    original_row: { texto: "conteúdo", tribunal: "TJSP", classe: "" },
    original_columns: ["texto", "tribunal", "classe"],
  };

  it("add_all: grava metadata no INSERT; doc sem metadata vira null", async () => {
    const uploadDocuments = await loadUpload();

    await uploadDocuments(
      "proj-1",
      [
        { text: "conteúdo", metadata: meta },
        { text: "sem meta" },
      ],
      false,
    );

    const rows = insertedRows();
    expect(rows[0].metadata).toEqual(meta);
    expect(rows[1].metadata).toBeNull();
  });

  it("add_new_only: grava metadata nas linhas novas inseridas", async () => {
    const uploadDocuments = await loadUpload();

    await uploadDocuments(
      "proj-1",
      [{ external_id: "DOC-1", text: "novo", metadata: meta }],
      false,
      { mode: "add_new_only" },
    );

    expect(insertedRows()[0].metadata).toEqual(meta);
  });

  it("replace_and_add: metadata flui no p_new_documents e no p_duplicate_updates da RPC", async () => {
    // Pré-filtro do doc novo consulta documents (SELECT sem conflito).
    const uploadDocuments = await loadUpload();

    await uploadDocuments(
      "proj-1",
      [
        { external_id: "DOC-1", text: "dup por hash", metadata: meta },
        { external_id: "DOC-2", text: "novo", metadata: meta },
      ],
      false,
      {
        mode: "replace_and_add",
        deleteResponses: true,
        duplicateMap: [
          { csvIndex: 0, existingDocId: "id-1", matchType: "text_hash" },
        ],
      },
    );

    const call = rpcCalls.find((c) => c.fn === "replace_and_add_documents");
    const args = (call?.args ?? {}) as Record<string, unknown>;
    expect((args.p_new_documents as { metadata: unknown }[])[0].metadata).toEqual(
      meta,
    );
    expect(
      (args.p_duplicate_updates as { metadata: unknown }[])[0].metadata,
    ).toEqual(meta);
  });
});

describe("uploadDocuments — substituir mantém o que o arquivo não traz", () => {
  const current = {
    id: "id-1",
    project_id: "proj-1",
    title: "Apelação 1",
    external_id: "PROC-001",
    metadata: {
      original_row: { texto: "T", relator: "Fulano", classe: "Apelação" },
      original_columns: ["texto", "relator", "classe"],
      text_column: "texto",
    },
  };
  const replaceWith = async (doc: Parameters<Awaited<ReturnType<typeof loadUpload>>>[1][number]) => {
    const uploadDocuments = await loadUpload();
    const result = await uploadDocuments("proj-1", [doc], false, {
      mode: "replace_and_add",
      duplicateMap: [{ csvIndex: 0, existingDocId: "id-1", matchType: "text_hash" }],
    });
    const args = rpcCalls[0]?.args as { p_duplicate_updates: Record<string, unknown>[] } | undefined;
    return { result, update: args?.p_duplicate_updates[0] };
  };

  it("título e ID não mapeados ficam, e as colunas novas se somam às antigas", async () => {
    tableData.documents = [current];
    const { update } = await replaceWith({
      text: "T",
      metadata: {
        original_row: { texto: "T", classe: "Agravo", vara: "2ª" },
        original_columns: ["texto", "classe", "vara"],
        text_column: "texto",
      },
    });
    expect(update).toMatchObject({
      title: "Apelação 1",
      external_id: "PROC-001",
      metadata: {
        original_row: { texto: "T", relator: "Fulano", classe: "Agravo", vara: "2ª" },
        original_columns: ["texto", "relator", "classe", "vara"],
        text_column: "texto",
      },
    });
  });

  it("coluna mapeada vence, inclusive vazia", async () => {
    tableData.documents = [current];
    const { update } = await replaceWith({ text: "T", title: "", external_id: "PROC-002" });
    expect(update).toMatchObject({ title: null, external_id: "PROC-002" });
  });

  it("sem conseguir ler os valores atuais, não substitui nada", async () => {
    queryErrors["documents:select"] = { message: "timeout" };
    const { result } = await replaceWith({ text: "T" });
    expect(result.error).toBeTruthy();
    expect(rpcCalls).toHaveLength(0);
  });
});

// Nota (merge da main / #287): o describe "replace_and_add fail-loud nos
// deletes" testava o caminho antigo de DELETEs PostgREST separados, abortando
// passo a passo. Esse caminho foi substituído pela RPC transacional
// (replace_and_add_documents): uma falha em qualquer passo faz ROLLBACK de tudo.
// A intenção — falha não deixa estado parcial — está coberta por "propaga o erro
// da RPC (ex.: 23505) sem fallout parcial" acima e pelo teste SQL de rollback
// (supabase/tests/atomic_replace_rpcs.test.sql).

describe("checkDuplicates — propaga erro de query (não engole silenciosamente)", () => {
  it("lança quando a query por external_id falha", async () => {
    queryErrors["documents:select"] = { message: "db down" };
    const checkDuplicates = await loadCheck();

    await expect(
      checkDuplicates("proj-1", [
        { external_id: "X", text_hash: "h1", csvIndex: 0 },
      ]),
    ).rejects.toThrow(/ID externo/);
  });

  it("lança quando a query por text_hash falha (docs sem external_id)", async () => {
    // Sem external_id, o bloco 1 é pulado e só a consulta por hash roda.
    queryErrors["documents:select"] = { message: "hash fail" };
    const checkDuplicates = await loadCheck();

    await expect(
      checkDuplicates("proj-1", [{ text_hash: "h1", csvIndex: 0 }]),
    ).rejects.toThrow(/hash de conteúdo/);
  });

  it("lança quando a query de responses falha", async () => {
    // extId acha 1 duplicata → dispara a query de responses, que falha.
    tableData = { documents: [{ id: "d1", project_id: "proj-1", excluded_at: null, external_id: "X" }] };
    queryErrors["responses:select"] = { message: "resp fail" };
    const checkDuplicates = await loadCheck();

    await expect(
      checkDuplicates("proj-1", [
        { external_id: "X", text_hash: "h1", csvIndex: 0 },
      ]),
    ).rejects.toThrow(/respostas das duplicatas/);
  });

  it("caminho feliz: retorna duplicatas sem lançar quando não há erro", async () => {
    tableData = { documents: [{ id: "d1", project_id: "proj-1", excluded_at: null, external_id: "X" }], responses: [] };
    const checkDuplicates = await loadCheck();

    const r = await checkDuplicates("proj-1", [
      { external_id: "X", text_hash: "h1", csvIndex: 0 },
    ]);

    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicatesWithResponses).toBe(0);
  });
});

// Pré-checagem do upload: entre as duplicatas com resposta, as que receberiam
// texto diferente. Só o casamento por external_id pode trazer texto novo, e
// text_hash NULL fica fora da conta (a guarda do banco decide esse caso).
describe("checkDuplicates: duplicatas respondidas com texto novo", () => {
  it("conta só a respondida cujo text_hash gravado difere do hash que chega", async () => {
    tableData = {
      documents: [
        { id: "d-novo", project_id: "proj-1", excluded_at: null, external_id: "A", text_hash: "h-velho" },
        { id: "d-igual", project_id: "proj-1", excluded_at: null, external_id: "B", text_hash: "hB" },
        { id: "d-nulo", project_id: "proj-1", excluded_at: null, external_id: "C", text_hash: null },
        { id: "d-sem-resp", project_id: "proj-1", excluded_at: null, external_id: "D", text_hash: "h-velho-d" },
      ],
      responses: ["d-novo", "d-igual", "d-nulo"].map((document_id) => ({ project_id: "proj-1", document_id })),
    };
    const checkDuplicates = await loadCheck();

    const r = await checkDuplicates("proj-1", [
      { external_id: "A", text_hash: "hA", csvIndex: 0 },
      { external_id: "B", text_hash: "hB", csvIndex: 1 },
      { external_id: "C", text_hash: "hC", csvIndex: 2 },
      { external_id: "D", text_hash: "hD", csvIndex: 3 },
    ]);

    expect(r.duplicates).toHaveLength(4);
    expect(r.duplicatesWithResponses).toBe(3);
    expect(r.respondedDuplicatesWithNewText).toBe(1);
  });

  it("vê a resposta que passa da linha 1000", async () => {
    const response = (i: number, document_id: string) => ({
      id: `r${String(i).padStart(4, "0")}`, project_id: "proj-1", document_id,
    });
    tableData = {
      documents: [
        { id: "d1", project_id: "proj-1", excluded_at: null, external_id: "A", text_hash: "hA" },
        { id: "d2", project_id: "proj-1", excluded_at: null, external_id: "B", text_hash: "h-velho" },
      ],
      responses: [...Array.from({ length: 1000 }, (_, i) => response(i, "d1")), response(1000, "d2")],
    };
    const checkDuplicates = await loadCheck();

    const r = await checkDuplicates("proj-1", [
      { external_id: "A", text_hash: "hA", csvIndex: 0 },
      { external_id: "B", text_hash: "hB", csvIndex: 1 },
    ]);

    expect(r).toMatchObject({ duplicatesWithResponses: 2, respondedDuplicatesWithNewText: 1 });
  });
});

describe("getDocumentText", () => {
  it("retorna texto e titulo quando o doc existe", async () => {
    tableData = { documents: [
      { id: "doc-1", project_id: "proj-1", title: "Titulo", text: "conteudo", pdf_hash: "abc" },
      { id: "doc-2", project_id: "proj-1", title: "Outro ID", text: "outro" },
      { id: "doc-1", project_id: "outro", title: "Outro projeto", text: "alheio" },
    ] };
    const getDocumentText = await loadGetDocumentText();

    const r = await getDocumentText("proj-1", "doc-1");

    expect(r).toEqual({ text: "conteudo", title: "Titulo", pdfUrl: "/api/projects/proj-1/documents/doc-1/pdf" });
  });

  it("retorna null (sem lancar) quando o doc nao existe", async () => {
    // maybeSingle devolve data:null em 0 linhas; nao pode lancar (era .single()).
    const getDocumentText = await loadGetDocumentText();

    await expect(getDocumentText("proj-1", "missing")).resolves.toBeNull();
  });

  it("lanca quando a query retorna erro, em vez de silenciar como nao-encontrado", async () => {
    queryErrors["documents:select"] = { message: "rls denied", code: "42501" };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const getDocumentText = await loadGetDocumentText();

    await expect(getDocumentText("proj-1", "doc-1")).rejects.toMatchObject({
      message: "rls denied",
    });
    expect(errorSpy).toHaveBeenCalled();

    errorSpy.mockRestore();
  });
});

// Caracterização de excludeDocuments/restoreDocuments/hardDeleteDocuments —
// não tinham nenhum teste antes do #385. Cobrem o guard (auth+coordenador) e o
// caminho feliz que passou a compartilhar finishDocumentsMutation.
describe("excludeDocuments", () => {
  it("não-autenticado → error, sem UPDATE", async () => {
    hoisted.getUser.mockResolvedValueOnce(null);
    const excludeDocuments = await loadExclude();

    const r = await excludeDocuments("proj-1", ["doc1"], "motivo");

    expect(r).toEqual({ error: "Não autenticado" });
    expect(writeCalls).toHaveLength(0);
  });

  it("motivo vazio (coordenador) → error de motivo, sem UPDATE", async () => {
    const excludeDocuments = await loadExclude();

    const r = await excludeDocuments("proj-1", ["doc1"], "   ");

    expect(r).toEqual({ error: "Motivo da exclusão é obrigatório" });
    expect(writeCalls).toHaveLength(0);
  });

  it("não-coordenador → error de coordenador, sem UPDATE", async () => {
    hoisted.isCoord.mockResolvedValueOnce(false);
    const excludeDocuments = await loadExclude();

    const r = await excludeDocuments("proj-1", ["doc1"], "motivo");

    expect(r).toEqual({ error: "Apenas coordenador pode excluir documentos" });
    expect(writeCalls).toHaveLength(0);
  });

  it("não-coordenador COM motivo vazio → error de coordenador (gate roda antes da validação de motivo)", async () => {
    hoisted.isCoord.mockResolvedValueOnce(false);
    const excludeDocuments = await loadExclude();

    const r = await excludeDocuments("proj-1", ["doc1"], "   ");

    expect(r).toEqual({ error: "Apenas coordenador pode excluir documentos" });
    expect(writeCalls).toHaveLength(0);
  });

  it("caminho feliz: marca excluded_at/reason/by e retorna count", async () => {
    const excludeDocuments = await loadExclude();

    const r = await excludeDocuments("proj-1", ["doc1", "doc2"], "  motivo  ");

    expect(r).toEqual({ count: 2 });
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0]).toMatchObject({
      table: "documents",
      op: "update",
      payload: {
        excluded_reason: "motivo",
        excluded_by: "userCoord",
      },
      filters: [["eq", "project_id", "proj-1"], ["in", "id", ["doc1", "doc2"]]],
    });
  });

  // O texto do Postgres ia cru, em inglês, ao toast pt-BR: vai ao log (#502).
  it("erro do Supabase → copy pt-BR, texto cru no log, sem revalidar", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    queryErrors["documents:update"] = { message: "db down" };
    const excludeDocuments = await loadExclude();

    const r = await excludeDocuments("proj-1", ["doc1"], "motivo");

    expect(r).toEqual({ error: copyWithRef("Não foi possível alterar os documentos. Tente novamente.") });
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine("[documents] alteração dos documentos falhou", { message: "db down" }),
    );
    consoleError.mockRestore();
  });
});

describe("restoreDocuments", () => {
  it("não-coordenador → error, sem UPDATE", async () => {
    hoisted.isCoord.mockResolvedValueOnce(false);
    const restoreDocuments = await loadRestore();

    const r = await restoreDocuments("proj-1", ["doc1"]);

    expect(r).toEqual({ error: "Apenas coordenador pode restaurar documentos" });
    expect(writeCalls).toHaveLength(0);
  });

  it("caminho feliz: limpa excluded_at/reason/by e retorna count", async () => {
    const restoreDocuments = await loadRestore();

    const r = await restoreDocuments("proj-1", ["doc1", "doc2", "doc3"]);

    expect(r).toEqual({ count: 3 });
    expect(writeCalls[0]).toMatchObject({
      table: "documents",
      op: "update",
      payload: { excluded_at: null, excluded_reason: null, excluded_by: null },
      filters: [["eq", "project_id", "proj-1"], ["in", "id", ["doc1", "doc2", "doc3"]]],
    });
  });
});

describe("hardDeleteDocuments", () => {
  const row = (id: string, pdf_hash: string | null) => ({ id, project_id: "proj-1", pdf_hash });

  it("não-coordenador → error, sem DELETE", async () => {
    hoisted.isCoord.mockResolvedValueOnce(false);
    const hardDeleteDocuments = await loadHardDelete();

    const r = await hardDeleteDocuments("proj-1", ["doc1"]);

    expect(r).toEqual({
      error: "Apenas coordenador pode apagar documentos permanentemente",
    });
    expect(writeCalls).toHaveLength(0);
  });

  it("caminho feliz: apaga o PDF de quem tem, DELETE e retorna count", async () => {
    tableData = { documents: [row("doc1", "h1"), row("doc2", null)] };
    const hardDeleteDocuments = await loadHardDelete();

    const r = await hardDeleteDocuments("proj-1", ["doc1", "doc2"]);

    expect(r).toEqual({ count: 2 });
    expect(writeCalls[0]).toMatchObject({
      table: "documents", op: "delete",
      filters: [["eq", "project_id", "proj-1"], ["in", "id", ["doc1", "doc2"]]],
    });
    expect(hoisted.removePdfs).toHaveBeenCalledWith([{ projectId: "proj-1", documentId: "doc1", pdfHash: "h1" }]);
  });

  it("se o PDF não sai do Storage, o documento fica, para apagar de novo", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    tableData = { documents: [row("doc1", "h1")] };
    hoisted.removePdfs.mockResolvedValueOnce({ message: "storage fora do ar" });
    const hardDeleteDocuments = await loadHardDelete();

    expect(await hardDeleteDocuments("proj-1", ["doc1"])).toMatchObject({ error: expect.any(String) });
    expect(writeCalls).toHaveLength(0);
    consoleError.mockRestore();
  });
});

// "Selecionar todos" manda milhares de ids, e o `.in` viaja na URL.
describe("ações em massa em lotes", () => {
  const ids = Array.from({ length: 650 }, (_, i) => `doc${i}`);
  const chunkOf = (call: { filters?: [string, string, unknown][] }) =>
    call.filters?.find(([kind]) => kind === "in")?.[2] as string[];
  const actions = [
    ["excludeDocuments", "update", async () => (await loadExclude())("proj-1", ids, "motivo")],
    ["restoreDocuments", "update", async () => (await loadRestore())("proj-1", ids)],
    ["hardDeleteDocuments", "delete", async () => (await loadHardDelete())("proj-1", ids)],
  ] as const;

  it.each(actions)("%s: nenhum lote passa de 100, e nenhum id escapa", async (_name, op, run) => {
    expect(await run()).toEqual({ count: 650 });
    expect(writeCalls.every((call) => call.op === op && chunkOf(call).length <= 100)).toBe(true);
    expect(writeCalls.flatMap(chunkOf)).toEqual(ids);
  });

  it.each(actions)("%s: falha no meio para, diz quantos foram e atualiza a lista", async (_name, _op, run) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    queryErrorForCall = ({ op, filters }) =>
      op !== "select" && filters.some(([kind, , value]) => kind === "in" && (value as string[]).includes("doc250"))
        ? { message: "timeout" }
        : undefined;

    expect(await run()).toEqual({
      error: copyWithRef(
        "A operação parou no meio: 200 de 650 documentos foram processados. Tente novamente para concluir os demais.",
      ),
    });
    expect(writeCalls).toHaveLength(3);
    expect(hoisted.revalidatePath).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe("restoreDocuments — identificador já ativo no projeto", () => {
  it("diz o que fazer, em vez de mandar repetir o que falharia igual", async () => {
    queryErrors["documents:update"] = { code: "23505", message: "duplicate key value violates unique constraint" };
    const result = await (await loadRestore())("proj-1", ["doc1"]);
    expect(result).toEqual({ error: expect.stringContaining("mesmo identificador ou o mesmo PDF de outro já ativo") });
  });
});

describe("getDocumentForCoding — dois pedidos de exclusão pendentes do mesmo autor", () => {
  it("abre o documento como sinalizado por ele", async () => {
    const request = {
      project_id: "proj-1", document_id: "doc1", author_id: "userCoord", kind: "exclusion_request",
      resolved_at: null, rejected_at: null, body: "fora do tema",
    };
    tableData = {
      documents: [{ id: "doc1", project_id: "proj-1", excluded_at: null, exclusion_pending_at: "2026-01-01" }],
      projects: [{ id: "proj-1", pydantic_fields: [] }],
      project_comments: [{ id: "c1", ...request }, { id: "c2", ...request }],
      responses: [],
    };
    const { getDocumentForCoding } = await import("@/actions/documents");
    const { document } = await getDocumentForCoding("proj-1", "doc1");
    expect(document.exclusionPending).toEqual({ mine: true, reason: "fora do tema" });
  });
});

describe("getDocumentForCoding — leitura que falha", () => {
  it.each(["documents", "projects", "project_comments"])("falha em %s é erro da leitura", async (table) => {
    tableData = {
      documents: [{ id: "doc1", project_id: "proj-1", excluded_at: null, exclusion_pending_at: null }],
      projects: [{ id: "proj-1", pydantic_fields: [] }],
    };
    queryErrors[`${table}:select`] = { message: `falhou ${table}` };
    const { getDocumentForCoding } = await import("@/actions/documents");
    await expect(getDocumentForCoding("proj-1", "doc1")).rejects.toThrow(`falhou ${table}`);
  });
});

// A fila de Atribuições deixou de ter unstable_cache (#664) e passou a ser lida
// direto do banco, mas o Router Cache do cliente ainda pode servir a
// renderização anterior — sem revalidar o path, um documento recém-excluído
// seguiria aparecendo como atribuível para o coordenador. Asserir a rota aqui,
// e não só confiar no efeito colateral de qualquer revalidatePath invalidar o
// Router Cache inteiro, é o que dá vermelho se a chamada for removida ou
// trocada por uma revalidação de escopo mais estreito.
describe("revalidateProjectDocumentsCache — rotas invalidadas", () => {
  it("revalida config e Atribuições pelo path", async () => {
    const revalidateProjectDocumentsCache = await loadRevalidateCache();

    await revalidateProjectDocumentsCache("proj-1");

    expect(hoisted.revalidatePath.mock.calls.map(([p]) => p)).toEqual([
      "/projects/proj-1/config/documents",
      "/projects/proj-1/analyze/assignments",
    ]);
  });
});
