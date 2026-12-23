import { verifyWebhook, type WebhookEvent } from "@clerk/nextjs/webhooks";
import type { NextRequest } from "next/server";
import {
  ClerkIdentityConflictError,
  reconcileClerkUserAccess,
  revokeClerkUserAccess,
} from "@/lib/auth/clerk-sync";
import { errorMessage } from "@/lib/utils";

export async function POST(request: NextRequest) {
  const secret = process.env.CLERK_WEBHOOK_SECRET;
  if (!secret) {
    return new Response("Webhook secret not configured", { status: 500 });
  }

  let event: WebhookEvent;
  try {
    // O segredo vai explícito porque o nome que o Clerk procura no ambiente é
    // outro (CLERK_WEBHOOK_SIGNING_SECRET).
    event = await verifyWebhook(request, { signingSecret: secret });
  } catch (error) {
    // Cabeçalho ausente, assinatura errada e segredo malformado respondem o
    // mesmo 400; o motivo só aparece aqui.
    console.warn("[clerk-webhook] verificação recusada", {
      reason: errorMessage(error),
    });
    return new Response("Invalid signature", { status: 400 });
  }

  if (
    event.type !== "user.created" &&
    event.type !== "user.updated" &&
    event.type !== "user.deleted"
  ) {
    return new Response("OK", { status: 200 });
  }

  const clerkUserId = event.data.id;
  if (!clerkUserId) {
    // `id` só é opcional em user.deleted. Sem id não há o que revogar, e o Svix
    // trata todo não-2xx como falha: devolver 400 aqui reentregaria em ciclo um
    // evento sem ação possível. Nos demais tipos o id é contrato, e o 400
    // continua sendo o sinal certo.
    console.error("[clerk-webhook] evento sem id de usuário", {
      eventType: event.type,
    });
    return event.type === "user.deleted"
      ? new Response("OK", { status: 200 })
      : new Response("Missing user id", { status: 400 });
  }
  try {
    if (event.type === "user.deleted") {
      await revokeClerkUserAccess(clerkUserId);
    } else {
      // O evento assinado autoriza apenas o ID. O estado de e-mails e metadata
      // é relido do Clerk para que um webhook atrasado não recupere um e-mail
      // que a conta já removeu.
      await reconcileClerkUserAccess(clerkUserId);
    }
  } catch (error) {
    console.error("[clerk-webhook] access reconciliation failed", {
      clerkUserId,
      eventType: event.type,
      error,
    });
    // Conflito estrutural não melhora com insistência (mesma leitura de
    // addMember e completeAccess). Um 500 aqui só produziria a escada de retry
    // do Svix sobre um estado que nenhuma reentrega muda, e afogaria o sinal de
    // uma indisponibilidade real. O log acima é o rastro para o suporte.
    if (error instanceof ClerkIdentityConflictError) {
      return new Response("Access conflict: retry will not resolve", {
        status: 200,
      });
    }
    return new Response("Access reconciliation failed", { status: 500 });
  }

  return new Response("OK", { status: 200 });
}
