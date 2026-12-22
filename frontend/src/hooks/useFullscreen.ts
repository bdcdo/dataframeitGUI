"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Modo tela cheia + atalhos de teclado (Esc sai, Ctrl+Shift+F alterna).
 * Extraído de `CodingPage` para reduzir o estado/effect do container.
 */
export function useFullscreen(): {
  isFullscreen: boolean;
  toggleFullscreen: () => void;
} {
  const [isFullscreen, setFullscreen] = useState(false);
  const toggleFullscreen = useCallback(() => setFullscreen((prev) => !prev), []);

  useEffect(() => {
    // Sem ler o estado no handler, o effect registra o listener uma vez só em
    // vez de re-registrar a cada toggle.
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFullscreen(false);
      if (e.key === "F" && e.ctrlKey && e.shiftKey) {
        e.preventDefault();
        toggleFullscreen();
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [toggleFullscreen]);

  return { isFullscreen, toggleFullscreen };
}
