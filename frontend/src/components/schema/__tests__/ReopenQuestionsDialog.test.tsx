// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { ReopenQuestionsDialog } from "@/components/schema/ReopenQuestionsDialog";

const hoisted = vi.hoisted(() => ({
  preview: vi.fn(), request: vi.fn(), refresh: vi.fn(), toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/actions/reopened-questions", () => ({
  previewOutdatedQuestions: hoisted.preview, requestOutdatedQuestions: hoisted.request,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: hoisted.refresh }) }));
vi.mock("sonner", () => ({ toast: hoisted.toast }));

beforeAll(() => warmUpJsdom(), 30_000);
beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

const askButton = () => screen.getByRole("button", { name: "Pedir de novo" }) as HTMLButtonElement;

describe("ReopenQuestionsDialog", () => {
  it("nada vem marcado, e só a escolhida é pedida", async () => {
    hoisted.preview.mockResolvedValue({
      questions: [{ name: "q1", description: "Um", codings: 2, open: 0 }, { name: "q2", description: "Dois", codings: 1, open: 0 }],
    });
    hoisted.request.mockResolvedValue({ codings: 1 });
    const onClose = vi.fn();
    render(<ReopenQuestionsDialog projectId="p1" onClose={onClose} />);
    const boxes = await screen.findAllByRole("checkbox");
    expect(boxes.map((box) => box.getAttribute("aria-checked"))).toEqual(["false", "false"]);
    expect(askButton().disabled).toBe(true);

    await userEvent.click(boxes[1]);
    await userEvent.click(askButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(hoisted.request).toHaveBeenCalledWith("p1", { asked: ["q2"], kept: [] });
    expect(hoisted.toast.success).toHaveBeenCalledWith("1 codificação voltou a ficar em aberto.");
  });

  it("a já pedida vem marcada, e desmarcar retira o pedido", async () => {
    hoisted.preview.mockResolvedValue({ questions: [{ name: "q1", description: "Um", codings: 2, open: 2 }] });
    hoisted.request.mockResolvedValue({ codings: 0 });
    render(<ReopenQuestionsDialog projectId="p1" onClose={vi.fn()} />);
    const box = await screen.findByRole("checkbox", { checked: true });
    expect(askButton().disabled).toBe(true);
    await userEvent.click(box);
    await userEvent.click(screen.getByRole("button", { name: "Retirar pedido" }));
    await waitFor(() => expect(hoisted.request).toHaveBeenCalledWith("p1", { asked: [], kept: ["q1"] }));
    expect(hoisted.toast.success).toHaveBeenCalledWith(expect.stringContaining("Pedido retirado"));
  });

  it("sem pergunta alterada, diz isso", async () => {
    hoisted.preview.mockResolvedValue({ questions: [] });
    render(<ReopenQuestionsDialog projectId="p1" onClose={vi.fn()} />);
    expect(await screen.findByText(/Nenhuma codificação atribuída/)).toBeTruthy();
    expect(askButton().disabled).toBe(true);
  });
});
