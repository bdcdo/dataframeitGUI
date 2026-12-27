import type { QueueAbsence, QueueAbsenceReason } from "@/lib/compare-types";

const REASON_TEXT: Record<QueueAbsenceReason, string> = {
  filtro: "fora dos filtros escolhidos nesta tela",
  versao: "só com respostas anteriores à última versão MAJOR",
  concordam: "com todas as respostas de acordo",
  aguardam_resposta: "com pergunta alterada à espera de nova resposta de quem codificou",
  faltam_respostas: "sem respostas suficientes para comparar (falta a do LLM ou a de alguém da equipe)",
  indisponivel: "sem resposta enviada, ou com exclusão em análise",
};
// O que a pessoa pode desfazer na própria tela vem primeiro.
const REASON_ORDER: QueueAbsenceReason[] = [
  "filtro",
  "versao",
  "aguardam_resposta",
  "faltam_respostas",
  "indisponivel",
  "concordam",
];

/** Quantos documentos ficaram fora da fila, por motivo. */
export function QueueAbsenceList({ absence }: { absence: QueueAbsence }) {
  return (
    <ul className="space-y-1 text-xs text-muted-foreground">
      {REASON_ORDER.map((reason) => {
        const count = absence.reasons[reason];
        if (!count) return null;
        const versions = reason === "versao" ? ` (${absence.olderVersions.join(", ")})` : "";
        return (
          <li key={reason}>
            <span className="font-medium text-foreground">{count}</span> {REASON_TEXT[reason]}
            {versions}
          </li>
        );
      })}
    </ul>
  );
}
