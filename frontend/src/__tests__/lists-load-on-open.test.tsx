// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";

// O texto pesado (respostas do LLM, justificativas) só é buscado quando alguém
// abre. A falha precisa aparecer, e reabrir precisa tentar de novo.
const { getLlmResponseContent, loadDocumentJustifications, loadVerdictJustifications } = vi.hoisted(() => ({
  getLlmResponseContent: vi.fn(), loadDocumentJustifications: vi.fn(), loadVerdictJustifications: vi.fn(),
}));
vi.mock("@/actions/llm", () => ({ getLlmResponseContent }));
vi.mock("@/actions/justifications", () => ({ loadDocumentJustifications, loadVerdictJustifications }));
vi.mock("@/components/shared/AddNoteButton", () => ({ AddNoteButton: () => null }));

import { LlmResponseRow } from "@/components/llm/LlmResponseRow";
import { GabaritoByDocument } from "@/components/reviews/GabaritoByDocument";
import { VerdictsList } from "@/components/reviews/VerdictsList";

beforeAll(() => warmUpJsdom(), 30_000);
beforeEach(() => {
  vi.resetAllMocks();
  Element.prototype.scrollTo = vi.fn();
});
afterEach(cleanup);

const click = (el: HTMLElement) => act(async () => { fireEvent.click(el); });

describe("resposta do LLM", () => {
  const row = () => render(
    <LlmResponseRow projectId="p1" fieldLabels={{ q1: "Pergunta 1" }} response={{
      id: "r1", document_id: "d1", llm_job_id: null, respondent_name: null, created_at: "2026-01-01T00:00:00Z",
      document: { id: "d1", title: "Doc", external_id: null }, status: "partial", filledCount: 1,
    }} />,
  );
  const trigger = () => screen.getByRole("button", { name: /Doc/ });

  it("busca ao abrir, uma vez só, e mostra resposta, alerta e justificativas", async () => {
    getLlmResponseContent.mockResolvedValue({
      value: { answers: { q1: "Sim" }, justifications: { q1: "porque sim" }, llm_error: "faltou q2" },
    });
    row();
    expect(getLlmResponseContent).not.toHaveBeenCalled();
    await click(trigger());
    expect(getLlmResponseContent).toHaveBeenCalledWith("p1", "r1");
    for (const text of ["Sim", "porque sim", "faltou q2"]) expect(screen.getByText(text)).toBeTruthy();
    await click(trigger());
    await click(trigger());
    expect(screen.getByText("Sim")).toBeTruthy();
    expect(getLlmResponseContent).toHaveBeenCalledTimes(1);
  });

  it("a falha aparece, e reabrir tenta de novo", async () => {
    getLlmResponseContent.mockRejectedValueOnce(new Error("rede")).mockResolvedValueOnce({
      value: { answers: { q1: "Sim" }, justifications: null, llm_error: null },
    });
    row();
    await click(trigger());
    expect(screen.getByRole("alert").textContent).toMatch(/Não foi possível carregar/);
    await click(trigger());
    await click(trigger());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Sim")).toBeTruthy();
  });
});

describe("justificativas", () => {
  const open = () => click(screen.getAllByRole("button", { name: "Mostrar justificativa" })[0]);
  const gabarito = () => {
    const answer = (responseId: string, hasJustification: boolean) => ({
      responseId, respondentKey: responseId, respondentName: responseId, respondentType: "humano" as const,
      answer: "Sim", hasJustification, isCorrect: true, isStale: false,
    });
    render(<GabaritoByDocument projectId="p1" fields={[]} reviewedDocuments={[{ documentId: "d1", documentTitle: "Doc", fields: [{
      fieldName: "q1", fieldDescription: "Pergunta", fieldType: "text", verdict: "Sim",
      respondentAnswers: [answer("r1", true), answer("r2", true), answer("r3", false)],
    }] }]} />);
  };

  it("Gabarito: a primeira aberta traz as do documento todo", async () => {
    loadDocumentJustifications.mockResolvedValue({ value: { r1: { q1: "texto 1" }, r2: { q1: "texto 2" } } });
    gabarito();
    expect(screen.getAllByRole("button", { name: "Mostrar justificativa" })).toHaveLength(2);
    await open();
    await open();
    expect(screen.getByText("texto 1")).toBeTruthy();
    expect(screen.getByText("texto 2")).toBeTruthy();
    expect(loadDocumentJustifications.mock.calls).toEqual([["p1", "d1"]]);
  });

  it("Gabarito: a falha e a resposta trocada desde a abertura aparecem na tela", async () => {
    loadDocumentJustifications.mockResolvedValueOnce({ error: "Falhou" }).mockResolvedValueOnce({ value: {} });
    gabarito();
    await open();
    expect(screen.getByRole("alert").textContent).toBe("Falhou");
    await open();
    expect(screen.getAllByText(/A resposta mudou desde que a página abriu/)).toHaveLength(2);
  });

  it("Meu Gabarito: vem do veredito, pelo id da resposta", async () => {
    loadVerdictJustifications.mockResolvedValue({ value: { r9: "a que o árbitro viu" } });
    render(<VerdictsList projectId="p1" fields={[]} fieldFilter="all" onFieldFilterChange={vi.fn()} isPending={false} onAcknowledge={vi.fn()}
      group={{ docId: "d1", title: "Doc", items: [{
        reviewId: "v1", documentId: "d1", documentTitle: "Doc", fieldName: "q1", fieldDescription: "Pergunta", fieldType: "text",
        verdict: "Sim", coordinatorComment: null, myAnswer: "Sim", isCorrect: true, acknowledgmentStatus: null,
        acknowledgmentComment: null, acknowledgmentOutdated: false,
        otherResponses: [{ id: "r9", respondent_name: "Bia", respondent_type: "humano", answer: "Sim", hasJustification: true }],
      }] }} />);
    await open();
    expect(screen.getByText("a que o árbitro viu")).toBeTruthy();
    expect(loadVerdictJustifications).toHaveBeenCalledWith("p1", "v1");
  });
});
