// Host do Supabase local: o único em que o e2e roda. O e2e apaga e recria
// projetos com a service key, então a regra vale em dois pontos: o
// `run-e2e.mts`, antes de semear, e o `playwright.config.ts`, antes de subir o
// app (`assertE2eEnvironment`). O spec de llm-decisions confere de novo.
export const LOCAL_SUPABASE_HOST = /^(localhost|127\.0\.0\.1)$/;

export function isLocalSupabase(url: string): boolean {
  return LOCAL_SUPABASE_HOST.test(new URL(url).hostname);
}
