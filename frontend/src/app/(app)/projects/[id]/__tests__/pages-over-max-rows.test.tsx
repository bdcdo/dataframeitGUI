import { isValidElement, type ComponentType, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFilterAwareSupabaseMock } from "@/test-utils/supabase-mock";
import { AssignmentTable } from "@/components/assignments/AssignmentTable";
import { CodingPage } from "@/components/coding/CodingPage";
import { DocumentsPageClient } from "@/components/documents/DocumentsPageClient";
import { MyVerdictsView } from "@/components/reviews/MyVerdictsView";
import { ReviewCommentsView } from "@/components/stats/ReviewCommentsView";
import AssignmentsRoute from "../analyze/assignments/page";
import CodeRoute from "../analyze/code/page";
import DocumentsRoute from "../config/documents/page";
import CommentsRoute from "../reviews/comments/page";
import MyVerdictsRoute from "../reviews/my-verdicts/page";

// Projeto com mais linhas que o `max_rows` do PostgREST (1000), que o mock corta
// sem erro, como o servidor: cada tela tem de ler a linha que passa do corte.
// As linhas entram na tabela em ordem embaralhada, para a tela não depender da
// ordem em que o banco as guarda.
const OVER = 1001;
const PROJECT = "p1";
const ROUND = "round-1";
const MEMBER = "u1";

let tableData: Record<string, unknown[]>;
let queryErrors: Record<string, { message: string }>;

const client = () =>
  makeFilterAwareSupabaseMock({ tableData, queryErrors, writeCalls: [], projectColumns: true });
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServer: async () => client() }));
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdmin: () => client() }));
vi.mock("@/lib/auth/page-auth", () => ({ requirePageAuthUser: async () => ({ id: "u1", isMaster: false }) }));
vi.mock("@/lib/auth", () => ({
  getProjectAccessContext: async () => ({
    status: "resolved", project: { id: "p1" }, userId: "u1", isCoordinator: true, isMaster: false,
  }),
  resolveProjectQueueIdentity: () => ({ ownMemberUserId: "u1", queueUserId: "u1", isImpersonating: false }),
}));
vi.mock("@/components/stats/ReviewCommentsView", () => ({ ReviewCommentsView: () => null }));
vi.mock("@/components/coding/CodingPage", () => ({ CodingPage: () => null }));
vi.mock("@/components/reviews/MyVerdictsView", () => ({ MyVerdictsView: () => null }));
vi.mock("@/components/assignments/AssignmentTable", () => ({ AssignmentTable: () => null }));
vi.mock("@/components/assignments/LotteryDialog", () => ({ LotteryDialog: () => null }));
vi.mock("@/components/assignments/ClearPendingButton", () => ({ ClearPendingButton: () => null }));
vi.mock("@/components/documents/DocumentsPageClient", () => ({ DocumentsPageClient: () => null }));
vi.mock("@/components/documents/DocumentUpload", () => ({ DocumentUpload: () => null }));
vi.mock("@/components/documents/ExportCard", () => ({ ExportCard: () => null }));
vi.mock("@/components/documents/AutoReviewVerdictsExportCard", () => ({ AutoReviewVerdictsExportCard: () => null }));

const params = Promise.resolve({ id: PROJECT });
const searchParams = Promise.resolve({});

// As props com que a página renderizou `component`, sem renderizar a árvore.
function propsOf<P>(tree: ReactNode, component: ComponentType<P>): P {
  const pending: ReactNode[] = [tree];
  while (pending.length > 0) {
    const node = pending.pop();
    if (Array.isArray(node)) pending.push(...(node as ReactNode[]));
    if (!isValidElement<{ children?: ReactNode }>(node)) continue;
    if (node.type === component) return node.props as P;
    pending.push(node.props.children);
  }
  throw new Error("a página não renderizou o componente");
}

const pad = (i: number) => String(i).padStart(4, "0");
// Do último para o primeiro: a ordem da tabela é o contrário da do id.
const many = <T,>(make: (n: string, i: number) => T, count = OVER): T[] =>
  Array.from({ length: count }, (_, i) => make(pad(i), i)).reverse();
const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString();
const byId = (a: string, b: string) => (a < b ? -1 : 1);

const doc = (n: string, i: number) => ({
  id: `d${n}`, project_id: PROJECT, external_id: `EXT-${n}`, title: null, created_at: at(i),
  excluded_at: null, excluded_reason: null, excluded_by: null, exclusion_pending_at: null,
});
const humanResponse = (n: string, i: number) => ({
  id: `r${n}`, project_id: PROJECT, document_id: `d${n}`, respondent_id: MEMBER,
  respondent_type: "humano", respondent_name: "Ana", is_latest: true, is_partial: false, round_id: ROUND,
  answers: { q1: "a" }, justifications: null, "justifications->>_notes": `nota ${n}`, created_at: at(i), updated_at: at(i),
});
const FIELD = { id: "00000000-0000-4000-8000-000000000001", name: "q1", type: "text", options: null, description: "Q1" };

beforeEach(() => {
  queryErrors = {};
  tableData = {
    projects: [{ id: PROJECT, pydantic_fields: [FIELD], schema_revision: 0, current_round_id: ROUND, automation_mode: null }],
    rounds: [{ id: ROUND, project_id: PROJECT, label: "R1", created_at: at(0) }],
    documents: many(doc),
  };
});

describe("aba Comentários", () => {
  const view = async () => propsOf(await CommentsRoute({ params }), ReviewCommentsView);

  it("mostra todos os itens de cada fonte", async () => {
    tableData.reviews = many((n, i) => ({
      id: `v${n}`, project_id: PROJECT, document_id: `d${n}`, field_name: "q1", verdict: "a", comment: "c",
      created_at: at(i), resolved_at: null, reviewer_id: null, field_hash: null, chosen_response_id: null,
    }));
    tableData.responses = [
      ...many(humanResponse),
      ...many((n, i) => ({
        ...humanResponse(n, i), id: `l${n}`, respondent_type: "llm", respondent_id: null, answers: null, "answers->>llm_ambiguidades": "dúvida",
      })),
    ];
    tableData.schema_suggestions = many((n, i) => ({
      id: `s${n}`, project_id: PROJECT, field_name: "q1", suggested_changes: {}, status: "pending", created_at: at(i), resolved_at: null,
    }));
    tableData.project_comments = many((n, i) => ({
      id: `c${n}`, project_id: PROJECT, document_id: `d${n}`, parent_id: null, kind: "note", body: "b", created_at: at(i), resolved_at: null,
    }));
    tableData.verdict_acknowledgments = many((n, i) => ({
      id: `k${n}`, review_id: `v${n}`, respondent_id: MEMBER, status: "questioned", comment: "?", created_at: at(i), resolved_at: null,
      acknowledged_verdict: "a", "reviews.project_id": PROJECT, reviews: { id: `v${n}`, document_id: `d${n}`, field_name: "q1", verdict: "a" },
    }));

    const props = await view();

    const bySource = Map.groupBy(props.comments, (comment) => comment.source);
    expect(Object.fromEntries([...bySource].map(([source, items]) => [source, items.length]))).toEqual({
      review: OVER, nota: OVER, dificuldade: OVER, sugestao: OVER, anotacao: OVER, duvida: OVER,
    });
    expect(props.totalLlmDocs).toBe(OVER);
    // O título vem de `documents`, também lido inteiro.
    expect(bySource.get("review")!.every((comment) => comment.documentTitle.startsWith("EXT-"))).toBe(true);
    // As sugestões pendentes vêm primeiro, da mais nova para a mais antiga.
    expect(props.comments.slice(0, OVER).map((comment) => comment.id)).toEqual(
      Array.from({ length: OVER }, (_, i) => `sugestao-s${pad(OVER - 1 - i)}`),
    );
  });

  it("nota e dificuldade já resolvidas não reaparecem como abertas", async () => {
    tableData.responses = [
      ...many(humanResponse),
      ...many((n, i) => ({
        ...humanResponse(n, i), id: `l${n}`, respondent_type: "llm", respondent_id: null, answers: null, "answers->>llm_ambiguidades": "dúvida",
      })),
    ];
    tableData.note_resolutions = many((n) => ({ id: `n${n}`, project_id: PROJECT, response_id: `r${n}`, resolved_at: at(0) }));
    tableData.difficulty_resolutions = many((n) => ({ id: `f${n}`, project_id: PROJECT, response_id: `l${n}`, resolved_at: at(0) }));

    const { comments } = await view();

    expect(comments).toHaveLength(2 * OVER);
    expect(comments.filter((comment) => comment.resolvedAt === null)).toEqual([]);
  });

  it("mostra o título dos documentos excluídos citados nos pedidos", async () => {
    tableData.documents = many((n, i) => ({ ...doc(n, i), excluded_at: at(0) }));
    tableData.project_comments = many((n, i) => ({
      id: `c${n}`, project_id: PROJECT, document_id: `d${n}`, parent_id: null, kind: "exclusion_request", body: "b", created_at: at(i), resolved_at: at(i),
    }));

    const { comments } = await view();

    expect(comments).toHaveLength(OVER);
    expect(comments.every((comment) => comment.documentTitle.startsWith("EXT-"))).toBe(true);
  });

  it("fonte que falha derruba a aba em vez de mostrar uma lista incompleta", async () => {
    queryErrors = { "note_resolutions:select": { message: "timeout" } };
    await expect(CommentsRoute({ params })).rejects.toThrow(/notas resolvidas.*timeout/);
  });
});

describe("Codificar", () => {
  const view = async () => propsOf(await CodeRoute({ params, searchParams }), CodingPage);
  const assignment = (n: string) => ({
    id: `a${n}`, project_id: PROJECT, user_id: MEMBER, type: "codificacao", round_id: ROUND, status: "pendente", reopened_fields: [],
    document_id: `d${n}`, "documents.excluded_at": null, documents: { id: `d${n}`, external_id: `EXT-${n}`, title: null, created_at: at(0) },
  });

  it("a fila traz todos os documentos, menos os sinalizados por outros", async () => {
    // O documento que sobra é o último da tabela, depois do corte.
    tableData.assignments = many(assignment, OVER + 1).reverse();
    tableData.project_comments = many((n) => ({
      id: `c${n}`, project_id: PROJECT, kind: "exclusion_request", resolved_at: null, rejected_at: null,
      document_id: `d${n}`, author_id: "outro", body: "fora",
    }));
    expect((await view()).documents.map((d) => d.id)).toEqual([`d${pad(OVER)}`]);
  });

  it("no mesmo estado, a fila segue a ordem do envio, e não a do id", async () => {
    // Um envio só, com o mesmo `created_at`: desempata o identificador do CSV.
    tableData.assignments = ["10", "9", "2"].map((external_id, i) => ({
      ...assignment(pad(i)),
      documents: { id: `d${pad(i)}`, external_id, title: null, created_at: at(0) },
    }));
    expect((await view()).documents.map((d) => d.external_id)).toEqual(["2", "9", "10"]);
  });

  it("documento já codificado não volta à fila", async () => {
    tableData.assignments = many(assignment);
    // Na ordem contrária: o corte tiraria a resposta de um documento da fila.
    tableData.responses = many(humanResponse).reverse();
    expect((await view()).documents).toEqual([]);
  });

  it("com duas respostas do documento na rodada, fica a mais recente", async () => {
    tableData.assignments = [assignment("0000")];
    tableData.responses = [
      { ...humanResponse("0000", 5), id: "a-nova", is_partial: true, answers: { q1: "nova" } },
      { ...humanResponse("0000", 1), id: "z-antiga", is_partial: true, answers: { q1: "antiga" } },
    ];
    expect((await view()).existingAnswers.d0000).toMatchObject({ q1: "nova" });
  });
});

describe("Meus vereditos", () => {
  it("traz o veredito, o título e a ciência de todos os documentos, e todos os respondentes", async () => {
    tableData.responses = [
      ...many(humanResponse),
      { ...humanResponse("zzzz", 0), document_id: "d0000", respondent_id: "u2", respondent_name: "Bia" },
    ];
    tableData.reviews = many((n, i) => ({
      id: `v${n}`, project_id: PROJECT, document_id: `d${n}`, field_name: "q1", verdict: "a", comment: null,
      response_snapshot: null, reviewer_role: "coordenador", decided_at: at(i), field_hash: null, chosen_response_id: null,
    }));
    tableData.verdict_acknowledgments = many((n) => ({
      id: `k${n}`, review_id: `v${n}`, respondent_id: MEMBER, status: "accepted", comment: null, acknowledged_verdict: "a",
    }));

    const props = propsOf(await MyVerdictsRoute({ params, searchParams }), MyVerdictsView);

    expect(props.items).toHaveLength(OVER);
    expect(props.items.every((item) => item.documentTitle.startsWith("EXT-"))).toBe(true);
    expect(props.items.every((item) => item.acknowledgmentStatus === "accepted")).toBe(true);
    expect(props.respondents?.map((respondent) => respondent.id)).toEqual(["u2"]);
  });
});

describe("Atribuições", () => {
  it("a tabela traz todos os documentos, na ordem do envio, e todas as atribuições", async () => {
    tableData.assignments = many((n) => ({
      id: `a${n}`, project_id: PROJECT, document_id: `d${n}`, user_id: MEMBER, status: "pendente", type: "codificacao", round_id: ROUND,
    }));
    const props = propsOf(await AssignmentsRoute({ params }), AssignmentTable);
    expect(props.assignments).toHaveLength(OVER);
    expect(props.documents.map((d) => d.id)).toEqual(many((n) => `d${n}`).sort(byId));
  });
});

describe("Configurações, Documentos", () => {
  it("lista todos os documentos, na ordem do envio", async () => {
    const props = propsOf(await DocumentsRoute({ params, searchParams }), DocumentsPageClient);
    expect(props.documents.map((d) => d.id)).toEqual(many((n) => `d${n}`).sort(byId));
  });
});
