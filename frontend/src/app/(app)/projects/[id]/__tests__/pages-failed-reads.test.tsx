import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFilterAwareSupabaseMock } from "@/test-utils/supabase-mock";
import ArbitrationRoute from "../analyze/arbitragem/page";
import AssignmentsRoute from "../analyze/assignments/page";
import AutoReviewRoute from "../analyze/auto-revisao/page";
import CodeRoute from "../analyze/code/page";
import DocumentsRoute from "../config/documents/page";
import GeneralRoute from "../config/general/page";
import HistoryRoute from "../config/history/page";
import RoundsRoute from "../config/rounds/page";
import SchemaRoute from "../config/schema/page";
import ProjectLayout from "../layout";
import LlmConfigureRoute from "../llm/configure/page";
import LlmResponsesRoute from "../llm/responses/page";
import CommentsRoute from "../reviews/comments/page";
import EquivalencesRoute from "../reviews/equivalencias/page";
import LlmInsightsRoute from "../reviews/llm-insights/page";
import MyVerdictsRoute from "../reviews/my-verdicts/page";

// O supabase-js não rejeita quando a query falha: devolve `{ data: null, error }`.
// A página que só lê o `data` abre vazia, como se não houvesse trabalho, ou com
// um formulário em branco que o próximo "Salvar" gravaria.

let queryErrors: Record<string, { message: string }>;

const client = () =>
  makeFilterAwareSupabaseMock({
    tableData: {
      projects: [{ id: "p1", pydantic_fields: [], current_round_id: "r1", schema_revision: 0 }],
      rounds: [{ id: "r1", project_id: "p1", label: "R1", created_at: "2026-01-01" }],
      profiles: [{ id: "u1", first_name: "Ana", last_name: null, email: "ana@x.com" }],
      documents: [{ id: "d1", project_id: "p1", created_at: "2026-01-01", excluded_at: "2026-01-02", excluded_by: "u1" }],
    },
    queryErrors,
    writeCalls: [],
  });
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServer: async () => client() }));
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdmin: () => client() }));
vi.mock("@/lib/page-auth", () => ({ requirePageAuthUser: async () => ({ id: "u1", email: "ana@x.com", isMaster: true }) }));
vi.mock("@/lib/auth", () => ({
  getAuthUser: async () => ({ id: "u1" }),
  getProjectAccessContext: async () => ({
    status: "resolved", project: { id: "p1", name: "P" }, memberUserId: "u1", isCoordinator: true, isMaster: true,
  }),
  resolveProjectQueueIdentity: () => ({ ownMemberUserId: "u1", queueUserId: "u1", isImpersonating: false }),
}));
vi.mock("@/actions/llm", () => ({
  getLlmResponsesForProject: async () => [], getLlmRuns: async () => [], getRunningLlmCount: async () => 0,
}));
// Só as props das páginas interessam, e os componentes puxam meia aplicação.
vi.mock("@/components/coding/CodingPage", () => ({ CodingPage: () => null }));
vi.mock("@/components/schema/SchemaEditor", () => ({ SchemaEditorSession: () => null }));
vi.mock("@/components/shell/Header", () => ({ Header: () => null }));
vi.mock("@/components/shell/ProjectTabs", () => ({ ProjectTabs: () => null }));

const props = { params: Promise.resolve({ id: "p1" }), searchParams: Promise.resolve({}) };

beforeEach(() => {
  queryErrors = {};
});

describe("leitura que falha derruba a página, em vez de abrir vazia", () => {
  it.each<[string, (p: typeof props) => Promise<unknown>, string[]]>([
    ["Atribuições", AssignmentsRoute, ["projects", "rounds"]],
    ["Codificar", CodeRoute, ["projects", "rounds"]],
    ["Auto-revisão", AutoReviewRoute, ["projects", "project_members"]],
    ["Arbitragem", ArbitrationRoute, ["projects"]],
    ["Documentos", DocumentsRoute, ["projects"]],
    ["Geral", GeneralRoute, ["projects"]],
    ["Histórico do schema", HistoryRoute, ["projects", "schema_change_log"]],
    ["Rodadas", RoundsRoute, ["projects", "rounds"]],
    ["Schema", SchemaRoute, ["projects"]],
    ["Configurar LLM", LlmConfigureRoute, ["projects"]],
    ["Respostas do LLM", LlmResponsesRoute, ["projects"]],
    ["Comentários", CommentsRoute, ["projects"]],
    ["Equivalências", EquivalencesRoute, ["projects", "value_equivalence_history_entries"]],
    ["LLM Insights", LlmInsightsRoute, ["projects"]],
    ["Meus vereditos", MyVerdictsRoute, ["projects"]],
  ])("%s", async (_name, route, tables) => {
    // Sem falha a página abre: o erro abaixo vem da leitura, e não do mock.
    await expect(route(props)).resolves.toBeDefined();
    // fetchProfileNames degrada de propósito e registra a mesma falha.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const table of tables) {
      queryErrors = { [`${table}:select`]: { message: `falhou ${table}` } };
      await expect(route(props)).rejects.toThrow(`falhou ${table}`);
    }
    consoleError.mockRestore();
  });
});

describe("leitura acessória que falha fica no log, e a tela abre", () => {
  it.each<[string, () => Promise<unknown>, string]>([
    ["nome no cabeçalho", () => ProjectLayout({ ...props, children: null }), "profiles"],
    ["lista do visualizar como", () => ProjectLayout({ ...props, children: null }), "project_members"],
    ["quem excluiu o documento", () => DocumentsRoute({ ...props, searchParams: Promise.resolve({ show: "excluded" }) }), "profiles"],
  ])("%s", async (_name, open, table) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    queryErrors = { [`${table}:select`]: { message: `falhou ${table}` } };
    await expect(open()).resolves.toBeDefined();
    expect(consoleError).toHaveBeenCalledWith(expect.any(String), `falhou ${table}`);
    consoleError.mockRestore();
  });
});
