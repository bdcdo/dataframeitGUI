"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  previewOutdatedQuestions,
  requestOutdatedQuestions,
  type OutdatedQuestion,
} from "@/actions/reopened-questions";
import { AskAgainList } from "@/components/shared/field-editor/AskAgainList";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { actionErrorMessage } from "@/lib/server-error";
import { plural } from "@/lib/utils";

type Preview = { questions: OutdatedQuestion[] } | { error: string };

/**
 * Pedir de novo perguntas que já tinham mudado. Montado a cada abertura: a
 * contagem é a de agora. Nada vem marcado, porque a coordenação já conviveu com
 * essas respostas e escolhe quais refazer.
 */
export function ReopenQuestionsDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const { refresh } = useRouter();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    let current = true;
    void previewOutdatedQuestions(projectId)
      .catch((e: unknown) => ({ error: actionErrorMessage(e, "Não foi possível contar as respostas desatualizadas.") }))
      .then((result) => {
        if (current) setPreview(result);
      });
    return () => {
      current = false;
    };
  }, [projectId]);

  const handleConfirm = () =>
    startTransition(async () => {
      try {
        const result = await requestOutdatedQuestions(projectId, [...asked]);
        if ("error" in result) {
          toast.error(result.error);
          return;
        }
        toast.success(`${plural(result.codings, "codificação voltou", "codificações voltaram")} a ficar em aberto.`);
        onClose();
        refresh();
      } catch (e: unknown) {
        toast.error(actionErrorMessage(e, "Não foi possível reabrir as perguntas."));
      }
    });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Pedir de novo perguntas alteradas</DialogTitle>
          <DialogDescription>
            Perguntas que mudaram depois de respondidas nesta rodada e ainda não foram pedidas de novo.
          </DialogDescription>
        </DialogHeader>
        <PreviewBody preview={preview} asked={asked} onAskedChange={setAsked} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button disabled={isPending || asked.size === 0} onClick={handleConfirm}>
            Pedir de novo
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PreviewBody({
  preview,
  asked,
  onAskedChange,
}: {
  preview: Preview | null;
  asked: ReadonlySet<string>;
  onAskedChange: (asked: ReadonlySet<string>) => void;
}) {
  if (!preview) return <p role="status" className="text-sm">Contando as respostas desatualizadas…</p>;
  if ("error" in preview) return <p role="alert" className="text-sm">{preview.error}</p>;
  if (preview.questions.length === 0) {
    return <p className="text-sm">Nenhuma resposta desta rodada é de uma versão anterior da pergunta.</p>;
  }
  return (
    <AskAgainList
      legend="Perguntas alteradas"
      questions={preview.questions}
      asked={asked}
      onAskedChange={onAskedChange}
      hint="A pergunta marcada volta a ficar em aberto, só ela, para quem a respondeu antes da mudança, com a resposta anterior à vista para confirmar ou trocar."
    />
  );
}
