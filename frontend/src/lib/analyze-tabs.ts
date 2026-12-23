import { usesAutoReview } from "@/lib/auto-review-computed";
import type { AutomationMode } from "@/lib/types";

// Decide quais abas de revisão aparecem em /analyze, a partir do modo de
// automação do projeto e do trabalho ativo do usuário. Pura — testável sem DB.
//
// Regra: o coordenador vê as abas do mecanismo ATIVO no projeto (modo). O
// pesquisador vê Auto-revisão sempre que o projeto a usa, porque a fila é
// calculada e a aba vazia já diz que não há pendência; Arbitragem enquanto
// tiver assignment aberto e campo contestado sem veredito final; e Comparação
// enquanto tiver assignment. Atribuições e Codificar são sempre visíveis (não
// passam por aqui).
export function computeAnalyzeTabVisibility(opts: {
  mode: AutomationMode | null | undefined;
  isCoordinator: boolean;
  hasPendingArbitragem: boolean;
  hasComparacaoAssignment: boolean;
}): { showAutoReview: boolean; showArbitragem: boolean; showCompare: boolean } {
  const {
    mode,
    isCoordinator,
    hasPendingArbitragem,
    hasComparacaoAssignment,
  } = opts;

  const autoReview = usesAutoReview(mode ?? null);
  const coordSeesCompare =
    isCoordinator && (mode === "compare_humans" || mode === "compare_llm");

  return {
    showAutoReview: autoReview,
    showArbitragem: (isCoordinator && autoReview) || hasPendingArbitragem,
    showCompare: coordSeesCompare || hasComparacaoAssignment,
  };
}
