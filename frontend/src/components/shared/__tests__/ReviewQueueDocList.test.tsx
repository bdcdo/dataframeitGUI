// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import {
  ReviewQueueDocList,
  type ReviewQueueDocListEntry,
} from "../ReviewQueueDocList";

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);

afterEach(cleanup);

function entry(
  over: Partial<ReviewQueueDocListEntry> = {},
): ReviewQueueDocListEntry {
  return {
    id: "doc-id-abcdefgh-rest",
    title: "Documento Um",
    externalId: null,
    totalFields: 3,
    decidedFields: 0,
    ...over,
  };
}

describe("ReviewQueueDocList — integração com DocListPanel", () => {
  // Comportamento genérico de colapsar/expandir/estado-vazio/onToggle já é
  // coberto em DocListPanel.test.tsx; aqui só confirmamos que este
  // consumidor wireia collapsed/onToggle/docs corretamente.
  it("colapsada mostra só o botão de expandir; expandida e vazia mostra mensagem; recolher dispara onToggle", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <ReviewQueueDocList
        label="Fila de auto-revisão"
        docs={[]}
        currentIndex={0}
        onSelect={vi.fn()}
        collapsed
        onToggle={onToggle}
      />,
    );
    expect(screen.queryByText("Fila de auto-revisão")).toBeNull();
    fireEvent.click(screen.getByTitle("Mostrar lista de documentos"));
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <ReviewQueueDocList
        label="Fila de auto-revisão"
        docs={[]}
        currentIndex={0}
        onSelect={vi.fn()}
        collapsed={false}
        onToggle={onToggle}
      />,
    );
    expect(screen.getByText("Nenhum documento na fila.")).toBeTruthy();
    fireEvent.click(screen.getByTitle("Recolher lista"));
    expect(onToggle).toHaveBeenCalledTimes(2);
  });
});

describe("ReviewQueueDocList — expandida", () => {
  it("título cai para externalId e depois para os 8 primeiros chars do id", () => {
    render(
      <ReviewQueueDocList
        label="Fila de auto-revisão"
        docs={[
          entry({ id: "a", title: "Tem título" }),
          entry({ id: "b", title: null, externalId: "EXT-9" }),
          entry({ id: "abcdefgh-XXXX", title: null, externalId: null }),
        ]}
        currentIndex={0}
        onSelect={vi.fn()}
        collapsed={false}
        onToggle={vi.fn()}
      />,
    );
    expect(screen.getByText("Tem título")).toBeTruthy();
    expect(screen.getByText("EXT-9")).toBeTruthy();
    expect(screen.getByText("abcdefgh")).toBeTruthy();
  });

  it("badge de progresso mostra decididos/total", () => {
    render(
      <ReviewQueueDocList
        label="Fila de auto-revisão"
        docs={[entry({ totalFields: 3, decidedFields: 2 })]}
        currentIndex={0}
        onSelect={vi.fn()}
        collapsed={false}
        onToggle={vi.fn()}
      />,
    );
    expect(screen.getByText(/2\/3/)).toBeTruthy();
  });

  it("clicar num documento chama onSelect com o índice", () => {
    const onSelect = vi.fn();
    render(
      <ReviewQueueDocList
        label="Fila de auto-revisão"
        docs={[
          entry({ id: "a", title: "Primeiro" }),
          entry({ id: "b", title: "Segundo" }),
        ]}
        currentIndex={0}
        onSelect={onSelect}
        collapsed={false}
        onToggle={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("Segundo").closest("button")!);
    expect(onSelect).toHaveBeenCalledWith(1);
  });
});
