// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";

// Trava de desempenho: digitar na busca ou agir numa linha não pode redesenhar
// as linhas que não mudaram. São centenas por tela, e basta uma prop trocar de
// identidade para a memoização deixar de valer sem nenhum outro sintoma.
const { draws, router } = vi.hoisted(() => ({
  draws: [] as string[],
  router: { refresh: vi.fn(), replace: vi.fn(), push: vi.fn() },
}));

vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));
vi.mock("@/actions/stats", () => ({}));
vi.mock("@/actions/equivalences", () => ({}));
const { resolveProjectComment } = vi.hoisted(() => ({ resolveProjectComment: vi.fn() }));
vi.mock("@/actions/project-comments", () => ({ resolveProjectComment }));
vi.mock("@/actions/suggestions", () => ({}));
vi.mock("@/actions/schema", () => ({}));
const { cycleAssignment } = vi.hoisted(() => ({ cycleAssignment: vi.fn() }));
vi.mock("@/actions/assignments", () => ({ cycleAssignment }));

vi.mock("@/components/ui/checkbox", () => ({
  Checkbox: (props: { "aria-label"?: string; onCheckedChange?: () => void }) => {
    draws.push(props["aria-label"] ?? "");
    return <button type="button" aria-label={props["aria-label"]} onClick={props.onCheckedChange} />;
  },
}));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children?: React.ReactNode }) => children,
  Tooltip: ({ children }: { children?: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children?: React.ReactNode }) => children,
  TooltipContent: () => null,
}));
vi.mock("@/lib/assignment-cycle", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/assignment-cycle")>();
  return {
    ...original,
    planAssignmentCycle: (...args: Parameters<typeof original.planAssignmentCycle>) => {
      draws.push("célula");
      return original.planAssignmentCycle(...args);
    },
  };
});
vi.mock("@/components/stats/LlmErrorCard", () => ({
  LlmErrorCard: ({ error }: { error: { documentId: string } }) => {
    draws.push(error.documentId);
    return null;
  },
}));
vi.mock("@/components/stats/CommentCard", () => ({
  CommentCard: ({ comment, isPending, onResolve }: { comment: { id: string }; isPending: boolean; onResolve: () => void }) => {
    draws.push(comment.id);
    return <button type="button" aria-busy={isPending} onClick={onResolve}>resolver {comment.id}</button>;
  },
}));
vi.mock("@/components/shared/AddNoteButton", () => ({
  AddNoteButton: () => {
    draws.push("nota");
    return null;
  },
}));
vi.mock("@/lib/model-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/model-registry")>()),
  formatModelLabel: (model: string) => {
    draws.push(model);
    return model;
  },
}));

import { AssignmentTable } from "@/components/assignments/AssignmentTable";
import { DocumentList } from "@/components/documents/DocumentList";
import { LlmResponsesPane } from "@/components/llm/LlmResponsesPane";
import { GabaritoByDocument } from "@/components/reviews/GabaritoByDocument";
import { LlmInsightsView } from "@/components/stats/LlmInsightsView";
import { ReviewCommentsView } from "@/components/stats/ReviewCommentsView";

beforeAll(() => warmUpJsdom(), 30_000);
beforeEach(() => {
  draws.length = 0;
});
afterEach(cleanup);

const ids = ["d1", "d2", "d3", "d4"];

/** Digita um termo que todos os itens contêm: nenhum sai da lista. */
function search(placeholder: RegExp, term: string) {
  const input = screen.getByPlaceholderText(placeholder);
  expect(draws.length).toBeGreaterThanOrEqual(ids.length);
  draws.length = 0;
  fireEvent.change(input, { target: { value: term } });
  expect((input as HTMLInputElement).value).toBe(term);
}

describe("redesenho das listas longas", () => {
  it("marcar um documento só redesenha a linha dele", () => {
    const documents = ids.map((id) => ({ id, external_id: id, title: `Documento ${id}` }));
    const onSelect = vi.fn();
    const onToggleSelect = vi.fn();
    const list = (selected: string[]) => (
      <DocumentList
        documents={documents}
        projectId="p1"
        onSelect={onSelect}
        onToggleSelect={onToggleSelect}
        onToggleMany={vi.fn()}
        selectedIds={new Set(selected)}
      />
    );
    const { rerender } = render(list([]));
    draws.length = 0;
    rerender(list(["d2"]));
    expect(draws.filter((label) => /Documento/.test(label))).toEqual(["Selecionar Documento d2"]);
  });

  describe("atribuições", () => {
    const researchers = [{ user_id: "u1", profiles: { first_name: "Ana", email: "ana@example.com" } }] as unknown as
      Parameters<typeof AssignmentTable>[0]["researchers"];
    const documents = Array.from({ length: 20 }, (_, i) => ({ id: `d${i}`, external_id: `DOC-${i}` }));

    it("clicar numa célula só redesenha a linha dela, e outro clique espera o servidor", async () => {
      let finish: (result: object) => void = () => {};
      cycleAssignment.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
      render(<AssignmentTable projectId="p1" documents={documents} researchers={researchers} assignments={[]} />);
      const cells = screen.getAllByRole("button", { name: "Atribuir codificação" });
      draws.length = 0;

      await act(async () => { fireEvent.click(cells[3]); });
      expect(draws.length).toBeGreaterThan(0);
      expect(draws.length).toBeLessThan(documents.length);
      expect(screen.getByRole("button", { name: "Salvando a atribuição…" }).closest("tr")?.textContent).toContain("DOC-3");

      await act(async () => { fireEvent.click(cells[5]); });
      expect(cycleAssignment).toHaveBeenCalledTimes(1);

      await act(async () => { finish({}); });
      await act(async () => { fireEvent.click(cells[5]); });
      expect(cycleAssignment).toHaveBeenCalledTimes(2);
      await act(async () => { finish({}); });
    });
  });

  it("buscar nos erros do LLM não redesenha os cards que ficam", () => {
    const errors = ids.map((documentId) => ({
      documentId, documentTitle: `Documento ${documentId}`, fieldName: "x", fieldDescription: "Pergunta",
      llmAnswer: "LLM", llmJustification: null, chosenVerdict: "Humano", reviewerComment: null, resolvedAt: null,
      reviewedAt: "2026-09-14T12:00:00Z", schemaVersion: null, llmResponseId: "r", chosenResponseId: "h",
      source: "comparacao" as const, sourceId: `s-${documentId}`,
    }));
    render(
      <LlmInsightsView projectId="p1" errors={errors} reviewedEntries={[]} fields={[{ name: "x", description: "Pergunta" }]}
        canResolve isCoordinator summary={{ totalLlmDocs: 4 }} />,
    );
    search(/Buscar documento/, "Doc");
    expect(draws).toEqual([]);
  });

  describe("comentários", () => {
    const comments = ids.map((id) => ({
      id, documentId: id, documentTitle: `Documento ${id}`, fieldName: "campo1", fieldDescription: "Pergunta 1",
      verdict: "anotacao", comment: "texto", reviewerName: "ana", resolvedAt: null, createdAt: "2026-01-01T00:00:00Z",
      chosenResponseId: null, source: "anotacao" as const, responseSnapshot: null,
    }));
    const view = <ReviewCommentsView projectId="p1" comments={comments} fields={[]} isCoordinator={false} schemaBaseline={{ revision: 0 }} />;
    const drawn = () => draws.filter((id) => ids.includes(id));

    it("buscar não redesenha os cards que ficam", () => {
      render(view);
      search(/Buscar documento/, "Doc");
      expect(drawn()).toEqual([]);
    });

    it("resolver só redesenha o card clicado, e outro clique espera o servidor", async () => {
      let finish: (result: object) => void = () => {};
      resolveProjectComment.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
      render(view);
      draws.length = 0;
      await act(async () => { fireEvent.click(screen.getByText("resolver d2")); });
      expect(new Set(drawn())).toEqual(new Set(["d2"]));
      expect(screen.getByText("resolver d2").getAttribute("aria-busy")).toBe("true");
      await act(async () => { fireEvent.click(screen.getByText("resolver d3")); });
      expect(resolveProjectComment).toHaveBeenCalledTimes(1);

      await act(async () => { finish({ error: "Falhou" }); });
      expect(screen.getByText("resolver d2").getAttribute("aria-busy")).toBe("false");
      await act(async () => { fireEvent.click(screen.getByText("resolver d3")); });
      expect(resolveProjectComment).toHaveBeenCalledTimes(2);
      await act(async () => { finish({}); });
    });
  });

  it("buscar no gabarito não redesenha os documentos que ficam", () => {
    const reviewed = ids.map((documentId) => ({
      documentId, documentTitle: `Documento ${documentId}`,
      fields: [{ fieldName: "x", fieldDescription: "Pergunta", fieldType: "text" as const, verdict: "Sim", respondentAnswers: [] }],
    }));
    render(<GabaritoByDocument reviewedDocuments={reviewed} fields={[]} projectId="p1" />);
    search(/Buscar documento/, "Doc");
    expect(draws).toEqual([]);
  });

  it("buscar nas respostas do LLM não redesenha as respostas que ficam", () => {
    const responses = ids.map((id) => ({
      id, document_id: id, respondent_name: `modelo-${id}`, answers: { x: "a" }, justifications: {},
      created_at: "2026-01-01T00:00:00Z", is_latest: true, is_partial: false, llm_error: null, document: { id, title: `Documento ${id}`, external_id: id },
    })) as unknown as Parameters<typeof LlmResponsesPane>[0]["responses"];
    render(<LlmResponsesPane projectId="p1" responses={responses} runs={[]} fieldLabels={{ x: "Pergunta" }} activeJobId={null} />);
    search(/Buscar por/, "Doc");
    expect(draws).toEqual([]);
  });
});
