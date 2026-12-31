"use client";

import { useDeferredValue, useEffect, useState } from "react";

/**
 * Quantos itens de uma lista longa já vão para a tela: os primeiros `initial`
 * na abertura e mais `step` por vez, até `total`, sem depender de rolagem nem de
 * clique. Hidratar centenas de linhas de uma vez deixava a tela segundos sem
 * responder. O DOM termina completo, então Ctrl+F, teclado e leitor de tela
 * alcançam tudo (ver "Lista longa se completa sozinha", em `docs/UI.md`).
 *
 * A conta nunca diminui: filtrar, decidir ou receber dados novos do servidor não
 * devolve a lista ao começo. Buscas, totais e contadores devem usar a lista
 * inteira, nunca o recorte.
 */
export function useProgressiveCount(
  total: number,
  { initial, step }: { initial: number; step: number },
): number {
  const [target, setTarget] = useState(initial);
  // Valor adiado, e não `startTransition`: o render cede a vez ao clique do mesmo
  // jeito, mas uma transição esperaria a Server Action em curso para terminar.
  const count = useDeferredValue(target);

  useEffect(() => {
    if (count >= total) return;
    const timer = setTimeout(() => setTarget(count + step), 0);
    return () => clearTimeout(timer);
  }, [count, total, step]);

  return Math.min(count, total);
}
