"use server";

import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { requireCoordinator } from "@/lib/auth";
import {
  ClerkIdentityConflictError,
  preregisterSupabaseUser,
  reconcileVerifiedClerkEmailOwner,
} from "@/lib/clerk-sync";
import { retryPendingArbitrations } from "@/actions/field-reviews";
import { retryPendingComparisons } from "@/actions/comparisons";
import { revalidatePath } from "next/cache";
import { serverErrorScope } from "@/lib/server-error";

// Erro do Postgres, PostgREST ou Auth: o texto é diagnóstico em inglês e vai
// para o log; o toast recebe a copy pt-BR do fluxo (#502).
const IDENTITY_COPY = "Não foi possível verificar a identidade do membro. Tente novamente.";
const ADD_COPY = "Não foi possível adicionar o membro. Tente novamente.";
const EMAIL_UPDATE_COPY = "Não foi possível atualizar o e-mail. Tente novamente.";
const PERMISSION_COPY = "Não foi possível alterar a permissão do membro. Tente novamente.";

const memberServerError = serverErrorScope("members");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Normaliza antes de validar; retorna null para formato inválido.
function normalizeEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  return EMAIL_RE.test(email) ? email : null;
}

type MemberAdminClient = ReturnType<typeof createSupabaseAdmin>;

// Placeholder com mapping já foi reivindicado por uma conta Clerk, mesmo que o
// profile ainda esteja pendente.
async function readHasClerkMapping(
  admin: MemberAdminClient,
  userId: string,
): Promise<
  { status: "loaded"; mapped: boolean } | { status: "error"; error: string }
> {
  const { data, error } = await admin
    .from("clerk_user_mapping")
    .select("supabase_user_id")
    .eq("supabase_user_id", userId)
    .maybeSingle();
  if (error) return { status: "error", error: memberServerError("leitura da identidade", error, IDENTITY_COPY) };
  return { status: "loaded", mapped: data !== null };
}

type ClerkEmailOwnerResolution =
  | { status: "resolved"; userId: string; snapshotVersion: number }
  | { status: "unowned" }
  | { status: "error"; error: string };

async function resolveVerifiedClerkEmailOwner(
  projectId: string,
  email: string,
): Promise<ClerkEmailOwnerResolution> {
  try {
    const owner = await reconcileVerifiedClerkEmailOwner(email);
    return owner.status === "changed"
      ? {
          status: "error",
          error: "A posse verificada do e-mail mudou. Tente novamente.",
        }
      : owner;
  } catch (error) {
    console.error("[addMember] Clerk ownership reconciliation failed", {
      projectId,
      email,
      error,
    });
    // Conflito estrutural não melhora com insistência: devolver "tente
    // novamente" deixaria o coordenador repetindo um cadastro que nunca vai
    // completar. A mensagem própria do erro descreve o que está no caminho.
    if (error instanceof ClerkIdentityConflictError) {
      return { status: "error", error: error.message };
    }
    return {
      status: "error",
      error:
        "Não foi possível verificar a posse atual do e-mail. Tente novamente.",
    };
  }
}

type AddMemberIdentityResult =
  | {
      status: "resolved";
      userId: string;
      pending: boolean;
      expectedSnapshotVersion: number | null;
    }
  | { status: "error"; error: string };

async function resolveCurrentClerkMemberIdentity(
  admin: MemberAdminClient,
  projectId: string,
  ownerUserId: string,
  expectedSnapshotVersion: number,
): Promise<AddMemberIdentityResult> {
  const [profileResult, membershipResult] = await Promise.all([
    admin.from("profiles").select("id").eq("id", ownerUserId).maybeSingle(),
    admin
      .from("project_members")
      .select("id")
      .eq("project_id", projectId)
      .eq("user_id", ownerUserId)
      .maybeSingle(),
  ]);
  const error = profileResult.error ?? membershipResult.error;
  if (error) return { status: "error", error: memberServerError("leitura da identidade", error, IDENTITY_COPY) };
  if (!profileResult.data) {
    return {
      status: "error",
      error: "A conta verificada não possui profile Supabase.",
    };
  }
  if (membershipResult.data) {
    return { status: "error", error: "Usuário já é membro deste projeto." };
  }
  return {
    status: "resolved",
    userId: ownerUserId,
    pending: false,
    expectedSnapshotVersion,
  };
}

async function resolvePendingMemberIdentity(
  email: string,
  emailProfile: { id: string; activated_at: string | null } | null,
): Promise<AddMemberIdentityResult> {
  if (emailProfile?.activated_at === null) {
    return {
      status: "resolved",
      userId: emailProfile.id,
      pending: true,
      expectedSnapshotVersion: null,
    };
  }
  if (emailProfile) {
    return {
      status: "error",
      error:
        "Não foi possível confirmar que a conta ativa ainda possui este e-mail.",
    };
  }

  try {
    return {
      status: "resolved",
      userId: await preregisterSupabaseUser(email),
      pending: true,
      expectedSnapshotVersion: null,
    };
  } catch (error) {
    console.error("[addMember] erro ao pré-registrar usuário", {
      email,
      error,
    });
    // Conflito estrutural (e-mail ativado ou reclamado no meio do caminho)
    // não melhora com insistência: a mensagem própria diz o que está no caminho.
    if (error instanceof ClerkIdentityConflictError) {
      return { status: "error", error: error.message };
    }
    return {
      status: "error",
      error: "Não foi possível pré-registrar o membro. Tente novamente.",
    };
  }
}

type AddMemberLocalState =
  | {
      status: "loaded";
      emailProfile: { id: string; activated_at: string | null } | null;
      mappedPendingUserId: string | null;
    }
  | { status: "error"; error: string };

async function classifyPendingAddMemberProfile(
  admin: MemberAdminClient,
  projectId: string,
  emailProfile: { id: string; activated_at: null },
): Promise<AddMemberLocalState> {
  const [membershipResult, mapping] = await Promise.all([
    admin
      .from("project_members")
      .select("id")
      .eq("project_id", projectId)
      .eq("user_id", emailProfile.id)
      .maybeSingle(),
    readHasClerkMapping(admin, emailProfile.id),
  ]);
  if (membershipResult.error) {
    return { status: "error", error: memberServerError("leitura da membership", membershipResult.error, ADD_COPY) };
  }
  if (mapping.status === "error") return mapping;
  if (membershipResult.data) {
    return { status: "error", error: "Usuário já é membro deste projeto." };
  }
  return {
    status: "loaded",
    emailProfile,
    mappedPendingUserId: mapping.mapped ? emailProfile.id : null,
  };
}

async function loadAddMemberLocalState(
  admin: MemberAdminClient,
  projectId: string,
  email: string,
): Promise<AddMemberLocalState> {
  const { data: emailProfile, error } = await admin
    .from("profiles")
    .select("id, activated_at")
    .eq("email", email)
    .maybeSingle();
  if (error) return { status: "error", error: memberServerError("leitura do e-mail", error, ADD_COPY) };

  // Somente o placeholder pendente representa autoridade local sobre o e-mail.
  // Um profile ativo pode conservar um endereço histórico; nesse caso o Clerk
  // decide o dono atual antes de verificarmos a membership do UID reconciliado.
  if (emailProfile?.activated_at === null) {
    return classifyPendingAddMemberProfile(admin, projectId, emailProfile);
  }

  return { status: "loaded", emailProfile, mappedPendingUserId: null };
}

export async function addMember(
  projectId: string,
  rawEmail: string,
  role: "coordenador" | "pesquisador",
): Promise<{ error?: string; pending?: boolean }> {
  const gate = await requireCoordinator(
    projectId,
    "Apenas coordenadores podem adicionar membros.",
  );
  if (!gate.ok) return { error: gate.error };

  const email = normalizeEmail(rawEmail);
  if (!email) return { error: "E-mail inválido." };

  const admin = createSupabaseAdmin();
  const localState = await loadAddMemberLocalState(admin, projectId, email);
  if (localState.status === "error") return { error: localState.error };

  const owner = await resolveVerifiedClerkEmailOwner(projectId, email);
  if (owner.status === "error") return { error: owner.error };
  if (
    localState.mappedPendingUserId &&
    (owner.status !== "resolved" ||
      owner.userId !== localState.mappedPendingUserId)
  ) {
    return {
      error:
        "Este pré-registro já pertence a outra conta Clerk e não pode ser reutilizado.",
    };
  }

  const identity =
    owner.status === "resolved"
      ? await resolveCurrentClerkMemberIdentity(
          admin,
          projectId,
          owner.userId,
          owner.snapshotVersion,
        )
      : await resolvePendingMemberIdentity(email, localState.emailProfile);
  if (identity.status === "error") return { error: identity.error };

  const { error } = await admin.rpc("add_project_member_with_identity_proof", {
    p_project_id: projectId,
    p_user_id: identity.userId,
    p_role: role,
    p_email: email,
    p_expected_snapshot_version: identity.expectedSnapshotVersion,
  });

  if (error) {
    if (error.code === "23505") {
      return { error: "Usuário já é membro deste projeto." };
    }
    if (error.code === "40001") {
      return { error: "A posse verificada do e-mail mudou. Tente novamente." };
    }
    return { error: memberServerError("inserção do membro", error, ADD_COPY) };
  }

  revalidatePath(`/projects/${projectId}`);
  return { pending: identity.pending };
}

// Corrige o e-mail de um membro ainda pendente (activated_at IS NULL).
// Efeito é global: o placeholder é um só, então a correção vale para
// todos os projetos em que ele está pré-registrado — `otherProjectsCount`
// permite à UI avisar o coordenador quando há outros projetos afetados.
export async function updatePendingMemberEmail(
  projectId: string,
  memberUserId: string,
  rawNewEmail: string,
): Promise<{ error?: string; otherProjectsCount?: number }> {
  const gate = await requireCoordinator(
    projectId,
    "Apenas coordenadores podem corrigir e-mails.",
  );
  if (!gate.ok) return { error: gate.error };

  const newEmail = normalizeEmail(rawNewEmail);
  if (!newEmail) return { error: "E-mail inválido." };

  const admin = createSupabaseAdmin();

  const [membershipResult, targetProfileResult, emailOwnerResult, mapping] = await Promise.all([
    admin
      .from("project_members")
      .select("id")
      .eq("project_id", projectId)
      .eq("user_id", memberUserId)
      .maybeSingle(),
    admin
      .from("profiles")
      .select("id, activated_at")
      .eq("id", memberUserId)
      .maybeSingle(),
    admin.from("profiles").select("id").eq("email", newEmail).maybeSingle(),
    readHasClerkMapping(admin, memberUserId),
  ]);
  const lookupError =
    membershipResult.error ??
    targetProfileResult.error ??
    emailOwnerResult.error;
  if (lookupError) return { error: memberServerError("leitura do e-mail pendente", lookupError, EMAIL_UPDATE_COPY) };
  const membership = membershipResult.data;
  const targetProfile = targetProfileResult.data;
  const emailOwner = emailOwnerResult.data;

  if (!membership || !targetProfile) {
    return { error: "Membro não encontrado neste projeto." };
  }
  if (targetProfile.activated_at !== null) {
    return {
      error: "Membro já ativou a conta: o e-mail não pode mais ser corrigido aqui.",
    };
  }
  if (emailOwner && emailOwner.id !== memberUserId) {
    return { error: "Este e-mail já está em uso por outra conta." };
  }

  if (mapping.status === "error") return { error: mapping.error };
  if (mapping.mapped) {
    return {
      error:
        "Este membro já está vinculado a uma conta Clerk e não pode ter o e-mail de pré-registro alterado.",
    };
  }

  // O trigger de auth.users serializa esta correção com claims Clerk, revalida
  // que o profile continua pendente e sem mapping e atualiza profiles.email na
  // mesma transação; uma segunda escrita manual abriria estado parcial.
  const { error: authError } = await admin.auth.admin.updateUserById(
    memberUserId,
    { email: newEmail, email_confirm: true },
  );
  if (authError) {
    return { error: memberServerError("troca do e-mail pendente", authError, EMAIL_UPDATE_COPY) };
  }

  const { count, error: countError } = await admin
    .from("project_members")
    .select("id", { count: "exact", head: true })
    .eq("user_id", memberUserId)
    .neq("project_id", projectId);
  // O e-mail já mudou: `{ error }` aqui faria repetir uma troca concluída. A
  // contagem só alimenta o aviso de que ela vale em outros projetos.
  if (countError) {
    console.error("[members] contagem dos outros projetos do membro falhou", countError.message);
  }

  revalidatePath(`/projects/${projectId}`);
  return { otherProjectsCount: count ?? 0 };
}

export async function removeMember(memberId: string) {
  const supabase = await createSupabaseServer();
  const { data, error } = await supabase
    .rpc("remove_project_member", { p_member_id: memberId })
    .maybeSingle();

  if (error) return { error: error.message };
  const removed = data as { project_id: string } | null;
  if (!removed) return { error: "Membro não encontrado ou sem permissão." };
  const projectId = removed.project_id;

  revalidatePath(`/projects/${projectId}`);
}

export async function changeRole(
  memberId: string,
  role: "coordenador" | "pesquisador",
) {
  const supabase = await createSupabaseServer();
  const { data: member, error } = await supabase
    .from("project_members")
    .update({ role })
    .eq("id", memberId)
    .select("project_id")
    .maybeSingle();

  if (error) return { error: memberServerError("troca do papel", error, "Não foi possível alterar o papel do membro. Tente novamente.") };
  if (!member) return { error: "Membro não encontrado ou sem permissão." };
  const projectId = member.project_id;
  revalidatePath(`/projects/${projectId}`);
}

// Define se um membro pode resolver dificuldades LLM, erros LLM e comentários
// de outros pesquisadores. RLS é declarativa: habilitar/desabilitar passa a
// valer no próximo request, sem backlog a reprocessar.
export async function setCanResolve(
  memberId: string,
  canResolve: boolean,
): Promise<{ error?: string }> {
  const supabase = await createSupabaseServer();
  const { data: member, error } = await supabase
    .from("project_members")
    .update({ can_resolve: canResolve })
    .eq("id", memberId)
    .select("project_id")
    .maybeSingle();

  if (error) return { error: memberServerError("permissão de resolver", error, PERMISSION_COPY) };
  if (!member) return { error: "Membro não encontrado ou sem permissão." };
  const projectId = member.project_id;

  revalidatePath(`/projects/${projectId}`);
  revalidatePath(`/projects/${projectId}/config/members`);
  return {};
}

// Define se um membro entra no sorteio de árbitros para casos contestados.
// Em ambos os sentidos dispara retryPendingArbitrations para realocar o
// backlog — a contagem volta em `retried` para a UI informar o coordenador.
//
// Habilita (canArbitrate=true): drena os field_reviews que estavam sem árbitro
// elegível (arbitrator_id IS NULL), sem esperar o próximo submitAutoReview.
//
// Desabilita (canArbitrate=false): a RPC atualiza a permissão e solta as
// arbitragens não concluídas na mesma transação; em seguida re-sorteamos os
// casos liberados. Assim não existe janela com a permissão alterada e os casos
// ainda presos ao antigo árbitro.
export async function setCanArbitrate(
  memberId: string,
  canArbitrate: boolean,
): Promise<{
  error?: string;
  retried?: { assigned: number; stillNoPool: number };
}> {
  const supabase = await createSupabaseServer();
  const { data, error } = await supabase
    .rpc("set_member_arbitration_permission", {
      p_member_id: memberId,
      p_enabled: canArbitrate,
    })
    .maybeSingle();

  if (error) return { error: memberServerError("permissão de arbitrar", error, PERMISSION_COPY) };
  const member = data as { project_id: string } | null;
  if (!member) return { error: "Membro não encontrado ou sem permissão." };
  const projectId = member.project_id;

  let retried: { assigned: number; stillNoPool: number } | undefined;
  const result = await retryPendingArbitrations(projectId);
  if (result.success) {
    retried = { assigned: result.assigned, stillNoPool: result.stillNoPool };
  }

  revalidatePath(`/projects/${projectId}`);
  revalidatePath(`/projects/${projectId}/config/members`);
  return { retried };
}

// Define se um membro entra no sorteio de revisores de comparação
// (assignComparisonReviewer). Espelha setCanArbitrate: em ambos os sentidos
// dispara retryPendingComparisons para realocar o backlog — a contagem volta em
// `retried` para a UI informar o coordenador.
//
// Habilita: drena os documentos divergentes que estavam sem revisor elegível.
// Desabilita: a RPC atualiza a permissão e solta as comparações pendentes na
// mesma transação; em seguida re-sorteamos os casos liberados.
export async function setCanCompare(
  memberId: string,
  canCompare: boolean,
): Promise<{
  error?: string;
  retried?: { assigned: number; stillNoPool: number };
}> {
  const supabase = await createSupabaseServer();
  const { data, error } = await supabase
    .rpc("set_member_comparison_permission", {
      p_member_id: memberId,
      p_enabled: canCompare,
    })
    .maybeSingle();

  if (error) return { error: memberServerError("permissão de comparar", error, PERMISSION_COPY) };
  const member = data as { project_id: string } | null;
  if (!member) return { error: "Membro não encontrado ou sem permissão." };
  const projectId = member.project_id;

  let retried: { assigned: number; stillNoPool: number } | undefined;
  const result = await retryPendingComparisons(projectId);
  if (result.success) {
    retried = { assigned: result.assigned, stillNoPool: result.stillNoPool };
  }

  revalidatePath(`/projects/${projectId}`);
  revalidatePath(`/projects/${projectId}/config/members`);
  return { retried };
}
