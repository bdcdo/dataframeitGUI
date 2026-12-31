"use client";

import { useOptimistic, useState, useTransition } from "react";
import {
  removeMember,
  changeRole,
  setCanArbitrate,
  setCanResolve,
} from "@/actions/members";
import { ConfirmActionDialog } from "@/components/ui/confirm-action-dialog";
import { toast } from "sonner";
import { withErrorCode } from "@/lib/server-error";
import { MemberRow } from "./MemberRow";
import {
  memberDisplayName,
  memberSecondaryEmail,
  type MemberRow as MemberRowData,
} from "./member-list-utils";
import {
  buildRetriableToggleMessage,
  useTogglePermission,
} from "./useTogglePermission";

interface MemberListProps {
  projectId: string;
  members: MemberRowData[];
  currentUserId: string;
}

async function changeRoleWithToast(
  memberId: string,
  newRole: "coordenador" | "pesquisador",
) {
  const result = await changeRole(memberId, newRole);
  if (result?.error) {
    toast.error(result.error);
  } else {
    toast.success("Papel atualizado");
  }
}

export function MemberList({
  projectId,
  members,
  currentUserId,
}: MemberListProps) {
  const [editingEmailMemberId, setEditingEmailMemberId] = useState<
    string | null
  >(null);
  // Confirmação de remoção (#177): guarda o membro inteiro, não o id, porque a
  // pergunta precisa nomeá-lo e a linha some da lista assim que a action volta.
  const [removingMember, setRemovingMember] = useState<MemberRowData | null>(
    null,
  );
  const [, startTransition] = useTransition();
  const [isRemoving, startRemoving] = useTransition();

  // A remoção é irreversível para o trabalho pendente do membro, então só o
  // sucesso fecha o diálogo: erro e falha de rede mantêm a confirmação em cena
  // para o coordenador tentar de novo sem reabrir e reencontrar a linha.
  const confirmRemove = () => {
    if (!removingMember) return;
    const memberId = removingMember.id;
    startRemoving(async () => {
      try {
        const result = await removeMember(memberId);
        if (result.error) {
          toast.error(result.error);
          return;
        }
        toast.success(buildRetriableToggleMessage("Membro removido", result.retried));
        setRemovingMember(null);
      } catch (error) {
        console.error("[MemberList] erro ao remover membro", error);
        toast.error(withErrorCode(error, "Não foi possível remover o membro. Tente novamente."));
      }
    });
  };

  // useOptimistic: o Switch reflete imediatamente o valor escolhido enquanto o
  // server action roda. Sem isso, o `checked` permanece no valor antigo até o
  // revalidatePath devolver — em conexão lenta parece que o clique não pegou.
  const [optimisticMembers, applyOptimistic] = useOptimistic<
    MemberRowData[],
    {
      memberId: string;
      patch: Partial<
        Pick<MemberRowData, "can_arbitrate" | "can_resolve">
      >;
    }
  >(members, (current, update) =>
    current.map((m) =>
      m.id === update.memberId ? { ...m, ...update.patch } : m,
    ),
  );

  const arbitrate = useTogglePermission(
    setCanArbitrate,
    (value) => ({ can_arbitrate: value }),
    (value, retried) =>
      buildRetriableToggleMessage(
        `Arbitragem ${value ? "habilitada" : "desabilitada"}`,
        retried,
      ),
    applyOptimistic,
    startTransition,
  );
  const resolve = useTogglePermission(
    setCanResolve,
    (value) => ({ can_resolve: value }),
    (value) =>
      value
        ? "Permissão para resolver habilitada."
        : "Permissão para resolver desabilitada.",
    applyOptimistic,
    startTransition,
  );

  const removalName = removingMember ? memberDisplayName(removingMember) : null;
  const removalEmail = removingMember
    ? memberSecondaryEmail(removingMember)
    : null;

  return (
    <div className="space-y-2">
      {optimisticMembers.map((m) => (
        <MemberRow
          key={m.id}
          member={m}
          projectId={projectId}
          currentUserId={currentUserId}
          editingEmailMemberId={editingEmailMemberId}
          onEditingEmailChange={setEditingEmailMemberId}
          pendingArbitrateId={arbitrate.pendingId}
          pendingResolveId={resolve.pendingId}
          onToggleArbitrate={arbitrate.toggle}
          onToggleResolve={resolve.toggle}
          onChangeRole={(memberId, newRole) =>
            void changeRoleWithToast(memberId, newRole)
          }
          onRequestRemove={setRemovingMember}
        />
      ))}
      <ConfirmActionDialog
        open={!!removingMember}
        onClose={() => setRemovingMember(null)}
        title="Remover membro?"
        description={
          removalName ? (
            <>
              Remover <strong>{removalName}</strong>
              {removalEmail ? <> ({removalEmail})</> : null} deste projeto? As
              tarefas que não concluiu, mesmo as já começadas, são liberadas e
              podem ir para outra pessoa. As respostas e os votos já dados
              ficam.
            </>
          ) : null
        }
        confirmLabel="Remover"
        pendingLabel="Removendo…"
        destructive
        isPending={isRemoving}
        onConfirm={confirmRemove}
      />
    </div>
  );
}
