// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { summarizeImport } from "@/lib/import-summary";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { DuplicateAnalysis } from "../DuplicateAnalysis";
import { MappingStep } from "../MappingStep";

beforeAll(() => warmUpJsdom(), 30_000);
afterEach(cleanup);

describe("MappingStep — antes de importar", () => {
  const rows = [
    { id: "1", texto: "A" },
    { id: "2", texto: "" },
    { id: "3", texto: "A" },
  ];
  const mapping = { text: "texto", title: "", external_id: "" };
  const props = {
    rows,
    columns: ["id", "texto"],
    mapping,
    onMappingChange: vi.fn(),
    summary: summarizeImport({ rows, columns: ["id", "texto"] }, mapping, true),
    warningLines: [],
    importRepeated: true,
    onImportRepeatedChange: vi.fn(),
    disabled: false,
    onSubmit: vi.fn(),
  };

  it("diz qual leitura foi usada", () => {
    const { rerender } = render(<MappingStep {...props} encoding="UTF-8" />);
    expect(screen.getByText("Arquivo lido como UTF-8.")).toBeTruthy();
    rerender(<MappingStep {...props} encoding="Windows-1252" />);
    expect(screen.getByText(/foi lido como Windows-1252/)).toBeTruthy();
  });

  it("cita as linhas com defeito", () => {
    render(<MappingStep {...props} encoding="UTF-8" warningLines={[3, 5]} />);
    expect(screen.getByText(/linhas 3 e 5, com aspas sem par/)).toBeTruthy();
  });

  it("resume o que entra e o que não entra, e deixa decidir sobre as repetidas", () => {
    const { rerender } = render(<MappingStep {...props} encoding="UTF-8" />);
    expect(screen.getByRole("status").textContent).toBe("2 de 3 linhas para importar.");
    expect(screen.getByText(/1 sem texto, fora da importação: linha 3\./)).toBeTruthy();
    expect(screen.getByText(/linha 4 \(igual à 2\)/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Importar só a primeira de cada texto"));
    expect(props.onImportRepeatedChange).toHaveBeenCalledWith(false);
    const summary = summarizeImport({ rows, columns: ["id", "texto"] }, mapping, false);
    rerender(
      <MappingStep {...props} encoding="UTF-8" summary={summary} importRepeated={false} />,
    );
    expect(screen.getByRole("status").textContent).toBe("1 de 3 linhas para importar.");
  });
});

describe("DuplicateAnalysis — quantos entram de fato", () => {
  const props = {
    totalCount: 3,
    duplicatesWithResponses: 0,
    leftOutLines: [],
    onImportNewOnly: vi.fn(),
    onReplaceAndImport: vi.fn(),
    onImportAll: vi.fn(),
    onCancel: vi.fn(),
  };

  it("com ID que já existe, o botão conta só os que entram e a tela indica Substituir", () => {
    render(<DuplicateAnalysis {...props} duplicateCount={2} sameIdCount={1} />);
    expect(screen.queryByRole("button", { name: /Importar todos/ })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Importar só os que não repetem ID (2)" }),
    ).toBeTruthy();
    expect(screen.getByText(/Para corrigir o texto ou os dados/)).toBeTruthy();
  });

  it("repetidos só no texto entram todos", () => {
    render(<DuplicateAnalysis {...props} duplicateCount={2} sameIdCount={0} />);
    expect(screen.getByRole("button", { name: "Importar todos (3)" })).toBeTruthy();
  });

  it("sem nenhum que possa entrar, o botão some", () => {
    render(<DuplicateAnalysis {...props} duplicateCount={3} sameIdCount={3} />);
    expect(screen.queryByRole("button", { name: /não repetem ID/ })).toBeNull();
  });

  it("diz quais linhas a substituição deixa de fora", () => {
    render(
      <DuplicateAnalysis {...props} duplicateCount={2} sameIdCount={0} leftOutLines={[4]} />,
    );
    expect(screen.getByText(/linha 4\./)).toBeTruthy();
  });
});
