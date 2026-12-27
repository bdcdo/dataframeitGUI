import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { NextRequest, type NextFetchEvent } from "next/server";

// O middleware do Clerk é o de verdade; só a rede é simulada.
const KID = "ins_teste";
// O `cat` que o Clerk põe no cabeçalho do token de sessão; sem ele, o token é recusado.
const SESSION_TOKEN_CATEGORY = "cl_B7d4PD111AAA";
const FRONTEND_API = "clerk.example.test";
const current = generateKeyPairSync("rsa", { modulusLength: 2048 });
const next = generateKeyPairSync("rsa", { modulusLength: 2048 });

const pem = (key: KeyObject) => key.export({ type: "spki", format: "pem" }).toString();
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function sessionToken(privateKey: KeyObject) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const body = [
    encode({ alg: "RS256", cat: SESSION_TOKEN_CATEGORY, kid: KID, typ: "JWT" }),
    encode({
      azp: "https://dataframeit.com.br",
      exp: issuedAt + 60,
      iat: issuedAt,
      iss: `https://${FRONTEND_API}`,
      nbf: issuedAt - 10,
      sid: "sess_teste",
      sub: "user_teste",
    }),
  ].join(".");
  return `${body}.${createSign("RSA-SHA256").update(body).sign(privateKey, "base64url")}`;
}

const fetchMock = vi.fn<typeof fetch>(async () =>
  Response.json({ keys: [{ ...current.publicKey.export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" }] }),
);

let now = Date.now();

function stubClerkInstance() {
  vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", `pk_test_${btoa(`${FRONTEND_API}$`)}`);
  vi.stubEnv("CLERK_SECRET_KEY", "sk_test_x");
  vi.stubEnv("NEXT_PUBLIC_CLERK_TELEMETRY_DISABLED", "1");
}

beforeAll(async () => {
  stubClerkInstance();
  await import("../proxy");
}, 30_000);

beforeEach(() => {
  // O proxy lê a variável ao carregar.
  vi.resetModules();
  // O JWKS fica 5 min no cache do Clerk, que `resetModules` não limpa: sem
  // avançar o relógio, o teste seguinte não iria à rede com ou sem a chave.
  now += 5 * 60_000;
  vi.useFakeTimers({ now, toFake: ["Date"] });
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  stubClerkInstance();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function openDashboard(jwtKey: string | undefined, signedWith: KeyObject) {
  vi.stubEnv("CLERK_JWT_KEY", jwtKey);
  const { default: proxy } = await import("../proxy");
  const response = await proxy(
    new NextRequest("https://dataframeit.com.br/dashboard", {
      headers: {
        cookie: `__session=${sessionToken(signedWith)}; __client_uat=1; __clerk_db_jwt=dvb_teste`,
        "sec-fetch-dest": "document",
      },
    }),
    {} as NextFetchEvent,
  );
  return {
    // Logado, o estado segue para a página; deslogado, vem no redirect ao login.
    authStatus:
      response!.headers.get("x-middleware-request-x-clerk-auth-status") ??
      response!.headers.get("x-clerk-auth-status"),
    requests: fetchMock.mock.calls.map(([url]) => String(url)),
  };
}

it.each([undefined, ""])("sem a chave (%j), confere o token pelo JWKS", async (jwtKey) => {
  expect(await openDashboard(jwtKey, current.privateKey)).toEqual({
    authStatus: "signed-in",
    requests: ["https://api.clerk.com/v1/jwks"],
  });
});

it("com a chave, confere o token sem ir à rede", async () => {
  expect(await openDashboard(pem(current.publicKey), current.privateKey)).toEqual({
    authStatus: "signed-in",
    requests: [],
  });
});

it("a chave configurada recusa o token assinado por outra", async () => {
  expect(await openDashboard(pem(current.publicKey), next.privateKey)).toEqual({
    authStatus: "signed-out",
    requests: [],
  });
});

it("na troca de chave, a atual e a nova valem juntas", async () => {
  const both = `${pem(current.publicKey)},${pem(next.publicKey)}`;
  expect(await openDashboard(both, next.privateKey)).toEqual({ authStatus: "signed-in", requests: [] });
});
