// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

const { refresh, submitArbitration, toastError, toastSuccess } = vi.hoisted(() => ({
  refresh: vi.fn(),
  submitArbitration: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/actions/field-reviews", () => ({ submitArbitration }));
vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError } }));

import { useArbitrationDoc } from "../useArbitrationDoc";
import type { ArbitrationDoc } from "@/lib/arbitration-types";
import { maskedServerError } from "@/test-utils/masked-server-error";
import { ACTION_TIMEOUT_MESSAGE, ACTION_TIMEOUT_MS } from "@/lib/action-timeout";

function makeDoc(docId: string, ...fieldReviewIds: string[]): ArbitrationDoc {
  const side = { answer: "x", justification: null };
  return {
    docId,
    title: docId,
    externalId: null,
    text: "txt",
    pdfUrl: null,
    fields: fieldReviewIds.map((id) => ({ fieldReviewId: id, fieldName: `q-${id}`, description: undefined, a: side, b: side })),
  };
}

function setup(doc: ArbitrationDoc | undefined, { docIndex = 0, docsLength = 1 } = {}) {
  const onNavigate = vi.fn();
  const utils = renderHook(
    (props: { doc: ArbitrationDoc | undefined }) =>
      useArbitrationDoc({ ...props, docIndex, docsLength, projectId: "p1", onNavigate }),
    { initialProps: { doc } },
  );
  return { ...utils, onNavigate };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("useArbitrationDoc", () => {
  it("só fica completo quando todo campo do documento tem voto", () => {
    const { result } = setup(makeDoc("d1", "f1", "f2"));
    act(() => result.current.onDraft("f1", { choice: "a" }));
    // Texto sem voto não conta.
    act(() => result.current.onDraft("f2", { arbitratorComment: "c" }));
    expect(result.current.complete).toBe(false);
    act(() => result.current.onDraft("f2", { choice: "b" }));
    expect(result.current.complete).toBe(true);
  });

  it("sem documento não há o que enviar", async () => {
    const { result } = setup(undefined);
    expect(result.current.complete).toBe(false);
    await act(() => result.current.submit());
    expect(submitArbitration).not.toHaveBeenCalled();
  });

  it("incompleto não envia", async () => {
    const { result } = setup(makeDoc("d1", "f1"));
    await act(() => result.current.submit());
    expect(submitArbitration).not.toHaveBeenCalled();
  });

  it("envia o lado e os textos, e avança ao próximo documento", async () => {
    submitArbitration.mockResolvedValue({ success: true });
    const { result, onNavigate } = setup(makeDoc("d1", "f1"), { docsLength: 2 });
    act(() => result.current.onDraft("f1", { choice: "b" }));
    act(() => result.current.onDraft("f1", { questionImprovementSuggestion: "s", arbitratorComment: "c" }));
    await act(() => result.current.submit());
    expect(submitArbitration).toHaveBeenCalledWith("p1", "d1", [
      { fieldReviewId: "f1", fieldName: "q-f1", choice: "b", questionImprovementSuggestion: "s", arbitratorComment: "c" },
    ]);
    expect(toastSuccess).toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalledWith(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("no último documento recarrega a fila em vez de navegar", async () => {
    submitArbitration.mockResolvedValue({ success: true });
    const { result, onNavigate } = setup(makeDoc("d1", "f1"), { docIndex: 1, docsLength: 2 });
    act(() => result.current.onDraft("f1", { choice: "a" }));
    await act(() => result.current.submit());
    expect(onNavigate).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalled();
  });

  it("enviar um documento não apaga o rascunho dos outros", async () => {
    submitArbitration.mockResolvedValue({ success: true });
    const { result, rerender } = setup(makeDoc("d1", "f1"), { docsLength: 2 });
    act(() => result.current.onDraft("f1", { choice: "a" }));
    act(() => result.current.onDraft("f2", { choice: "b", arbitratorComment: "rascunho" }));
    await act(() => result.current.submit());
    rerender({ doc: makeDoc("d2", "f2") });
    expect(result.current.drafts.f2).toEqual({ choice: "b", arbitratorComment: "rascunho" });
    expect(result.current.complete).toBe(true);
  });

  it("erro devolvido pela action vira toast, recarrega a fila e mantém o rascunho", async () => {
    submitArbitration.mockResolvedValue({ success: false, error: "falhou" });
    const { result, onNavigate } = setup(makeDoc("d1", "f1"), { docsLength: 2 });
    act(() => result.current.onDraft("f1", { choice: "a" }));
    await act(() => result.current.submit());
    expect(toastError).toHaveBeenCalledWith("falhou");
    expect(refresh).toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(result.current.drafts.f1).toEqual({ choice: "a" });
    expect(result.current.submitting).toBe(false);
  });

  it("exceção do servidor vira copy com o código, e não a mensagem mascarada", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    submitArbitration.mockRejectedValue(maskedServerError());
    const { result } = setup(makeDoc("d1", "f1"));
    act(() => result.current.onDraft("f1", { choice: "a" }));
    await act(() => result.current.submit());
    expect(toastError).toHaveBeenCalledWith("Não foi possível enviar a arbitragem. Tente novamente. — código 1bkm1w6");
    expect(result.current.submitting).toBe(false);
  });

  it("action que não responde libera o botão no prazo", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    submitArbitration.mockReturnValue(new Promise(() => {}));
    const { result } = setup(makeDoc("d1", "f1"));
    act(() => result.current.onDraft("f1", { choice: "a" }));
    let done: Promise<void>;
    act(() => {
      done = result.current.submit();
    });
    expect(result.current.submitting).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTION_TIMEOUT_MS);
      await done;
    });
    expect(result.current.submitting).toBe(false);
    expect(toastError).toHaveBeenCalledWith(ACTION_TIMEOUT_MESSAGE);
  });
});
