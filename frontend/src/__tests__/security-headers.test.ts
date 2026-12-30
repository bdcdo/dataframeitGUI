import { describe, expect, it, vi } from "vitest";
import { NextRequest, type NextFetchEvent } from "next/server";
import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import nextConfig from "../../next.config";
import { contentSecurityPolicyDirectives } from "@/lib/security-headers";
import { pydanticFieldSchema } from "@/lib/pydantic-field-schema";
import proxy from "../proxy";

// O proxy monta a CSP ao carregar. O middleware do Clerk é o de verdade: sem
// cookie de sessão, ele responde "deslogado" sem ir à rede.
vi.hoisted(() => {
  vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", `pk_test_${btoa("clerk.example.test$")}`);
  vi.stubEnv("CLERK_SECRET_KEY", "sk_test_x");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://supabase.example.test");
  vi.stubEnv("R2_BUCKET_URL", "https://conta.example.test/bucket");
});

describe("cabeçalhos fixos", () => {
  // O matcher é o do Next: `source` errado reprova, e não só cabeçalho ausente.
  it.each(["/", "/auth/login", "/projects/1/analyze/code", "/api/health", "/_next/static/a.js"])(
    "saem em %s",
    async (path) => {
      const response = await unstable_getResponseFromNextConfig({
        url: `https://dataframeit.com.br${path}`,
        nextConfig,
      });
      expect(Object.fromEntries(response.headers)).toMatchObject({
        "content-security-policy": "frame-ancestors 'self'",
        "x-frame-options": "SAMEORIGIN",
        "strict-transport-security": "max-age=86400",
        "x-content-type-options": "nosniff",
        "referrer-policy": "strict-origin-when-cross-origin",
      });
    },
  );

  it("o Next não se anuncia", () => {
    expect(nextConfig.poweredByHeader).toBe(false);
  });
});

describe("CSP em Report-Only", () => {
  async function requestLogin() {
    const response = await proxy(
      new NextRequest("https://dataframeit.com.br/auth/login"),
      {} as NextFetchEvent,
    );
    const policy = response!.headers.get("content-security-policy-report-only") ?? "";
    const directives = Object.fromEntries(
      policy.split("; ").map((directive) => {
        const [name, ...sources] = directive.split(" ");
        return [name, sources];
      }),
    );
    return { response: response!, policy, directives };
  }

  it("libera só o que o site carrega", async () => {
    const { directives } = await requestLogin();
    const pdfOrigins = ["https://supabase.example.test", "https://conta.example.test"];
    expect(directives["connect-src"]).toEqual(expect.arrayContaining(["'self'", "clerk.example.test", ...pdfOrigins]));
    expect(directives["frame-src"]).toEqual(expect.arrayContaining(["'self'", ...pdfOrigins]));
    expect(directives["worker-src"]).toEqual(["'self'", "blob:"]);
    expect(directives["object-src"]).toEqual(["'none'"]);
    expect(directives["base-uri"]).toEqual(["'self'"]);
    expect(directives["frame-ancestors"]).toEqual(["'self'"]);
  });

  it("endereço de armazenamento ausente ou inválido não derruba o proxy", () => {
    expect(contentSecurityPolicyDirectives([undefined, "", "sem-protocolo/bucket", "sem-protocolo:443/bucket"])["frame-src"]).toEqual([]);
  });

  // O zod só tenta o `new Function` no primeiro parse de objeto.
  it("o esquema que o navegador valida não usa eval", () => {
    const evalAttempt = vi.spyOn(globalThis, "Function");
    pydanticFieldSchema.safeParse({});
    expect(evalAttempt).not.toHaveBeenCalled();
  });

  it("o script só roda com o nonce da requisição, que chega à página", async () => {
    const first = await requestLogin();
    const second = await requestLogin();
    const nonce = first.response.headers.get("x-middleware-request-x-nonce");
    expect(nonce).toBeTruthy();
    expect(first.directives["script-src"]).toEqual(expect.arrayContaining(["'strict-dynamic'", `'nonce-${nonce}'`]));
    expect(second.response.headers.get("x-middleware-request-x-nonce")).not.toBe(nonce);
    // É deste cabeçalho da requisição que o Next tira o nonce dos scripts dele.
    expect(first.response.headers.get("x-middleware-request-content-security-policy-report-only")).toBe(first.policy);
  });
});
