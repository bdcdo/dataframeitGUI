import { useCallback, useLayoutEffect, useOptimistic, useRef, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  resolveReviewComment,
  reopenReviewComment,
  resolveDifficulty,
  reopenDifficulty,
  resolveNote,
  reopenNote,
  resolveDuvida,
  reopenDuvida,
} from "@/actions/stats";
import { resolveProjectComment, reopenProjectComment } from "@/actions/project-comments";
import type { ReviewComment } from "./comment-card-utils";

type ActionResult = Promise<{ success?: boolean; error?: string }>;

function resolveComment(projectId: string, comment: ReviewComment): ActionResult {
  if (comment.source === "anotacao") {
    return resolveProjectComment(comment.id.slice("anotacao-".length), projectId);
  }
  if (comment.source === "nota") return resolveNote(projectId, comment.id.slice("nota-".length));
  if (comment.source === "duvida" && comment.duvidaReviewId && comment.duvidaRespondentId) {
    return resolveDuvida(projectId, comment.duvidaReviewId, comment.duvidaRespondentId);
  }
  if (comment.source === "dificuldade" && comment.difficultyResponseId) {
    return resolveDifficulty(projectId, comment.difficultyResponseId, comment.difficultyDocumentId!);
  }
  return resolveReviewComment(comment.id, projectId);
}

function reopenComment(projectId: string, comment: ReviewComment): ActionResult {
  if (comment.source === "anotacao") {
    return reopenProjectComment(comment.id.slice("anotacao-".length), projectId);
  }
  if (comment.source === "nota") return reopenNote(projectId, comment.id.slice("nota-".length));
  if (comment.source === "duvida" && comment.duvidaReviewId && comment.duvidaRespondentId) {
    return reopenDuvida(projectId, comment.duvidaReviewId, comment.duvidaRespondentId);
  }
  if (comment.source === "dificuldade" && comment.difficultyResponseId) {
    return reopenDifficulty(projectId, comment.difficultyResponseId);
  }
  return reopenReviewComment(comment.id, projectId);
}

/**
 * Resolver e reabrir um comentário, um por vez. `activeId` é o comentário cuja
 * ação está em curso: a lista desabilita só o card dele, porque redesenhar
 * centenas segurava a tela a cada clique, e a ref ignora o clique nos demais
 * (mesmo desenho dos erros do LLM).
 */
export function useCommentResolution(projectId: string) {
  const { refresh } = useRouter();
  const [, startTransition] = useTransition();
  const [activeId, setActiveId] = useOptimistic<string | null>(null);
  const busy = useRef(false);
  // De layout, para o clique já valer no quadro em que o card volta.
  useLayoutEffect(() => {
    busy.current = activeId !== null;
  }, [activeId]);

  const run = useCallback((
    comment: ReviewComment,
    action: (projectId: string, comment: ReviewComment) => ActionResult,
    done: string,
  ) => {
    if (busy.current) return;
    busy.current = true;
    startTransition(async () => {
      setActiveId(comment.id);
      const result = await action(projectId, comment);
      if (result.error) {
        toast.error(result.error);
      } else {
        toast.success(done);
        refresh();
      }
    });
  }, [projectId, refresh, setActiveId]);

  const handleResolve = useCallback(
    (comment: ReviewComment) => run(comment, resolveComment, "Comentário resolvido"),
    [run],
  );
  const handleReopen = useCallback(
    (comment: ReviewComment) => run(comment, reopenComment, "Comentário reaberto"),
    [run],
  );

  return { activeId, handleResolve, handleReopen };
}
