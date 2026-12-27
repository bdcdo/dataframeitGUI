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
 * contagem é a de agora. Só vem marcado o que já foi pedido, e desmarcar retira o
 * pedido: a coordenação já conviveu com essas respostas e escolhe quais refazer.
 */
export function ReopenQuestionsDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const { refresh } = useRouter();
  const [preview, setPreview] = useState<Preview | null>(null);
  // `null`: ninguém mexeu nas marcas, e valem as do que já foi pedido.
  const [edited, setEdited] = useState<ReadonlySet<string> | null>(null);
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

  const questions = preview && "questions" in preview ? preview.questions : [];
  const alreadyAsked = new Set(questions.flatMap(({ name, open }) => (open > 0 ? [name] : [])));
  const asked = edited ?? alreadyAsked;
  const kept = [...alreadyAsked.difference(asked)];
  const reopens = questions.some(({ name, codings, open }) => asked.has(name) && open < codings);

  const handleConfirm = () =>
    startTransition(async () => {
      try {
        const result = await requestOutdatedQuestions(projectId, { asked: [...asked], kept });
        if ("error" in result) {
          toast.error(result.error);
          return;
        }
        toast.success(
          reopens
            ? `${plural(result.codings, "codificação voltou", "codificações voltaram")} a ficar em aberto.`
            : "Pedido retirado. As respostas anteriores continuam valendo.",
        );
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
            Perguntas que mudaram depois de respondidas nesta rodada, em documentos atribuídos.
          </DialogDescription>
        </DialogHeader>
        <PreviewBody preview={preview} asked={asked} onAskedChange={setEdited} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button disabled={isPending || !(reopens || kept.length > 0)} onClick={handleConfirm}>
            {!reopens && kept.length > 0 ? "Retirar pedido" : "Pedir de novo"}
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
    return <p className="text-sm">Nenhuma codificação atribuída nesta rodada respondeu uma versão anterior da pergunta.</p>;
  }
  return (
    <AskAgainList
      legend="Perguntas alteradas"
      questions={preview.questions}
      asked={asked}
      onAskedChange={onAskedChange}
      hint="A pergunta marcada volta a ficar em aberto, só ela, para quem a respondeu antes da mudança, com a resposta anterior à vista para confirmar ou trocar. Desmarcar uma já pedida retira o pedido."
    />
  );
}
