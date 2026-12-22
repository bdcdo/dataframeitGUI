// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { ArbitrationPageHeader } from "../ArbitrationPageHeader";

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);

afterEach(cleanup);

type Props = Parameters<typeof ArbitrationPageHeader>[0];

function renderHeader(overrides: Partial<Props> = {}) {
  const props: Props = {
    docIndex: 0,
    docsLength: 3,
    submitting: false,
    complete: true,
    onNavigate: vi.fn(),
    onSubmit: vi.fn(),
    ...overrides,
  };
  render(<ArbitrationPageHeader {...props} />);
  return props;
}

describe("ArbitrationPageHeader — contagem", () => {
  it("mostra a contagem de docs (plural e singular) e a posição atual", () => {
    renderHeader({ docIndex: 1, docsLength: 3 });
    expect(screen.getByText("3 docs")).toBeTruthy();
    expect(screen.getByText("2/3")).toBeTruthy();
    cleanup();
    renderHeader({ docsLength: 1, docIndex: 0 });
    expect(screen.getByText("1 doc")).toBeTruthy();
  });
});

describe("ArbitrationPageHeader — navegação", () => {
  it("desabilita 'anterior' no primeiro doc e 'próximo' no último", () => {
    renderHeader({ docIndex: 0, docsLength: 3 });
    expect(
      (screen.getByTitle("Documento anterior") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByTitle("Próximo documento") as HTMLButtonElement).disabled,
    ).toBe(false);
    cleanup();
    renderHeader({ docIndex: 2, docsLength: 3 });
    expect(
      (screen.getByTitle("Próximo documento") as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("clicar em anterior/próximo chama onNavigate com índice ±1", () => {
    const props = renderHeader({ docIndex: 1, docsLength: 3 });
    fireEvent.click(screen.getByTitle("Documento anterior"));
    expect(props.onNavigate).toHaveBeenCalledWith(0);
    fireEvent.click(screen.getByTitle("Próximo documento"));
    expect(props.onNavigate).toHaveBeenCalledWith(2);
  });
});

describe("ArbitrationPageHeader — envio", () => {
  const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

  it("só envia com todos os campos votados", () => {
    renderHeader({ complete: false });
    expect(button("Enviar arbitragem").disabled).toBe(true);
    cleanup();
    const props = renderHeader();
    fireEvent.click(button("Enviar arbitragem"));
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
  });

  it("enquanto envia, mostra o progresso e trava o botão", () => {
    renderHeader({ submitting: true });
    expect(button("Enviando…").disabled).toBe(true);
  });
});
