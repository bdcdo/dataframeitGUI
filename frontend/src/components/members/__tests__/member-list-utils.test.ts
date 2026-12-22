import { describe, expect, it } from "vitest";

import {
  canEditPendingMemberEmail,
  memberDisplayName,
  memberSecondaryEmail,
  projectMemberAccessState,
  type MemberRow,
} from "@/components/members/member-list-utils";

describe("project member activation", () => {
  it("profile ativo exige mapping Clerk pronto", () => {
    expect(
      projectMemberAccessState(
        "2026-07-15T12:00:00Z",
        { access_sync_version: 1, clerk_deleted: false },
      ),
    ).toBe("ready");
    expect(
      projectMemberAccessState(
        "2026-07-15T12:00:00Z",
        { access_sync_version: 0, clerk_deleted: true },
      ),
    ).toBe("unavailable");
    expect(
      projectMemberAccessState(
        "2026-07-15T12:00:00Z",
        undefined,
      ),
    ).toBe("unavailable");
  });

  it("só permite editar placeholder pendente ainda sem mapping Clerk", () => {
    const activeAt = "2026-07-15T12:00:00Z";
    expect(canEditPendingMemberEmail(null, false)).toBe(true);
    expect(canEditPendingMemberEmail(null, true)).toBe(false);
    expect(canEditPendingMemberEmail(activeAt, false)).toBe(false);
    expect(canEditPendingMemberEmail(undefined, false)).toBe(false);
  });

  it("placeholder sem mapping está pendente; com mapping, sem acesso", () => {
    expect(projectMemberAccessState(null, undefined)).toBe("pending");
    expect(
      projectMemberAccessState(null, { access_sync_version: 1, clerk_deleted: false }),
    ).toBe("unavailable");
  });
});

describe("identificação do membro na confirmação de remoção", () => {
  function memberWithProfile(profile: MemberRow["profiles"]): MemberRow {
    return {
      id: "member-1",
      project_id: "project-1",
      user_id: "user-1",
      role: "pesquisador",
      can_arbitrate: false,
      can_resolve: false,
      can_compare: false,
      accessState: "ready",
      isClaimable: false,
      profiles: profile,
    };
  }

  const baseProfile = {
    id: "user-1",
    email: "ana@example.com",
    first_name: null,
    last_name: null,
    created_at: "2026-01-01T00:00:00Z",
    activated_at: "2026-01-02T00:00:00Z",
  };

  it("omite o e-mail quando ele já é o nome exibido", () => {
    const member = memberWithProfile(baseProfile);

    expect(memberDisplayName(member)).toBe("ana@example.com");
    expect(memberSecondaryEmail(member)).toBeNull();
  });

  it("mantém o e-mail quando ele desambigua o primeiro nome", () => {
    const member = memberWithProfile({ ...baseProfile, first_name: "Ana" });

    expect(memberDisplayName(member)).toBe("Ana");
    expect(memberSecondaryEmail(member)).toBe("ana@example.com");
  });

  it("first_name só de espaços não conta como nome", () => {
    const member = memberWithProfile({ ...baseProfile, first_name: "   " });

    expect(memberDisplayName(member)).toBe("ana@example.com");
    expect(memberSecondaryEmail(member)).toBeNull();
  });

  it("não inventa e-mail para membro sem perfil", () => {
    const member = memberWithProfile(null);

    expect(memberDisplayName(member)).toBe("Sem perfil");
    expect(memberSecondaryEmail(member)).toBeNull();
  });
});
