import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { frontendApiOf, readClerkKeys } from "../../../scripts/e2e-fixtures/clerk-keys";
import { jwtSecretSql, migrationDrift } from "../../../scripts/e2e-fixtures/local-stack";
import { isLocalSupabase } from "../../../scripts/e2e-fixtures/local-supabase";

// As recusas do `npm run test:e2e` (scripts/e2e-fixtures/run-e2e.mts), que
// impedem o e2e de tocar no que é de produção.

const publishable = (host: string, kind = "test") => `pk_${kind}_${Buffer.from(`${host}$`).toString("base64")}`;
const E2E_KEY = publishable("teste-1.clerk.accounts.dev");
const PRODUCTION_KEY = publishable("producao-1.clerk.accounts.dev");
const keys = (publishableKey: string, secretKey = "sk_test_x") => ({
  E2E_CLERK_PUBLISHABLE_KEY: publishableKey,
  E2E_CLERK_SECRET_KEY: secretKey,
});

describe("readClerkKeys", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "clerk-keys-"));
    fs.writeFileSync(path.join(dir, "fly.toml"), `[build.args]\n    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "${PRODUCTION_KEY}"\n`);
    fs.writeFileSync(path.join(dir, ".env.e2e.example"), "E2E_CLERK_PUBLISHABLE_KEY=\nE2E_CLERK_SECRET_KEY=\n");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("lê do .env.e2e, e o ambiente vence o arquivo", () => {
    fs.writeFileSync(path.join(dir, ".env.e2e"), `E2E_CLERK_PUBLISHABLE_KEY=${E2E_KEY}\nE2E_CLERK_SECRET_KEY=sk_test_arquivo\n`);
    expect(readClerkKeys(dir, {})).toEqual({
      publishableKey: E2E_KEY,
      secretKey: "sk_test_arquivo",
      frontendApi: "teste-1.clerk.accounts.dev",
    });
    expect(readClerkKeys(dir, { E2E_CLERK_SECRET_KEY: "sk_test_ambiente" }).secretKey).toBe("sk_test_ambiente");
  });

  it("não aproveita as chaves do app: sem as do e2e, nomeia as que faltam", () => {
    fs.writeFileSync(path.join(dir, ".env.local"), `CLERK_SECRET_KEY=sk_test_app\n`);
    expect(() => readClerkKeys(dir, { CLERK_SECRET_KEY: "sk_test_app" })).toThrow(
      /faltando: E2E_CLERK_PUBLISHABLE_KEY, E2E_CLERK_SECRET_KEY/,
    );
  });

  it("recusa a instância do site publicado, mesmo sendo pk_test_", () => {
    expect(() => readClerkKeys(dir, keys(PRODUCTION_KEY))).toThrow(/é a instância Clerk do site publicado/);
  });

  it("recusa a chave que está no fly.toml de verdade", () => {
    const frontend = process.cwd();
    const real = /NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "([^"]+)"/.exec(fs.readFileSync(path.join(frontend, "fly.toml"), "utf8"))![1];
    expect(() => readClerkKeys(frontend, keys(real))).toThrow(/pk_test_ e sk_test_|site publicado/);
  });

  it("recusa chave de instância de produção do Clerk", () => {
    expect(() => readClerkKeys(dir, keys(publishable("clerk.exemplo.com", "live")))).toThrow(/pk_test_ e sk_test_/);
    expect(() => readClerkKeys(dir, keys(E2E_KEY, "sk_live_x"))).toThrow(/pk_test_ e sk_test_/);
  });

  it("recusa publishable key malformada", () => {
    expect(() => frontendApiOf("pk_test_bm9wZQ==")).toThrow(/malformada/);
  });
});

describe("isLocalSupabase", () => {
  it("aceita localhost e 127.0.0.1, e recusa host remoto ou parecido", () => {
    expect(isLocalSupabase("http://localhost:54321")).toBe(true);
    expect(isLocalSupabase("http://127.0.0.1:54321")).toBe(true);
    for (const url of [
      "https://projeto.supabase.co",
      "http://localhost.example.test:54321",
      "http://127.0.0.1.nip.io:54321",
      "http://127.0.0.2:54321",
    ]) {
      expect(isLocalSupabase(url), url).toBe(false);
    }
  });
});

describe("migrationDrift", () => {
  it("separa a migration que falta aplicar da que é de outra branch", () => {
    const files = ["001_a.sql", "20260101000000_b.sql", "README.md"];
    expect(migrationDrift(files, ["001", "20260101000000"])).toEqual({ pending: [], foreign: [] });
    expect(migrationDrift(files, ["001", "20270101000000"])).toEqual({
      pending: ["20260101000000"],
      foreign: ["20270101000000"],
    });
  });
});

describe("jwtSecretSql", () => {
  it("escapa a aspa simples: o JWKS vem da rede e entra num literal SQL", () => {
    expect(jwtSecretSql({ keys: [{ kid: "a'; DROP TABLE x; --" }] })).toContain(`= '{"keys":[{"kid":"a''; DROP TABLE x; --"}]}';`);
  });
});
