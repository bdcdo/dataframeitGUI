// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const { refresh, submitArbitration } = vi.hoisted(() => ({
  refresh: vi.fn(),
  submitArbitration: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/actions/field-reviews", () => ({ submitArbitration }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  ResizablePanel: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  ResizableHandle: () => <div />,
}));
vi.mock("@/components/shared/DocumentReader", () => ({
  DocumentReader: ({ text }: { text: string }) => (
    <div data-testid="doc-reader">{text}</div>
  ),
}));

import { ArbitrationPage } from "../ArbitrationPage";
import type { ArbitrationPageProps } from "../ArbitrationPage";
import type { ArbitrationDoc, ArbitrationField } from "@/lib/arbitration-types";

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);

beforeEach(() => sessionStorage.clear());
afterEach(cleanup);

function field(fieldReviewId: string): ArbitrationField {
  return {
    fieldReviewId,
    fieldName: fieldReviewId,
    description: "d",
    a: { answer: "resposta um", justification: "porque um" },
    b: { answer: "resposta dois", justification: null },
  };
}

function doc(docId: string, fields: ArbitrationField[], text: string): ArbitrationDoc {
  return { docId, title: docId, externalId: null, text, pdfUrl: null, fields };
}

function renderPage(over: Partial<ArbitrationPageProps> = {}) {
  const props: ArbitrationPageProps = {
    projectId: "p1",
    docs: [],
    ...over,
  };
  render(<ArbitrationPage {...props} />);
  return props;
}

describe("ArbitrationPage — integração", () => {
  it("sem documentos, mostra o estado vazio", () => {
    renderPage({ docs: [] });
    expect(screen.getByText(/Nenhuma arbitragem pendente/)).toBeTruthy();
    expect(screen.queryByText("Arbitragem humano vs LLM")).toBeNull();
  });

  it("mostra as duas respostas e justificativas sem dizer qual é o LLM, antes e depois do voto", () => {
    renderPage({ docs: [doc("d1", [field("f1")], "txt-d1")] });
    const a = screen.getByRole("button", { name: /Resposta A/ });
    const b = screen.getByRole("button", { name: /Resposta B/ });
    expect(a.textContent).toContain("resposta um");
    const vote = screen.getByRole("group", { name: "Voto em f1" });
    expect(vote.textContent).toContain("porque um");
    expect(vote.textContent).toContain("Sem justificativa registrada.");
    expect(vote.textContent).not.toMatch(/humano|llm/i);
    fireEvent.click(b);
    expect(b.getAttribute("aria-pressed")).toBe("true");
    expect(a.getAttribute("aria-pressed")).toBe("false");
    expect(vote.textContent).not.toMatch(/humano|llm/i);
  });

  it("a sugestão é a mesma para os dois lados e não trava o envio", async () => {
    submitArbitration.mockResolvedValue({ success: true });
    renderPage({ docs: [doc("d1", [field("f1")], "txt-d1")] });
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Enviar arbitragem" });
    expect(send.disabled).toBe(true);
    for (const side of ["A", "B"]) {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`Resposta ${side}`) }));
      expect(screen.getByLabelText(/O que na pergunta causou a divergência/)).toBeTruthy();
      expect(send.disabled).toBe(false);
    }
    fireEvent.click(send);
    await waitFor(() =>
      expect(submitArbitration).toHaveBeenCalledWith("p1", "d1", [
        { fieldReviewId: "f1", fieldName: "f1", choice: "b" },
      ]),
    );
  });

  it("durante o envio, trava os campos e a troca de documento", async () => {
    let finish = (_: { success: boolean }) => {};
    submitArbitration.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    renderPage({
      docs: ["um", "dois", "três"].map((n) => doc(n, [field(`f-${n}`)], `texto ${n}`)),
    });
    fireEvent.click(screen.getByRole("button", { name: /Resposta A/ }));
    fireEvent.click(screen.getByRole("button", { name: "Enviar arbitragem" }));
    expect(screen.getByLabelText(/Comentário/).matches(":disabled")).toBe(true);
    fireEvent.click(screen.getByText("três"));
    expect(screen.getByTestId("doc-reader").textContent).toBe("texto um");
    finish({ success: true });
    await waitFor(() => expect(screen.getByTestId("doc-reader").textContent).toBe("texto dois"));
  });

  it("mostra a contagem de documentos e o texto do doc atual", () => {
    renderPage({
      docs: [
        doc("d1", [field("f1")], "texto um"),
        doc("d2", [field("f1")], "texto dois"),
      ],
    });
    expect(screen.getByText("2 docs")).toBeTruthy();
    expect(screen.getByTestId("doc-reader").textContent).toBe("texto um");
  });

  it("navegar para o próximo doc troca o conteúdo e persiste o pin", () => {
    renderPage({
      docs: [
        doc("d1", [field("f1")], "texto um"),
        doc("d2", [field("f1")], "texto dois"),
      ],
    });
    fireEvent.click(screen.getByTitle("Próximo documento"));
    expect(screen.getByTestId("doc-reader").textContent).toBe("texto dois");
    expect(sessionStorage.getItem("arbitration:docId:p1")).toBe("d2");
  });

  it("restaura o doc fixado do sessionStorage no primeiro render", () => {
    sessionStorage.setItem("arbitration:docId:p1", "d2");
    renderPage({
      docs: [
        doc("d1", [field("f1")], "texto um"),
        doc("d2", [field("f1")], "texto dois"),
      ],
    });
    expect(screen.getByTestId("doc-reader").textContent).toBe("texto dois");
    expect(screen.getByText("2/2")).toBeTruthy();
  });
});
