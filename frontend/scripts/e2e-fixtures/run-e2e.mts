// Prepara o Supabase local e roda o Playwright: `npm run test:e2e`. Os
// argumentos vão para o Playwright (`npm run test:e2e -- coding-save --headed`).
//
// Precisa da pilha local no ar com as migrations da branch (`npx supabase
// start`) e das chaves de uma instância Clerk só do e2e, em `.env.e2e` ou no
// ambiente. Usuários e projetos são criados aqui, a cada execução.
//
// O script inteiro roda sob a trava de máquina (scripts/e2e-lock.sh): a porta e
// o banco local são os mesmos para toda worktree, e semear apaga os projetos
// que a outra execução estaria lendo.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createClerkClient } from "@clerk/backend";
import { createClient } from "@supabase/supabase-js";
import { readClerkKeys } from "./clerk-keys";
import { seedCodingSave } from "./coding-save";
import { seedCompareFieldSwitch } from "./compare-field-switch";
import type { E2eEnvironment } from "./e2e-environment";
import { seedLlmDecisions } from "./llm-decisions";
import { assertMigrationsMatch, readLocalSupabase, trustClerkTokens } from "./local-stack";
import { seedSmokeProject } from "./smoke-project";
import { assertClerkTokenReadsProject, ensureTestUsers, TEST_USERS } from "./test-users";

const frontendDirectory = join(import.meta.dirname, "..", "..");

async function prepare(): Promise<E2eEnvironment> {
  const { publishableKey, secretKey, frontendApi } = readClerkKeys(frontendDirectory);
  const local = readLocalSupabase(frontendDirectory);
  assertMigrationsMatch(frontendDirectory);
  await trustClerkTokens(frontendApi);

  const clerk = createClerkClient({ secretKey });
  const supabase = createClient(local.url, local.serviceRoleKey, { auth: { persistSession: false } });
  await ensureTestUsers(clerk, supabase);
  const smokeProjectId = await seedSmokeProject(supabase);
  await assertClerkTokenReadsProject(clerk, local, smokeProjectId);

  return {
    NEXT_PUBLIC_SUPABASE_URL: local.url,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: local.anonKey,
    SUPABASE_SERVICE_ROLE_KEY: local.serviceRoleKey,
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: publishableKey,
    CLERK_SECRET_KEY: secretKey,
    E2E_COORDINATOR_EMAIL: TEST_USERS.coordinator.email,
    E2E_MEMBER_EMAIL: TEST_USERS.member.email,
    E2E_MASTER_EMAIL: TEST_USERS.master.email,
    E2E_PROJECT_ID: smokeProjectId,
    E2E_CODING_PROJECT_ID: await seedCodingSave(supabase),
    E2E_COMPARE_PROJECT_ID: await seedCompareFieldSwitch(supabase),
    E2E_LLM_DECISIONS_PROJECT_IDS: await seedLlmDecisions(supabase),
  };
}

function runPlaywright(environment: E2eEnvironment): Promise<number> {
  const child = spawn(
    join(frontendDirectory, "node_modules/.bin/playwright"),
    ["test", ...process.argv.slice(2)],
    { cwd: frontendDirectory, stdio: "inherit", env: { ...process.env, ...environment } },
  );
  // O Ctrl-C chega ao grupo inteiro. Este processo espera o Playwright derrubar
  // o servidor: sair antes soltaria a trava com a porta ainda ocupada.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {});
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

let environment: E2eEnvironment;
try {
  environment = await prepare();
} catch (error) {
  console.error(`e2e: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
console.log(`e2e: Supabase local em ${environment.NEXT_PUBLIC_SUPABASE_URL}, usuários e projetos prontos`);
process.exit(await runPlaywright(environment));
