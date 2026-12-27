import type { NextConfig } from "next";
import { SECURITY_HEADERS } from "./src/lib/security-headers";
import { SERVER_ACTION_BODY_LIMIT } from "./src/lib/server-action-body-limit";

// Abas que saíram da raiz do projeto para "Analisar". Os links antigos
// (favoritos, e-mails) seguem funcionando pelo redirect, que roda antes de
// qualquer rota e preserva a query string. 307, e não 308, como o redirect()
// das páginas que ele substitui: o navegador não guarda o destino.
const LEGACY_ANALYZE_TABS = ["assignments", "code", "compare"] as const;

const nextConfig: NextConfig = {
  // Build standalone para rodar em container (Fly.io). O Dockerfile copia
  // .next/standalone; sem este output, esse COPY falha. A Vercel ignora.
  output: "standalone",
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
  // O exceljs só roda no navegador, mas o build também empacota o SSR dos cards
  // de export, e ali resolvia a versão Node, que carrega o unzipper. A 0.12.5
  // dele (override no package.json) faz require de @aws-sdk/client-s3, que não
  // está instalado, e o build falha. O alias usa nos dois lados o bundle de
  // navegador, que não depende do unzipper.
  turbopack: {
    resolveAlias: { exceljs: "exceljs/dist/exceljs.min.js" },
  },
  async redirects() {
    return LEGACY_ANALYZE_TABS.map((tab) => ({
      source: `/projects/:id/${tab}`,
      destination: `/projects/:id/analyze/${tab}`,
      permanent: false,
    }));
  },
  experimental: {
    serverActions: {
      bodySizeLimit: SERVER_ACTION_BODY_LIMIT,
    },
    optimizePackageImports: ["lucide-react", "framer-motion"],
  },
};

export default nextConfig;
