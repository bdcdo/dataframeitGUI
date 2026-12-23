import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCompareDocumentTexts } from "@/actions/compare-document-text";
import { makeFilterAwareSupabaseMock, type ReadCall } from "@/test-utils/supabase-mock";

const { resolveAuth, getProjectAccessContext, createSupabaseServer } = vi.hoisted(() => ({
  resolveAuth: vi.fn(),
  getProjectAccessContext: vi.fn(),
  createSupabaseServer: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServer }));
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/auth")>(),
  getProjectAccessContext,
  resolveAuth,
}));

const projectId = "00000000-0000-4000-8000-000000000001";
const member = "00000000-0000-4000-8000-000000000002";
const other = "00000000-0000-4000-8000-000000000003";
const first = "00000000-0000-4000-8000-000000000004";
const second = "00000000-0000-4000-8000-000000000005";
const third = "00000000-0000-4000-8000-000000000006";
const access = {
  status: "resolved", project: { id: projectId }, userId: member,
  membershipRole: "pesquisador", isCoordinator: false, isMaster: false,
};
const request = { projectId, documentIds: [first, second, third], showingAll: false };
const active = {
  id: first, text: "A", pdf_hash: "abc", project_id: projectId, excluded_at: null, exclusion_pending_at: null,
  "assignments.project_id": projectId, "assignments.type": "comparacao", "assignments.user_id": member,
};
const documents = [
  active,
  { ...active, id: second, text: "B", pdf_hash: null, "assignments.user_id": other },
  { ...active, id: third, text: "C", "assignments.type": "codificacao" },
];
const readCalls: ReadCall[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  readCalls.length = 0;
  resolveAuth.mockResolvedValue({ status: "authenticated", user: { id: member } });
  getProjectAccessContext.mockResolvedValue(access);
  createSupabaseServer.mockResolvedValue(makeFilterAwareSupabaseMock({
    tableData: { documents }, writeCalls: [], readCalls,
  }));
});
afterEach(() => vi.restoreAllMocks());

describe("getCompareDocumentTexts", () => {
  it("restringe a atribuições de comparação da própria conta, mesmo com Todos forjado", async () => {
    expect(await getCompareDocumentTexts({ ...request, showingAll: true })).toEqual([{ id: first, text: "A", pdfUrl: `/api/projects/${projectId}/documents/${first}/pdf` }]);
    expect(getProjectAccessContext).toHaveBeenCalledWith(projectId, { id: member });
    expect(readCalls).toHaveLength(1);
    expect(readCalls[0].columns).toContain("assignments!inner");
  });

  it("só o master pode ler como outro membro", async () => {
    const asOther = { ...request, viewAsUser: other };
    getProjectAccessContext.mockResolvedValue({ ...access, isCoordinator: true });
    expect(await getCompareDocumentTexts(asOther)).toEqual([]);
    getProjectAccessContext.mockResolvedValue({ ...access, isCoordinator: true, isMaster: true });
    expect(await getCompareDocumentTexts(asOther)).toEqual([{ id: second, text: "B", pdfUrl: null }]);
  });

  it("permite ao coordenador sair das atribuições só em Todos e só para os ids pedidos", async () => {
    getProjectAccessContext.mockResolvedValue({ ...access, isCoordinator: true });
    const selected = { ...request, documentIds: [second] };
    expect(await getCompareDocumentTexts(selected)).toEqual([]);
    expect(await getCompareDocumentTexts({ ...selected, showingAll: true })).toEqual([{ id: second, text: "B", pdfUrl: null }]);
  });

  it("não devolve arquivados, exclusões pendentes ou documentos de outro projeto", async () => {
    getProjectAccessContext.mockResolvedValue({ ...access, isCoordinator: true });
    createSupabaseServer.mockResolvedValue(makeFilterAwareSupabaseMock({
      tableData: { documents: [
        { ...active, excluded_at: "2026-12-01" },
        { ...active, id: second, exclusion_pending_at: "2026-12-02" },
        { ...active, id: third, project_id: "outro" },
      ] }, writeCalls: [],
    }));
    expect(await getCompareDocumentTexts({ ...request, showingAll: true })).toEqual([]);
  });

  it("não consulta textos sem sessão, acesso, identidade ou pedido válido e limitado", async () => {
    for (const documentIds of [[], ["inválido"], [...request.documentIds, first]]) {
      expect(await getCompareDocumentTexts({ ...request, documentIds })).toEqual([]);
    }
    resolveAuth.mockResolvedValueOnce({ status: "signed-out" });
    expect(await getCompareDocumentTexts(request)).toEqual([]);
    getProjectAccessContext.mockResolvedValueOnce({ ...access, project: null });
    expect(await getCompareDocumentTexts(request)).toEqual([]);
    getProjectAccessContext.mockResolvedValueOnce({ status: "unavailable" });
    await expect(getCompareDocumentTexts(request)).rejects.toThrow("Não foi possível");
    expect(createSupabaseServer).not.toHaveBeenCalled();
  });

  it("distingue falha da consulta de ausência sem revelar o diagnóstico do banco", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    createSupabaseServer.mockResolvedValue(makeFilterAwareSupabaseMock({
      tableData: { documents }, writeCalls: [],
      queryErrors: { "documents:select": { message: "detalhe interno", code: "XX000" } },
    }));
    await expect(getCompareDocumentTexts(request)).rejects.toThrow(/^Não foi possível(?!.*detalhe interno)/);
  });
});
