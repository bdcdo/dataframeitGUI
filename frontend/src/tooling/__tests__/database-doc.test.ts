import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// docs/DATABASE.md guarda o mapa das tabelas e o papel de cada helper de
// policy, não o DDL. O que ele ainda nomeia é conferido aqui contra as
// migrations. A conferência é textual: reproduz, em ordem, os CREATE e DROP
// de tabela, view, função e trigger das migrations em supabase/migrations,
// pelo nome solto. Não entende `ALTER ... RENAME TO` nem DROP com lista de
// nomes, e trata o DROP de um overload de função (ou de um trigger homônimo
// em outra tabela) como remoção do nome inteiro. Se isso acontecer com um nome
// que o doc cita, o terceiro teste acusa "removido" em falso: o replay ganha o
// caso em vez de o doc perder a citação.

const frontend = fileURLToPath(new URL("../../../", import.meta.url));
const migrationsDir = path.join(frontend, "supabase", "migrations");
const doc = fs.readFileSync(path.join(frontend, "../docs/DATABASE.md"), "utf8");

type Kind = "table" | "view" | "function" | "trigger";

const STATEMENT =
  /\b(create(?:\s+or\s+replace)?(?:\s+constraint)?|drop)\s+(table|view|function|trigger)\s+(?:if\s+(?:not\s+)?exists\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)/gi;

function replayMigrations() {
  const live: Record<Kind, Set<string>> = {
    table: new Set(),
    view: new Set(),
    function: new Set(),
    trigger: new Set(),
  };
  const everCreated = new Set<string>();
  const files = fs.readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8").replace(/--.*$/gm, "");
    for (const [, verb, kind, rawName] of sql.matchAll(STATEMENT)) {
      const name = rawName.toLowerCase();
      const set = live[kind.toLowerCase() as Kind];
      if (verb.toLowerCase() === "drop") {
        set.delete(name);
      } else {
        set.add(name);
        everCreated.add(name);
      }
    }
  }
  return { live, everCreated };
}

// Nomes em crase na primeira coluna das tabelas Markdown de uma seção `## `.
function namesInSection(heading: string): string[] {
  const marker = `\n## ${heading}\n`;
  const start = doc.indexOf(marker);
  expect(start, `seção "## ${heading}" ausente em docs/DATABASE.md`).toBeGreaterThan(-1);
  const rest = doc.slice(start + marker.length);
  const end = rest.search(/\n## /);
  const section = end === -1 ? rest : rest.slice(0, end);
  return [...section.matchAll(/^\| `([a-z_][a-z0-9_]*)(?:\([^`]*\))?` \|/gm)].map((match) => match[1]);
}

const { live, everCreated } = replayMigrations();

describe("docs/DATABASE.md", () => {
  it("o mapa cita exatamente as tabelas e views que as migrations deixam de pé", () => {
    const mapped = namesInSection("Tabelas e views").sort();
    const existing = [...live.table, ...live.view].sort();
    expect(mapped).toEqual(existing);
  });

  it("todo auth_user_* existente está na tabela de helpers", () => {
    const documented = namesInSection("Helpers de policy").filter((name) => name.startsWith("auth_user_"));
    const helpers = [...live.function].filter((name) => name.startsWith("auth_user_"));
    expect(documented.sort()).toEqual(helpers.sort());
  });

  it("nada citado em crase foi removido por migration", () => {
    const alive = new Set(Object.values(live).flatMap((set) => [...set]));
    // Todo identificador dentro de qualquer trecho em crase, inclusive SQL de exemplo.
    const cited = [...doc.matchAll(/`([^`\n]+)`/g)].flatMap(([, span]) => span.toLowerCase().match(/[a-z_][a-z0-9_]*/g) ?? []);
    const removed = cited.filter((name) => everCreated.has(name) && !alive.has(name));
    expect([...new Set(removed)]).toEqual([]);
  });
});
