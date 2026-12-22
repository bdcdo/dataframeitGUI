import type { ReactElement } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AutoReviewDoc } from "@/components/auto-review/AutoReviewPage";
import { projectAccessAuthModuleMock } from "@/test-utils/auth-mock";
import { makeFilterAwareSupabaseMock, type ReadCall } from "@/test-utils/supabase-mock";

const createSupabaseServer = vi.hoisted(() => vi.fn());
const authMocks = vi.hoisted(() => ({
  getAuthUser: vi.fn(),
  getProjectAccessContext: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer,
}));

vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdmin: () => makeClient() }));

vi.mock("@/lib/auth", () =>
  projectAccessAuthModuleMock(
    authMocks.getAuthUser,
    authMocks.getProjectAccessContext,
  ),
);
vi.mock("@/lib/page-auth", () => ({
  requirePageAuthUser: authMocks.getAuthUser,
}));

vi.mock("@/components/auto-review/AutoReviewPage", () => ({
  AutoReviewPage: () => null,
}));

let tableData: Record<string, unknown[]>;
let queryErrors: Record<string, { message: string }>;
const readCalls: ReadCall[] = [];
const makeClient = () => makeFilterAwareSupabaseMock({ tableData, writeCalls: [], queryErrors, readCalls });

const response = (id: string, documentId: string, respondentId: string | null, answers: Record<string, unknown>) => ({
  id,
  project_id: "project-1",
  document_id: documentId,
  respondent_type: respondentId ? "humano" : "llm",
  respondent_id: respondentId,
  is_latest: true,
  is_partial: false,
  answers,
  answer_field_hashes: { outcome: "h-outcome", dose: "h-dose" },
  justifications: respondentId ? null : { outcome: "Justificativa", dose: { formato: "legado" } },
});

const document = (id: string) => ({
  id,
  project_id: "project-1",
  title: "Documento",
  external_id: "EXT-1",
  text: `Texto de ${id}`,
  excluded_at: null,
  exclusion_pending_at: null,
});

// doc-1: `ownerId` diverge do LLM em outcome, e em dose já decidiu. doc-2 é de
// outra pessoa.
function seedQueue(ownerId: string) {
  tableData = {
    projects: [
      {
        id: "project-1",
        automation_mode: "auto_review_llm",
        pydantic_fields: [
          { name: "outcome", description: "Resultado", type: "text", hash: "h-outcome", help_text: "Ajuda" },
          { name: "dose", description: "Dose", type: "text", hash: "h-dose" },
        ],
      },
    ],
    project_members: [ownerId, "outra"].map((user_id) => ({
      project_id: "project-1",
      user_id,
      profiles: { id: user_id, email: `${user_id}@example.com`, first_name: null, last_name: null },
    })),
    documents: [document("doc-1"), document("doc-2")],
    responses: [
      response("h1", "doc-1", ownerId, { outcome: "A", dose: "1" }),
      response("l1", "doc-1", null, { outcome: "B", dose: "2" }),
      response("h2", "doc-2", "outra", { outcome: "A", dose: "1" }),
      response("l2", "doc-2", null, { outcome: "B", dose: "1" }),
    ],
    field_reviews: [
      {
        id: "decisao",
        project_id: "project-1",
        document_id: "doc-1",
        field_name: "dose",
        field_hash: "h-dose",
        self_reviewer_id: ownerId,
        human_response_id: "h1",
        llm_response_id: "l1",
        superseded_at: null,
        self_verdict: "contesta_llm",
        self_reviewed_at: "2026-12-01T00:00:00Z",
        self_justification: "O texto diz 1.",
        human_answer_snapshot: "1",
        llm_answer_snapshot: "2",
        final_verdict: null,
        final_decided_at: null,
        arbitrator_comment: null,
      },
    ],
  };
}

const coordinator = {
  status: "resolved",
  userId: "member-1",
  project: { id: "project-1", name: "Projeto", created_by: "coordinator" },
  membershipRole: "coordenador",
  isMaster: false,
  isCoordinator: true,
};

type AutoReviewProps = {
  ownQueueUserId: string;
  docs: AutoReviewDoc[];
  queueUserId: string;
  docsWithoutLlm?: number;
};

function getAutoReviewProps(result: unknown): AutoReviewProps {
  const root = result as ReactElement<{
    children?: ReactElement<AutoReviewProps>;
  }>;
  return root.props.children?.props ?? (root.props as AutoReviewProps);
}

async function loadRoute() {
  return (await import("@/app/(app)/projects/[id]/analyze/auto-revisao/page"))
    .default;
}

async function renderRoute(viewAs?: string) {
  const route = await loadRoute();
  const result = await route({
    params: Promise.resolve({ id: "project-1" }),
    searchParams: Promise.resolve(viewAs ? { viewAs } : {}),
  });
  return getAutoReviewProps(result);
}

beforeEach(() => {
  vi.clearAllMocks();
  tableData = {};
  queryErrors = {};
  readCalls.length = 0;
  createSupabaseServer.mockImplementation(async () => makeClient());
  authMocks.getAuthUser.mockResolvedValue({
    id: "member-1",
    email: "ana@example.com",
    firstName: "Conta",
    lastName: "Souza",
    clerkId: "clerk-1",
    isMaster: false,
  });
  authMocks.getProjectAccessContext.mockResolvedValue({
    status: "resolved",
    userId: "member-1",
    project: { id: "project-1", name: "Projeto", created_by: "coordinator" },
    membershipRole: "pesquisador",
    isMaster: false,
    isCoordinator: false,
  });
});

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/app/(app)/projects/[id]/analyze/auto-revisao/page");
}, 30_000);

describe("AutoReviewRoute — identidade efetiva", () => {
  it("mostra a fila da própria conta", async () => {
    seedQueue("member-1");
    const props = await renderRoute();

    expect(authMocks.getProjectAccessContext).toHaveBeenCalledWith(
      "project-1",
      expect.objectContaining({ id: "member-1", isMaster: false }),
    );
    expect(props).toMatchObject({
      ownQueueUserId: "member-1",
      queueUserId: "member-1",
      docs: [{ docId: "doc-1" }],
    });
  });

  it("ignora viewAs para não-coordenador e mantém a própria fila editável", async () => {
    seedQueue("member-1");
    const props = await renderRoute("selected-member");
    expect(props).toMatchObject({
      ownQueueUserId: "member-1",
      queueUserId: "member-1",
      docs: [{ docId: "doc-1" }],
    });
    expect(props.queueUserId === props.ownQueueUserId).toBe(true);
  });

  it("mantém o viewAs de coordenador com precedência e em modo somente leitura", async () => {
    seedQueue("selected-member");
    authMocks.getProjectAccessContext.mockResolvedValue(coordinator);
    const props = await renderRoute("selected-member");
    expect(props).toMatchObject({
      ownQueueUserId: "member-1",
      queueUserId: "selected-member",
      docs: [{ docId: "doc-1" }],
    });
    expect(props.queueUserId === props.ownQueueUserId).toBe(false);
  });
});

describe("AutoReviewRoute — o que chega à tela", () => {
  it("o campo a decidir, com o que a pessoa vê, e o que ela já decidiu no mesmo documento", async () => {
    seedQueue("member-1");
    const { docs } = await renderRoute();
    expect(docs).toEqual([
      {
        docId: "doc-1",
        title: "Documento",
        externalId: "EXT-1",
        text: "Texto de doc-1",
        humanResponseId: "h1",
        llmResponseId: "l1",
        fields: [
          {
            fieldName: "outcome",
            fieldHash: "h-outcome",
            fieldDescription: "Resultado",
            fieldHelpText: "Ajuda",
            humanAnswer: "A",
            llmAnswer: "B",
            llmJustification: "Justificativa",
            alreadyAnswered: false,
            selfJustification: null,
            replaces: null,
          },
          expect.objectContaining({
            fieldName: "dose",
            // Justificativa que não é texto não é exibível.
            llmJustification: null,
            alreadyAnswered: true,
            selfJustification: "O texto diz 1.",
          }),
        ],
      },
    ]);
  });

  it("decisão que já não vale volta à fila e diz qual linha a nova substitui", async () => {
    seedQueue("member-1");
    Object.assign(tableData.field_reviews[0] as object, { llm_answer_snapshot: "outro valor" });
    const { docs } = await renderRoute();
    expect(docs[0].fields[1]).toMatchObject({ fieldName: "dose", alreadyAnswered: false, replaces: "decisao" });
  });

  it("o texto só é lido dos documentos da fila exibida", async () => {
    seedQueue("member-1");
    await renderRoute();
    const textReads = readCalls.filter((call) => call.table === "documents" && call.filters.some(([kind]) => kind === "in"));
    expect(textReads.map((call) => call.filters.find(([kind]) => kind === "in")?.[2])).toEqual([["doc-1"]]);
  });

  it.each(["responses", "field_reviews", "documents"])(
    "falha em %s derruba a página em vez de abrir a fila vazia",
    async (table) => {
      seedQueue("member-1");
      queryErrors = { [`${table}:select`]: { message: "timeout" } };
      await expect(renderRoute()).rejects.toThrow("Não foi possível carregar a fila de auto-revisão");
    },
  );
});

// #889: depois de um round reiniciado (que arquiva toda geração LLM), a fila
// fica vazia sem dizer por quê. O coordenador vê quantos documentos ficaram
// fora por falta de geração LLM corrente.
describe("AutoReviewRoute — fila vazia por falta de geração LLM", () => {
  function seedRestartedRound() {
    seedQueue("member-1");
    tableData.responses = tableData.responses.filter(
      (row) => (row as { respondent_type: string }).respondent_type === "humano",
    );
  }

  it("conta, para o coordenador, os documentos sem geração LLM corrente", async () => {
    seedRestartedRound();
    authMocks.getProjectAccessContext.mockResolvedValue(coordinator);
    expect(await renderRoute()).toMatchObject({ docs: [], docsWithoutLlm: 2 });
  });

  it("não conta para o pesquisador nem com fila não vazia", async () => {
    seedRestartedRound();
    expect((await renderRoute()).docsWithoutLlm).toBeUndefined();

    seedQueue("member-1");
    authMocks.getProjectAccessContext.mockResolvedValue(coordinator);
    expect((await renderRoute()).docsWithoutLlm).toBeUndefined();
  });
});
