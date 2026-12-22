import { defineConfig, devices } from "@playwright/test";
import { assertE2eEnvironment } from "./scripts/e2e-fixtures/e2e-environment";

// Quem monta o ambiente é `npm run test:e2e` (scripts/e2e-fixtures/run-e2e.mts):
// Supabase local, usuários e projetos criados na hora. Rodar o Playwright
// direto para aqui, em vez de pular specs ou usar o banco do `.env.local`.
assertE2eEnvironment(process.env);

// Porta própria, para não colidir com o `npm run dev` em 3000, que costuma
// apontar para outro banco.
const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:3100";

export default defineConfig({
  testDir: "./e2e",
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // Serial: specs em arquivos diferentes autenticando em paralelo
  // reintroduziriam o burst de clerk.signIn() contra o tenant dev que a #198/
  // PR #294 ja corrigiu (aquele fix so serializa dentro de um arquivo).
  workers: 1,
  // O `github` só anota a falha; o diagnóstico de navegação sai pelo `list`.
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL,
    trace: "on-first-retry",
  },
  projects: [
    { name: "setup", testMatch: /global\.setup\.ts/ },
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      dependencies: ["setup"],
    },
  ],
  webServer: {
    // Contra o build de produção, não contra o `next dev`.
    // O `next dev` só conhece uma rota depois que a varredura do app dir (o
    // Watchpack de setup-dev-bundler) a registra, mas já atende requests no
    // meio dela: o middleware responde `/` com 307, e é isso que o Playwright
    // aceita como "pronto". Com a máquina carregada a varredura leva segundos
    // (13 s medidos com load ~60), e cada evento dela reescreve a tabela de
    // rotas num handler assíncrono sem trava, que pode terminar fora de ordem.
    // Request que chega antes recebe o 404 embutido do Next, sem erro no log,
    // e o spec acusa o fixture. O `next start` lê as rotas do manifesto do
    // build e compila tudo antes, o que também tira dos testes a compilação
    // sob demanda que estourava o timeout de `page.goto` sob carga.
    //
    // O `next start` avisa que não é o comando de `output: standalone`; o
    // aviso trata do deploy (ver Dockerfile), e aqui ele serve o `.next` do
    // build normalmente. O Next também lê o `.env.local`, mas não por cima do
    // que já está no ambiente, que é onde o endereço e as chaves locais estão.
    // O build roda em `.next/` e o `next dev` interativo em `.next/dev/`, então
    // os dois convivem no mesmo checkout.
    command: "npm run build && npm run start",
    url: baseURL,
    env: { PORT: new URL(baseURL).port },
    // Um servidor que já estivesse na porta poderia apontar para outro banco.
    reuseExistingServer: false,
    // Prazo de subida do servidor, não de teste: inclui o `next build` inteiro
    // (49 s com load ~60).
    timeout: 600_000,
  },
});
