// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PromptCard } from "@/components/llm/PromptCard";

vi.mock("@/actions/schema", () => ({ savePrompt: vi.fn() }));

beforeAll(() => warmUpJsdom(), 30_000);

afterEach(cleanup);

function Harness() {
  const [prompt, setPrompt] = useState("Foque no dispositivo.");
  return (
    <PromptCard
      projectId="p1"
      projectDescription="Estudo sobre liminares."
      prompt={prompt}
      setPrompt={setPrompt}
    />
  );
}

describe("PromptCard", () => {
  it("mostra o prompt completo, com as frases fixas e o texto em edição", () => {
    render(<Harness />);
    const full = screen.getByRole("region", {
      name: "Prompt completo enviado ao modelo",
    });
    expect(full.textContent).toContain("escolha a opcao mais conservadora");
    expect(full.textContent).toContain("seja conciso e objetivo");
    expect(full.textContent).toContain("Estudo sobre liminares.");

    fireEvent.change(screen.getByLabelText("Instruções adicionais (opcional)"), {
      target: { value: "Ignore a ementa." },
    });
    expect(full.textContent).toContain("## Instrucoes adicionais\nIgnore a ementa.");
    expect(full.textContent).not.toContain("Foque no dispositivo.");
  });
});
