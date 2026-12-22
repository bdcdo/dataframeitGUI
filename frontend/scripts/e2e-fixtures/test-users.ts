import type { ClerkClient, User } from "@clerk/backend";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { LocalSupabase } from "./local-stack";

// Os três usuários do e2e. O id Supabase é fixo porque a instância Clerk é
// compartilhada por toda máquina e todo job de CI, cada um com o próprio banco:
// o `supabase_uid` da metadata precisa ser o mesmo em todos. E-mails com
// `+clerk_test` não recebem mensagem e aceitam o código 424242, o que serve ao
// login manual.
export const TEST_USERS = {
  coordinator: { id: "e2e00000-0000-4000-8000-0000000000c1", email: "e2e-coordenador+clerk_test@example.com" },
  member: { id: "e2e00000-0000-4000-8000-0000000000c2", email: "e2e-pesquisador+clerk_test@example.com" },
  master: { id: "e2e00000-0000-4000-8000-0000000000c3", email: "e2e-master+clerk_test@example.com" },
} as const;

type TestUser = (typeof TEST_USERS)[keyof typeof TEST_USERS];

async function ensureClerkUser(clerk: ClerkClient, { id, email }: TestUser): Promise<User> {
  const { data } = await clerk.users.getUserList({ emailAddress: [email], limit: 1 });
  return (
    data[0] ??
    (await clerk.users.createUser({
      emailAddress: [email],
      publicMetadata: { supabase_uid: id },
      skipPasswordRequirement: true,
    }))
  );
}

async function ensureProfile(supabase: SupabaseClient, { id, email }: TestUser): Promise<void> {
  const { data, error } = await supabase.from("profiles").select("id").eq("id", id).maybeSingle();
  if (error) throw new Error(`profiles: ${error.message}`);
  if (data) return;
  const { error: createError } = await supabase.auth.admin.createUser({ id, email, email_confirm: true });
  if (createError) throw new Error(`auth.users ${email}: ${createError.message}`);
}

// As três RPCs de `reconcileClerkUserAccess` (src/lib/clerk-sync.ts), que não
// carrega fora do Next. O claim adota o profile de id fixo que
// `ensureProfile` deixou pendente.
async function linkClerkUser(supabase: SupabaseClient, user: User, { id, email }: TestUser): Promise<void> {
  const snapshot = {
    p_clerk_user_id: user.id,
    p_supabase_user_id: id,
    p_snapshot_version: user.updatedAt,
    p_verified_emails: [email],
  };
  const calls = [
    ["claim_clerk_supabase_identity", { p_clerk_user_id: user.id, p_email: email }, id],
    ["begin_clerk_access_snapshot", snapshot, true],
    ["complete_clerk_access_snapshot", { ...snapshot, p_first_name: null, p_last_name: null, p_activate: true }, true],
  ] as const;
  for (const [rpc, args, expected] of calls) {
    const { data, error } = await supabase.rpc(rpc, args);
    if (error || data !== expected) {
      throw new Error(`${rpc} de ${email}: ${error?.message ?? `devolveu ${JSON.stringify(data)}`}`);
    }
  }
}

/** Cria os usuários no Clerk e no banco local e os vincula. */
export async function ensureTestUsers(clerk: ClerkClient, supabase: SupabaseClient): Promise<void> {
  for (const user of Object.values(TEST_USERS)) {
    await ensureProfile(supabase, user);
    await linkClerkUser(supabase, await ensureClerkUser(clerk, user), user);
  }
  const { error } = await supabase
    .from("master_users")
    .upsert({ user_id: TEST_USERS.master.id }, { onConflict: "user_id", ignoreDuplicates: true });
  if (error) throw new Error(`master_users: ${error.message}`);
}

/**
 * Confere, antes do build, a cadeia inteira de que todo spec depende: o token
 * que o Clerk emite para o coordenador lê, pela RLS do banco local, um projeto
 * dele. Sem isto, claim ausente no token vira lista vazia, e o spec acusa o
 * app.
 */
export async function assertClerkTokenReadsProject(
  clerk: ClerkClient,
  { url, anonKey }: LocalSupabase,
  projectId: string,
): Promise<void> {
  const { data } = await clerk.users.getUserList({ emailAddress: [TEST_USERS.coordinator.email], limit: 1 });
  const session = await clerk.sessions.createSession({ userId: data[0].id });
  try {
    const { jwt } = await clerk.sessions.getToken(session.id);
    const claims = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8")) as Record<string, unknown>;
    if (claims.role !== "authenticated" || claims.supabase_uid !== TEST_USERS.coordinator.id) {
      throw new Error(
        "O token de sessão da instância Clerk do e2e veio sem os claims que a RLS lê. No painel do Clerk, em " +
          'Sessions → Customize session token, grave {"role": "authenticated", "supabase_uid": "{{user.public_metadata.supabase_uid}}"}',
      );
    }
    // O PostgREST relê a configuração de forma assíncrona, depois do NOTIFY.
    let answer = "";
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await fetch(`${url}/rest/v1/projects?select=id&id=eq.${projectId}`, {
        headers: { apikey: anonKey, Authorization: `Bearer ${jwt}` },
      });
      if (response.ok) {
        const rows = (await response.json()) as unknown[];
        if (rows.length === 1) return;
        answer = "a RLS não devolveu o projeto do coordenador";
      } else {
        answer = `HTTP ${response.status} ${await response.text()}`;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`O Supabase local não aceitou o token do Clerk: ${answer}`);
  } finally {
    await clerk.sessions.revokeSession(session.id);
  }
}
