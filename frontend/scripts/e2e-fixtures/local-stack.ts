import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isLocalSupabase } from "./local-supabase";

// A pilha local do Supabase vista pelo e2e: endereço e chaves, migrations em
// dia e o PostgREST aceitando o token do Clerk.

// O mesmo container do run-sql-test.sh.
const DB_CONTAINER = process.env.SUPABASE_DB_CONTAINER ?? "supabase_db_frontend";
const REST_CONTAINER = DB_CONTAINER.replace("supabase_db_", "supabase_rest_");

export interface LocalSupabase {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
}

type Jwks = { keys: Record<string, unknown>[] };

function run(command: string, args: string[], input?: string): string {
  return execFileSync(command, args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
}

function psql(sql: string): string {
  return run("docker", ["exec", "-i", DB_CONTAINER, "psql", "-U", "postgres", "-qAt", "-v", "ON_ERROR_STOP=1"], sql);
}

export function readLocalSupabase(frontendDirectory: string): LocalSupabase {
  let status: Record<string, string>;
  try {
    status = JSON.parse(
      execFileSync(join(frontendDirectory, "node_modules/.bin/supabase"), ["status", "-o", "json"], {
        cwd: frontendDirectory,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, SUPABASE_NO_KEYRING: "1" },
      }),
    );
  } catch (cause) {
    throw new Error("O Supabase local não respondeu. Suba-o com `npx supabase start` (em frontend/)", { cause });
  }
  const { API_URL: url, ANON_KEY: anonKey, SERVICE_ROLE_KEY: serviceRoleKey } = status;
  if (!url || !anonKey || !serviceRoleKey) {
    throw new Error("`supabase status` não trouxe API_URL, ANON_KEY e SERVICE_ROLE_KEY: a pilha local está incompleta");
  }
  if (!isLocalSupabase(url)) throw new Error(`\`supabase status\` devolveu um endereço que não é local: ${url}`);
  return { url, anonKey, serviceRoleKey };
}

/** O que separa as migrations da branch das que o banco registrou. */
export function migrationDrift(files: readonly string[], applied: readonly string[]) {
  const inBranch = new Set(files.flatMap((name) => /^(\d+)_.*\.sql$/.exec(name)?.[1] ?? []));
  const inDatabase = new Set(applied);
  return { pending: [...inBranch.difference(inDatabase)], foreign: [...inDatabase.difference(inBranch)] };
}

/**
 * O e2e testa o código da branch contra o schema da branch. Falha em vez de
 * migrar: a pilha é compartilhada entre worktrees, e quem decide mudar o
 * schema dela é quem está rodando.
 */
export function assertMigrationsMatch(frontendDirectory: string): void {
  const applied = psql("SELECT version FROM supabase_migrations.schema_migrations ORDER BY version").split("\n").filter(Boolean);
  const { pending, foreign } = migrationDrift(readdirSync(join(frontendDirectory, "supabase/migrations")), applied);
  if (foreign.length > 0) {
    throw new Error(
      `O banco local tem migrations que não são desta branch (${foreign.join(", ")}). ` +
        "Refaça-o com `npx supabase db reset --no-seed`, que apaga os dados locais",
    );
  }
  if (pending.length > 0) {
    throw new Error(`O banco local está sem migrations desta branch (${pending.join(", ")}). Aplique-as com \`npx supabase migration up\``);
  }
}

/**
 * Faz o PostgREST local aceitar os tokens da instância Clerk, além das chaves
 * locais que ele já aceita.
 *
 * Pela configuração no banco (`pgrst.jwt_secret` no papel do PostgREST), e não
 * por `[auth.third_party.clerk]` no config.toml: a seção fixaria uma instância
 * no repositório, faria todo `supabase start` (o do test:db também) depender da
 * rede do Clerk, e só valeria reiniciando uma pilha que outra worktree pode
 * estar usando. As chaves locais saem do container, e não da configuração
 * anterior do banco, para que trocar de instância não acumule chaves.
 */
export async function trustClerkTokens(frontendApi: string): Promise<void> {
  const response = await fetch(`https://${frontendApi}/.well-known/jwks.json`);
  if (!response.ok) throw new Error(`JWKS de ${frontendApi}: HTTP ${response.status}`);
  const clerk = (await response.json()) as Jwks;
  const environment = run("docker", ["inspect", REST_CONTAINER, "--format", "{{range .Config.Env}}{{println .}}{{end}}"]);
  const local = /^PGRST_JWT_SECRET=(\{.*\})$/m.exec(environment)?.[1];
  if (!local) throw new Error(`${REST_CONTAINER} sem PGRST_JWT_SECRET em JWKS: atualize a pilha local com \`npx supabase stop && npx supabase start\``);
  psql(jwtSecretSql({ keys: [...(JSON.parse(local) as Jwks).keys, ...clerk.keys] }));
}

export function jwtSecretSql(jwks: Jwks): string {
  const literal = JSON.stringify(jwks).replaceAll("'", "''");
  return `ALTER ROLE authenticator SET pgrst.jwt_secret = '${literal}';\nNOTIFY pgrst, 'reload config';\n`;
}
