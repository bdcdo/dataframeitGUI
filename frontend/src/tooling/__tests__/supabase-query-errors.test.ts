import { describe, expect, it } from "vitest";

import { ERROR_HANDLING_RULE } from "../../../eslint-rules/supabase-query-errors.mjs";
import { frontendEslint, ruleLinter } from "@/test-utils/eslint-rule";

const { messageIdsFor, warmUp } = ruleLinter(
  frontendEslint("eslint.config.mjs"),
  `supabase-reads/${ERROR_HANDLING_RULE}`,
  "src/lib/example.ts",
);
warmUp();

const inFunction = (body: string) =>
  `export async function f(supabase: any, ids: string[], id: string, on: boolean) { ${body} }`;
const ONE = `supabase.from("projects").select("id").eq("id", id).maybeSingle()`;
const PAGED = `fetchAllAfterId(() => supabase.from("responses").select("id"))`;

describe("falha da query do Supabase", () => {
  it.each([
    ["só o data", `const { data } = await ${ONE}; use(data);`],
    ["só o count", `const { count } = await supabase.from("documents").select("id", { count: "exact", head: true }); use(count);`],
    ["error desestruturado e nunca lido", `const { data, error } = await ${ONE}; use(data);`],
    ["só o data em Promise.all", `const [{ data }] = await Promise.all([${ONE}]); use(data);`],
    ["elemento de Promise.all que ninguém pega", `const [a] = await Promise.all([other(), ${ONE}]); use(a);`],
    ["só o data em Promise.all com condicional", `const [{ data }] = await Promise.all([on ? ${ONE} : { data: null }]); use(data);`],
    ["só o data no .then", `await ${ONE}.then(({ data }: any) => data);`],
    ["só o data no .then do Promise.all", `await Promise.all([${ONE}]).then(([{ data }]: any) => data);`],
    ["(await q).data", `use((await ${ONE}).data);`],
    ["resultado em variável, só .data", `const read = await ${ONE}; use(read.data);`],
    ["query em variável, só o data", `const query = ${ONE}; const { data } = await query; use(data);`],
    ["query atribuída a variável já declarada", `let query; query = ${ONE}; const { data } = await query; use(data);`],
    ["query remontada, só o data", `let query = supabase.from("projects").select("id"); if (on) query = query.eq("id", id); const { data } = await query.limit(1); use(data);`],
    ["await solto", `await supabase.from("projects").update({ name: "x" }).eq("id", id);`],
    ["RPC", `const { data } = await supabase.rpc("f"); use(data);`],
    ["retorno de escrita", `const { data } = await supabase.from("projects").insert({}).select("id"); use(data);`],
    ["helper de paginação", `const { data } = await ${PAGED}; use(data);`],
    ["escrita em lotes", `const { processed } = await writeIn(ids, (chunk) => supabase.from("documents").delete().in("id", chunk)); use(processed);`],
    ["construtor de query", `const { data } = await pendingQuery(supabase).limit(1); use(data);`],
  ])("reprova: %s", async (_case, body) => {
    expect(await messageIdsFor(inFunction(body))).toEqual(["errorDropped"]);
  });

  it.each([
    ["error lido", `const { data, error } = await ${ONE}; if (error) throw error; use(data);`],
    ["error renomeado e lido", `const { data, error: readError } = await ${ONE}; if (readError) throw readError; use(data);`],
    ["error registrado, com a tela seguindo sem o dado", `const { data, error } = await ${ONE}; if (error) console.error(error.message); use(data);`],
    ["error lido em Promise.all", `const [{ data, error }] = await Promise.all([${ONE}]); if (error) throw error; use(data);`],
    ["error no .then", `await ${ONE}.then(({ data, error }: any) => ({ data, error }));`],
    ["error no .then do Promise.all", `await Promise.all([${ONE}]).then(([{ data, error }]: any) => ({ data, error }));`],
    ["resultado em variável com .error", `const read = await ${ONE}; if (read.error) throw read.error; use(read.data);`],
    ["resultado passado a função", `use(rowOrThrow("projects", await ${ONE}));`],
    ["resultado de Promise.all passado a função", `const [read] = await Promise.all([${ONE}]); use(rowOrThrow("projects", read));`],
    ["promise passada a função", `use(await readAllOrThrow("responses", ${PAGED}));`],
    ["resultado devolvido", `return ${ONE};`],
    ["Promise.all devolvido", `return Promise.all([${ONE}] as const);`],
    ["throwOnError", `await supabase.from("projects").delete().eq("id", id).throwOnError();`],
    ["escrita em lotes com error", `const { processed, error } = await writeIn(ids, (chunk) => supabase.from("documents").delete().in("id", chunk)); if (error) use(processed);`],
    ["query em variável, com error", `let query = supabase.from("projects").update({}); query = query.eq("id", id); const { error } = await query; if (error) throw error;`],
    ["Storage e Array.from", `await supabase.storage.from("bucket").list(); Array.from(ids);`],
  ])("aceita: %s", async (_case, body) => {
    expect(await messageIdsFor(inFunction(body))).toEqual([]);
  });

  it("vale para páginas, actions e scripts, e não para os testes", async () => {
    const code = inFunction(`const { data } = await ${ONE}; use(data);`);
    expect(await messageIdsFor(code, "src/app/(app)/projects/[id]/page.tsx")).toHaveLength(1);
    expect(await messageIdsFor(code, "src/actions/example.ts")).toHaveLength(1);
    expect(await messageIdsFor(code, "scripts/invariants/example.ts")).toHaveLength(1);
    expect(await messageIdsFor(code, "src/lib/__tests__/example.ts")).toEqual([]);
  });
});
