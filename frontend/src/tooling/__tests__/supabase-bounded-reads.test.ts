import { describe, expect, it } from "vitest";

import { RULE_NAME } from "../../../eslint-rules/supabase-bounded-reads.mjs";
import { frontendEslint, ruleLinter } from "@/test-utils/eslint-rule";

const { messageIdsFor, warmUp } = ruleLinter(
  frontendEslint("eslint.config.mjs"),
  `supabase-reads/${RULE_NAME}`,
  "src/lib/example.ts",
);
warmUp();

const inFunction = (body: string) => `export async function f(supabase: any, ids: string[], id: string) { ${body} }`;

describe("leitura do Supabase com teto visível", () => {
  it.each([
    ["por projeto", `await supabase.from("responses").select("id").eq("project_id", id);`],
    ["ordenada", `await supabase.from("documents").select("id").eq("project_id", id).order("created_at");`],
    ["por lista de ids", `await supabase.from("documents").select("id").in("id", ids);`],
    ["com cast", `await (supabase.from("documents") as any).select("id").eq("project_id", id);`],
    ["de tabela em variável", `await supabase.from(id).select("id").eq("project_id", id);`],
    ["guardada em variável", `const q = supabase.from("documents"); await q.select("id").limit(1);`],
    ["com .then no fim", `await supabase.from("reviews").select("id").eq("project_id", id).then((r: any) => r);`],
    ["RPC de linhas", `await supabase.rpc("read_error_resolutions", { p_project_id: id });`],
    ["chamada de um construtor de query", `await pendingQuery(supabase).eq("user_id", id);`],
    ["fora da função do helper", `await fetchAllAfterId(supabase.from("documents").select("id"));`],
    ["count sem head", `await supabase.from("documents").select("id", { count: "exact" }).eq("project_id", id);`],
  ])("reprova a leitura %s", async (_case, body) => {
    expect(await messageIdsFor(inFunction(body))).toEqual(["unbounded"]);
  });

  it.each([".limit(50000)", ".range(0, 4999)", ".range(1000, 2000)"])("reprova o %s, que o servidor não cumpre", async (ceiling) => {
    expect(
      await messageIdsFor(inFunction(`await supabase.from("documents").select("id")${ceiling};`)),
    ).toEqual(["ceilingAboveMaxRows"]);
  });

  it.each([
    ["paginada por id", `await fetchAllAfterId(() => supabase.from("responses").select("id").eq("project_id", id));`],
    ["paginada com corpo", `await fetchAllAfterId(() => { const q = supabase.from("documents").select("id"); return q; });`],
    ["por lista, em lotes", `await fetchAllIn(ids, (chunk) => supabase.from("responses").select("id").in("document_id", chunk));`],
    ["RPC paginada", `await fetchAllAfterId(() => supabase.rpc("read_error_resolutions", {}));`],
    ["de uma linha", `await supabase.from("documents").select("id").eq("external_id", id).maybeSingle();`],
    ["com limite", `await supabase.from("llm_runs").select("id").eq("project_id", id).limit(50);`],
    ["com faixa", `await supabase.from("llm_runs").select("id").eq("project_id", id).range(0, 999);`],
    ["só de contagem", `await supabase.from("responses").select("id", { count: "exact", head: true }).eq("project_id", id);`],
    ["de um documento", `await supabase.from("responses").select("id").eq("document_id", id);`],
    ["de membros", `await supabase.from("project_members").select("user_id").eq("project_id", id);`],
    ["do retorno de uma escrita", `await supabase.from("documents").update({ title: "x" }).in("id", ids).select("id");`],
    ["RPC que não devolve linhas do projeto", `await supabase.rpc("submit_auto_review_verdicts", {});`],
    ["de Storage", `await supabase.storage.from("bucket").list();`],
    ["Array.from", `Array.from(ids).map((x) => x);`],
  ])("aceita a leitura %s", async (_case, body) => {
    expect(await messageIdsFor(inFunction(body))).toEqual([]);
  });

  it("reprova o helper de que só se lê o data", async () => {
    const read = `await fetchAllAfterId(() => supabase.from("responses").select("id"))`;
    expect(await messageIdsFor(inFunction(`const { data } = ${read};`))).toEqual(["errorDropped"]);
    expect(await messageIdsFor(inFunction(`const { data, error } = ${read}; const all = ${read};`))).toEqual([]);
  });

  it("função xQuery devolve a query, e o teto é cobrado de quem chama", async () => {
    expect(
      await messageIdsFor(`
        const builtQuery = (c: any) => c.from("assignments").select("id");
        export function pendingQuery(c: any) { return c.from("assignments").select("id"); }
        export const probe = (c: any) => pendingQuery(c).limit(1).maybeSingle();
        export const all = (c: any) => fetchAllAfterId(() => pendingQuery(c));
        export const direct = () => fetchAllAfterId(builtQuery);
      `),
    ).toEqual([]);
    expect(
      await messageIdsFor(`export function pending(c: any) { return c.from("assignments").select("id"); }`),
    ).toEqual(["unbounded"]);
  });

  it("vale para as páginas e os scripts, e não para os testes", async () => {
    const code = inFunction(`await supabase.from("responses").select("id").eq("project_id", id);`);
    expect(await messageIdsFor(code, "src/app/(app)/projects/[id]/page.tsx")).toHaveLength(1);
    expect(await messageIdsFor(code, "scripts/invariants/example.ts")).toHaveLength(1);
    expect(await messageIdsFor(code, "src/lib/__tests__/example.ts")).toEqual([]);
  });
});
