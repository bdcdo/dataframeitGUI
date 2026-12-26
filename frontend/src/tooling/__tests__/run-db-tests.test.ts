import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

// Relatório do scripts/run-db-tests.sh, o runner do `test:db` que o hook
// db-tests e o database-tests.yml chamam. O Supabase é falso: o `docker` aceita
// toda suíte por psql e o `npx supabase test db` toda pgTAP, menos os arquivos
// listados em FAKE_FAIL_FILES, que imprimem 30 linhas numeradas e saem com 3.
// O `uv` do contrato dos writes de llm_runs sai com 0. As suítes são as do
// disco, então a guarda de drift do runner também roda.

const frontend = fileURLToPath(new URL("../../../", import.meta.url));
const runner = path.join(frontend, "scripts/run-db-tests.sh");
const suite = (name: string) => path.join(frontend, "supabase/tests", `${name}.test.sql`);

// Sai com 3 e 30 linhas numeradas se o arquivo de suíte, achado pelo teste
// `$1 "$file"`, está em FAKE_FAIL_FILES.
const failIfListed = (test: string) => `IFS=: read -ra failing <<<"$FAKE_FAIL_FILES"
for file in "\${failing[@]}"; do
  if ${test} "$file"; then
    for i in $(seq 30); do echo "linha $i de $(basename "$file")"; done
    exit 3
  fi
done`;

const fakes: Record<string, string> = {
  docker: `#!/usr/bin/env bash
case "$1" in
  inspect)
    case "$*" in
      *State.Running*) echo true ;;
      *NetworkSettings.Ports*) echo 54322 ;;
      *Networks*) echo 172.17.0.2 ;;
    esac ;;
  exec)
    if [[ "$*" == *server_version_num* ]]; then echo "\${FAKE_PG_MAJOR:-17}"; exit 0; fi
    # Leitura dos privilégios (guarda 5): FAKE_LOST_GRANT some na segunda.
    if [[ "$*" == *has_table_privilege* ]]; then
      echo "documents authenticated SELECT"
      [[ -z "\${FAKE_LOST_GRANT:-}" || -e "$FAKE_BIN/grants-read" ]] || echo "$FAKE_LOST_GRANT"
      touch "$FAKE_BIN/grants-read"
      exit 0
    fi
    input="$(mktemp "$FAKE_BIN/input.XXXXXX")" || exit 1
    cat >"$input"
    # Cada chamada registra no log o usuário (-U), se o preâmbulo do dblink
    # veio por -c, e a primeira linha da suíte que entrou por stdin.
    user="$(printf '%s\n' "$@" | grep -A1 -x -- -U | tail -1)"
    preamble="$(printf '%s\n' "$@" | grep -c "pg_temp.self_dblink_connstr")"
    echo "$user $preamble $(head -1 "$input")" >>"$FAKE_BIN/psql.log"
    same_sql() { cmp -s "$input" "$1"; }
    ${failIfListed("same_sql")} ;;
  *) echo "docker inesperado: $*" >&2; exit 64 ;;
esac
`,
  npx: `#!/usr/bin/env bash
case "$*" in
  "vitest run --config vitest.db.config.ts") exit "\${FAKE_VITEST_EXIT:-0}" ;;
  "supabase status -o env") printf 'API_URL="http://127.0.0.1:54321"\\nSERVICE_ROLE_KEY="chave"\\n' ;;
  "supabase test db "*)
    echo "$*" >>"$FAKE_BIN/npx.log"
    suite="$4"
    same_suite() { [[ $suite -ef "$1" ]]; }
    ${failIfListed("same_suite")} ;;
  *) echo "npx inesperado: $*" >&2; exit 64 ;;
esac
`,
  uv: "#!/usr/bin/env bash\nexit 0\n",
  // Registra a chamada e imprime FAKE_GH_STATE. Sem ele, falha como o gh sem
  // rede; com NOTFOUND, como o gh diante de um número que não existe.
  gh: `#!/usr/bin/env bash
echo "$*" >>"$FAKE_BIN/gh.log"
case "\${FAKE_GH_STATE:-}" in
  "") echo "error connecting to api.github.com" >&2; exit 1 ;;
  NOTFOUND) echo "GraphQL: Could not resolve to an issue or pull request with the number of 123. (repository.issue)" >&2; exit 1 ;;
  *) echo "$FAKE_GH_STATE" ;;
esac
`,
};

function makeBin(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-db-tests-"));
  for (const [name, content] of Object.entries(fakes)) {
    fs.writeFileSync(path.join(dir, name), content, { mode: 0o755 });
  }
  return dir;
}

let bin: string;

// As linhas que um fake registrou em FAKE_BIN/<name>; nenhuma se não foi chamado.
function fakeCalls(name: string, dir = bin): string[] {
  const log = path.join(dir, name);
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
}

beforeEach(() => {
  bin = makeBin();
});

afterEach(() => {
  fs.rmSync(bin, { recursive: true, force: true });
});

// O runner de verdade, com um subprocesso por suíte. Os casos pedem só as
// suítes que conferem; a varredura inteira roda uma vez, no beforeAll abaixo.
// O teto do spawn segura um runner pendurado, que o timeout do Vitest não
// interrompe num teste síncrono.
const RUNNER_TIMEOUT_MS = 60_000;

function run(
  failing: string[],
  env: Record<string, string> = {},
  suites: string[] = [],
  { dir = bin, script = runner }: { dir?: string; script?: string } = {},
) {
  // O próprio CI define GITHUB_ACTIONS; aqui só o caso que o pede o tem.
  return spawnSync("/bin/bash", [script, ...suites], {
    env: { ...process.env, GITHUB_ACTIONS: "", PATH: `${dir}:${process.env.PATH}`, FAKE_BIN: dir, FAKE_FAIL_FILES: failing.map(suite).join(":"), ...env },
    encoding: "utf8",
    timeout: RUNNER_TIMEOUT_MS,
  });
}


// A varredura inteira, sem falha, uma vez para os casos que a conferem.
let sweep: { status: number | null; stdout: string; stderr: string; log: string; npx: string[] };

beforeAll(() => {
  const dir = makeBin();
  try {
    // Sem SUPABASE_DB_NAME/CONTAINER do ambiente, a pgTAP vai à pilha local.
    const { status, stdout, stderr, error } = run([], { SUPABASE_DB_NAME: "", SUPABASE_DB_CONTAINER: "" }, [], { dir });
    if (error) throw error;
    const logPath = path.join(dir, "psql.log");
    const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    sweep = { status, stdout, stderr, log, npx: fakeCalls("npx.log", dir) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, RUNNER_TIMEOUT_MS);

describe("run-db-tests.sh", () => {
  it("recusa banco local de outra versão maior que a da produção", () => {
    const result = run([], { FAKE_PG_MAJOR: "15" }, ["rls_audit"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("o banco local é Postgres '15' e a produção é 17");
    expect(fakeCalls("psql.log")).toEqual([]);
  });

  it("fixa a mesma versão maior do Postgres no config.toml e no pin", () => {
    const config = fs.readFileSync(path.join(frontend, "supabase/config.toml"), "utf8");
    const pin = fs.readFileSync(path.join(frontend, "scripts/pin-supabase-versions.sh"), "utf8");
    const major = /^major_version = (\d+)$/m.exec(config)?.[1];
    expect(major).toBeDefined();
    expect(/^POSTGRES_VERSION="(\d+)\./m.exec(pin)?.[1]).toBe(major);
  });

  it("sem falha, aprova a varredura inteira", () => {
    expect(sweep.status, sweep.stderr || sweep.stdout).toBe(0);
    expect(sweep.stdout).toContain("OK: todas as suítes de gate passaram.");
    expect(sweep.stdout).toContain("RED*(conhecida)=0");
    expect(sweep.stdout).toContain("  PASS  frontend_integration");
  });

  it("propaga a falha da integração das Server Actions", () => {
    const result = run([], { FAKE_VITEST_EXIT: "1" }, ["frontend_integration"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("  FAIL  frontend_integration");
  });

  // value_equivalences saiu de KNOWN_RED (#913): conecta como supabase_admin,
  // a única que não usa postgres, e a falha dela reprova.
  it("value_equivalences é gate e conecta como supabase_admin", () => {
    const { status, stdout } = run(["value_equivalences"], {}, ["value_equivalences"]);
    expect(stdout).toContain("  FAIL  value_equivalences");
    expect(status).toBe(1);
    // Na varredura inteira, a única conexão de supabase_admin é a da suíte com
    // a diretiva.
    const calls = sweep.log.trim().split("\n");
    const directive = fs.readFileSync(suite("value_equivalences"), "utf8").split("\n")[0];
    expect(directive).toBe("-- @test-role: supabase_admin");
    expect(calls.filter((line) => line.startsWith("supabase_admin "))).toEqual([
      `supabase_admin 1 ${directive}`,
    ]);
    expect(calls.filter((line) => !/^(postgres|supabase_admin) /.test(line))).toEqual([]);
  });

  // O connstr do dblink das suítes concorrentes vem do preâmbulo, por -c, na
  // mesma sessão e antes da suíte (supabase/tests/lib/self_dblink.sql); a suíte
  // entra inteira por stdin.
  it("toda suíte psql recebe o preâmbulo do dblink por -c e a suíte por stdin", () => {
    const calls = sweep.log.trim().split("\n").map((line) => line.split(" "));
    const dir = path.join(frontend, "supabase/tests");
    const suites = fs.readdirSync(dir).filter((name) => name.endsWith(".test.sql"));
    const firstLines = new Set(
      suites.map((name) => fs.readFileSync(path.join(dir, name), "utf8").split("\n")[0]),
    );
    // Todas menos as duas pgTAP, que rodam por `supabase test db`.
    expect(calls).toHaveLength(suites.length - 2);
    for (const [, preamble, ...firstLine] of calls) {
      expect(preamble).toBe("1");
      expect(firstLines.has(firstLine.join(" "))).toBe(true);
    }
  });

  it("com nomes, roda só as suítes pedidas; nome desconhecido é erro", () => {
    const only = run([], {}, ["rls_audit", "responses_llm_actor_integrity", "rls_audit"]);
    expect(only.status).toBe(0);
    expect(only.stdout).toContain("  PASS  rls_audit");
    expect(only.stdout).toContain("  PASS  responses_llm_actor_integrity");
    expect(only.stdout).toMatch(/PASS=2 {2}FAIL\(gate\)=0/);
    expect(only.stdout).not.toContain("backend_integration");
    expect(only.stdout).not.toContain("frontend_integration");
    expect(only.stdout).toContain("OK: as suítes pedidas passaram (execução parcial).");

    const unknown = run([], {}, ["nao_existe"]);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("suíte desconhecida: nao_existe");
    expect(run([], {}, [""]).status).toBe(2);
    expect(run([], {}, ["rls_*"]).status).toBe(2);
  });

  // A CLI 3.x mira a pilha local sem alvo e pede --yes a todo --remote, mesmo
  // de loopback; --local e --db-url são da 2.x.
  it("pgTAP vai à pilha local sem alvo e a outro banco por --remote com --yes", () => {
    expect(sweep.npx).toEqual([
      expect.stringMatching(/^supabase test db \S+\/responses_llm_actor_integrity\.test\.sql$/),
      expect.stringMatching(/^supabase test db \S+\/response_references_document_scoped\.test\.sql$/),
    ]);

    const other = run([], { SUPABASE_DB_NAME: "outro" }, ["responses_llm_actor_integrity"]);
    expect(other.status, other.stderr || other.stdout).toBe(0);
    expect(fakeCalls("npx.log")).toEqual([
      expect.stringMatching(
        /^supabase test db \S+\/responses_llm_actor_integrity\.test\.sql --remote=postgresql:\/\/postgres@127\.0\.0\.1:54322\/outro --yes$/,
      ),
    ]);
  });

  it("reprova a suíte de gate que falha, com a cauda da saída", () => {
    // schema_revision_serialization saiu de KNOWN_RED (#572): a falha dela reprova.
    const failing = ["rls_audit", "schema_revision_serialization"];
    const { status, stdout } = run(failing, {}, failing);
    expect(status).toBe(1);
    expect(stdout).toContain("  FAIL  rls_audit");
    expect(stdout).toContain("  FAIL  schema_revision_serialization");
    expect(stdout).toContain("linha 30 de rls_audit.test.sql");
    expect(stdout).not.toContain("linha 1 de rls_audit.test.sql\n");
    expect(stdout).not.toContain("::group::");
  });

  // As suítes concorrentes commitam na pilha que o app também usa: um
  // REVOKE no teardown de uma delas deixava `projects` em 403 (#735).
  it("reprova quando as suítes tiram um privilégio dos papéis da API", () => {
    const { status, stdout, stderr } = run([], { FAKE_LOST_GRANT: "projects authenticated SELECT" }, ["rls_audit"]);
    expect(stdout).toContain("  PASS  rls_audit");
    expect(stderr).toContain("PRIVILÉGIO PERDIDO");
    expect(stderr).toContain("   - projects authenticated SELECT");
    expect(stderr).not.toContain("documents authenticated SELECT");
    expect(status).toBe(1);
  });

  // O workflow roda tudo num passo só. O passo por suíte de antes mostrava a
  // saída inteira de cada uma e, num travamento, qual suíte estava rodando.
  it("no GitHub Actions abre um grupo por suíte, antes de rodá-la, com a saída inteira", () => {
    const { status, stdout } = run(
      ["rls_audit", "responses_llm_actor_integrity"],
      { GITHUB_ACTIONS: "true" },
      ["rls_audit", "responses_llm_actor_integrity", "value_equivalences", "backend_integration"],
    );
    expect(status).toBe(1);
    for (const failed of ["rls_audit", "responses_llm_actor_integrity"]) {
      const start = stdout.indexOf(`::group::${failed}\n`);
      expect(start).toBeGreaterThanOrEqual(0);
      const group = stdout.slice(start, stdout.indexOf("::endgroup::", start));
      expect(group).toContain(`\nlinha 1 de ${failed}.test.sql\n`);
      expect(group).toMatch(new RegExp(`linha 30 de ${failed}\\.test\\.sql\\n$`));
      expect(stdout.slice(start)).toContain(`::endgroup::\n  FAIL  ${failed}`);
      expect(stdout).toContain(`::error title=Suíte do banco ${failed}::`);
    }
    expect(stdout).toContain("::group::backend_integration\n");
    expect(stdout).toContain("::group::value_equivalences\n");
    expect(stdout).not.toContain("::error title=Suíte do banco value_equivalences");
    // A saída inteira já está no grupo: a cauda não se repete.
    expect(stdout).not.toContain("saída (cauda)");
  });

  // Guarda 4 (#650): KNOWN_RED está vazia na main, então o caso roda uma cópia
  // do runner com rls_audit movida de GATE_SUITES para KNOWN_RED, ao lado de
  // links para os outros scripts e para supabase/.
  describe("classificação das suítes e issues de KNOWN_RED", () => {
    let root: string;

    // Escreve a cópia do runner com rls_audit em KNOWN_RED e devolve o caminho.
    function writePatchedRunner(ref: string): string {
      const source = fs.readFileSync(runner, "utf8");
      const patched = source
        .replace("KNOWN_RED=()", `KNOWN_RED=("rls_audit:${ref}")`)
        .replace(/^  rls_audit\n/m, "");
      // Se o runner mudar e as trocas não pegarem, o caso falha em vez de
      // conferir o runner sem a entrada.
      expect(patched).toContain(`"rls_audit:${ref}"`);
      expect(patched.split("\n")).not.toContain("  rls_audit");
      const script = path.join(root, "scripts/run-db-tests.sh");
      fs.writeFileSync(script, patched);
      return script;
    }

    function runWithKnownRed(ref: string, ghState: string, env: Record<string, string> = {}) {
      return run(["rls_audit"], { FAKE_GH_STATE: ghState, ...env }, ["rls_audit"], {
        script: writePatchedRunner(ref),
      });
    }

    const ghCalls = () => fakeCalls("gh.log");
    const suitesRan = () => fs.existsSync(path.join(bin, "psql.log"));

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "run-db-tests-root-"));
      fs.mkdirSync(path.join(root, "scripts"));
      fs.symlinkSync(path.join(frontend, "supabase"), path.join(root, "supabase"));
      for (const name of ["run-sql-test.sh", "run-backend-integration.sh"]) {
        fs.symlinkSync(path.join(frontend, "scripts", name), path.join(root, "scripts", name));
      }
    });

    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    it("reprova divergências nos dois sentidos antes de consultar issues ou rodar suítes", () => {
      const script = writePatchedRunner("#123");
      fs.writeFileSync(script, fs.readFileSync(script, "utf8").replace("rls_audit:#123", "ausente:#123"));
      const result = run([], {}, [], { script });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("não classificada no runner: rls_audit");
      expect(result.stderr).toContain("listada mas ausente no disco: ausente");
      expect(ghCalls()).toEqual([]);
      expect(suitesRan()).toBe(false);
    });

    it("com a issue aberta, a suíte vermelha é reportada sem reprovar", () => {
      const { status, stdout } = runWithKnownRed("#123", "OPEN");
      expect(ghCalls()).toEqual(["issue view 123 --repo bdcdo/dataframeitGUI --json state -q .state"]);
      expect(stdout).toContain("  RED*  rls_audit (conhecida, #123)");
      expect(status).toBe(0);
    });

    it("reprova quando a suíte conhecida passa e exige promoção", () => {
      const result = run([], { FAKE_GH_STATE: "OPEN" }, ["rls_audit"], { script: writePatchedRunner("#123") });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("VERDE rls_audit (era conhecida-vermelha #123");
      expect(result.stderr).toContain("PROMOVER: rls_audit");
    });

    it("com a issue fechada, reprova antes de rodar qualquer suíte", () => {
      const { status, stderr } = runWithKnownRed("#123", "CLOSED");
      expect(stderr).toContain("KNOWN_RED sem issue aberta");
      expect(stderr).toContain("rls_audit: #123 está CLOSED");
      expect(suitesRan()).toBe(false);
      expect(status).toBe(1);
    });

    it("entrada sem #N reprova sem consultar o GitHub", () => {
      const { status, stderr } = runWithKnownRed("consertar depois", "OPEN");
      expect(stderr).toContain("rls_audit: 'consertar depois' não é referência de issue (#N)");
      expect(ghCalls()).toEqual([]);
      expect(suitesRan()).toBe(false);
      expect(status).toBe(1);
    });

    it("com a issue inexistente, reprova", () => {
      const { status, stderr } = runWithKnownRed("#123", "NOTFOUND");
      expect(stderr).toContain("rls_audit: #123 não existe em bdcdo/dataframeitGUI");
      expect(suitesRan()).toBe(false);
      expect(status).toBe(1);
    });

    it("fora do CI, sem rede ou login, avisa e segue (fail-open)", () => {
      const { status, stdout, stderr } = runWithKnownRed("#123", "");
      expect(ghCalls()).toHaveLength(1);
      expect(stderr).toContain("aviso: não deu para conferir #123 de rls_audit no GitHub");
      expect(stdout).toContain("  RED*  rls_audit (conhecida, #123)");
      expect(status).toBe(0);
    });

    it("no CI, a consulta que falha reprova", () => {
      const { status, stderr } = runWithKnownRed("#123", "", { GITHUB_ACTIONS: "true" });
      expect(stderr).toContain(
        "rls_audit: não deu para conferir #123 no GitHub: error connecting to api.github.com",
      );
      expect(suitesRan()).toBe(false);
      expect(status).toBe(1);
    });

    it("nome de suíte desconhecido é erro antes de consultar o GitHub", () => {
      const typo = run([], {}, ["rls_audt"], { script: writePatchedRunner("#123") });
      expect(typo.status).toBe(2);
      expect(ghCalls()).toEqual([]);
    });
  });
});
