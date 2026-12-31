"use client";

import { respondentKey, type FieldResponse } from "./compare-types";

// Subconjunto de `FieldResponse` que o aviso consome — derivado do tipo
// canônico para que mudanças de semântica lá virem erro de tipo aqui.
type UnansweredResponse = Pick<
  FieldResponse,
  "id" | "respondent_type" | "respondent_name" | "respondent_id" | "answer" | "isFieldStale" | "isApplicable"
>;

// Quem ficou sem resposta não tem card, e sem aviso a tela parecia mostrar todas
// (issue #247, ponto 3). Só conta quem tinha a pergunta a responder:
//  - `isApplicable`: ela existia e a condição dela se cumpria;
//  - `!isFieldStale`: e na versão atual, para o caso em que a resposta não prova
//    o schema em que foi dada.
// O LLM ganha linha própria: para o revisor, a falta dele é falha da execução, e
// não de uma pessoa a cobrar. Em "Apenas humano" ele nem chega aqui
// (`useCompareFieldData`).
const isUnanswered = (r: UnansweredResponse) =>
  r.answer === undefined && r.isApplicable && !r.isFieldStale;

export function UnansweredNotice({ responses }: { responses: UnansweredResponse[] }) {
  const unanswered = responses.filter(isUnanswered);
  // Pela mesma chave da contagem de humanos da fila, sem fundir anônimos.
  const humans = [
    ...new Map(unanswered.filter((r) => r.respondent_type === "humano").map((r) => [respondentKey(r), r])).values(),
  ];
  const llmMissing = unanswered.some((r) => r.respondent_type === "llm");
  if (humans.length === 0 && !llmMissing) return null;

  return (
    <div className="mt-2 rounded-md border border-dashed border-muted-foreground/20 bg-muted/30 px-2.5 py-1.5 text-[11px] leading-tight text-muted-foreground">
      {humans.length > 0 && (
        <p>
          {humans.length === 1
            ? "1 respondente não preencheu este campo"
            : `${humans.length} respondentes não preencheram este campo`}
          : {humans.map((r) => r.respondent_name).join(", ")}
        </p>
      )}
      {llmMissing && <p>O LLM não respondeu esta pergunta</p>}
    </div>
  );
}
