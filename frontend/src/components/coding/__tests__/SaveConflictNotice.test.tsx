// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SaveConflictNotice } from "../SaveConflictNotice";
import type { PydanticField } from "@/lib/types";

afterEach(cleanup);

const FIELDS: PydanticField[] = [
  { id: "1", name: "q1", type: "text", options: null, description: "Qual o medicamento?" },
  { id: "2", name: "q2", type: "text", options: null, description: "Igual nos dois" },
  { id: "3", name: "q3", type: "text", options: null, description: "Em branco dos dois jeitos" },
];
const CONFLICT = {
  sent: { answers: { q1: "minha", q2: "x", q3: "" }, notes: "nota minha" },
  current: { answers: { q1: "outra", q2: "x" }, notes: "", version: "v2" },
};

describe("SaveConflictNotice", () => {
  it("lista só o que difere, com as duas respostas", () => {
    render(<SaveConflictNotice conflict={CONFLICT} fields={FIELDS} disabled={false} onKeepMine={vi.fn()} onUseSaved={vi.fn()} />);
    const lines = screen.getAllByRole("row").slice(1).map((row) => row.textContent);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("Qual o medicamento?minhaoutra");
    expect(lines[1]).toMatch(/^Notas e sugestõesnota minha/);
    expect(screen.getByRole("alert").textContent).toContain("Seu envio não foi gravado");
  });

  it("cada botão chama a sua decisão", async () => {
    const onKeepMine = vi.fn();
    const onUseSaved = vi.fn();
    render(<SaveConflictNotice conflict={CONFLICT} fields={FIELDS} disabled={false} onKeepMine={onKeepMine} onUseSaved={onUseSaved} />);
    await userEvent.click(screen.getByRole("button", { name: "Manter as minhas" }));
    expect(onKeepMine).toHaveBeenCalledOnce();
    expect(onUseSaved).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Usar as gravadas" }));
    expect(onUseSaved).toHaveBeenCalledOnce();
  });

  it("sem conflito, nada aparece", () => {
    const { container } = render(<SaveConflictNotice conflict={null} fields={FIELDS} disabled={false} onKeepMine={vi.fn()} onUseSaved={vi.fn()} />);
    expect(container.childElementCount).toBe(0);
  });
});
