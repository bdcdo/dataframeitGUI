import { useState } from "react";
import type { MemberRow } from "@/components/members/member-list-utils";

// Agrupa os estados que controlam quais dialogs estão abertos em MemberList,
// extraídos do corpo do componente para manter a contagem de useState baixa.
// Os pending-ids dos Switches de permissão vivem em useTogglePermission (um
// por toggle), não aqui.
export function useMemberListDialogs() {
  const [editingEmailMemberId, setEditingEmailMemberId] = useState<string | null>(null);
  // Confirmação de remoção (#177): guarda o membro inteiro, não o id, porque a
  // pergunta precisa nomeá-lo e a linha some da lista assim que a action volta.
  const [removingMember, setRemovingMember] = useState<MemberRow | null>(null);

  return {
    editingEmailMemberId,
    setEditingEmailMemberId,
    removingMember,
    setRemovingMember,
  };
}
