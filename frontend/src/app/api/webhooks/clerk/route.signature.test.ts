import { createHmac, randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Verificação REAL, sem dublê: route.test.ts substitui `verifyWebhook`, e um
// dublê não percebe quando a biblioteca muda de contrato (a passagem da svix
// 1.x para a 2.x quebraria a rota com o dublê verde). A assinatura é calculada
// aqui com node:crypto, e não pela biblioteca que a rota usa para conferi-la.

const KEY = randomBytes(32);
const OTHER_KEY = randomBytes(32);
const SECRET = `whsec_${KEY.toString("base64")}`;
const MESSAGE_ID = "msg_real_1";

const hoisted = vi.hoisted(() => ({
  reconcile: vi.fn(),
  revoke: vi.fn(),
}));

vi.mock("@/lib/auth/clerk-sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/clerk-sync")>()),
  reconcileClerkUserAccess: (...args: unknown[]) => hoisted.reconcile(...args),
  revokeClerkUserAccess: (...args: unknown[]) => hoisted.revoke(...args),
}));

import { POST } from "@/app/api/webhooks/clerk/route";

function nowInSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function sign(body: string, timestamp: number, key: Buffer): string {
  const digest = createHmac("sha256", key)
    .update(`${MESSAGE_ID}.${timestamp}.${body}`)
    .digest("base64");
  return `v1,${digest}`;
}

function webhookRequest(
  body: string,
  { timestamp = nowInSeconds(), signedBody = body, keys = [KEY] } = {},
): NextRequest {
  return new NextRequest("http://localhost/api/webhooks/clerk", {
    method: "POST",
    body,
    headers: {
      "svix-id": MESSAGE_ID,
      "svix-timestamp": String(timestamp),
      "svix-signature": keys
        .map((key) => sign(signedBody, timestamp, key))
        .join(" "),
    },
  });
}

function userEvent(type: string, id = "clerk_real_1"): string {
  return JSON.stringify({ type, data: { id } });
}

async function expectRejected(request: NextRequest) {
  const response = await POST(request);

  expect(response.status).toBe(400);
  expect(hoisted.reconcile).not.toHaveBeenCalled();
  expect(hoisted.revoke).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.stubEnv("CLERK_WEBHOOK_SECRET", SECRET);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  hoisted.reconcile.mockReset().mockResolvedValue(undefined);
  hoisted.revoke.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/webhooks/clerk com verificação real", () => {
  it("reconcilia o usuário de um user.created com assinatura válida", async () => {
    const response = await POST(webhookRequest(userEvent("user.created")));

    expect(response.status).toBe(200);
    expect(hoisted.reconcile).toHaveBeenCalledWith("clerk_real_1");
  });

  it("revoga o acesso de um user.deleted com assinatura válida", async () => {
    const response = await POST(webhookRequest(userEvent("user.deleted")));

    expect(response.status).toBe(200);
    expect(hoisted.revoke).toHaveBeenCalledWith("clerk_real_1");
  });

  // Durante a troca do segredo, o Svix assina com o antigo e com o novo.
  it("aceita o cabeçalho com várias assinaturas quando uma delas confere", async () => {
    const response = await POST(
      webhookRequest(userEvent("user.created"), { keys: [OTHER_KEY, KEY] }),
    );

    expect(response.status).toBe(200);
    expect(hoisted.reconcile).toHaveBeenCalledWith("clerk_real_1");
  });

  it("recusa assinatura feita com outro segredo", async () => {
    await expectRejected(
      webhookRequest(userEvent("user.created"), { keys: [OTHER_KEY] }),
    );
  });

  it("recusa corpo alterado depois da assinatura", async () => {
    await expectRejected(
      webhookRequest(userEvent("user.created", "clerk_intruso"), {
        signedBody: userEvent("user.created"),
      }),
    );
  });

  // A tolerância é de 5 minutos para cada lado, e a assinatura aqui é válida:
  // só o horário barra a repetição de uma entrega capturada.
  it.each([
    ["antigo", -6 * 60],
    ["futuro", 6 * 60],
  ])("recusa horário %s fora da tolerância", async (_, offset) => {
    await expectRejected(
      webhookRequest(userEvent("user.deleted"), {
        timestamp: nowInSeconds() + offset,
      }),
    );
  });

  it.each(["svix-id", "svix-timestamp", "svix-signature"])(
    "recusa requisição sem %s",
    async (header) => {
      const request = webhookRequest(userEvent("user.deleted"));
      request.headers.delete(header);

      await expectRejected(request);
    },
  );

  it("responde 500 sem segredo configurado", async () => {
    vi.stubEnv("CLERK_WEBHOOK_SECRET", "");

    const response = await POST(webhookRequest(userEvent("user.created")));

    expect(response.status).toBe(500);
    expect(hoisted.reconcile).not.toHaveBeenCalled();
  });
});
