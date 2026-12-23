import { describe, expect, it } from "vitest";

import { RULE_NAME } from "../../../eslint-rules/pure-lib-domain.mjs";
import { frontendEslint, ruleLinter } from "@/test-utils/eslint-rule";

const { messageIdsFor, messagesFor, warmUp } = ruleLinter(
  frontendEslint("eslint.config.mjs"),
  `architecture/${RULE_NAME}`,
  "src/lib/example-pure.ts",
);
warmUp();

describe("regra de domínio puro em src/lib/", () => {
  it("permite código puro, imports de bibliotecas puras, typeof window e sombra local", async () => {
    await expect(
      messagesFor(`
        import { z } from "zod";
        import { helper } from "@/lib/other-pure";

        export const schema = z.string();
        export function isBrowser(): boolean {
          return typeof window !== "undefined";
        }
        export function formatDoc(document: { id: string }): string {
          return helper(document.id);
        }
      `),
    ).resolves.toEqual([]);
  });

  it.each([
    ["@supabase/supabase-js", 'import { createClient } from "@supabase/supabase-js";'],
    ["@supabase/ssr", 'import type { SupabaseClient } from "@supabase/ssr";'],
    ["next/headers", 'import { cookies } from "next/headers";'],
    ["next/navigation", 'import { redirect } from "next/navigation";'],
    ["@clerk/nextjs/server", 'import { auth } from "@clerk/nextjs/server";'],
    ["react", 'import { cache } from "react";'],
    ["react-dom", 'import { flushSync } from "react-dom";'],
    ["sonner", 'import { toast } from "sonner";'],
    ["server-only", 'import "server-only";'],
    ["re-export proibido", 'export { toast } from "sonner";'],
    ["import dinâmico proibido", 'export async function f() { return import("next/cache"); }'],
  ])("bloqueia import de %s na raiz de src/lib/", async (_label, code) => {
    await expect(messageIdsFor(code)).resolves.toEqual(["forbiddenImport"]);
  });

  it.each([
    ["window", "export const href = window.location.href;"],
    ["document", 'export const title = document.title;'],
    ["localStorage", 'export const raw = localStorage.getItem("k");'],
    ["sessionStorage", 'export const raw = sessionStorage.getItem("k");'],
    ["navigator", "export const ua = navigator.userAgent;"],
    ["indexedDB", "export const db = indexedDB;"],
    ["FileReader", "export const reader = new FileReader();"],
    ["requestAnimationFrame", "export const id = requestAnimationFrame(() => {});"],
    ["HTMLElement (tipo)", "export function measure(el: HTMLElement) { return el; }"],
    ["DOMParser", "export const parser = new DOMParser();"],
    ["globalThis.document", "export const title = globalThis.document.title;"],
  ])("bloqueia global de DOM %s na raiz de src/lib/", async (_label, code) => {
    await expect(messageIdsFor(code)).resolves.toEqual(["forbiddenDomGlobal"]);
  });

  it("aplica também em subpastas puras (ex.: src/lib/reviews/ e src/lib/export/)", async () => {
    await expect(
      messageIdsFor(
        'import { createClient } from "@supabase/supabase-js"; export const c = createClient;',
        "src/lib/reviews/example.ts",
      ),
    ).resolves.toEqual(["forbiddenImport"]);
  });

  it.each([
    ["src/lib/supabase/example.ts", 'import { createClient } from "@supabase/supabase-js"; export const c = createClient;'],
    ["src/lib/auth/example.ts", 'import { auth } from "@clerk/nextjs/server"; export const a = auth;'],
    ["src/lib/server/example.ts", 'import "server-only"; export const s = 1;'],
    ["src/lib/browser/example.ts", 'export const t = document.title;'],
    ["src/lib/__tests__/example.test.ts", 'import { toast } from "sonner"; export const t = toast;'],
  ])("isenta a camada não pura %s", async (filePath, code) => {
    await expect(messagesFor(code, filePath)).resolves.toEqual([]);
  });
});
