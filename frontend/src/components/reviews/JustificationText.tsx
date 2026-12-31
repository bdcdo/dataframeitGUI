import type { OnDemandState } from "@/hooks/useOnDemand";

/** A justificativa aberta: o texto, ou por que ele ainda não está na tela. */
export function JustificationText<T>({
  state,
  textOf,
}: {
  state: OnDemandState<T>;
  textOf: (loaded: T) => string | undefined;
}) {
  if (state.status === "error") {
    return <p role="alert" className="ml-6 text-xs text-destructive">{state.message}</p>;
  }
  if (state.status !== "loaded") {
    return <p role="status" className="ml-6 text-xs text-muted-foreground">Carregando justificativa…</p>;
  }
  return (
    <blockquote className="ml-6 border-l-2 pl-2 text-xs text-muted-foreground whitespace-pre-wrap">
      {textOf(state.value) ?? "A resposta mudou desde que a página abriu. Recarregue para ver a justificativa."}
    </blockquote>
  );
}
