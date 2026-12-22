import type { ProjectMember, Profile } from "@/lib/types";

// `Omit` antes da interseção: ProjectMember declara `profiles?: Profile`, e
// `Profile | undefined` interseccionado com `Profile | null` colapsa para
// `Profile`. Sem o Omit o tipo afirmaria que o perfil sempre existe, enquanto o
// join da página devolve null para membro sem profile — o caso que
// memberDisplayName cobre com "Sem perfil".
export type MemberRow = Omit<ProjectMember, "profiles"> & {
  profiles: Profile | null;
  accessState: MemberAccessState;
  isClaimable: boolean;
};

export type MemberAccessState = "ready" | "pending" | "unavailable";

export interface ClerkMappingAccessState {
  access_sync_version: number;
  clerk_deleted: boolean;
}

export type ClerkMappingAccessRow = ClerkMappingAccessState & {
  supabase_user_id: string;
};

export function clerkMappingAccessStatesByUserId(
  mappings: readonly ClerkMappingAccessRow[],
): Map<string, ClerkMappingAccessState> {
  return new Map(
    mappings.map((mapping) => [
      mapping.supabase_user_id,
      {
        access_sync_version: mapping.access_sync_version,
        clerk_deleted: mapping.clerk_deleted,
      },
    ]),
  );
}

function isClerkMappingAccessReady(
  mapping: ClerkMappingAccessState | undefined,
): boolean {
  if (!mapping) return false;
  return mapping.access_sync_version >= 1 && !mapping.clerk_deleted;
}

export function projectMemberAccessState(
  profileActivatedAt: string | null | undefined,
  mapping: ClerkMappingAccessState | undefined,
): MemberAccessState {
  if (profileActivatedAt != null && isClerkMappingAccessReady(mapping)) {
    return "ready";
  }
  if (profileActivatedAt === null && mapping === undefined) return "pending";
  return "unavailable";
}

export function canEditPendingMemberEmail(
  profileActivatedAt: string | null | undefined,
  hasClerkMapping: boolean,
): boolean {
  return profileActivatedAt === null && !hasClerkMapping;
}

// O trim impede que um `first_name` só de espaços conte como nome, como em
// `profileFullName`.
export function memberDisplayName(m: MemberRow): string {
  return m.profiles?.first_name?.trim() || m.profiles?.email || "Sem perfil";
}

// E-mail que desambigua o nome exibido, quando acrescenta informação.
// memberDisplayName já cai no e-mail quando não há first_name, então repeti-lo
// entre parênteses duplicaria o mesmo texto na mesma frase.
export function memberSecondaryEmail(m: MemberRow): string | null {
  const email = m.profiles?.email;
  if (!email || email === memberDisplayName(m)) return null;
  return email;
}
