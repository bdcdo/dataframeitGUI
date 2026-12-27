// @vitest-non-ts-inputs: varre o repositório inteiro, inclusive backend e migrations.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { productionSourceFiles, SOURCE_EXTENSIONS, SRC_ROOT } from "@/test-utils/source-files";
import { runGit } from "@/test-utils/isolated-git";

const mockedCreateClient = vi.hoisted(() => vi.fn(() => ({ client: true })));

vi.mock("server-only", () => ({}));
vi.mock("@supabase/supabase-js", () => ({ createClient: mockedCreateClient }));

const FRONTEND_ROOT = path.resolve(process.cwd());
const REPO_ROOT = path.resolve(FRONTEND_ROOT, "..");
const ADMIN_FILE = path.join(SRC_ROOT, "lib/supabase/admin.ts");
const SECURITY_TEXT_EXTENSIONS = new Set([
  ...SOURCE_EXTENSIONS,
  ".bash",
  ".env",
  ".py",
  ".sh",
  ".toml",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".md",
  ".txt",
  ".sql",
  ".zsh",
]);
const GENERATED_DIRECTORIES = new Set([
  ".git",
  ".next",
  ".turbo",
  ".venv",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "node_modules",
]);

const EXPECTED_RUNTIME_IMPORTERS = [
  "actions/field-reviews.ts",
  "actions/members.ts",
  "app/(app)/projects/[id]/analyze/assignments/page.tsx",
  "app/(app)/projects/[id]/config/members/page.tsx",
  "lib/auth/clerk-sync.ts",
  "lib/auth/index.ts",
  // A RLS esconde de cada pessoa as decisões das outras, e a fila precisa de
  // todas para não devolver campo já decidido; elas ficam no servidor.
  "lib/server/auto-review-queue.ts",
  // Pós-envio da codificação: conclui a comparação de outra pessoa quando a
  // divergência acabou; a RLS de quem codifica não alcança a tarefa dela.
  "lib/server/coding-effects.ts",
  // O bucket dos PDFs não tem policy de DELETE, para ninguém tirar o arquivo de
  // um documento que ainda existe; quem apaga é o servidor (#1100).
  "lib/server/document-pdfs.ts",
  // Quem respondeu de novo a pergunta alterada não alcança, pela RLS, a tarefa de
  // quem compara o documento, que é recalculada depois do envio (#1128).
  "lib/server/reopened-answer-effects.ts",
  // Propagação pós-commit da equivalência de valor: ressincroniza os
  // documentos do projeto com os mesmos valores; a RLS de quem clicou não
  // alcança assignments nem contestações de peers, e a mudança já foi
  // autorizada pela RPC que a gravou.
  "lib/server/value-equivalence-effects.ts",
];

// Cada arquivo passa pelo parser uma única vez por execução. O teste de
// caminho runtime faz uma busca no grafo a partir de cada módulo "use client"
// (mais de 200) e consulta a diretiva de cada nó visitado; sem o cache, cada
// visita refazia o parse do arquivo, e o teste somava milhares de parses
// síncronos, que passavam dos 5 s com a máquina carregada. O cache guarda a
// árvore, então quem a consulta não pode mutá-la.
const parsedSources = new Map<string, ts.SourceFile>();

function parse(file: string): ts.SourceFile {
  const cached = parsedSources.get(file);
  if (cached) return cached;
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  parsedSources.set(file, source);
  return source;
}

function parseText(source: string): ts.SourceFile {
  return ts.createSourceFile(
    "fixture.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
}

function hasDirective(
  source: ts.SourceFile,
  directive: "use client" | "use server",
): boolean {
  for (const statement of source.statements) {
    if (
      !ts.isExpressionStatement(statement) ||
      !ts.isStringLiteral(statement.expression)
    ) {
      return false;
    }
    if (statement.expression.text === directive) return true;
  }
  return false;
}

function isClientModule(source: ts.SourceFile): boolean {
  return hasDirective(source, "use client");
}

function isServerActionModule(source: ts.SourceFile): boolean {
  return hasDirective(source, "use server");
}

function hasSideEffectImport(
  source: ts.SourceFile,
  specifier: string,
): boolean {
  return source.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      statement.importClause === undefined &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === specifier,
  );
}

function importClauseHasRuntimeValue(
  clause: ts.ImportClause | undefined,
): boolean {
  if (!clause) return true;
  if (clause.isTypeOnly) return false;
  if (clause.name) return true;
  if (!clause.namedBindings || ts.isNamespaceImport(clause.namedBindings)) {
    return true;
  }
  return clause.namedBindings.elements.some((element) => !element.isTypeOnly);
}

function importDeclarationSpecifier(
  statement: ts.ImportDeclaration,
): string | null {
  if (!ts.isStringLiteral(statement.moduleSpecifier)) return null;
  return importClauseHasRuntimeValue(statement.importClause)
    ? statement.moduleSpecifier.text
    : null;
}

function exportDeclarationSpecifier(
  statement: ts.ExportDeclaration,
): string | null {
  if (statement.isTypeOnly || !statement.moduleSpecifier) return null;
  return ts.isStringLiteral(statement.moduleSpecifier)
    ? statement.moduleSpecifier.text
    : null;
}

function runtimeDeclarationSpecifier(statement: ts.Statement): string | null {
  if (ts.isImportDeclaration(statement)) {
    return importDeclarationSpecifier(statement);
  }
  if (ts.isExportDeclaration(statement)) {
    return exportDeclarationSpecifier(statement);
  }
  return null;
}

function presentSpecifier(specifier: string | null): string[] {
  return specifier ? [specifier] : [];
}

// O grafo runtime cobre apenas import/export estáticos — os únicos padrões que o
// código de produção usa. Um `import(variável)` para o módulo admin passaria por
// aqui sem ser visto, mas `import "server-only"` em admin.ts faz o build Next
// falhar nesse caso, que é a defesa canônica contra vazamento a Client Component.
function runtimeImportSpecifiers(source: ts.SourceFile): string[] {
  return source.statements.flatMap((statement) =>
    presentSpecifier(runtimeDeclarationSpecifier(statement)),
  );
}

function resolveInternalImport(
  importer: string,
  specifier: string,
): string | null {
  let base: string;
  if (specifier.startsWith("@/")) {
    base = path.join(SRC_ROOT, specifier.slice(2));
  } else if (specifier.startsWith(".")) {
    base = path.resolve(path.dirname(importer), specifier);
  } else {
    return null;
  }

  const candidates = [
    base,
    ...SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...SOURCE_EXTENSIONS.map((extension) =>
      path.join(base, `index${extension}`),
    ),
  ];
  return (
    candidates.find(
      (candidate) =>
        fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
    ) ?? null
  );
}

function importGraph(files: string[]): Map<string, string[]> {
  return new Map(
    files.map((file) => [
      file,
      runtimeImportSpecifiers(parse(file)).flatMap((specifier) => {
        const resolved = resolveInternalImport(file, specifier);
        return resolved ? [resolved] : [];
      }),
    ]),
  );
}

function pathToTarget(
  graph: Map<string, string[]>,
  start: string,
  target: string,
): string[] | null {
  const queue: string[][] = [[start]];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const currentPath = queue.shift()!;
    const current = currentPath.at(-1)!;
    if (current === target) return currentPath;
    if (visited.has(current)) continue;
    visited.add(current);
    // Importar uma Server Action em um Client Component cria um proxy de rede;
    // o corpo e suas dependências não entram no bundle do navegador.
    if (current !== start && isServerActionModule(parse(current))) continue;
    for (const dependency of graph.get(current) ?? []) {
      queue.push([...currentPath, dependency]);
    }
  }
  return null;
}

function relative(file: string): string {
  return path.relative(SRC_ROOT, file).split(path.sep).join("/");
}

function isVersionableEnvTemplate(name: string): boolean {
  return (
    name.startsWith(".env") &&
    [".example", ".sample", ".template"].some((suffix) => name.endsWith(suffix))
  );
}

function shouldScanSecurityFile(name: string): boolean {
  // Nunca ler arquivos locais de secrets. Exemplos/templates versionáveis
  // continuam cobertos, assim como scripts e configs sem extensão.
  if (name.startsWith(".env")) return isVersionableEnvTemplate(name);
  return (
    name.startsWith("Dockerfile") ||
    name === "Makefile" ||
    name === "Procfile" ||
    SECURITY_TEXT_EXTENSIONS.has(path.extname(name))
  );
}

// A varredura cobre o que o git enxerga: arquivos versionados e arquivos novos
// que não estão no .gitignore, porque são esses que podem chegar a um commit.
// Percorrer o diretório inteiro lia também o que é local e ignorado (outras
// worktrees, saídas de investigação, backups de dados): no checkout principal
// eram milhares de arquivos e centenas de MB, o custo do teste crescia com o
// que havia na máquina e o teste estourava os 5 s com a suíte disputando a CPU.
// Um secret gravado num arquivo ignorado não é versionado, e o .env.local, que
// o .gitignore cobre, nunca foi lido. Um repositório aninhado aparece como
// diretório ("x/") e fica de fora, como as worktrees.
function securityTextFiles(root: string): string[] {
  // Sem esta conferência, um checkout sem .git aninhado em outro repositório
  // seria listado pelo repositório de fora, que pode ignorar a árvore toda, e
  // a varredura passaria sem ler nada.
  const toplevel = runGit(["rev-parse", "--show-toplevel"], root).trim();
  if (fs.realpathSync(toplevel) !== fs.realpathSync(root)) {
    throw new Error(`a varredura precisa da raiz do repositório git, e ${root} está dentro de ${toplevel}`);
  }
  const listed = runGit(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root)
    .split("\0")
    .filter((entry) => entry !== "" && !entry.endsWith("/"));
  return listed
    .filter(
      (entry) =>
        !entry.split("/").some((part) => GENERATED_DIRECTORIES.has(part)) &&
        shouldScanSecurityFile(path.posix.basename(entry)),
    )
    .map((entry) => path.join(root, entry))
    // Versionado e apagado na árvore de trabalho continua no índice.
    .filter((file) => fs.existsSync(file));
}

function repoRelative(file: string): string {
  return path.relative(REPO_ROOT, file).split(path.sep).join("/");
}

function countAdminFactoryCalls(files: string[]): number {
  let count = 0;
  for (const file of files) {
    function visit(node: ts.Node): void {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "createSupabaseAdmin"
      ) {
        count += 1;
      }
      ts.forEachChild(node, visit);
    }
    visit(parse(file));
  }
  return count;
}

function publicSecretNames(source: string): string[] {
  const forbiddenPublicSecret = new RegExp(
    [
      "NEXT_PUBLIC_",
      "[A-Z0-9_]*",
      "(?:SERVICE_ROLE|SERVICE_KEY|ADMIN_KEY|SECRET)",
      "[A-Z0-9_]*",
    ].join(""),
    "gi",
  );
  return source.match(forbiddenPublicSecret) ?? [];
}

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/lib/supabase/admin");
}, 30_000);

describe("fronteira do Supabase admin client", () => {
  // Grafo e contagem saem da coleta, que não tem timeout: o percurso da AST de
  // todo `src/` dentro de um caso chegou a 1,7 s com a suíte sob carga.
  const files = productionSourceFiles();
  const graph = importGraph(files);
  const adminFactoryCalls = countAdminFactoryCalls(files);

  it("mantém um import compilável de server-only", () => {
    expect(hasSideEffectImport(parse(ADMIN_FILE), "server-only")).toBe(true);
  });

  it("falha em runtime antes de criar client quando URL ou secret faltam", async () => {
    const previousUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const { createSupabaseAdmin } = await import("@/lib/supabase/admin");

    try {
      mockedCreateClient.mockClear();
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      expect(() => createSupabaseAdmin()).toThrow(
        "Supabase admin client requires",
      );

      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
      expect(() => createSupabaseAdmin()).toThrow(
        "Supabase admin client requires",
      );
      expect(mockedCreateClient).not.toHaveBeenCalled();
    } finally {
      if (previousUrl === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = previousUrl;
      if (previousKey === undefined)
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
    }
  });

  it("só reconhece use client/use server no directive prologue", () => {
    expect(
      isClientModule(parseText('"use strict"; "use client"; export {};')),
    ).toBe(true);
    expect(isClientModule(parseText('const value = 1; "use client";'))).toBe(
      false,
    );
    expect(isServerActionModule(parseText('"use server"; export {};'))).toBe(
      true,
    );
    expect(isServerActionModule(parseText('export {}; "use server";'))).toBe(
      false,
    );
  });

  it("distingue import runtime de import type no grafo", () => {
    const specifiers = runtimeImportSpecifiers(
      parseText(`
      import { createSupabaseAdmin } from "@/lib/supabase/admin";
      export { helper } from "@/lib/helper";
      import type { Safe } from "@/safe-type";
      export type { Shape } from "@/shape";
    `),
    );
    expect(specifiers).toEqual(["@/lib/supabase/admin", "@/lib/helper"]);
  });

  it("não permite caminho de import runtime partindo de use client", () => {
    const leaks = files.flatMap((file) => {
      if (!isClientModule(parse(file))) return [];
      const found = pathToTarget(graph, file, ADMIN_FILE);
      return found ? [found.map(relative).join(" -> ")] : [];
    });
    expect(leaks).toEqual([]);
  });

  it("mantém o inventário de importadores runtime explícito", () => {
    const importers = files
      .filter((file) => graph.get(file)?.includes(ADMIN_FILE))
      .map(relative)
      .toSorted();
    expect(importers).toEqual(EXPECTED_RUNTIME_IMPORTERS);
    // A RPC atômica set_member_arbitration_permission absorveu
    // releaseArbitrationsFromUser no banco (#433).
    // A #545 acrescenta 1: o sync documento-wide pós-unmark precisa alcançar
    // assignments de peers, fora da RLS do chamador. A #648 tira 2: vincular
    // e-mail e unificar membros saíram do app. O fim do gatilho
    // automático de comparação tira 2.
    // A #1100 acrescenta 1: apagar o PDF junto com o documento.
    expect(adminFactoryCalls).toBe(17);
  });

  it("varre o que o git enxerga e deixa de fora o ignorado", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "varredura-"));
    // Um GIT_DIR herdado, como o do pre-push, aponta para outro repositório:
    // nenhuma chamada pode alcançá-lo.
    const decoy = fs.mkdtempSync(path.join(os.tmpdir(), "isca-"));
    runGit(["init", "-q"], decoy);
    const decoyConfig = fs.readFileSync(path.join(decoy, ".git/config"), "utf8");
    vi.stubEnv("GIT_DIR", path.join(decoy, ".git"));
    try {
      runGit(["init", "-q"], root);
      fs.writeFileSync(path.join(root, ".gitignore"), "local/\n.env.local\n");
      for (const name of ["versionado.ts", "novo.ts", "local/saida.json", ".env.local", ".env.example", "node_modules/pacote/index.js", "apagado.ts", "imagem.png"]) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), "");
      }
      runGit(["add", "versionado.ts", "apagado.ts", ".env.example"], root);
      fs.rmSync(path.join(root, "apagado.ts"));

      const scanned = securityTextFiles(root).map((file) => path.relative(root, file)).sort();

      expect(scanned).toEqual([".env.example", "novo.ts", "versionado.ts"]);
      expect(fs.readFileSync(path.join(decoy, ".git/config"), "utf8")).toBe(decoyConfig);
      expect(fs.existsSync(path.join(decoy, ".git/index"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(decoy, { recursive: true, force: true });
    }
    // São vários processos `git` em sequência: numa máquina de CI lenta, a espera
    // por eles passou dos 5 s padrão.
  }, 30_000);

  it("não aceita nenhum nome público com marcador de secret", () => {
    const scannedFiles = securityTextFiles(REPO_ROOT);
    const violations = scannedFiles.flatMap((file) => {
      const matches = publicSecretNames(fs.readFileSync(file, "utf8"));
      return matches.map((name) => `${repoRelative(file)}: ${name}`);
    });

    expect(violations).toEqual([]);
    expect(scannedFiles).toContain(
      path.join(REPO_ROOT, "backend/.env.example"),
    );
    const unsafeName = [
      "NEXT",
      "PUBLIC",
      "supabase",
      "service",
      "role",
      "key",
    ].join("_");
    expect(publicSecretNames(unsafeName)).toEqual([unsafeName]);
  });

  it("mantém a leitura do secret do runtime Next em um único módulo", () => {
    const secretName = ["SUPABASE", "SERVICE", "ROLE", "KEY"].join("_");
    const secretReaders = files.filter((file) =>
      fs.readFileSync(file, "utf8").includes(secretName),
    );

    expect(secretReaders.map(relative)).toEqual(["lib/supabase/admin.ts"]);
  });
});
