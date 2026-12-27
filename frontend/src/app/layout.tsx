import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { headers } from "next/headers";
import { ClerkProvider } from "@clerk/nextjs";
import { ptBR } from "@clerk/localizations";
import { Toaster } from "@/components/ui/sonner";
import { MobileWarning } from "@/components/shell/MobileWarning";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "dataframeit",
  description: "Plataforma para análise de conteúdo com IA",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // O nonce da CSP (`proxy.ts`). Lê-lo aqui torna toda página dinâmica, o que
  // elas já eram, menos a de "não encontrado".
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html lang="pt-BR">
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        <ClerkProvider localization={ptBR} nonce={nonce}>
          <MobileWarning />
          {children}
          <Toaster />
        </ClerkProvider>
      </body>
    </html>
  );
}
