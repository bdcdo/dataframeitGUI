This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

## Testes

- Unitários (Vitest): `npm test`
- Persistência das Server Actions com Supabase local e RLS, sem conta do Clerk nem `.env.local`, com Docker ligado

```bash
npx supabase start
npm run test:db -- frontend_integration
```

A execução completa de `npm run test:db` inclui essa suíte, os testes SQL e a integração do backend. Ela roda no CI em todo PR.

### Verificação manual de login

Antes de publicar mudanças no Clerk, em `proxy.ts`, `lib/auth/index.ts` ou `lib/auth/clerk-sync.ts`, confira o login no ambiente de prévia ou em produção.

1. **Coordenador** — login com a conta de coordenador → confirmar que cai em
   `/dashboard` com "Meus Projetos" (sem voltar para `/auth/login`).
2. **Membro** — login com a conta de pesquisador → mesmo check.
3. Em caso de loop login↔dashboard, abrir `/api/debug-token` autenticado e
   conferir `metadataSupabaseUid`, `tokenSupabaseUid`, `uidMatch` e
   `supabaseProbe` para localizar o elo quebrado (metadata, claim do JWT ou RLS).

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
