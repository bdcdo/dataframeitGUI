// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { readBuffer } from "@/test-utils/read-blob";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Papa from "papaparse";
import { ExportCard } from "@/components/documents/ExportCard";
import type { ExportDataset, ExportSheet } from "@/lib/export/assemble";
import { XLSX_CELL_LIMIT } from "@/lib/export/xlsx-cell-limit";
import ExcelJS from "exceljs";
import * as downloads from "@/lib/browser/download-blob";
import { toast } from "sonner";

const hoisted = vi.hoisted(() => ({
  getExportDataset: vi.fn(),
}));

vi.mock("@/actions/export", () => ({
  getExportDataset: (...a: unknown[]) => hoisted.getExportDataset(...(a as [])),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

function makeDataset(overrides: Partial<ExportDataset> = {}): ExportDataset {
  const empty = { headers: [], rows: [] };
  return {
    projectName: "Proj",
    documents: { headers: ["document_id", "document_title"], rows: [["EXT-1", "T"]] },
    responses: empty,
    verdicts: empty,
    pending: empty,
    llmOnly: empty,
    csv: {
      headers: ["document_id", "document_title", "source"],
      rows: [["EXT-1", "T", "documento"]],
    },
    divergentCells: 0, consensusCells: 0,
    ...overrides,
  };
}

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);

afterEach(cleanup);
beforeEach(() => {
  hoisted.getExportDataset.mockReset();
  vi.mocked(toast.info).mockClear();
});

describe("ExportCard", () => {
  it("no mount NÃO busca o dataset; mostra 'Gerar prévia' e 'Baixar CSV'", () => {
    render(<ExportCard projectId="p1" />);
    expect(hoisted.getExportDataset).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Gerar prévia" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Baixar CSV/ })).toBeTruthy();
    expect(screen.queryByText(/Prévia \(/)).toBeNull();
  });

  it("clicar 'Gerar prévia' busca o dataset e renderiza a tabela de prévia", async () => {
    hoisted.getExportDataset.mockResolvedValue(makeDataset());
    render(<ExportCard projectId="p1" />);

    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));

    await waitFor(() =>
      expect(hoisted.getExportDataset).toHaveBeenCalledWith("p1", { fillFromLlm: false, includeDrafts: false }),
    );
    expect(await screen.findByText(/Prévia \(1 linha\)/)).toBeTruthy();
    // Cabeçalhos da visão unificada aparecem na prévia.
    expect(screen.getByText("source")).toBeTruthy();
    expect(screen.getByText("document_id")).toBeTruthy();
  });

  it("a opção de preencher com o LLM vem desligada e, marcada, chega à action e descarta a prévia", async () => {
    hoisted.getExportDataset.mockResolvedValue(makeDataset());
    render(<ExportCard projectId="p1" />);
    const option = screen.getByRole("checkbox", { name: "Preencher com o LLM onde nenhum pesquisador respondeu" });
    expect(option.getAttribute("aria-checked")).toBe("false");

    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));
    await screen.findByText(/Prévia \(1 linha\)/);
    await userEvent.click(option);
    // A prévia foi montada sem a opção e sai da tela.
    expect(screen.queryByText(/Prévia \(/)).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));
    await waitFor(() =>
      expect(hoisted.getExportDataset).toHaveBeenLastCalledWith("p1", { fillFromLlm: true, includeDrafts: false }),
    );
  });

  it("a opção de preencher com o LLM fica travada enquanto o dataset carrega", async () => {
    let resolve: (d: ExportDataset) => void = () => {};
    hoisted.getExportDataset.mockReturnValue(new Promise<ExportDataset>((r) => { resolve = r; }));
    render(<ExportCard projectId="p1" />);
    const option = screen.getByRole("checkbox", { name: "Preencher com o LLM onde nenhum pesquisador respondeu" });
    expect(option.hasAttribute("disabled")).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));
    expect(option.hasAttribute("disabled")).toBe(true);
    await userEvent.click(option);
    expect(option.getAttribute("aria-checked")).toBe("false");

    resolve(makeDataset());
    await screen.findByText(/Prévia \(1 linha\)/);
    expect(option.hasAttribute("disabled")).toBe(false);
  });

  it("a opção de incluir rascunhos vem desligada e, marcada, chega à action e descarta a prévia", async () => {
    hoisted.getExportDataset.mockResolvedValue(makeDataset());
    render(<ExportCard projectId="p1" />);
    const option = screen.getByRole("checkbox", { name: "Incluir rascunhos" });
    expect(option.getAttribute("aria-checked")).toBe("false");

    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));
    await screen.findByText(/Prévia \(1 linha\)/);
    await userEvent.click(option);
    expect(screen.queryByText(/Prévia \(/)).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));
    await waitFor(() =>
      expect(hoisted.getExportDataset).toHaveBeenLastCalledWith("p1", { fillFromLlm: false, includeDrafts: true }),
    );
  });

  it("a opção de incluir rascunhos fica travada enquanto o dataset carrega", async () => {
    let resolve: (d: ExportDataset) => void = () => {};
    hoisted.getExportDataset.mockReturnValue(new Promise<ExportDataset>((r) => { resolve = r; }));
    render(<ExportCard projectId="p1" />);
    const option = screen.getByRole("checkbox", { name: "Incluir rascunhos" });

    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));
    expect(option.hasAttribute("disabled")).toBe(true);
    await userEvent.click(option);
    expect(option.getAttribute("aria-checked")).toBe("false");

    resolve(makeDataset());
    await screen.findByText(/Prévia \(1 linha\)/);
    expect(option.hasAttribute("disabled")).toBe(false);
  });

  it("erro da action é exibido, sem prévia", async () => {
    hoisted.getExportDataset.mockResolvedValue({ error: "Sem permissão" });
    render(<ExportCard projectId="p1" />);

    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Sem permissão",
    );
    expect(screen.queryByText(/Prévia \(/)).toBeNull();
  });

  it("não baixa a prévia antiga quando a atualização do download falha", async () => {
    const download = vi.fn(() => "blob:export");
    vi.stubGlobal("URL", { createObjectURL: download, revokeObjectURL: vi.fn() });
    hoisted.getExportDataset
      .mockResolvedValueOnce(makeDataset())
      .mockResolvedValueOnce({ error: "Não foi possível atualizar as decisões." });
    try {
      render(<ExportCard projectId="p1" />);
      await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));
      await screen.findByText(/Prévia \(1 linha\)/);
      await userEvent.click(screen.getByRole("button", { name: /Baixar CSV/ }));
      expect(hoisted.getExportDataset).toHaveBeenCalledTimes(2);
      expect((await screen.findByRole("alert")).textContent).toContain("atualizar as decisões");
      expect(download).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // O texto do arquivo que "Baixar CSV" entrega para o dataset.
  async function downloadedCsv(csv: ExportSheet): Promise<string> {
    let downloaded: Blob | undefined;
    vi.stubGlobal("URL", {
      createObjectURL: (blob: Blob) => { downloaded = blob; return "blob:export"; },
      revokeObjectURL: vi.fn(),
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    hoisted.getExportDataset.mockResolvedValue(makeDataset({ csv }));
    try {
      render(<ExportCard projectId="p1" />);
      await userEvent.click(screen.getByRole("button", { name: /Baixar CSV/ }));
      await waitFor(() => expect(downloaded).toBeTruthy());
      return new TextDecoder().decode(await readBuffer(downloaded!));
    } finally {
      click.mockRestore();
      vi.unstubAllGlobals();
    }
  }

  it("neutraliza fórmula no CSV sem alterar um número negativo", async () => {
    const text = await downloadedCsv({ headers: ["formula", "numero"], rows: [["=1+1", "-12.5"]] });
    expect(text).toContain("\n'=1+1,-12.5");
  });

  it("avisa quantas células têm vereditos divergentes, e se cala quando não há", async () => {
    hoisted.getExportDataset.mockResolvedValueOnce(makeDataset({ divergentCells: 2 })).mockResolvedValueOnce(makeDataset());
    render(<ExportCard projectId="p1" />);

    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));
    const note = await screen.findByRole("note");
    expect(note.textContent).toContain("2 células do Gabarito têm vereditos divergentes.");
    expect(note.textContent).toContain("vereditos_divergentes");

    await userEvent.click(screen.getByRole("checkbox", { name: "Incluir rascunhos" }));
    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));
    await screen.findByText(/Prévia \(1 linha\)/);
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("a célula de divergência volta inteira do CSV baixado", async () => {
    const cell = '[x] vale "Sim, em parte", de Ana (coordenador, 10/01/2026); diverge: "Não\nhá", de Bia (pesquisador, 10/02/2026)';
    const text = await downloadedCsv({ headers: ["x", "vereditos_divergentes"], rows: [["Sim, em parte", cell]] });
    const { data } = Papa.parse<Record<string, string>>(text.replace(/^\uFEFF/, ""), { header: true });
    expect(data).toEqual([{ x: "Sim, em parte", vereditos_divergentes: cell }]);
  });

  // A planilha que "Baixar XLSX" entrega para o dataset.
  async function downloadedWorkbook(dataset: ExportDataset): Promise<ExcelJS.Workbook> {
    const download = vi.spyOn(downloads, "downloadBlob").mockImplementation(() => {});
    hoisted.getExportDataset.mockResolvedValue(dataset);
    try {
      render(<ExportCard projectId="p1" />);
      await userEvent.click(screen.getByLabelText("XLSX"));
      await userEvent.click(screen.getByRole("button", { name: "Baixar XLSX" }));
      await waitFor(() => expect(download).toHaveBeenCalledOnce());
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(await readBuffer(download.mock.calls[0][0]));
      return workbook;
    } finally {
      download.mockRestore();
    }
  }

  it("o XLSX baixado leva a decisão à aba Gabarito e preserva a resposta original", async () => {
    const column = ["observacao"];
    const workbook = await downloadedWorkbook(makeDataset({
      responses: { headers: column, rows: [["Resposta humana"]] },
      verdicts: { headers: column, rows: [["Resposta LLM"]] },
    }));
    expect(workbook.getWorksheet("Gabarito")?.getCell("A2").text).toBe("Resposta LLM");
    expect(workbook.getWorksheet("Respostas")?.getCell("A2").text).toBe("Resposta humana");
    // Sem texto acima do limite, nem coluna nova nem aviso.
    expect(workbook.getWorksheet("Documentos")?.columnCount).toBe(2);
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("o XLSX divide o texto acima do limite do Excel em toda aba, e só o XLSX avisa", async () => {
    const long = `${"a".repeat(XLSX_CELL_LIMIT)}fim`;
    const workbook = await downloadedWorkbook(makeDataset({
      documents: { headers: ["document_id", "document_text"], rows: [["EXT-1", long]] },
      responses: { headers: ["observacao"], rows: [[long]] },
      verdicts: { headers: ["reviewer_comments"], rows: [[long]] },
    }));
    for (const [name, header] of [["Documentos", "document_text"], ["Respostas", "observacao"], ["Gabarito", "reviewer_comments"]]) {
      const sheet = workbook.getWorksheet(name)!;
      const last = sheet.columnCount;
      expect(sheet.getRow(1).getCell(last).text).toBe(`${header} (continuação 2)`);
      expect(sheet.getRow(2).getCell(last - 1).text).toBe("a".repeat(XLSX_CELL_LIMIT));
      expect(sheet.getRow(2).getCell(last).text).toBe("fim");
    }
    expect((await screen.findByRole("note")).textContent).toContain("3 células do XLSX passam do limite do Excel, de 32.767");
    await userEvent.click(screen.getByLabelText("CSV"));
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("dataset vazio mostra estado vazio e desabilita o download", async () => {
    hoisted.getExportDataset.mockResolvedValue(
      makeDataset({ csv: { headers: ["document_id"], rows: [] } }),
    );
    render(<ExportCard projectId="p1" />);

    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));

    expect(
      await screen.findByText("Nenhum documento para exportar."),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Baixar CSV/ }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("baixar sem prévia em base vazia avisa e não gera arquivo", async () => {
    hoisted.getExportDataset.mockResolvedValue(
      makeDataset({ csv: { headers: ["document_id"], rows: [] } }),
    );
    render(<ExportCard projectId="p1" />);

    // Sem clicar em "Gerar prévia" antes: o primeiro clique carrega o dataset
    // (vazio) e deve curto-circuitar com um toast informativo, sem download.
    await userEvent.click(screen.getByRole("button", { name: /Baixar CSV/ }));

    await waitFor(() =>
      expect(vi.mocked(toast.info)).toHaveBeenCalledWith(
        "Nenhum documento para exportar.",
      ),
    );
  });
});
