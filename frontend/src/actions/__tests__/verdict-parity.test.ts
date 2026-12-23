import { beforeAll, describe, expect, it, vi } from "vitest";
import { makeFilterAwareSupabaseMock } from "@/test-utils/supabase-mock";
import { resolutionFixture } from "@/lib/__tests__/error-resolution-fixture";
import type { ErrorDecision, ErrorResolutionRow } from "@/lib/error-resolution";
import type { PydanticField } from "@/lib/types";

// #489: Gabarito e export leem o banco cada um com a sua query e montam a
// célula cada um do seu jeito. Aqui os dois rodam sobre as MESMAS linhas, da
// leitura à saída, e têm de dar o mesmo veredito e a mesma divergência.
// `projectColumns` devolve só as colunas do select: o papel ou a data
// esquecidos numa das queries mudariam o vencedor dela.

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/supabase/server", () => ({ createSupabaseServer: async () => state.client }));
vi.mock("@/lib/auth", () => ({ requireCoordinator: async () => ({ ok: true, user: { id: "coord" } }) }));

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await Promise.all([
    import("@/actions/export"),
    import("@/lib/reviews/gabarito"),
    import("@/lib/server/reviews/queries"),
  ]);
}, 30_000);

const HASH = "aaaaaaaaaaaa";
const field = (name: string, extra: Partial<PydanticField> = {}): PydanticField => ({
  id: "00000000-0000-4000-8000-000000000001", name, type: "text", options: null, description: name, hash: HASH, ...extra,
});

type Row = Record<string, unknown>;
const verdict = (id: string, reviewer: string, role: string | null, decided_at: string, value: string, extra: Row = {}): Row => ({
  id, project_id: "p1", document_id: "doc1", field_name: "x", verdict: value, chosen_response_id: null, comment: null,
  reviewer_id: reviewer, reviewer_role: role, decided_at,
  // Isca: a ordem de criação é a inversa da de decisão.
  created_at: new Date(Date.parse("2030-01-01T00:00:00Z") - Date.parse(decided_at)).toISOString(),
  field_hash: HASH, ...extra,
});

async function bothOutputs(reviews: Row[], options: { fields?: PydanticField[]; resolutions?: ErrorResolutionRow[]; equivalences?: Row[] } = {}) {
  const answer = (id: string, type: string, respondent: string | null, value: string) => ({
    id, project_id: "p1", document_id: "doc1", respondent_id: respondent, respondent_type: type, respondent_name: id,
    answers: { x: value }, justifications: null, is_latest: true, is_partial: false, pydantic_hash: null,
    answer_field_hashes: { x: HASH }, created_at: "2026-01-01T00:00:00Z",
  });
  state.client = makeFilterAwareSupabaseMock({
    projectColumns: true, writeCalls: [],
    rpcResults: { read_error_resolutions: { data: options.resolutions ?? [] } },
    tableData: {
      projects: [{ id: "p1", name: "P", pydantic_fields: options.fields ?? [field("x")], pydantic_hash: null, created_by: "coord",
        min_responses_for_comparison: 2, automation_mode: "compare_llm", current_round_id: null }],
      documents: [{ id: "doc1", project_id: "p1", title: "Documento", external_id: null, created_at: "2026-01-01", metadata: null, excluded_at: null, exclusion_pending_at: null }],
      responses: [answer("rllm", "llm", null, "LLM"), answer("rh", "humano", "caio", "Humano")],
      reviews,
      value_equivalences: options.equivalences ?? [],
      // Ninguém em `project_members`: o criador decide sem linha de membro.
      profiles: [
        { id: "ana", email: "ana@example.test", first_name: "Ana", last_name: "Lima" },
        { id: "bia", email: "bia@example.test", first_name: "Bia", last_name: "Reis" },
      ],
    },
  });
  const [{ getExportDataset }, { computeReviewedDocuments }, { fetchReviewBaseData }] = await Promise.all([
    import("@/actions/export"),
    import("@/lib/reviews/gabarito"),
    import("@/lib/server/reviews/queries"),
  ]);
  const dataset = await getExportDataset("p1");
  if ("error" in dataset) throw new Error(dataset.error);
  const [doc] = computeReviewedDocuments(await fetchReviewBaseData(state.client as never, "p1"));
  const cellOf = (sheet: { headers: string[]; rows: string[][] }, column: string) => {
    const source = sheet.headers.indexOf("source");
    return sheet.rows.find((r) => r[source] === "comparacao")![sheet.headers.indexOf(column)];
  };
  expect(cellOf(dataset.csv, "vereditos_divergentes")).toBe(cellOf(dataset.verdicts, "vereditos_divergentes"));
  expect(cellOf(dataset.csv, "x")).toBe(cellOf(dataset.verdicts, "x"));
  return {
    gabarito: doc.fields[0],
    exported: { value: cellOf(dataset.csv, "x"), divergence: cellOf(dataset.csv, "vereditos_divergentes"), cells: dataset.divergentCells },
    comments: cellOf(dataset.csv, "reviewer_comments"),
  };
}

// 15h em UTC: a data é a mesma em Brasília.
const JAN = "2026-01-10T15:00:00Z";
const FEB = "2026-02-10T15:00:00Z";

describe("Gabarito e export dão o mesmo veredito sobre as mesmas linhas", () => {
  it.each<[string, Row[], string, string]>([
    ["coordenador que decidiu antes", [
      verdict("z", "bia", "pesquisador", FEB, "Pesquisa"), verdict("a", "ana", "coordenador", JAN, "Coordenação"),
    ], "Coordenação", '[x] vale "Coordenação", de Ana Lima (coordenador, 10/01/2026); diverge: "Pesquisa", de Bia Reis (pesquisador, 10/02/2026)'],
    ["a rearbitragem mais recente, criada antes", [
      verdict("z", "ana", "pesquisador", JAN, "Velho"), verdict("a", "bia", "pesquisador", FEB, "Rearbitrado"),
    ], "Rearbitrado", '[x] vale "Rearbitrado", de Bia Reis (pesquisador, 10/02/2026); diverge: "Velho", de Ana Lima (pesquisador, 10/01/2026)'],
    ["a resposta do pesquisador, e não o Pular do coordenador", [
      verdict("z", "ana", "coordenador", FEB, "pular"), verdict("a", "bia", "pesquisador", JAN, "Pesquisa"),
    ], "Pesquisa", '[x] vale "Pesquisa", de Bia Reis (pesquisador, 10/01/2026); diverge: "Pular", de Ana Lima (coordenador, 10/02/2026)'],
    ["coordenador contra revisor que saiu do projeto", [
      verdict("z", "saiu", null, FEB, "Ex"), verdict("a", "ana", "coordenador", JAN, "Coordenação"),
    ], "Coordenação", '[x] vale "Coordenação", de Ana Lima (coordenador, 10/01/2026); diverge: "Ex", de revisor sem nome (papel desconhecido, 10/02/2026)'],
  ])("vale %s", async (_label, rows, value, divergence) => {
    for (const reviews of [rows, rows.toReversed()]) {
      const { gabarito, exported } = await bothOutputs(reviews);
      expect(gabarito.verdict).toBe(value);
      expect(exported).toEqual({ value, divergence, cells: 1 });
      // A mesma divergência, com o mesmo autor, nas duas saídas.
      const { applied, overruled } = gabarito.divergence!;
      expect(applied.verdict).toBe(value);
      for (const side of [applied, ...overruled]) expect(exported.divergence).toContain(`"${side.verdict}", de ${side.author}`);
    }
  });

  it("vereditos iguais, ou marcados como equivalentes, não são divergência em nenhuma das duas", async () => {
    const equivalences = [{ id: "e", project_id: "p1", field_name: "x", field_hash: HASH, value_a: "NI", value_b: "Não informado", reviewer_id: null }];
    const { gabarito, exported } = await bothOutputs([
      verdict("1", "ana", "coordenador", JAN, "NI"), verdict("2", "bia", "pesquisador", FEB, "Não informado"),
      verdict("3", "caio", "pesquisador", FEB, "ni"),
    ], { equivalences });
    expect(gabarito.verdict).toBe("NI");
    expect(gabarito.divergence).toBeUndefined();
    expect(exported).toEqual({ value: "NI", divergence: "", cells: 0 });
  });

  it("multi da grade sai com as marcadas nas duas", async () => {
    const { gabarito, exported } = await bothOutputs([
      verdict("1", "ana", "coordenador", JAN, '{"A":true,"B":false}'), verdict("2", "bia", "pesquisador", FEB, '{"A":false,"B":false}'),
    ], { fields: [field("x", { type: "multi", options: ["A", "B"] })] });
    expect(gabarito.divergence).toMatchObject({ applied: { verdict: "A" }, overruled: [{ verdict: "(nenhuma)" }] });
    expect(exported.value).toBe("A");
    expect(exported.divergence).toContain('diverge: "(nenhuma)", de Bia Reis');
  });

  // A decisão que grava valor, ou põe a célula em discussão, substitui os
  // vereditos: dizer que vale o de um revisor seria falso.
  it.each<[ErrorDecision, boolean]>([["llm_correct", false], ["discussion", false], ["both_correct", true]])(
    "decisão %s do LLM Insights: divergência aparece=%s",
    async (decision, shown) => {
      const resolution = resolutionFixture(decision);
      const { gabarito, exported } = await bothOutputs([
        verdict("1", "ana", "coordenador", JAN, "Humano"), verdict("2", "bia", "pesquisador", FEB, "Outro"),
      ], { resolutions: [resolution] });
      expect(gabarito.resolutionLabel).toBeTruthy();
      expect(gabarito.divergence !== undefined).toBe(shown);
      expect(exported.divergence !== "").toBe(shown);
      expect(exported.cells).toBe(shown ? 1 : 0);
    },
  );

  // Bia tinha o veredito que valia quando decidiram "Ambos corretos"; agora vale
  // o da coordenação, que ninguém comparou com o LLM.
  it("'Ambos corretos' dado a um veredito que deixou de valer não passa para o que vale", async () => {
    const { gabarito, exported, comments } = await bothOutputs([
      verdict("1", "ana", "coordenador", JAN, "Coordenação"), verdict("2", "bia", "pesquisador", FEB, "Humano"),
    ], { resolutions: [resolutionFixture("both_correct")] });
    expect(gabarito.verdict).toBe("Coordenação");
    expect(gabarito.resolutionLabel).toBeUndefined();
    expect(gabarito.respondentAnswers.find((a) => a.respondentType === "llm")?.isCorrect).toBe(false);
    expect(exported.value).toBe("Coordenação");
    expect(comments).not.toContain("Ambos corretos");
  });
});
