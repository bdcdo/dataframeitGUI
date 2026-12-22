// O que estes testes medem é a própria avaliação do playwright.config, que
// recusa rodar sem o ambiente do `npm run test:e2e`. Por isso cada import()
// abaixo desliga a regra test-cold-imports na própria linha.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { E2E_ENVIRONMENT } from "../../../scripts/e2e-fixtures/e2e-environment";

vi.mock("@playwright/test", () => ({ defineConfig: (config: unknown) => config, devices: { "Desktop Chrome": {} } }));

beforeEach(() => {
  vi.resetModules();
  for (const name of E2E_ENVIRONMENT) vi.stubEnv(name, "x");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:54321");
});
afterEach(() => vi.unstubAllEnvs());

describe("playwright.config", () => {
  it("com o ambiente do run-e2e, sobe servidor próprio na porta da URL", async () => {
    vi.stubEnv("E2E_BASE_URL", "http://localhost:3200");
    // eslint-disable-next-line test-cold-imports/warm-dynamic-imports -- a avaliação do config é o que se mede
    const { default: config } = await import("../../../playwright.config");
    expect(config.webServer).toMatchObject({
      url: "http://localhost:3200",
      env: { PORT: "3200" },
      reuseExistingServer: false,
    });
  });

  it("rodado direto, falha e diz o comando certo em vez de pular os specs", async () => {
    vi.stubEnv("E2E_PROJECT_ID", "");
    // eslint-disable-next-line test-cold-imports/warm-dynamic-imports -- a avaliação do config é o que se mede
    await expect(import("../../../playwright.config")).rejects.toThrow(/faltando: E2E_PROJECT_ID[\s\S]*npm run test:e2e/);
  });

  it("recusa Supabase que não é o local", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://projeto.supabase.co");
    // eslint-disable-next-line test-cold-imports/warm-dynamic-imports -- a avaliação do config é o que se mede
    await expect(import("../../../playwright.config")).rejects.toThrow(/só roda contra o Supabase local.*projeto\.supabase\.co/);
  });
});
