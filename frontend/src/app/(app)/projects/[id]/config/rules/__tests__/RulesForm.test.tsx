// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";

const hoisted = vi.hoisted(() => ({ updateProject: vi.fn() }));
vi.mock("@/actions/projects", () => ({ updateProject: hoisted.updateProject }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { RulesForm } from "../RulesForm";

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);
beforeEach(() => {
  hoisted.updateProject.mockReset();
  hoisted.updateProject.mockResolvedValue({});
});
afterEach(cleanup);

function show(props: Partial<Parameters<typeof RulesForm>[0]> = {}) {
  render(
    <RulesForm projectId="p1" minResponses={2} memberCount={4} automationMode="compare_humans" outOfScopeEnabled {...props} />,
  );
}
const minInput = () => screen.queryByLabelText<HTMLInputElement>(/Mínimo de codificações para entrar na fila/);
const saveButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Salvar Regras" });
const saved = async () => {
  await userEvent.click(saveButton());
  await waitFor(() => expect(hoisted.updateProject).toHaveBeenCalledTimes(1));
  return hoisted.updateProject.mock.calls[0][1];
};

describe("RulesForm", () => {
  it("não oferece os dois controles que nada lia", () => {
    show();
    expect(screen.queryByText("Regra de resolução")).toBeNull();
    expect(screen.queryByText("Permitir revisão por pesquisadores")).toBeNull();
  });

  it.each(["none", "auto_review_llm", "compare_llm"] as const)("%s: o mínimo não aparece", (automationMode) => {
    show({ automationMode });
    expect(minInput()).toBeNull();
  });

  it("grava o mínimo editado", async () => {
    show();
    await userEvent.clear(minInput()!);
    await userEvent.type(minInput()!, "3");
    expect(await saved()).toEqual({ min_responses_for_comparison: 3, automation_mode: "compare_humans", out_of_scope_enabled: true });
  });

  it.each(["", "0", "1", "5", "50"])("mínimo %j: avisa e não deixa salvar", async (value) => {
    show();
    await userEvent.clear(minInput()!);
    if (value) await userEvent.type(minInput()!, value);
    expect(screen.getByRole("alert").textContent).toContain("de 2 a 4");
    expect(minInput()!.getAttribute("aria-invalid")).toBe("true");
    expect(saveButton().disabled).toBe(true);
  });

  it("o projeto de auto-revisão que está em 1 salva as outras regras, sem mandar o mínimo", async () => {
    show({ automationMode: "auto_review_llm", minResponses: 1 });
    await userEvent.click(screen.getByRole("switch"));
    expect(await saved()).toEqual({ automation_mode: "auto_review_llm", out_of_scope_enabled: false });
  });

  it("mínimo gravado acima do número de membros não impede salvar as outras regras", async () => {
    show({ minResponses: 6 });
    await userEvent.click(screen.getByRole("switch"));
    expect(await saved()).toEqual({ automation_mode: "compare_humans", out_of_scope_enabled: false });
  });
});
