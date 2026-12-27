/**
 * Cabeçalhos fixos, iguais em toda resposta (`next.config.ts`). A CSP completa
 * leva um nonce por requisição e por isso sai do `proxy.ts`, por enquanto só em
 * `Report-Only`; aqui fica a única diretiva que já bloqueia. É `'self'`, e não
 * `'none'`, porque o leitor abre a rota do PDF num iframe do próprio site.
 */
export const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
  // Para navegador sem `frame-ancestors`.
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  // Um dia: o navegador obedece até o prazo acabar, mesmo se o HTTPS quebrar.
  { key: "Strict-Transport-Security", value: "max-age=86400" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
];

/**
 * O que o site carrega além do padrão do Clerk, que já traz o domínio da
 * instância, os serviços dele e, no modo estrito, o nonce. `pdfStorageUrls` são
 * os endereços do armazenamento de PDF: o navegador lê (iframe) e envia (fetch)
 * direto nele, por endereço assinado. Endereço ausente ou inválido fica de fora,
 * em vez de derrubar o site inteiro por uma configuração que só os PDFs usam.
 */
export function contentSecurityPolicyDirectives(pdfStorageUrls: (string | undefined)[]) {
  const pdfOrigins = pdfStorageUrls.flatMap((url) =>
    url && /^https?:/.test(url) && URL.canParse(url) ? [new URL(url).origin] : [],
  );
  return {
    "base-uri": ["self"],
    "connect-src": pdfOrigins,
    "frame-ancestors": ["self"],
    "frame-src": pdfOrigins,
    "img-src": ["data:"],
    "object-src": ["none"],
  };
}
