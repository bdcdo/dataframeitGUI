// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { readBuffer } from "@/test-utils/read-blob";
import { stubRadixJsdomApis } from "@/test-utils/radix-jsdom";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AutoReviewVerdictsExportCard } from "@/components/documents/AutoReviewVerdictsExportCard";
import {
  AUTO_REVIEW_COLUMN_WIDTHS,
  type AutoReviewVerdictData,
  type AutoReviewVerdictRow,
} from "@/lib/export/auto-review-verdicts";
import { XLSX_CELL_LIMIT } from "@/lib/export/xlsx-cell-limit";
import type { PydanticField } from "@/lib/types";

const hoisted = vi.hoisted(() => ({
  getAutoReviewVerdicts: vi.fn(),
  downloadBlob: vi.fn(),
}));

vi.mock("@/actions/auto-review-export", () => ({
  getAutoReviewVerdicts: (...a: unknown[]) => hoisted.getAutoReviewVerdicts(...(a as [])),
}));
vi.mock("@/lib/browser/download-blob", () => ({
  downloadBlob: (...a: unknown[]) => hoisted.downloadBlob(...(a as [])),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

function review(over: Partial<AutoReviewVerdictRow>): AutoReviewVerdictRow {
  return {
    id: "r",
    document_id: "d1",
    field_name: "q",
    self_verdict: "ambiguo",
    self_justification: null,
    self_reviewer_id: "u1",
    human_answer_snapshot: "Sim",
    llm_answer_snapshot: "Não",
    llm_justification_snapshot: null,
    final_verdict: null,
    arbitrator_comment: null,
    field_hash: "h",
    cycle_no: 1,
    superseded_at: null,
    superseded_reason: null,
    ...over,
  };
}

function makeData(over: Partial<AutoReviewVerdictData> = {}): AutoReviewVerdictData {
  return {
    projectName: "Proj",
    fields: [{ name: "q", type: "text", description: "Q?", hash: "h" }] as unknown as PydanticField[],
    documents: [{ id: "d1", external_id: "N-1", title: "Doc" }],
    reviews: [
      review({ id: "1" }),
      review({ id: "2", self_verdict: "contesta_llm", self_reviewer_id: "u2" }),
      review({ id: "3", self_verdict: "equivalente" }),
    ],
    reviewers: [
      { id: "u1", name: "Ana" },
      { id: "u2", name: "Bia" },
    ],
    ...over,
  };
}

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => {
  stubRadixJsdomApis();
  return warmUpJsdom({ select: true });
}, 30_000);

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs, que
// cobra o `import("exceljs")` do download do componente): frio, dentro do
// teste, ele estourava os 5 s com a suíte disputando a CPU.
beforeAll(async () => {
  await import("exceljs");
}, 30_000);

afterEach(cleanup);
beforeEach(() => {
  hoisted.getAutoReviewVerdicts.mockReset();
  hoisted.downloadBlob.mockReset();
});

describe("AutoReviewVerdictsExportCard", () => {
  it("no mount não busca; carregar mostra a contagem com os três vereditos padrão", async () => {
    hoisted.getAutoReviewVerdicts.mockResolvedValue(makeData());
    render(<AutoReviewVerdictsExportCard projectId="p1" />);
    expect(hoisted.getAutoReviewVerdicts).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: "Equivalente" }).getAttribute("aria-checked")).toBe("false");

    await userEvent.click(screen.getByRole("button", { name: "Carregar vereditos" }));

    expect(hoisted.getAutoReviewVerdicts).toHaveBeenCalledWith("p1", { includeArchived: false });
    expect(await screen.findByText("2 linhas")).toBeTruthy();
  });

  it("marcar um veredito refiltra sem nova ida ao banco", async () => {
    hoisted.getAutoReviewVerdicts.mockResolvedValue(makeData());
    render(<AutoReviewVerdictsExportCard projectId="p1" />);
    await userEvent.click(screen.getByRole("button", { name: "Carregar vereditos" }));
    await screen.findByText("2 linhas");

    await userEvent.click(screen.getByRole("checkbox", { name: "Equivalente" }));
    expect(screen.getByText("3 linhas")).toBeTruthy();
    await userEvent.click(screen.getByRole("checkbox", { name: "Ambíguo" }));
    expect(screen.getByText("2 linhas")).toBeTruthy();
    expect(hoisted.getAutoReviewVerdicts).toHaveBeenCalledTimes(1);
  });

  it("incluir arquivados descarta os dados e recarrega com a opção", async () => {
    hoisted.getAutoReviewVerdicts.mockResolvedValue(makeData());
    render(<AutoReviewVerdictsExportCard projectId="p1" />);
    await userEvent.click(screen.getByRole("button", { name: "Carregar vereditos" }));
    await screen.findByText("2 linhas");

    await userEvent.click(screen.getByRole("checkbox", { name: "Incluir ciclos que não valem mais" }));
    expect(screen.queryByText("2 linhas")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Carregar vereditos" }));

    expect(hoisted.getAutoReviewVerdicts).toHaveBeenLastCalledWith("p1", { includeArchived: true });
  });

  it("recarregar busca de novo e volta a 'Todos' se o pesquisador escolhido sumiu", async () => {
    hoisted.getAutoReviewVerdicts.mockResolvedValueOnce(makeData());
    render(<AutoReviewVerdictsExportCard projectId="p1" />);
    await userEvent.click(screen.getByRole("button", { name: "Carregar vereditos" }));
    await screen.findByText("2 linhas");

    await userEvent.click(screen.getByRole("combobox", { name: "Pesquisador" }));
    await userEvent.click(await screen.findByRole("option", { name: "Bia" }));
    expect(screen.getByText("1 linha")).toBeTruthy();

    hoisted.getAutoReviewVerdicts.mockResolvedValueOnce(
      makeData({ reviews: [review({ id: "9" })], reviewers: [{ id: "u1", name: "Ana" }] }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Recarregar" }));

    expect(await screen.findByText("1 linha")).toBeTruthy();
    expect(hoisted.getAutoReviewVerdicts).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("combobox", { name: "Pesquisador" }).textContent).toBe("Todos");
  });

  it("mostra o erro da action", async () => {
    hoisted.getAutoReviewVerdicts.mockResolvedValue({ error: "Apenas coordenadores" });
    render(<AutoReviewVerdictsExportCard projectId="p1" />);
    await userEvent.click(screen.getByRole("button", { name: "Carregar vereditos" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Apenas coordenadores");
  });

  it("baixar gera o XLSX com o nome do projeto e o acabamento da planilha", async () => {
    hoisted.getAutoReviewVerdicts.mockResolvedValue(makeData());
    render(<AutoReviewVerdictsExportCard projectId="p1" />);
    await userEvent.click(screen.getByRole("button", { name: "Carregar vereditos" }));
    await screen.findByText("2 linhas");

    await userEvent.click(screen.getByRole("button", { name: /Baixar XLSX/ }));

    // Abaixo do prazo de 5 s do teste, para a lentidão falhar nesta asserção,
    // com mensagem, e não como timeout genérico do teste.
    await waitFor(() => expect(hoisted.downloadBlob).toHaveBeenCalledTimes(1), { timeout: 4_000 });
    const [blob, filename] = hoisted.downloadBlob.mock.calls[0] as [Blob, string];
    expect(filename).toMatch(/^Proj-vereditos-auto-revisao-.+\.xlsx$/);

    const { Workbook } = (await import("exceljs")).default;
    const workbook = new Workbook();
    await workbook.xlsx.load(await readBuffer(blob));
    expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual(["Para revisar", "Resumo"]);
    const [verdicts, summary] = workbook.worksheets;

    const headers = Object.keys(AUTO_REVIEW_COLUMN_WIDTHS).filter((header) => header !== "Situação");
    headers.forEach((header, index) => {
      const cell = verdicts.getRow(1).getCell(index + 1);
      expect(cell.value).toBe(header);
      expect(cell.font).toMatchObject({ bold: true, color: { argb: "FFFFFFFF" } });
      expect(cell.fill).toMatchObject({ pattern: "solid", fgColor: { argb: "FF2F6868" } });
      expect(verdicts.getColumn(index + 1).width).toBe(AUTO_REVIEW_COLUMN_WIDTHS[header]);
      expect(verdicts.getRow(2).getCell(index + 1).alignment).toEqual({ wrapText: true, vertical: "top" });
    });
    expect(verdicts.getRow(2).values).toEqual(expect.arrayContaining(["N-1", "Sim", "Não"]));
    expect(verdicts.views[0]).toMatchObject({ state: "frozen", xSplit: 1, ySplit: 1 });
    expect(verdicts.autoFilter).toBe(`A1:${verdicts.getColumn(headers.length).letter}3`);

    expect(summary.getRow(1).getCell(1).font.bold).toBe(true);
    expect(summary.getColumn(1).width).toBe(40);
    // As contagens são números, e não texto.
    expect(summary.getRow(2).getCell(2).value).toEqual(expect.any(Number));
  });

  it("divide a justificativa que passa do limite do Excel, avisa, e o texto volta inteiro", async () => {
    const long = `${"a".repeat(XLSX_CELL_LIMIT)}fim`;
    hoisted.getAutoReviewVerdicts.mockResolvedValue(
      makeData({ reviews: [review({ id: "1", self_justification: long }), review({ id: "2", self_justification: "curta" })] }),
    );
    render(<AutoReviewVerdictsExportCard projectId="p1" />);
    await userEvent.click(screen.getByRole("button", { name: "Carregar vereditos" }));
    expect((await screen.findByRole("note")).textContent).toContain("1 célula do XLSX passa do limite do Excel");

    await userEvent.click(screen.getByRole("button", { name: /Baixar XLSX/ }));
    await waitFor(() => expect(hoisted.downloadBlob).toHaveBeenCalledTimes(1), { timeout: 4_000 });
    const { Workbook } = (await import("exceljs")).default;
    const workbook = new Workbook();
    await workbook.xlsx.load(await readBuffer(hoisted.downloadBlob.mock.calls[0][0] as Blob));
    const [sheet] = workbook.worksheets;
    const headers = (sheet.getRow(1).values as string[]).slice(1);
    const column = headers.indexOf("Justificativa do pesquisador") + 1;
    // As colunas de sempre não mudam de lugar; a continuação vem depois delas.
    expect(headers.slice(-2)).toEqual(["Observação", "Justificativa do pesquisador (continuação 2)"]);
    const cellsOf = (row: number) => [sheet.getRow(row).getCell(column).text, sheet.getRow(row).getCell(headers.length).text];
    expect(cellsOf(2)).toEqual(["a".repeat(XLSX_CELL_LIMIT), "fim"]);
    expect(cellsOf(3)).toEqual(["curta", ""]);
    expect(sheet.autoFilter).toBe(`A1:${sheet.getColumn(headers.length).letter}3`);
    expect(sheet.getColumn(headers.length).width).toBeGreaterThan(20);
  });

  it("sem célula nos filtros o botão de baixar fica desabilitado", async () => {
    hoisted.getAutoReviewVerdicts.mockResolvedValue(makeData({ reviews: [] }));
    render(<AutoReviewVerdictsExportCard projectId="p1" />);
    await userEvent.click(screen.getByRole("button", { name: "Carregar vereditos" }));
    await screen.findByText("0 linhas");
    expect(screen.getByRole("button", { name: /Baixar XLSX/ }).hasAttribute("disabled")).toBe(true);
  });
});
