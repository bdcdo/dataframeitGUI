"use client";

import { useState } from "react";

export type OnDemandState<T> =
  | { status: "idle" | "loading" }
  | { status: "loaded"; value: T }
  | { status: "error"; message: string };

const LOAD_FAILED = "Não foi possível carregar. Feche e abra para tentar de novo.";

/**
 * Conteúdo que só é buscado quando alguém o abre. Vem uma vez: reabrir mostra o
 * que já chegou, e depois de uma falha pedir de novo tenta outra vez.
 */
export function useOnDemand<T>(load: () => Promise<{ value?: T; error?: string }>) {
  const [state, setState] = useState<OnDemandState<T>>({ status: "idle" });

  const fetchValue = async () => {
    try {
      const { value, error } = await load();
      setState(value === undefined ? { status: "error", message: error ?? LOAD_FAILED } : { status: "loaded", value });
    } catch {
      // A action rejeita quando a rede cai: sem isto, ficaria carregando para sempre.
      setState({ status: "error", message: LOAD_FAILED });
    }
  };

  const request = () => {
    if (state.status === "loading" || state.status === "loaded") return;
    setState({ status: "loading" });
    void fetchValue();
  };

  return [state, request] as const;
}
