// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, act, waitFor, cleanup } from "@testing-library/react";

const { checkDuplicates, uploadDocuments, revalidateProjectDocuments } =
  vi.hoisted(() => ({
    checkDuplicates: vi.fn(),
    uploadDocuments: vi.fn(),
    revalidateProjectDocuments: vi.fn(async () => {}),
  }));
const { toastSuccess, toastError, toastWarning } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
}));

vi.mock("@/actions/documents", () => ({
  checkDuplicates,
  uploadDocuments,
  revalidateProjectDocuments,
}));
vi.mock("sonner", () => ({
  toast: { success: toastSuccess, error: toastError, warning: toastWarning },
}));

import Papa from "papaparse";
import { TEXT_CHANGE_WITH_RESPONSES_MESSAGE } from "@/lib/upload-chunking";
import { useDocumentUpload } from "../useDocumentUpload";
import { checkDuplicatesInChunks } from "../document-upload-helpers";

// Arquivo de verdade, terminado em quebra de linha como o do Excel: a leitura
// (bytes, separador, linhas) roda inteira, sem mock.
function csvFile(rows: Record<string, string>[], columns: string[]): File {
  return new File([Papa.unparse(rows, { columns }) + "\r\n"], "t.csv", { type: "text/csv" });
}

// Leva o hook de idle → mapping com um CSV de uma coluna de texto e seleciona
// essa coluna, deixando-o pronto para handleCheckAndUpload.
async function primeMapping(
  result: { current: ReturnType<typeof useDocumentUpload> }
) {
  await act(async () => {
    await result.current.handleFile(csvFile([{ text_col: "conteúdo" }], ["text_col"]));
  });
  act(() =>
    result.current.setMapping({ text: "text_col", title: "", external_id: "" })
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("useDocumentUpload — recuperação de falha (returnTo)", () => {
  it("falha de upload no caminho SEM duplicatas volta a 'mapping', não a painel em branco", async () => {
    checkDuplicates.mockResolvedValue({ duplicates: [], duplicatesWithResponses: 0 });
    uploadDocuments.mockResolvedValue({ error: "boom" });

    const { result } = renderHook(() => useDocumentUpload("p1"));
    await primeMapping(result);

    await act(async () => {
      await result.current.handleCheckAndUpload();
    });

    expect(uploadDocuments).toHaveBeenCalled();
    expect(toastError).toHaveBeenCalled();
    expect(result.current.phase.kind).toBe("mapping");
    expect(result.current.loading).toBe(false);
    // csv preservado → retry possível
    expect(result.current.csv).not.toBeNull();
  });

  it("falha de upload no caminho COM duplicatas volta à fase 'analysis' (retryável)", async () => {
    checkDuplicates.mockResolvedValue({
      duplicates: [{ csvIndex: 0, existingDocId: "d1", matchType: "external_id" }],
      duplicatesWithResponses: 0,
    });
    uploadDocuments.mockResolvedValue({ error: "boom" });

    const { result } = renderHook(() => useDocumentUpload("p1"));
    await primeMapping(result);

    await act(async () => {
      await result.current.handleCheckAndUpload();
    });
    // checkDuplicates achou duplicata → painel de análise
    expect(result.current.phase.kind).toBe("analysis");

    act(() => result.current.handleImportAll());

    await waitFor(() => expect(uploadDocuments).toHaveBeenCalled());
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    // restaura a análise (não some, não fica em 'uploading')
    await waitFor(() => expect(result.current.phase.kind).toBe("analysis"));
    if (result.current.phase.kind === "analysis") {
      expect(result.current.phase.analysis.docs).toHaveLength(1);
    }
  });
});

describe("useDocumentUpload — propaga a linha original (metadata) ao upload", () => {
  it("colunas extras não mapeadas chegam a uploadDocuments em metadata", async () => {
    checkDuplicates.mockResolvedValue({ duplicates: [], duplicatesWithResponses: 0 });
    uploadDocuments.mockResolvedValue({ count: 1 });

    const { result } = renderHook(() => useDocumentUpload("p1"));
    // CSV com coluna 'tribunal' não mapeada + 'classe' vazia.
    await act(async () => {
      await result.current.handleFile(
        csvFile(
          [{ text_col: "conteúdo", tribunal: "TJSP", classe: "" }],
          ["text_col", "tribunal", "classe"]
        )
      );
    });
    act(() =>
      result.current.setMapping({ text: "text_col", title: "", external_id: "" })
    );

    await act(async () => {
      await result.current.handleCheckAndUpload();
    });

    expect(uploadDocuments).toHaveBeenCalled();
    const docs = uploadDocuments.mock.calls[0][1] as {
      metadata?: {
        original_row: Record<string, string>;
        original_columns: string[];
        text_column?: string;
      };
    }[];
    expect(docs[0].metadata).toEqual({
      original_row: { text_col: "conteúdo", tribunal: "TJSP", classe: "" },
      original_columns: ["text_col", "tribunal", "classe"],
      text_column: "text_col",
    });
  });
});

describe("useDocumentUpload — contagem do toast de sucesso", () => {
  it("importação completa anuncia o total, sem menção a ignorados", async () => {
    checkDuplicates.mockResolvedValue({ duplicates: [], duplicatesWithResponses: 0 });
    uploadDocuments.mockResolvedValue({ count: 1 });

    const { result } = renderHook(() => useDocumentUpload("p1"));
    await primeMapping(result);

    await act(async () => {
      await result.current.handleCheckAndUpload();
    });

    expect(toastSuccess).toHaveBeenCalledTimes(1);
    const msg = toastSuccess.mock.calls[0][0] as string;
    expect(msg).toContain("importados");
    expect(msg).not.toContain("ignorado");
    expect(result.current.phase.kind).toBe("idle");
  });

  it("quando o backend pula duplicatas (count < total), o toast reporta os ignorados", async () => {
    // 1 doc, marcado como duplicata → painel de análise → "importar só novos".
    checkDuplicates.mockResolvedValue({
      duplicates: [{ csvIndex: 0, existingDocId: "d1", matchType: "external_id" }],
      duplicatesWithResponses: 0,
    });
    // add_new_only pula a duplicata: nada inserido.
    uploadDocuments.mockResolvedValue({ count: 0 });

    const { result } = renderHook(() => useDocumentUpload("p1"));
    await primeMapping(result);

    await act(async () => {
      await result.current.handleCheckAndUpload();
    });
    expect(result.current.phase.kind).toBe("analysis");

    await act(async () => {
      result.current.handleImportNewOnly();
    });

    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    const msg = toastSuccess.mock.calls[0][0] as string;
    // 0 importados, 1 ignorado — não pode afirmar "1 documentos importados!".
    expect(msg).toContain("ignorado");
    expect(msg).toMatch(/0 documento/);
  });

  it("agrega count quando 2+ chunks entram (todos com sucesso)", async () => {
    // 501 docs → 2 chunks (teto de 500); ambos entram. totalInserted = 500 + 1.
    const rows = Array.from({ length: 501 }, (_, i) => ({ text_col: `linha ${i}` }));
    checkDuplicates.mockResolvedValue({ duplicates: [], duplicatesWithResponses: 0 });
    uploadDocuments
      .mockResolvedValueOnce({ count: 500 })
      .mockResolvedValueOnce({ count: 1 });

    const { result } = renderHook(() => useDocumentUpload("p1"));
    await act(async () => {
      await result.current.handleFile(csvFile(rows, ["text_col"]));
    });
    act(() =>
      result.current.setMapping({ text: "text_col", title: "", external_id: "" })
    );

    await act(async () => {
      await result.current.handleCheckAndUpload();
    });

    expect(uploadDocuments).toHaveBeenCalledTimes(2);
    // A soma entre chunks (não só o último) chega ao toast de sucesso.
    expect(toastSuccess).toHaveBeenCalledWith(expect.stringContaining("501"));
    expect(result.current.phase.kind).toBe("idle");
  });
});

describe("useDocumentUpload — falha parcial multi-chunk revalida cache", () => {
  it("revalida e reporta o parcial quando um chunk falha após outros entrarem", async () => {
    // 501 docs → 2 chunks; o 2º falha. O 1º (500) já entrou: revalida para que
    // apareçam, e reporta o parcial (só o último chunk revalidaria no servidor).
    const rows = Array.from({ length: 501 }, (_, i) => ({ text_col: `linha ${i}` }));
    checkDuplicates.mockResolvedValue({ duplicates: [], duplicatesWithResponses: 0 });
    uploadDocuments
      .mockResolvedValueOnce({ count: 500 })
      .mockResolvedValueOnce({ error: "boom" });

    const { result } = renderHook(() => useDocumentUpload("p1"));
    await act(async () => {
      await result.current.handleFile(csvFile(rows, ["text_col"]));
    });
    act(() =>
      result.current.setMapping({ text: "text_col", title: "", external_id: "" })
    );

    await act(async () => {
      await result.current.handleCheckAndUpload();
    });

    expect(uploadDocuments).toHaveBeenCalledTimes(2);
    expect(revalidateProjectDocuments).toHaveBeenCalledWith("p1");
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("500"));
    expect(result.current.phase.kind).toBe("mapping");
  });

  it("não revalida quando a falha ocorre no primeiro chunk (nada inserido)", async () => {
    checkDuplicates.mockResolvedValue({ duplicates: [], duplicatesWithResponses: 0 });
    uploadDocuments.mockResolvedValue({ error: "boom" });

    const { result } = renderHook(() => useDocumentUpload("p1"));
    await primeMapping(result);

    await act(async () => {
      await result.current.handleCheckAndUpload();
    });

    expect(revalidateProjectDocuments).not.toHaveBeenCalled();
    expect(result.current.phase.kind).toBe("mapping");
  });

  it("revalidação que REJEITA no catch não trava a UI em 'uploading'", async () => {
    // Parcial → catch → revalida. Se a Server Action rejeitar (falha de
    // transporte), o setPhase(returnTo) ainda precisa rodar: UI volta a 'mapping'.
    const rows = Array.from({ length: 501 }, (_, i) => ({ text_col: `linha ${i}` }));
    checkDuplicates.mockResolvedValue({ duplicates: [], duplicatesWithResponses: 0 });
    uploadDocuments
      .mockResolvedValueOnce({ count: 500 })
      .mockResolvedValueOnce({ error: "boom" });
    revalidateProjectDocuments.mockRejectedValueOnce(new Error("revalidate down"));

    const { result } = renderHook(() => useDocumentUpload("p1"));
    await act(async () => {
      await result.current.handleFile(csvFile(rows, ["text_col"]));
    });
    act(() =>
      result.current.setMapping({ text: "text_col", title: "", external_id: "" })
    );

    await act(async () => {
      await result.current.handleCheckAndUpload();
    });

    expect(revalidateProjectDocuments).toHaveBeenCalledWith("p1");
    // Crítico: não preso em 'uploading'/loading apesar da revalidação ter falhado.
    expect(result.current.phase.kind).toBe("mapping");
    expect(result.current.loading).toBe(false);
  });
});

describe("useDocumentUpload — replace destrutivo falhando", () => {
  it("replace_and_add+deleteResponses falhando revalida e avisa da remoção", async () => {
    // Deletes/resets do replace podem já ter ocorrido mesmo sem inserção: mesmo
    // com totalInserted===0, revalida e avisa (não "nada aconteceu").
    checkDuplicates.mockResolvedValue({
      duplicates: [{ csvIndex: 0, existingDocId: "d1", matchType: "external_id" }],
      duplicatesWithResponses: 1,
    });
    uploadDocuments.mockResolvedValue({ error: "boom" });

    const { result } = renderHook(() => useDocumentUpload("p1"));
    await primeMapping(result);
    await act(async () => {
      await result.current.handleCheckAndUpload();
    });
    expect(result.current.phase.kind).toBe("analysis");

    act(() => result.current.handleReplaceAndImport(true));

    await waitFor(() =>
      expect(revalidateProjectDocuments).toHaveBeenCalledWith("p1")
    );
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(expect.stringContaining("removidas"))
    );
    await waitFor(() => expect(result.current.phase.kind).toBe("analysis"));
  });

  it("multi-chunk parcial (totalInserted > 0) ainda avisa da remoção destrutiva", async () => {
    // 501 docs com duplicatas → analysis → replace destrutivo. 2 chunks: o 1º
    // entra (count 500), o 2º falha após já ter apagado responses/reviews. Como
    // totalInserted > 0, cai no ramo de parcial — que NÃO pode engolir o aviso de
    // remoção (os dois ramos não são exclusivos num replace multi-chunk).
    const rows = Array.from({ length: 501 }, (_, i) => ({ text_col: `linha ${i}` }));
    checkDuplicates.mockResolvedValue({
      duplicates: [{ csvIndex: 0, existingDocId: "d1", matchType: "external_id" }],
      duplicatesWithResponses: 1,
    });
    uploadDocuments
      .mockResolvedValueOnce({ count: 500 })
      .mockResolvedValueOnce({ error: "boom" });

    const { result } = renderHook(() => useDocumentUpload("p1"));
    await act(async () => {
      await result.current.handleFile(csvFile(rows, ["text_col"]));
    });
    act(() =>
      result.current.setMapping({ text: "text_col", title: "", external_id: "" })
    );
    await act(async () => {
      await result.current.handleCheckAndUpload();
    });
    expect(result.current.phase.kind).toBe("analysis");

    act(() => result.current.handleReplaceAndImport(true));

    await waitFor(() => expect(uploadDocuments).toHaveBeenCalledTimes(2));
    // Reporta o parcial (500) E avisa da remoção — sem o fix, "removidas" sumiria.
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(expect.stringContaining("500"))
    );
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(expect.stringContaining("removidas"))
    );
  });
});

describe("useDocumentUpload: pré-checagem de texto trocado mantendo respostas", () => {
  // Sem a pré-checagem, a guarda do banco recusaria por chunk: num CSV com
  // vários chunks, os anteriores ficariam gravados antes da recusa.
  const analysisWithNewText = {
    duplicates: [{ csvIndex: 0, existingDocId: "d1", matchType: "external_id" }],
    duplicatesWithResponses: 1,
    respondedDuplicatesWithNewText: 1,
  };

  async function reachAnalysis() {
    checkDuplicates.mockResolvedValue(analysisWithNewText);
    uploadDocuments.mockResolvedValue({ count: 1 });
    const hook = renderHook(() => useDocumentUpload("p1"));
    await primeMapping(hook.result);
    await act(async () => {
      await hook.result.current.handleCheckAndUpload();
    });
    expect(hook.result.current.phase.kind).toBe("analysis");
    return hook.result;
  }

  it("manter respostas recusa antes do primeiro chunk, com a mensagem da guarda", async () => {
    const result = await reachAnalysis();

    act(() => result.current.handleReplaceAndImport(false));

    expect(toastError).toHaveBeenCalledWith(TEXT_CHANGE_WITH_RESPONSES_MESSAGE, {
      duration: Infinity,
      closeButton: true,
    });
    expect(uploadDocuments).not.toHaveBeenCalled();
    expect(result.current.phase.kind).toBe("analysis");
  });

  it("apagar respostas segue para o upload", async () => {
    const result = await reachAnalysis();

    act(() => result.current.handleReplaceAndImport(true));

    await waitFor(() => expect(uploadDocuments).toHaveBeenCalled());
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe("checkDuplicatesInChunks: agregação entre lotes", () => {
  it("soma a contagem de texto trocado de todos os lotes, não só do primeiro", async () => {
    // 5.001 documentos formam dois lotes (5.000 + 1). A resposta de cada lote
    // é escolhida pelo csvIndex do lote, e não pela ordem de chamada, porque os
    // lotes rodam em paralelo.
    const docs = Array.from({ length: 5_001 }, (_, i) => ({
      text: `texto ${i}`,
      external_id: `e${i}`,
    }));
    checkDuplicates.mockImplementation(
      async (_projeto: string, lote: { csvIndex: number }[]) =>
        lote[0].csvIndex === 0
          ? {
              duplicates: [{ csvIndex: 0, existingDocId: "d0", matchType: "external_id" }],
              duplicatesWithResponses: 1,
              respondedDuplicatesWithNewText: 2,
            }
          : {
              duplicates: [
                { csvIndex: 5_000, existingDocId: "d5000", matchType: "external_id" },
              ],
              duplicatesWithResponses: 1,
              respondedDuplicatesWithNewText: 3,
            }
    );

    const r = await checkDuplicatesInChunks("p1", docs);

    expect(checkDuplicates).toHaveBeenCalledTimes(2);
    const tamanhos = checkDuplicates.mock.calls
      .map((c) => (c[1] as unknown[]).length)
      .sort((a, b) => a - b);
    expect(tamanhos).toEqual([1, 5_000]);
    // Os dois lotes trazem contagem não nula: ler só o primeiro daria 2, e
    // sobrescrever em vez de somar daria 3.
    expect(r.respondedDuplicatesWithNewText).toBe(5);
    expect(r.duplicatesWithResponses).toBe(2);
    expect(r.duplicates.map((d) => d.existingDocId)).toEqual(["d0", "d5000"]);
  });
});

describe("useDocumentUpload — leitura do arquivo", () => {
  async function open(content: BlobPart) {
    const { result } = renderHook(() => useDocumentUpload("p1"));
    await act(async () => {
      await result.current.handleFile(new File([content], "t.csv"));
    });
    return result;
  }

  it("arquivo que não dá para ler fica em 'idle', com a causa no toast", async () => {
    const file = new File(["x"], "t.csv");
    vi.spyOn(file, "arrayBuffer").mockRejectedValue(new Error("arquivo corrompido"));
    const { result } = renderHook(() => useDocumentUpload("p1"));
    await act(async () => {
      await result.current.handleFile(file);
    });

    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("arquivo corrompido"));
    expect(result.current.phase.kind).toBe("idle");
  });

  it("quebra de linha no fim não gera aviso (#24)", async () => {
    const result = await open("id,texto\r\n1,um\r\n2,dois\r\n");
    expect(toastWarning).not.toHaveBeenCalled();
    expect(result.current.phase.kind).toBe("mapping");
  });

  it("aviso de verdade cita as linhas do arquivo e segue para 'mapping' (#24)", async () => {
    const result = await open("id,texto\n1,um\n2,dois,sobra\n3,três\n4\n");
    expect(toastWarning.mock.calls[0][0]).toContain("linhas 3 e 5");
    expect(result.current.phase.kind).toBe("mapping");
  });
});

describe("useDocumentUpload — linhas do arquivo", () => {
  const setup = async (csv: string, mapping = { text: "texto", title: "", external_id: "" }) => {
    checkDuplicates.mockResolvedValue({
      duplicates: [],
      duplicatesWithResponses: 0,
      respondedDuplicatesWithNewText: 0,
    });
    uploadDocuments.mockImplementation(async (_p: string, docs: unknown[]) => ({
      count: docs.length,
    }));
    const { result } = renderHook(() => useDocumentUpload("p1"));
    await act(async () => {
      await result.current.handleFile(new File([csv], "t.csv"));
    });
    act(() => result.current.setMapping(mapping));
    return result;
  };
  const sentTexts = () =>
    uploadDocuments.mock.calls.flatMap((c) => (c[1] as { text: string }[]).map((d) => d.text));

  it("a pessoa decide se as linhas de texto repetido entram (#12)", async () => {
    const csv = "id,texto\n1,A\n2,\n3,A\n4,B\n";
    const all = await setup(csv);
    expect(all.current.summary).toMatchObject({
      totalLines: 4,
      withoutText: [3],
      repeatedTexts: [{ line: 4, sameAs: 2 }],
    });
    await act(async () => {
      await all.current.handleCheckAndUpload();
    });
    expect(sentTexts()).toEqual(["A", "A", "B"]);

    uploadDocuments.mockClear();
    const firstOnly = await setup(csv);
    act(() => firstOnly.current.setImportRepeated(false));
    await act(async () => {
      await firstOnly.current.handleCheckAndUpload();
    });
    expect(sentTexts()).toEqual(["A", "B"]);
  });

  it("o erro de tamanho cita a linha do arquivo, contando as vazias (#12)", async () => {
    const result = await setup(`id,texto\n1,A\n2,\n\n4,${"x".repeat(4_000_000)}\n`);
    await act(async () => {
      await result.current.handleCheckAndUpload();
    });
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("Documento na linha 5 tem"));
    expect(checkDuplicates).not.toHaveBeenCalled();
  });

  it("na substituição, duas linhas de mesmo texto não disputam o mesmo documento", async () => {
    const result = await setup("id,texto\nA,T\nB,T\nC,novo\n", {
      text: "texto",
      title: "",
      external_id: "id",
    });
    checkDuplicates.mockResolvedValue({
      duplicates: [
        { csvIndex: 1, existingDocId: "d1", matchType: "external_id" },
        { csvIndex: 0, existingDocId: "d1", matchType: "text_hash" },
      ],
      duplicatesWithResponses: 0,
      respondedDuplicatesWithNewText: 0,
    });
    await act(async () => {
      await result.current.handleCheckAndUpload();
    });
    if (result.current.phase.kind !== "analysis") throw new Error("esperava a análise");
    expect(result.current.phase.analysis.leftOutLines).toEqual([2]);

    act(() => result.current.handleReplaceAndImport(false));
    await waitFor(() => expect(uploadDocuments).toHaveBeenCalled());
    const [, docs, , options] = uploadDocuments.mock.calls[0];
    expect((docs as { external_id: string }[]).map((d) => d.external_id)).toEqual(["B", "C"]);
    expect(options.duplicateMap).toEqual([
      { csvIndex: 0, existingDocId: "d1", matchType: "external_id" },
    ]);
  });
});
