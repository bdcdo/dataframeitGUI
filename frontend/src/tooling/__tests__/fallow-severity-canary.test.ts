import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isolatedGitEnvironment, runGit } from "@/test-utils/isolated-git";

// Canário de severidade do fallow para a família client/server (#652) e para
// fronteiras de camadas (`boundary-violation`, docs/ARCHITECTURE.md). A classe
// client/server quebrou três deploys seguidos (#404/#412): o Next ignora a
// diretiva em silêncio e nada falha até o deploy. A severidade dessas regras é
// decidida pelo `rules` do .fallowrc.jsonc junto com a versão instalada do
// fallow, e o gate afrouxa sem mudar nada no repo de três formas: a regra é
// renomeada ou removida upstream (a chave vira letra morta e vale o default,
// `warn`), ou alguém a rebaixa para `warn`, que sai com exit 0. O teste mede o
// comportamento: roda o `fallow audit` instalado, com a config real, contra um
// projeto Next com uma violação deliberada por regra, e exige cada uma barrando.
//
// O projeto é montado num diretório temporário, e não versionado no repo, para
// as violações deliberadas não entrarem no typecheck, no eslint, no
// react-doctor nem no próprio audit do frontend. Os arquivos ficam em src/, como
// no frontend, para que uma regra da config escopada por caminho valha aqui
// como lá.

const frontend = fileURLToPath(new URL("../../../", import.meta.url));
const fallow = path.join(frontend, "node_modules/.bin/fallow");
const config = path.join(frontend, ".fallowrc.jsonc");

const FIXTURE: Record<string, string> = {
  // O fallow só roda as regras client/server quando o projeto declara `next`.
  "package.json": JSON.stringify({
    name: "severity-canary",
    private: true,
    dependencies: { next: "16.0.0", react: "19.0.0" },
  }),
  "src/app/page.tsx": [
    'import { Widget, usedAction } from "../lib";',
    'import { leaked } from "../lib/boundary-leak";',
    'import { pureToServer } from "../lib/pure-to-server";',
    'import { infraToServer } from "../lib/auth/infra-to-server";',
    'import { BadShared } from "../components/shared/bad-shared";',
    'import { badAction } from "../actions/bad-action";',
    'import { Late } from "./late";',
    'import { Alpha } from "../components/alpha/Alpha";',
    "export default function Page() {",
    "  return <form action={usedAction}><Widget /><Late /><Alpha /><BadShared />{leaked}{pureToServer}{infraToServer}{typeof badAction}</form>;",
    "}",
    "",
  ].join("\n"),
  // invalid-client-export: page "use client" exporta nome de servidor. Tem de
  // ser `page`, `layout` ou `route`: desde a 3.51.0 o fallow só olha esses
  // arquivos, como faz o Next.
  "src/app/sobre/page.tsx": [
    '"use client";',
    'export const metadata = { title: "x" };',
    "export default function Sobre() { return <span />; }",
    "",
  ].join("\n"),
  // misplaced-directive: a diretiva depois de um import é ignorada.
  "src/app/late.tsx": [
    'import { useState } from "react";',
    '"use client";',
    "export function Late() { const [v] = useState(0); return <span>{v}</span>; }",
    "",
  ].join("\n"),
  "src/lib/widget.tsx": ['"use client";', "export function Widget() { return <span />; }", ""].join("\n"),
  // unused-server-actions: orphanAction não tem consumidor.
  "src/lib/actions.ts": [
    '"use server";',
    "export async function usedAction() {}",
    "export async function orphanAction() {}",
    "",
  ].join("\n"),
  // mixed-client-server-barrel: o barrel reexporta módulo client e server.
  "src/lib/index.ts": ['export { Widget } from "./widget";', 'export { usedAction } from "./actions";', ""].join("\n"),
  // boundary-violation: inversões entre camadas (Fases 1, 2 e 3).
  "src/actions/canary-action.ts": ['"use server";', "export async function canaryAction() { return 1; }", ""].join("\n"),
  "src/lib/boundary-leak.ts": [
    'import { canaryAction } from "../actions/canary-action";',
    "export const leaked = typeof canaryAction;",
    "",
  ].join("\n"),
  // boundary-violation: uma feature de `components` não pode importar a irmã.
  "src/components/alpha/Alpha.tsx": [
    'import { Beta } from "../beta/Beta";',
    "export function Alpha() { return <Beta />; }",
    "",
  ].join("\n"),
  "src/components/beta/Beta.tsx": ["export function Beta() { return <span />; }", ""].join("\n"),
  "src/lib/server/service.ts": ["export const serverVal = 1;", ""].join("\n"),
  "src/lib/browser/dom.ts": ["export const browserVal = 1;", ""].join("\n"),
  // lib (puro) -> lib-server
  "src/lib/pure-to-server.ts": [
    'import { serverVal } from "./server/service";',
    "export const pureToServer = serverVal;",
    "",
  ].join("\n"),
  // lib-infra (auth) -> lib-server
  "src/lib/auth/infra-to-server.ts": [
    'import { serverVal } from "../server/service";',
    "export const infraToServer = serverVal;",
    "",
  ].join("\n"),
  // shared -> lib-server
  "src/components/shared/bad-shared.tsx": [
    'import { serverVal } from "../../lib/server/service";',
    "export function BadShared() { return <span>{serverVal}</span>; }",
    "",
  ].join("\n"),
  // actions -> lib-browser
  "src/actions/bad-action.ts": [
    '"use server";',
    'import { browserVal } from "../lib/browser/dom";',
    "export async function badAction() { return browserVal; }",
    "",
  ].join("\n"),
};

// Regra do .fallowrc.jsonc -> chave da lista de achados em `dead_code` do JSON.
const ENFORCED_RULES = {
  "invalid-client-export": "invalid_client_exports",
  "misplaced-directive": "misplaced_directives",
  "mixed-client-server-barrel": "mixed_client_server_barrels",
  "unused-server-actions": "unused_server_actions",
  "boundary-violation": "boundary_violations",
} as const;

type Finding = {
  path?: string;
  from_path?: string;
  from_zone?: string;
  to_zone?: string;
  effective_severity?: string;
};

let dir: string;
let exitCode: number | null;
let deadCode: Record<string, Finding[] | undefined>;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fallow-severity-canary-"));
  const commit = (message: string) =>
    runGit(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message], dir);
  runGit(["init", "-q"], dir);
  commit("base");
  for (const [file, content] of Object.entries(FIXTURE)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  runGit(["add", "-A"], dir);
  commit("canario");

  // --gate all: o canário não depende da atribuição new-vs-inherited, e todos
  // os arquivos do projeto entram no changeset contra o commit vazio.
  const result = spawnSync(fallow, ["audit", "--gate", "all", "--base", "HEAD~1", "--format", "json", "-c", config], {
    cwd: dir,
    env: isolatedGitEnvironment(),
    encoding: "utf8",
  });
  exitCode = result.status;
  try {
    deadCode = (JSON.parse(result.stdout) as { dead_code: typeof deadCode }).dead_code;
  } catch {
    throw new Error(`fallow audit não devolveu JSON (exit ${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
}, 30_000);

afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe("canário de severidade do fallow (client/server e camadas)", () => {
  it("o audit barra o projeto com as violações", () => {
    expect(exitCode).toBe(1);
  });

  it.each(Object.entries(ENFORCED_RULES))("%s aparece com severidade error", (rule, key) => {
    const findings = deadCode[key] ?? [];
    expect(findings, `${rule} não aparece no JSON: desligada no .fallowrc.jsonc, ou renomeada ou removida no fallow instalado?`).not.toEqual([]);
    expect(
      findings.map((finding) => finding.effective_severity),
      `${rule} não está em error: o .fallowrc.jsonc a rebaixou, ou a chave dela deixou de valer`,
    ).toEqual(findings.map(() => "error"));
  });

  it("boundary-violation acusa cada inversão de camada e import entre features irmãs", () => {
    const violations = deadCode.boundary_violations ?? [];
    const expectedEdges = [
      { from_path: "src/lib/boundary-leak.ts", from_zone: "lib", to_zone: "actions" },
      { from_path: "src/lib/pure-to-server.ts", from_zone: "lib", to_zone: "lib-server" },
      { from_path: "src/lib/auth/infra-to-server.ts", from_zone: "lib-infra", to_zone: "lib-server" },
      { from_path: "src/components/shared/bad-shared.tsx", from_zone: "shared", to_zone: "lib-server" },
      { from_path: "src/actions/bad-action.ts", from_zone: "actions", to_zone: "lib-browser" },
    ];
    for (const edge of expectedEdges) {
      expect(
        violations.some(
          (finding) =>
            finding.from_path === edge.from_path &&
            finding.from_zone === edge.from_zone &&
            finding.to_zone === edge.to_zone,
        ),
        `boundary-violation não acusou ${edge.from_path} (${edge.from_zone} -> ${edge.to_zone})`,
      ).toBe(true);
    }
    expect(
      violations.some((finding) => finding.from_path === "src/components/alpha/Alpha.tsx"),
      "boundary-violation não acusou import entre features irmãs em components/",
    ).toBe(true);
  });
});
