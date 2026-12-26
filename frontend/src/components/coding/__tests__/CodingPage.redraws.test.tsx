// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";
import type { AssignedDoc, PydanticField } from "@/lib/types";

// Trava de desempenho: responder uma pergunta não pode redesenhar o leitor (o
// `react-markdown` refaz o parse do documento inteiro) nem os outros cards. A
// árvore é a real, com o dnd-kit, porque basta uma prop ou um contexto trocar de
// identidade para a memoização deixar de valer sem nenhum outro sintoma.
const { draws } = vi.hoisted(() => ({ draws: { reader: 0, fields: [] as string[] } }));

vi.mock("@/actions/responses", () => ({ saveResponse: vi.fn() }));
vi.mock("@/actions/documents", () => ({
  getDocumentsForBrowse: vi.fn(),
  getDocumentForCoding: vi.fn(),
  getDocumentText: vi.fn().mockResolvedValue({ text: "Texto", title: "Doc", pdfUrl: null }),
}));
vi.mock("@/actions/field-order", () => ({
  getResearcherFieldOrder: vi.fn().mockResolvedValue({ order: null }),
  saveResearcherFieldOrder: vi.fn(),
}));
vi.mock("@/actions/project-comments", () => ({
  requestDocumentExclusion: vi.fn(),
  cancelExclusionRequest: vi.fn(),
}));
vi.mock("next/navigation", () => {
  const router = { push: vi.fn(), replace: vi.fn(), refresh: vi.fn() };
  const params = new URLSearchParams();
  return { useRouter: () => router, useSearchParams: () => params, usePathname: () => "/" };
});
// Sem layout, os painéis reais têm tamanho zero e tomam para si o clique em (0, 0).
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => <div />,
}));
vi.mock("@/components/shared/DocumentReader", () => ({
  DocumentReader: ({ text }: { text: string }) => {
    draws.reader += 1;
    return <div data-testid="reader">{text}</div>;
  },
}));
vi.mock("@/components/shared/FieldRenderer", async (importOriginal) => {
  const { FieldRenderer } = await importOriginal<typeof import("@/components/shared/FieldRenderer")>();
  return {
    FieldRenderer: (props: React.ComponentProps<typeof FieldRenderer>) => {
      draws.fields.push(props.field.name);
      return <FieldRenderer {...props} />;
    },
  };
});

import { CodingPage } from "@/components/coding/CodingPage";

function textField(n: number, extra: Partial<PydanticField> = {}): PydanticField {
  return {
    id: `00000000-0000-4000-8000-00000000000${n}`,
    name: `q${n}`,
    type: "text",
    options: null,
    description: `Pergunta ${n}`,
    ...extra,
  };
}

const fields = [
  textField(1),
  textField(2, { condition: { field: "q1", equals: "ab" } }),
  textField(3),
  textField(4),
];
const documents: AssignedDoc[] = [{ id: "d1", title: "Doc 1", external_id: null } as AssignedDoc];
const existingAnswers = {};

beforeAll(() => warmUpJsdom(), 30_000);
beforeEach(() => {
  window.localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as never;
});
afterEach(cleanup);

async function openPage() {
  render(
    <CodingPage
      projectId="p1"
      userId="u1"
      documents={documents}
      fields={fields}
      existingAnswers={existingAnswers}
      hasAssignments
    />,
  );
  await waitFor(() => expect(screen.getByTestId("reader").textContent).toBe("Texto"));
  return screen.getAllByRole("textbox");
}

describe("CodingPage: o que cada resposta redesenha", () => {
  it("digitar redesenha só a pergunta respondida, não o leitor nem as outras", async () => {
    const [first] = await openPage();
    // A primeira tecla também marca o documento como não enviado.
    await userEvent.type(first, "x");
    draws.reader = 0;
    draws.fields = [];

    await userEvent.type(first, "yz");

    expect((first as HTMLTextAreaElement).value).toBe("xyz");
    expect(draws.reader).toBe(0);
    expect(new Set(draws.fields)).toEqual(new Set(["q1"]));
    // A borda muda de cor na hora: o inline anula o `transition-colors` da classe.
    const card = first.closest("[data-question-body]")?.parentElement?.parentElement;
    expect(card?.style.transition).toBe("transform 0ms linear");
  });

  it("a condicional que aparece no meio renumera as seguintes e recebe a rolagem", async () => {
    const [first] = await openPage();
    await userEvent.type(first, "ab");

    expect(screen.getByText("Pergunta 2")).toBeTruthy();
    expect(screen.getByText("Pergunta 4").textContent).toContain("4.");
    const scrolled = vi.mocked(Element.prototype.scrollIntoView).mock.contexts.at(-1) as Element;
    expect(scrolled.textContent).toContain("Pergunta 2");
  });
});
