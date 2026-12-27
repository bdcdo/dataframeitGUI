import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { contentSecurityPolicyDirectives } from "@/lib/security-headers";
import { serverActionTooLarge } from "@/lib/server-action-body-limit";

// Cutover de dominio (#194): redirect 308 (preserva metodo + corpo) do dominio
// legado para o canonico, preservando path + query. O middleware dispara pelo
// header Host da requisicao, independente de onde o app roda (licao do #341) —
// so pode estar em producao com o DNS de CANONICAL_HOST no ar e LEGACY_HOST ja
// servido por este app.
const LEGACY_HOST = "ac.brunodcdo.com.br";
const CANONICAL_HOST = "dataframeit.com.br";

const isPublicRoute = createRouteMatcher([
  "/auth/(.*)",
  "/api/webhooks(.*)",
  "/api/health",
]);

export default clerkMiddleware(async (auth, request) => {
  // Antes de qualquer outra coisa: o envio grande demais recebe um 413 que o
  // cliente consegue ler (ver `server-action-body-limit.ts`).
  const tooLarge = serverActionTooLarge(request);
  if (tooLarge) return tooLarge;

  if (request.headers.get("host") === LEGACY_HOST) {
    return NextResponse.redirect(
      `https://${CANONICAL_HOST}${request.nextUrl.pathname}${request.nextUrl.search}`,
      308,
    );
  }
  if (!isPublicRoute(request)) {
    await auth.protect();
  }

  // Expõe o pathname atual aos Server Components (layouts) via header de
  // requisição, para a conclusão de acesso preservar o deep-link em `?next` e
  // devolver o usuário ao destino pretendido após reparar o vínculo. Aditivo:
  // não altera o redirect do cutover nem o auth.protect() acima.
  const headers = new Headers(request.headers);
  headers.set("x-pathname", request.nextUrl.pathname + request.nextUrl.search);
  return NextResponse.next({ request: { headers } });
}, {
  // Com a chave pública aqui, o Clerk confere o token sem baixar o JWKS da API
  // dele (ao ligar o servidor e a cada 5 min). `@clerk/nextjs` não lê esta
  // variável sozinho. Vazia, vale o JWKS. Preenchida, só ela vale: antes de
  // trocar a chave ou a instância no Clerk, ponha a atual e a nova separadas por
  // vírgula, senão todo mundo é deslogado.
  jwtKey: process.env.CLERK_JWT_KEY,
  // `strict` gera um nonce por requisição e o põe também na requisição: o Next
  // o aplica aos scripts dele, e o layout raiz o repassa ao do Clerk.
  // Sem `reportTo`, a violação só aparece no console de quem visita.
  contentSecurityPolicy: {
    strict: true,
    reportOnly: true,
    directives: contentSecurityPolicyDirectives([
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.R2_BUCKET_URL,
    ]),
  },
});

export const config = {
  matcher: [
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api|trpc)(.*)",
  ],
};
