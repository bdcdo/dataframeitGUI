import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// docs/DATABASE.md guarda o mapa das tabelas e o papel de cada helper de
// policy, não o DDL. O que ele ainda nomeia é conferido aqui contra as
// migrations, para o arquivo não voltar a descrever um banco que não existe
// (a versão anterior listava 8 das 30 tabelas e ensinava policies com
// `auth.uid()`). A conferência é textual: reproduz, em ordem, os CREATE e DROP
// de tabela, view e função das migrations em supabase/migrations.

const frontend = fileURLToPath(new URL("../../../", import.meta.url));
const migrationsDir = path.join(frontend, "supabase", "migrations");
const doc = fs.readFileSync(path.join(frontend, "../docs/DATABASE.md"), "utf8");

type Kind = "table" | "view" | "function";

const STATEMENT =
  /\b(create(?:\s+or\s+replace)?|drop)\s+(table|view|function)\s+(?:if\s+(?:not\s+)?exists\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)/gi;

function liveObjects(): Record<Kind, Set<string>> {
  const live: Record<Kind, Set<string>> = { table: new Set(), view: new Set(), function: new Set() };
  const files = fs.readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8").replace(/--.*$/gm, "");
    for (const [, verb, kind, name] of sql.matchAll(STATEMENT)) {
      const set = live[kind.toLowerCase() as Kind];
      if (verb.toLowerCase() === "drop") set.delete(name.toLowerCase());
      else set.add(name.toLowerCase());
    }
  }
  return live;
}

// Nomes em crase na primeira coluna das tabelas Markdown de uma seção `## `.
function namesInSection(heading: string): string[] {
  const start = doc.indexOf(`\n## ${heading}\n`);
  expect(start, `seção "## ${heading}" ausente em docs/DATABASE.md`).toBeGreaterThan(-1);
  const rest = doc.slice(start + heading.length + 5);
  const end = rest.search(/\n## /);
  const section = end === -1 ? rest : rest.slice(0, end);
  return [...section.matchAll(/^\| `([a-z_][a-z0-9_]*)(?:\([^`]*\))?` \|/gm)].map((match) => match[1]);
}

const live = liveObjects();

describe("docs/DATABASE.md", () => {
  it("o mapa cita exatamente as tabelas e views que as migrations deixam de pé", () => {
    const mapped = namesInSection("Tabelas e views").sort();
    const existing = [...live.table, ...live.view].sort();
    expect(mapped).toEqual(existing);
  });

  it("os helpers de policy citados existem, e todo auth_user_* existente está citado", () => {
    const documented = namesInSection("Helpers de policy");
    for (const name of documented) expect(live.function, name).toContain(name);
    const helpers = [...live.function].filter((name) => name.startsWith("auth_user_")).sort();
    expect(documented.filter((name) => name.startsWith("auth_user_")).sort()).toEqual(helpers);
  });

  it("a varredura das migrations enxerga o banco: tabelas, views e helpers conhecidos", () => {
    // Sem isto, um regex quebrado devolveria conjuntos vazios e o primeiro
    // teste passaria com um mapa vazio.
    expect(live.table).toContain("project_members");
    expect(live.table).not.toContain("discussions");
    expect(live.view).toContain("final_answers");
    expect(live.function).toContain("auth_user_project_memberships");
  });
});
