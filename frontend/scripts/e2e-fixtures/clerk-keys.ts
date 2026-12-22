import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  hasConfiguredEnvironmentValue,
  readOptionalEnvironmentFile,
  requiredEnvironmentNamesForFile,
} from "../worktree-env/env-contract.mjs";

export interface ClerkKeys {
  publishableKey: string;
  secretKey: string;
  /** Host da Frontend API da instância, que publica o JWKS dela. */
  frontendApi: string;
}

/** O host que toda publishable key carrega em base64, com um `$` no fim. */
export function frontendApiOf(publishableKey: string): string {
  const encoded = /^pk_(?:test|live)_(.+)$/.exec(publishableKey)?.[1] ?? "";
  const host = Buffer.from(encoded, "base64").toString("utf8");
  if (!/^[a-z0-9.-]+\$$/.test(host)) throw new Error("publishable key do Clerk malformada");
  return host.slice(0, -1);
}

/** A instância que atende o site publicado: a chave pública está no fly.toml. */
function productionFrontendApi(frontendDirectory: string): string {
  const flyToml = readFileSync(join(frontendDirectory, "fly.toml"), "utf8");
  const key = /^\s*NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY\s*=\s*"([^"]+)"/m.exec(flyToml)?.[1];
  if (!key) throw new Error("fly.toml sem NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: não dá para saber qual instância Clerk é a de produção");
  return frontendApiOf(key);
}

/**
 * As chaves da instância Clerk do e2e: do ambiente (CI) ou do `.env.e2e`.
 *
 * Recusa a instância de produção. O prefixo `pk_test_` não basta: o site
 * publicado usa uma instância de desenvolvimento, com os usuários reais, e
 * criar nela um usuário de teste dispara o webhook que grava no banco de
 * produção.
 */
export function readClerkKeys(
  frontendDirectory: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): ClerkKeys {
  const file = readOptionalEnvironmentFile(join(frontendDirectory, ".env.e2e"));
  const value = (name: string) => [environment[name], file[name]].find(hasConfiguredEnvironmentValue);
  const missing = requiredEnvironmentNamesForFile(join(frontendDirectory, ".env.e2e.example")).filter(
    (name) => !value(name),
  );
  if (missing.length > 0) {
    throw new Error(
      `E2E sem as chaves da instância Clerk de teste (faltando: ${missing.join(", ")}).\n` +
        "Preencha frontend/.env.e2e (ver .env.e2e.example). " +
        "Numa worktree nova: ./frontend/scripts/worktree-env/bootstrap.sh",
    );
  }
  const publishableKey = value("E2E_CLERK_PUBLISHABLE_KEY")!;
  const secretKey = value("E2E_CLERK_SECRET_KEY")!;
  if (!publishableKey.startsWith("pk_test_") || !secretKey.startsWith("sk_test_")) {
    throw new Error("O e2e só aceita chaves de uma instância de desenvolvimento do Clerk (pk_test_ e sk_test_)");
  }
  const frontendApi = frontendApiOf(publishableKey);
  if (frontendApi === productionFrontendApi(frontendDirectory)) {
    throw new Error(
      `${frontendApi} é a instância Clerk do site publicado (fly.toml), com os usuários reais. ` +
        "Use uma instância só do e2e (ver .env.e2e.example)",
    );
  }
  return { publishableKey, secretKey, frontendApi };
}
