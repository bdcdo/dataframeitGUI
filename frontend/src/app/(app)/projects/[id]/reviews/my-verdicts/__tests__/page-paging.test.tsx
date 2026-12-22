import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { makeFilterAwareSupabaseMock } from "@/test-utils/supabase-mock";
import type { VerdictItem } from "@/lib/reviews/my-verdicts";

const captured = vi.hoisted(() => ({ items: null as VerdictItem[] | null }));
let queryError: { message: string } | undefined;

vi.mock("@/lib/page-auth", () => ({ requirePageAuthUser: async () => ({ id: "u1" }) }));
vi.mock("@/lib/auth", () => ({ getProjectAccessContext: async () => null }));
vi.mock("@/lib/project-access", () => ({
  requireResolvedProjectAccess: () => ({ isCoordinator: false, memberUserId: "u1" }),
}));
vi.mock("@/components/reviews/MyVerdictsView", () => ({
  MyVerdictsView: ({ items }: { items: VerdictItem[] }) => {
    captured.items = items;
    return null;
  },
}));

const HASH = "aaaaaaaaaaaa";
const review = (i: number, reviewer_role: string, verdict: string) => ({
  id: `r${String(i).padStart(4, "0")}`, project_id: "p1", document_id: "d1", field_name: "x",
  verdict, comment: null, response_snapshot: null, reviewer_role, decided_at: "2026-01-10T15:00:00Z",
  field_hash: HASH, chosen_response_id: null,
});

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () => makeFilterAwareSupabaseMock({
    writeCalls: [], projectColumns: true,
    queryErrorForCall: ({ table }) => (table === "reviews" ? queryError : undefined),
    tableData: {
      projects: [{ id: "p1", pydantic_fields: [{ id: "f1", name: "x", type: "text", options: null, description: "x", hash: HASH }] }],
      responses: [{ id: "a1", project_id: "p1", document_id: "d1", respondent_id: "u1", respondent_type: "humano", is_latest: true, answers: { x: "Sim" } }],
      documents: [{ id: "d1", project_id: "p1", title: "Documento", external_id: null, excluded_at: null, exclusion_pending_at: null }],
      verdict_acknowledgments: [],
      reviews: [
        ...Array.from({ length: 1000 }, (_, i) => review(i, "pesquisador", "Não")),
        review(1000, "coordenador", "Sim"),
      ],
    },
  }),
}));

let Page: typeof import("../page")["default"];
beforeAll(async () => { Page = (await import("../page")).default; }, 30_000);
beforeEach(() => {
  captured.items = null;
  queryError = undefined;
});

const renderPage = async () =>
  renderToStaticMarkup(await Page({ params: Promise.resolve({ id: "p1" }), searchParams: Promise.resolve({}) }));

// O PostgREST corta em 1000 linhas sem erro: o veredito do coordenador na linha
// 1001 sumiria, e a tela diria que a pessoa errou.
it("o veredito do coordenador prevalece mesmo depois da milésima review", async () => {
  await renderPage();
  expect(captured.items).toMatchObject([{ reviewId: "r1000", verdict: "Sim", isCorrect: true }]);
});

it("falha na leitura das reviews não vira lista vazia", async () => {
  queryError = { message: "fora do ar" };
  await expect(renderPage()).rejects.toThrow("fora do ar");
  expect(captured.items).toBeNull();
});
