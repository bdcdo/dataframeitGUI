// @vitest-environment jsdom
import { StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getCompareDocumentTexts } from "@/actions/compare-document-text";
import { ACTION_TIMEOUT_MESSAGE, ACTION_TIMEOUT_MS } from "@/lib/action-timeout";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { CompareDocumentReader } from "../CompareDocumentReader";
import type { CompareDocumentText } from "../compare-types";
import { doc } from "./compare-test-helpers";

vi.mock("@/actions/compare-document-text", () => ({ getCompareDocumentTexts: vi.fn() }));
vi.mock("@/components/shared/DocumentReader", () => ({
  DocumentReader: ({ text }: { text: string }) => <div data-testid="reader">{text}</div>,
}));

const fetchTexts = vi.mocked(getCompareDocumentTexts);
const row = (id: string) => ({ id, text: `Texto ${id}`, pdfUrl: null });
const documents = Array.from({ length: 51 }, (_, index) => doc(String(index + 1)));
const props = {
  projectId: "projeto", showingAll: true, documents, docIndex: 1,
  initialText: row("2"),
};

beforeAll(() => warmUpJsdom(), 30_000);
beforeEach(() => {
  fetchTexts.mockReset().mockImplementation(async ({ documentIds }) => documentIds.map(row).reverse());
});
afterEach(cleanup);

describe("CompareDocumentReader", () => {
  it("exibe o texto inicial e antecipa só os vizinhos em uma chamada, mesmo em StrictMode", async () => {
    const { rerender } = render(<StrictMode><CompareDocumentReader {...props} /></StrictMode>);
    expect(screen.getByTestId("reader").textContent).toBe("Texto 2");
    await act(async () => {});
    expect(fetchTexts).toHaveBeenCalledTimes(1);
    expect(fetchTexts.mock.calls[0][0].documentIds).toEqual(["3", "1"]);
    rerender(<StrictMode><CompareDocumentReader {...props} docIndex={2} /></StrictMode>);
    expect(screen.getByTestId("reader").textContent).toBe("Texto 3");
    expect(fetchTexts.mock.calls[1][0].documentIds).toEqual(["4"]);
    await act(async () => {});
    rerender(<StrictMode><CompareDocumentReader {...props} /></StrictMode>);
    expect(fetchTexts.mock.calls[2][0].documentIds).toEqual(["1"]);
    await act(async () => {});
  });

  it("não dispara leituras para uma fila de um item, mesmo com texto vazio", () => {
    render(<CompareDocumentReader {...props} documents={[doc("2")]} docIndex={0} initialText={{ id: "2", text: "", pdfUrl: null }} />);
    expect(screen.getByTestId("reader").textContent).toBe("");
    expect(fetchTexts).not.toHaveBeenCalled();
  });

  it("descarta o vizinho removido da fila mesmo sem outros textos para buscar", async () => {
    const { rerender } = render(<CompareDocumentReader {...props} />);
    await act(async () => {});
    rerender(<CompareDocumentReader {...props} documents={documents.slice(0, 2)} />);
    expect(fetchTexts).toHaveBeenCalledTimes(1);
    fetchTexts.mockResolvedValueOnce([{ id: "3", text: "Reintegrado", pdfUrl: null }]);
    rerender(<CompareDocumentReader {...props} documents={documents.slice(0, 3)} docIndex={2} />);
    expect(screen.queryByTestId("reader")).toBeNull();
    expect((await screen.findByTestId("reader")).textContent).toBe("Reintegrado");
  });

  it("relê o vizinho que saiu e voltou durante a antecipação", async () => {
    const first = Promise.withResolvers<CompareDocumentText[]>();
    const latest = Promise.withResolvers<CompareDocumentText[]>();
    fetchTexts.mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise);
    const { rerender } = render(<CompareDocumentReader {...props} />);
    rerender(<CompareDocumentReader {...props} documents={documents.slice(0, 2)} />);
    rerender(<CompareDocumentReader {...props} documents={documents.slice(0, 3)} docIndex={2} />);
    await act(async () => first.resolve([row("1"), { id: "3", text: "Anterior", pdfUrl: null }]));
    expect(screen.queryByTestId("reader")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Carregando");
    expect(fetchTexts.mock.calls[1][0].documentIds).toEqual(["3"]);
    await act(async () => latest.resolve([{ id: "3", text: "Reintegrado", pdfUrl: null }]));
    expect(screen.getByTestId("reader").textContent).toBe("Reintegrado");
  });

  it("aglutina saltos rápidos no último destino e não mostra o texto de uma resposta tardia", async () => {
    const first = Promise.withResolvers<CompareDocumentText[]>();
    const last = Promise.withResolvers<CompareDocumentText[]>();
    fetchTexts.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    const { rerender } = render(<CompareDocumentReader {...props} />);
    for (let index = 2; index < 50; index++) {
      rerender(<CompareDocumentReader {...props} docIndex={index} />);
      expect(screen.queryByTestId("reader")).toBeNull();
    }
    expect(fetchTexts).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve([row("3"), row("1")]));
    expect(screen.getByRole("status").textContent).toContain("Carregando");
    expect(fetchTexts).toHaveBeenCalledTimes(2);
    expect(fetchTexts.mock.calls[1][0].documentIds).toEqual(["50", "51", "49"]);
    await act(async () => last.resolve([row("49"), row("51"), row("50")]));
    expect(screen.getByTestId("reader").textContent).toBe("Texto 50");
    expect(fetchTexts).toHaveBeenCalledTimes(2);
  });

  it("reaproveita uma antecipação ainda pendente e não confunde texto ausente com vazio", async () => {
    const first = Promise.withResolvers<CompareDocumentText[]>();
    fetchTexts.mockReturnValueOnce(first.promise);
    const { rerender } = render(<CompareDocumentReader {...props} />);
    rerender(<CompareDocumentReader {...props} documents={documents.slice(0, 3)} docIndex={2} />);
    expect(screen.queryByTestId("reader")).toBeNull();
    await act(async () => first.resolve([row("1")]));
    expect(screen.getByRole("alert").textContent).toContain("não está disponível");
    expect(screen.queryByTestId("reader")).toBeNull();
    expect(fetchTexts).toHaveBeenCalledTimes(1);
  });

  it("permite repetir após falha, sem entrar em loop nem manter o texto antigo", async () => {
    const user = userEvent.setup();
    fetchTexts.mockRejectedValueOnce(new Error("falha de rede"));
    render(<CompareDocumentReader {...props} initialText={null} />);
    expect((await screen.findByRole("alert")).textContent).toContain("Não foi possível");
    expect(fetchTexts).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Tentar novamente" }));
    await waitFor(() => expect(screen.getByTestId("reader").textContent).toBe("Texto 2"));
    expect(fetchTexts).toHaveBeenCalledTimes(2);
    expect(fetchTexts.mock.calls[1][0].documentIds).toEqual(["2"]);
  });

  it("após timeout não enfileira novas leituras nem mostra um retorno tardio", async () => {
    vi.useFakeTimers();
    try {
      const stalled = Promise.withResolvers<CompareDocumentText[]>();
      fetchTexts.mockReturnValueOnce(stalled.promise);
      const { rerender } = render(<CompareDocumentReader {...props} initialText={null} />);
      await act(async () => vi.advanceTimersByTimeAsync(ACTION_TIMEOUT_MS));
      expect(screen.getByRole("alert").textContent).toBe(ACTION_TIMEOUT_MESSAGE);
      rerender(<CompareDocumentReader {...props} docIndex={3} />);
      await act(async () => stalled.resolve([row("1"), row("2"), row("3")]));
      expect(fetchTexts).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("reader")).toBeNull();
      expect(screen.getByRole("alert").textContent).toBe(ACTION_TIMEOUT_MESSAGE);
    } finally {
      vi.useRealTimers();
    }
  });
});
