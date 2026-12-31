// Conjunto de comparação de um documento: a regra única que decide quais
// respostas contam e onde elas divergem. Fila (compare-queue.ts) e fecho
// (compare-assignment-sync.ts) consomem este módulo; cada um continua dono da
// própria busca no Supabase e entrega aqui as linhas já carregadas.
//
// Definições (este cabeçalho é a fonte delas):
//
// - Respostas que contam: as que passam em `responseQualifiesForVersion`
//   (compare-version.ts) sob o piso de versão recebido. Isso inclui a régua de
//   completude: `is_partial` é o veredito dela sobre o conjunto gravado, no
//   momento da escrita e contra o carimbo per-campo, então uma obrigatória
//   criada depois do envio não tira a codificação do conjunto. Não há uma
//   segunda régua aqui; reaplicar `isCodingComplete` contra o schema de hoje
//   fazia o fecho descartar quem a tela mostrava.
//   De quem respondeu em mais de uma rodada conta só a mais recente
//   (`latestPerRespondent`), então cada respondente tem uma resposta.
// - Divergência a resolver: os campos em que as respostas que contam divergem,
//   LLM incluído sempre que qualifica. É o que a fila mostra e o que o fecho
//   exige resolvido; as duas leituras vêm daqui para que resolver tudo o que a
//   tela mostra feche o parecer (#217/#218).
//
// Lentes da fila não entram aqui como regra e não redefinem "concluído": o
// chamador tira antes as respostas fora de `since` e, com o conjunto pronto,
// usa `respondent` para escolher documentos, sem tirar resposta nenhuma.

import { withProvenance } from "@/lib/answer-staleness";
import { computeDivergentFieldNames } from "@/lib/compare-divergence";
import {
  responseQualifiesForVersion,
  type SchemaVersion,
  type VersionedResponse,
} from "@/lib/compare-version";
import type { ValueEquivalencesByField } from "@/lib/equivalence";
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";
import { latestPerRespondent } from "@/lib/latest-per-respondent";

export interface ComparisonCandidate extends VersionedResponse {
  id: string;
  document_id: string;
  respondent_id: string | null;
  answers: Record<string, unknown> | null;
  answer_field_hashes: AnswerFieldHashes | null;
  created_at: string;
}

export interface ComparisonSetInput<R extends ComparisonCandidate> {
  fields: PydanticField[];
  // Humanas e LLM do documento, numa lista só.
  responses: readonly R[];
  minVersion: SchemaVersion | null;
  equivalencesByField?: ValueEquivalencesByField;
}

export interface ComparisonSet<R extends ComparisonCandidate> {
  readonly counted: R[];
  readonly humanRespondentCount: number;
  readonly toResolve: string[];
}

export function comparisonSet<R extends ComparisonCandidate>(
  input: ComparisonSetInput<R>,
): ComparisonSet<R> {
  const { fields, minVersion, equivalencesByField } = input;
  const counted = latestPerRespondent(
    input.responses.filter((r) => responseQualifiesForVersion(r, minVersion)),
  );
  const humanRespondentCount = counted.filter((r) => r.respondent_type === "humano").length;
  // Sob demanda e memorizada: a fila descarta boa parte dos documentos pelos
  // limiares de cobertura antes de precisar da divergência, e não deve pagar
  // o cálculo deles.
  let toResolve: string[] | undefined;

  return {
    counted,
    humanRespondentCount,
    get toResolve() {
      return (toResolve ??=
        counted.length < 2
          ? []
          : computeDivergentFieldNames(
              fields,
              counted.map((r) => ({ ...withProvenance(r), respondent_type: r.respondent_type })),
              equivalencesByField,
            ));
    },
  };
}
