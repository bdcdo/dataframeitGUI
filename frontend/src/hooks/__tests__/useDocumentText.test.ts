// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, waitFor, cleanup, act } from "@testing-library/react";
import { useDocumentText } from "../useDocumentText";
import { getDocumentText } from "@/actions/documents";

vi.mock("@/actions/documents", () => ({
  getDocumentText: vi.fn(),
}));

const mockGet = vi.mocked(getDocumentText);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("useDocumentText", () => {
  it("busca o texto e expõe loading durante o fetch", async () => {
    mockGet.mockResolvedValue({ text: "conteúdo", title: "t", pdfUrl: null });
    const { result } = renderHook(() => useDocumentText("p1", "d1"));

    expect(result.current.loading).toBe(true);
    expect(result.current.text).toBeUndefined();

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.text).toBe("conteúdo");
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockGet).toHaveBeenCalledWith("p1", "d1");
  });

  it("usa cache: não re-busca um doc já carregado", async () => {
    mockGet.mockImplementation(async (_p, id) => ({ text: `txt-${id}`, title: id, pdfUrl: null }));
    const { result, rerender } = renderHook(
      ({ id }) => useDocumentText("p1", id),
      { initialProps: { id: "d1" } },
    );

    await waitFor(() => expect(result.current.text).toBe("txt-d1"));
    rerender({ id: "d2" });
    await waitFor(() => expect(result.current.text).toBe("txt-d2"));

    rerender({ id: "d1" });
    // Cache hit: texto imediato, sem loading e sem novo fetch.
    expect(result.current.text).toBe("txt-d1");
    expect(result.current.loading).toBe(false);
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it("usa fallback quando o doc não é encontrado", async () => {
    mockGet.mockResolvedValue(null);
    const { result } = renderHook(() => useDocumentText("p1", "d1"));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.text).toBe("(Documento não encontrado)");
  });

  it("destrava loading com sentinela de erro quando a action rejeita", async () => {
    // Sem o ramo de erro o loading derivado ficaria preso para sempre (skeleton infinito).
    mockGet.mockRejectedValue(new Error("falha de transporte"));
    const { result } = renderHook(() => useDocumentText("p1", "d1"));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.text).toBe("(Erro ao carregar o documento)");
  });

  it("expõe error e retry(): re-tenta sem renavegar e mostra skeleton em voo", async () => {
    // Fica parado no doc que falhou: retry() limpa a marca de falha (destrava o
    // loading) e re-busca imperativamente; o sucesso passa a exibir o texto.
    let d1Calls = 0;
    let resolveSecond: ((v: { text: string; title: string; pdfUrl: string | null }) => void) | null =
      null;
    mockGet.mockImplementation(() => {
      d1Calls += 1;
      if (d1Calls === 1) return Promise.reject(new Error("blip"));
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    });

    const { result } = renderHook(() => useDocumentText("p1", "d1"));

    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.text).toBe("(Erro ao carregar o documento)");
    expect(result.current.loading).toBe(false);

    // Re-tentativa manual: skeleton volta enquanto a 2ª busca está em voo.
    act(() => {
      result.current.retry();
    });
    await waitFor(() => expect(result.current.loading).toBe(true));
    expect(result.current.error).toBe(false);

    // Resolve a 2ª busca → texto recuperado, sem erro.
    await act(async () => {
      resolveSecond!({ text: "d1-recuperado", title: "d1", pdfUrl: null });
    });
    await waitFor(() => expect(result.current.text).toBe("d1-recuperado"));
    expect(result.current.error).toBe(false);
    expect(d1Calls).toBe(2);
  });

  it("re-tenta ao renavegar: erro não fica memoizado no cache", async () => {
    // A 1ª busca de d1 falha (blip transitório); ao voltar para d1, o hook deve
    // re-buscar — o erro vai para `failed` (evictável), não para o `cache`.
    let d1Calls = 0;
    mockGet.mockImplementation(async (_p, id) => {
      if (id === "d1") {
        d1Calls += 1;
        if (d1Calls === 1) throw new Error("blip");
        return { text: "d1-recuperado", title: "d1", pdfUrl: null };
      }
      return { text: `txt-${id}`, title: id, pdfUrl: null };
    });

    const { result, rerender } = renderHook(
      ({ id }) => useDocumentText("p1", id),
      { initialProps: { id: "d1" } },
    );

    await waitFor(() =>
      expect(result.current.text).toBe("(Erro ao carregar o documento)"),
    );

    // Renavega para outro doc e volta — a volta dispara nova tentativa de d1.
    rerender({ id: "d2" });
    await waitFor(() => expect(result.current.text).toBe("txt-d2"));

    rerender({ id: "d1" });
    await waitFor(() => expect(result.current.text).toBe("d1-recuperado"));
    expect(d1Calls).toBe(2);
  });

  it("não busca quando documentId é null", () => {
    const { result } = renderHook(() => useDocumentText("p1", null));

    expect(result.current.loading).toBe(false);
    expect(result.current.text).toBeUndefined();
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe("useDocumentText: documento seguinte", () => {
  /** Buscas sob controle do teste, por id. */
  function controlledFetches() {
    const calls: Record<string, { resolve: () => void; reject: () => void }[]> = {};
    mockGet.mockImplementation((_p, id) => new Promise((resolve, reject) => {
      (calls[id] ??= []).push({
        resolve: () => resolve({ text: `txt-${id}`, title: id, pdfUrl: null }),
        reject: () => reject(new Error("rede")),
      });
    }));
    return calls;
  }
  const open = (id: string, next: string | null, max?: number) =>
    renderHook((p: { id: string; next: string | null }) => useDocumentText("p1", p.id, max, p.next), {
      initialProps: { id, next },
    });

  it("só é buscado depois do aberto, e abri-lo não espera nem busca de novo", async () => {
    const calls = controlledFetches();
    const { result, rerender } = open("d1", "d2");
    expect(Object.keys(calls)).toEqual(["d1"]);
    await act(async () => calls.d1[0].resolve());
    expect(Object.keys(calls)).toEqual(["d1", "d2"]);
    expect(result.current.text).toBe("txt-d1");
    await act(async () => calls.d2[0].resolve());

    rerender({ id: "d2", next: null });
    expect(result.current.text).toBe("txt-d2");
    expect(result.current.loading).toBe(false);
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it("aberto com a busca ainda em voo, aproveita a mesma busca", async () => {
    const calls = controlledFetches();
    const { result, rerender } = open("d1", "d2");
    await act(async () => calls.d1[0].resolve());
    rerender({ id: "d2", next: null });
    expect(result.current.loading).toBe(true);
    await act(async () => calls.d2[0].resolve());
    expect(result.current.text).toBe("txt-d2");
    expect(calls.d2).toHaveLength(1);
  });

  it("a falha dele não aparece, e abri-lo busca de novo", async () => {
    const calls = controlledFetches();
    const { result, rerender } = open("d1", "d2");
    await act(async () => calls.d1[0].resolve());
    await act(async () => calls.d2[0].reject());
    expect(result.current).toMatchObject({ text: "txt-d1", error: false });

    rerender({ id: "d2", next: null });
    expect(result.current).toMatchObject({ loading: true, error: false });
    await act(async () => calls.d2[1].resolve());
    expect(result.current.text).toBe("txt-d2");
  });

  it("não despeja do cache o documento aberto", async () => {
    const calls = controlledFetches();
    const { result } = open("d1", "d2", 1);
    await act(async () => calls.d1[0].resolve());
    await act(async () => calls.d2[0].resolve());
    expect(result.current).toMatchObject({ text: "txt-d1", loading: false });
    expect(calls.d1).toHaveLength(1);
  });
});
