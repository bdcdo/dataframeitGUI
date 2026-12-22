import { isLocalSupabase } from "./local-supabase";

// O ambiente que o `run-e2e.mts` monta e que o Playwright, o app e os specs
// leem. Nada aqui sai de `.env.local`: aquele arquivo costuma apontar para o
// banco de produção, e o e2e escreve com a service key (#735).
export const E2E_ENVIRONMENT = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "CLERK_SECRET_KEY",
  "E2E_COORDINATOR_EMAIL",
  "E2E_MEMBER_EMAIL",
  "E2E_MASTER_EMAIL",
  "E2E_PROJECT_ID",
  "E2E_CODING_PROJECT_ID",
  "E2E_COMPARE_PROJECT_ID",
  "E2E_LLM_DECISIONS_PROJECT_IDS",
] as const;

export type E2eEnvironment = Record<(typeof E2E_ENVIRONMENT)[number], string>;

/**
 * Trava do `playwright.config.ts`: sem o ambiente inteiro, ou com um Supabase
 * que não é o local, a suíte não começa. Sem ela, um `npx playwright test`
 * direto pularia todos os specs e sairia verde, ou escreveria no banco do
 * `.env.local`.
 */
export function assertE2eEnvironment(env: Readonly<Record<string, string | undefined>>): void {
  const missing = E2E_ENVIRONMENT.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `E2E sem ambiente (faltando: ${missing.join(", ")}).\n` +
        "Quem monta o ambiente é `npm run test:e2e`, que aceita os argumentos do Playwright: " +
        "npm run test:e2e -- coding-save --headed",
    );
  }
  const url = env.NEXT_PUBLIC_SUPABASE_URL!;
  if (!isLocalSupabase(url)) {
    throw new Error(`O e2e só roda contra o Supabase local, e NEXT_PUBLIC_SUPABASE_URL aponta para ${new URL(url).host}`);
  }
}
