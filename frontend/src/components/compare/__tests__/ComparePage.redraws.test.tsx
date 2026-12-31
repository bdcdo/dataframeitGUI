// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { warmUpJsdom } from "@/test-utils/jsdom-warm-up";

// Trava de desempenho: comentar, escolher um card e descartar não podem
// redesenhar o leitor (parse do documento inteiro) nem a fila de documentos.
const { draws } = vi.hoisted(() => ({ draws: { reader: 0, queue: 0 } }));

vi.mock("@/actions/reviews", () => ({ submitVerdict: vi.fn() }));
vi.mock("@/actions/equivalences", () => ({
  confirmEquivalentVerdict: vi.fn(),
  unmarkEquivalencePair: vi.fn(),
}));
vi.mock("@/actions/project-comments", () => ({ createProjectComment: vi.fn() }));
vi.mock("@/actions/suggestions", () => ({ createSchemaSuggestion: vi.fn() }));
vi.mock("@/actions/compare-document-text", () => ({
  getCompareDocumentTexts: vi.fn().mockResolvedValue([]),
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
  DocumentReader: () => {
    draws.reader += 1;
    return <div data-testid="reader" />;
  },
}));
vi.mock("@/components/shared/DocListItem", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/components/shared/DocListItem")>();
  return {
    ...original,
    DocListItem: (props: React.ComponentProps<typeof original.DocListItem>) => {
      draws.queue += 1;
      return <original.DocListItem {...props} />;
    },
  };
});

import { ComparePage } from "@/components/compare/ComparePage";

const response = (id: string, name: string, answer: string) => ({
  id,
  respondent_type: "humano" as const,
  respondent_name: name,
  respondent_id: id,
  answers: { q1: answer },
  justifications: null,
  is_latest: true,
  is_partial: false,
  answer_field_hashes: null,
  inapplicable_fields: [],
  schema_version_major: null,
  schema_version_minor: null,
  schema_version_patch: null,
  created_at: "2026-01-01",
});

const props: React.ComponentProps<typeof ComparePage> = {
  projectId: "p1",
  documents: [
    { id: "d1", title: "Doc 1", external_id: null },
    { id: "d2", title: "Doc 2", external_id: null },
  ],
  initialText: { id: "d1", text: "Texto", pdfUrl: null },
  responses: { d1: [response("r1", "Ana", "Sim"), response("r2", "Bia", "Não")] },
  divergentFields: { d1: ["q1"], d2: ["q1"] },
  fields: [
    {
      id: "00000000-0000-4000-8000-000000000001",
      name: "q1",
      type: "text",
      options: null,
      description: "Pergunta",
    },
  ],
  existingReviews: {},
  projectVersion: { major: 0, minor: 1, patch: 0 },
  respondentNames: ["Ana", "Bia"],
  defaultMinHumans: 2,
  defaultVersion: "latest_major",
  coverageByDoc: {},
  commentCountsByKey: {},
  suggestionCountsByField: {},
  availableVersions: [],
  latestMajorLabel: null,
  absence: { total: 1, reasons: {}, olderVersions: [] },
  currentProjectVersion: "0.1.0",
  equivalencesByField: {},
  currentUserId: "u1",
  canManageAnyPair: false,
  isCoordinator: false,
  queueContext: { showingAll: false, hasAssignedDocs: true, isImpersonating: false },
  savedSplit: null,
};

beforeAll(() => warmUpJsdom(), 30_000);
afterEach(cleanup);

describe("ComparePage: o que cada interação redesenha", () => {
  it("comentar, escolher e descartar não redesenham o leitor nem a fila", async () => {
    render(<ComparePage {...props} />);
    await screen.findByTestId("reader");
    const comment = screen.getByPlaceholderText<HTMLInputElement>("Comentário (opcional)");
    await userEvent.type(comment, "a");
    draws.reader = 0;
    draws.queue = 0;

    await userEvent.type(comment, "bc");
    await userEvent.click(screen.getByRole("button", { name: /confirmar: Sim$/ }));
    await userEvent.click(screen.getByRole("button", { name: /descartar/i }));

    expect(comment.value).toBe("abc");
    expect(draws).toEqual({ reader: 0, queue: 0 });
  });
});
