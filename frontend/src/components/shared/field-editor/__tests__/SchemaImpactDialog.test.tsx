// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import { SchemaImpactDialog } from "../SchemaImpactDialog";

// Exigido pela regra test-jsdom-warm-up (eslint-rules/test-jsdom-warm-up.mjs).
beforeAll(() => warmUpJsdom(), 30_000);
afterEach(cleanup);

const counted = { llmResponses: 0, humanResponses: 2, verdicts: 0, comparisons: 0, reopenable: {}, leavingExport: 2 };

function show(props: Partial<Parameters<typeof SchemaImpactDialog>[0]>) {
  render(
    <SchemaImpactDialog
      open questions={["fundamento"]} askable={[]} leaving={["fundamento"]} preview={{ impact: counted }}
      onOpenChange={() => {}} onConfirm={() => {}} {...props}
    />,
  );
  return screen.getByRole("alertdialog").textContent;
}

describe("SchemaImpactDialog: pergunta que sai do formulário", () => {
  it("diz que as respostas dela saem do arquivo exportado", () => {
    expect(show({})).toContain("2 respostas perdem, no arquivo exportado, a coluna fundamento.");
  });

  it("diz o mesmo, sem número, quando a contagem falha", () => {
    expect(show({ preview: { error: "Falhou." } })).toContain("deixa de sair no arquivo exportado");
  });

  it("pergunta só alterada não fala do arquivo", () => {
    expect(show({ leaving: [], preview: { impact: { ...counted, leavingExport: 0 } } })).not.toContain("arquivo exportado");
  });
});
