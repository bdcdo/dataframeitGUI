// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";

// A lista longa abre com os primeiros itens e se completa sozinha. O que não pode
// acontecer é a parte carregada passar por lista inteira: na busca, nos totais,
// nos contadores ou em silêncio.
const { router } = vi.hoisted(() => ({ router: { refresh: vi.fn(), replace: vi.fn(), push: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));
vi.mock("@/actions/stats", () => ({}));
vi.mock("@/actions/equivalences", () => ({}));
vi.mock("@/actions/schema", () => ({}));
vi.mock("@/actions/project-comments", () => ({}));
vi.mock("@/actions/suggestions", () => ({}));
vi.mock("@/actions/llm", () => ({}));
const { cycleAssignment } = vi.hoisted(() => ({ cycleAssignment: vi.fn() }));
vi.mock("@/actions/assignments", () => ({ cycleAssignment }));
// O card de verdade custa CPU demais para montar dezenas de vezes por teste.
vi.mock("@/components/stats/LlmErrorCard", () => ({
  LlmErrorCard: ({ error }: { error: { documentTitle: string } }) => <article>{error.documentTitle}</article>,
}));

vi.mock("@/components/stats/CommentCard", () => ({
  CommentCard: ({ comment }: { comment: { documentTitle: string } }) => <article>{comment.documentTitle}</article>,
}));
vi.mock("@/components/llm/LlmResponseRow", () => ({
  LlmResponseRow: ({ response }: { response: { document: { title: string } } }) => <article>{response.document.title}</article>,
}));
vi.mock("@/components/ui/checkbox", () => ({
  Checkbox: (props: { "aria-label"?: string; checked?: boolean | string; onCheckedChange?: (checked: boolean) => void }) => (
    <button type="button" aria-label={props["aria-label"]} onClick={() => props.onCheckedChange?.(!props.checked)} />
  ),
}));

import { AssignmentTable } from "@/components/assignments/AssignmentTable";
import { DocumentList } from "@/components/documents/DocumentList";
import { LlmResponsesPane } from "@/components/llm/LlmResponsesPane";
import { ReviewCommentsView } from "@/components/stats/ReviewCommentsView";
import { LlmInsightsView } from "@/components/stats/LlmInsightsView";

beforeAll(() => warmUpJsdom(), 30_000);
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const nextPart = () => act(async () => { vi.advanceTimersToNextTimer(); });
async function fillIn() {
  for (let i = 0; i < 20 && document.querySelector("[role=status]"); i++) await nextPart();
}

describe("erros do LLM", () => {
  const TOTAL = 70;
  const makeErrors = (total = TOTAL) => Array.from({ length: total }, (_, i) => ({
    documentId: `d${i}`, documentTitle: `Documento ${i}.`, fieldName: "x", fieldDescription: "Pergunta",
    llmAnswer: "LLM", llmJustification: null, chosenVerdict: "Humano", reviewerComment: null, resolvedAt: null,
    reviewedAt: "2026-09-14T12:00:00Z", schemaVersion: null, llmResponseId: "r", chosenResponseId: "h",
    source: "comparacao" as const, sourceId: `s-${i}`,
  }));
  const view = (errors = makeErrors()) => (
    <LlmInsightsView
      projectId="p1"
      errors={errors}
      reviewedEntries={errors.map((e) => ({ ...e, isError: true }))}
      fields={[{ name: "x", description: "Pergunta" }]}
      canResolve
      isCoordinator
      summary={{ totalLlmDocs: 999 }}
    />
  );
  const cards = () => [...document.querySelectorAll("article")].map((card) => card.textContent);

  // O primeiro render da tela carrega filtros e diálogos: fora do tempo do teste.
  beforeAll(() => {
    render(view());
    cleanup();
  });

  it("o servidor manda só os primeiros cards e avisa que faltam os outros", () => {
    const html = renderToString(view());
    expect(html.match(/<article/g)).toHaveLength(20);
    expect(html).toContain("Carregando o restante da lista…");
  });

  it("completa a lista sozinha, na ordem, e tira o aviso", async () => {
    render(view());
    expect(cards()).toHaveLength(20);
    await fillIn();
    expect(screen.queryByText(/^Carregando o/)).toBeNull();
    expect(cards()).toEqual(makeErrors().map((e) => e.documentTitle));
  });

  it("busca e contagem valem para a lista inteira antes de ela se completar", () => {
    render(view());
    expect(document.body.textContent).toContain(`${TOTAL} casos`);
    expect(document.body.textContent).toContain(`${TOTAL} abertos`);
    fireEvent.change(screen.getByPlaceholderText(/Buscar documento/), { target: { value: "Documento 69." } });
    expect(cards()).toEqual(["Documento 69."]);
    expect(screen.queryByText(/^Carregando o/)).toBeNull();
  });

  it("dados novos do servidor não devolvem a lista ao começo", async () => {
    const { rerender } = render(view());
    await fillIn();
    rerender(view(makeErrors().slice(1)));
    expect(cards()).toHaveLength(TOTAL - 1);
  });
});

describe("atribuições", () => {
  const documents = Array.from({ length: 70 }, (_, i) => ({ id: `d${i}`, external_id: `DOC-${i}.` }));
  const researchers = [{ user_id: "u1", profiles: { first_name: "Ana", email: "ana@example.com" } }] as unknown as
    Parameters<typeof AssignmentTable>[0]["researchers"];
  const assignments = documents.map((doc, i) => ({
    id: `a${i}`, document_id: doc.id, user_id: "u1", type: "codificacao", status: i >= 50 ? "concluido" : "pendente",
  })) as unknown as Parameters<typeof AssignmentTable>[0]["assignments"];
  const table = <AssignmentTable projectId="p1" documents={documents} researchers={researchers} assignments={assignments} />;
  const rows = () => screen.queryAllByText(/^DOC-/).length;

  it("os totais contam os documentos que ainda não apareceram", () => {
    render(table);
    expect(rows()).toBe(40);
    expect(screen.getByText("Carregando o restante da lista…")).toBeTruthy();
    expect(screen.getByText("C: 20/70")).toBeTruthy();
  });

  it("completa a tabela sozinha mesmo com uma atribuição ainda sendo gravada", async () => {
    cycleAssignment.mockImplementation(() => new Promise(() => {}));
    render(table);
    await act(async () => { fireEvent.click(screen.getAllByRole("button")[0]); });
    expect(cycleAssignment).toHaveBeenCalledTimes(1);
    await fillIn();
    expect(rows()).toBe(documents.length);
    expect(screen.queryByText(/^Carregando o/)).toBeNull();
  });
});

describe("comentários, respostas do LLM e documentos", () => {
  const TOTAL = 200;
  const titles = Array.from({ length: TOTAL }, (_, i) => `Documento ${i}.`);
  const shown = () => [...document.querySelectorAll("article")].map((card) => card.textContent);
  const search = (placeholder: RegExp, value: string) =>
    fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } });

  it("comentários: conta e busca na lista inteira, e termina completa e na ordem", async () => {
    render(<ReviewCommentsView projectId="p1" fields={[]} isCoordinator={false} schemaBaseline={{ revision: 0 }}
      comments={titles.map((documentTitle, i) => ({
        id: `c${i}`, documentId: `d${i}`, documentTitle, fieldName: "x", fieldDescription: "Pergunta", verdict: "anotacao", comment: "texto",
        reviewerName: "ana", resolvedAt: null, createdAt: "2026-01-01T00:00:00Z", chosenResponseId: null, source: "anotacao" as const, responseSnapshot: null,
      }))} />);
    expect(shown()).toHaveLength(20);
    expect(screen.getByText("Carregando o restante da lista…")).toBeTruthy();
    expect(screen.getByText(`${TOTAL} comentários`)).toBeTruthy();
    search(/Buscar documento/, "Documento 199.");
    expect(shown()).toEqual(["Documento 199."]);
    search(/Buscar documento/, "");
    await fillIn();
    expect(shown()).toEqual(titles);
    expect(screen.queryByText(/^Carregando o/)).toBeNull();
  });

  it("respostas do LLM: totais e busca na lista inteira, e termina completa e na ordem", async () => {
    render(<LlmResponsesPane projectId="p1" runs={[]} fieldLabels={{}} activeJobId={null} responses={titles.map((title, i) => ({
      id: `r${i}`, document_id: `d${i}`, llm_job_id: null, respondent_name: null, created_at: "2026-01-01T00:00:00Z",
      document: { id: `d${i}`, title, external_id: null }, status: "complete" as const, filledCount: 1,
    }))} />);
    expect(shown()).toHaveLength(40);
    expect(screen.getByText("Carregando o restante da lista…")).toBeTruthy();
    expect(screen.getByText(`${TOTAL} completas`)).toBeTruthy();
    search(/Buscar por/, "Documento 199.");
    expect(shown()).toEqual(["Documento 199."]);
    search(/Buscar por/, "");
    await fillIn();
    expect(shown()).toEqual(titles);
  });

  it("documentos: marcar todos alcança os que ainda não apareceram", async () => {
    const onToggleMany = vi.fn();
    const documents = titles.slice(0, 80).map((title, i) => ({ id: `d${i}`, title, external_id: null }));
    render(<DocumentList documents={documents} onSelect={vi.fn()} selectedIds={new Set()} onToggleSelect={vi.fn()} onToggleMany={onToggleMany} />);
    const rows = () => document.querySelectorAll("tbody tr").length;
    expect(rows()).toBe(40);
    expect(screen.getByText("80 docs")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Selecionar todos os documentos filtrados" }));
    expect(onToggleMany).toHaveBeenCalledWith(documents.map((d) => d.id), true);
    await fillIn();
    expect(rows()).toBe(80);
  });
});
