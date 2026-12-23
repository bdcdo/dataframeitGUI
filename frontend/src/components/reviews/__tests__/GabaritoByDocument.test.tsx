// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { cleanup, render, screen, within } from "@testing-library/react";
import { GabaritoByDocument } from "@/components/reviews/GabaritoByDocument";
import type { ReviewedField } from "@/lib/reviews/types";

// AddNoteButton arrasta next/navigation e server actions.
vi.mock("@/components/shared/AddNoteButton", () => ({ AddNoteButton: () => null }));

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);
afterEach(cleanup);

function renderField(overrides: Partial<ReviewedField>) {
  const field: ReviewedField = {
    fieldName: "x", fieldDescription: "Pergunta", fieldType: "text", verdict: "Sim", respondentAnswers: [], ...overrides,
  };
  render(
    <GabaritoByDocument
      reviewedDocuments={[{ documentId: "d1", documentTitle: "Documento", fields: [field] }]}
      fields={[]}
      projectId="p1"
    />,
  );
}

describe("GabaritoByDocument: vereditos divergentes", () => {
  it("diz de quem é o veredito que vale e lista os demais com autor, papel e data", () => {
    renderField({
      divergence: {
        applied: { reviewId: "1", verdict: "Sim", author: "Ana Lima (coordenador, 10/01/2026)" },
        overruled: [
          { reviewId: "2", verdict: "Não", author: "Bia Reis (pesquisador, 10/02/2026)" },
          { reviewId: "3", verdict: "Ambíguo", author: "Caio Paz (pesquisador, 05/02/2026)" },
        ],
      },
    });

    const note = screen.getByRole("note");
    expect(note.textContent).toContain("Vereditos divergentes. Vale o de Ana Lima (coordenador, 10/01/2026).");
    expect(within(note).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Não, de Bia Reis (pesquisador, 10/02/2026)",
      "Ambíguo, de Caio Paz (pesquisador, 05/02/2026)",
    ]);
  });

  it("sem divergência, nenhum aviso", () => {
    renderField({});
    expect(screen.queryByRole("note")).toBeNull();
  });
});
