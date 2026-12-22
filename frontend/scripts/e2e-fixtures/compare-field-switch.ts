import type { SupabaseClient } from "@supabase/supabase-js";
import { fixtureField, insertRows, recreateProject, schemaStamp } from "./project-fixture";
import { TEST_USERS } from "./test-users";

// Projeto do smoke de troca de campo na Comparação
// (e2e/compare-field-switch.smoke.spec.ts) e do de divisão dos painéis
// (e2e/compare-split-layout.smoke.spec.ts).
//
// PROPRIEDADE LOAD-BEARING — os 6 campos têm conjuntos de opções DISJUNTOS,
// prefixados pelo nome do campo (ALFA-opcao-1, BETA-opcao-1, ...). É isso que
// torna "veredito gravado no campo errado" detectável sem ambiguidade: uma
// opção só existe em um campo, então um valor fora do conjunto do campo é
// prova, não indício. Se alguém uniformizar as opções "para simplificar", o
// smoke continua verde e para de testar o que interessa (#613).
//
// Segunda propriedade load-bearing: os 6 campos são `single`. A asserção
// central do spec conta `data-testid="agreement-group"`, que só o
// `AgreementGroup` emite — um campo `multi` renderiza `MultiOptionReview`, sem
// esse testid, e a contagem passaria a valer vacuamente para ele. Ao acrescentar
// campo aqui, ou mantenha `single`, ou dê ao spec uma âncora equivalente.
const SLUG = "campotrocado";
const LETTERS = ["ALFA", "BETA", "GAMA", "DELTA", "EPSILON", "ZETA"];

// TERCEIRA PROPRIEDADE LOAD-BEARING — os campos variam DELIBERADAMENTE em
// comprimento de `description` e `help_text`: nenhum, curto e muito longo, mais
// um enunciado que não cabe em duas linhas. É essa variação que dá mordida à
// asserção de que a posição do primeiro card não muda ao navegar (#610): com
// seis campos de texto uniforme e nenhum help_text — como era antes —, o
// cabeçalho tinha altura constante por acidente do fixture, e o spec ficaria
// verde mesmo com o defeito presente. Uniformizar estes textos "para limpar"
// esvazia a asserção sem quebrá-la.
const HELP_TEXTS = [
  undefined,
  "Considere apenas o dispositivo final.",
  // Acima dos 96px que o bloco antigo reservava: é o caso que mais empurrava
  // os cards para baixo.
  "Instrução longa de preenchimento. ".repeat(20),
  // Casado de propósito com o enunciado longo (LONG_DESCRIPTION_INDEX): é a
  // combinação em que o gatilho de ajuda ficaria recortado pelo `line-clamp`
  // se voltasse para dentro do elemento clampado. Separar as duas
  // propriedades em campos distintos — como estava — deixa o pior caso fora
  // da tela medida.
  "Instrução do campo de enunciado longo, para exercitar as duas coisas juntas.",
  "Verifique a data de assinatura antes de responder.",
  "Instrução média para conferência do respondente. ".repeat(4),
];

const LONG_DESCRIPTION_INDEX = 3;

const COMPARE_FIELDS = LETTERS.map((letter, i) =>
  fixtureField({
    idSuffix: String(i + 1),
    name: `q${i + 1}_${letter.toLowerCase()}`,
    type: "single",
    options: [1, 2, 3].map((n) => `${letter}-opcao-${n}`),
    description:
      i === LONG_DESCRIPTION_INDEX
        ? `Pergunta ${i + 1} (${letter}) — enunciado deliberadamente longo, que não cabe em duas linhas no painel de comparação e por isso exercita o clamp do cabeçalho, incluindo texto suficiente para transbordar em telas estreitas e largas`
        : `Pergunta ${i + 1} (${letter}) — opções exclusivas deste campo`,
    help_text: HELP_TEXTS[i],
  }),
);

export async function seedCompareFieldSwitch(supabase: SupabaseClient): Promise<string> {
  const { projectId, documentIds } = await recreateProject(supabase, {
    name: "Comparação campo-trocado — teste E2E",
    slug: SLUG,
    automationMode: "compare_humans",
    fields: COMPARE_FIELDS,
    documents: [1, 2].map((n) => ({
      title: `Doc campo-trocado ${n}`,
      text: "Texto sintetico do documento de teste. ".repeat(30),
    })),
  });
  // Divergência em TODOS os campos: um respondente sempre na opção 1, o outro
  // sempre na 2. Sem isso a fila não teria 6 campos para navegar. O coordenador
  // entra como respondente porque a fila de Comparação pede 2 humanos, e
  // coordenador também codifica no produto.
  await insertRows(
    supabase,
    "responses",
    documentIds.flatMap((documentId) =>
      [TEST_USERS.coordinator.id, TEST_USERS.member.id].map((userId, option) => ({
        ...schemaStamp(SLUG),
        project_id: projectId,
        document_id: documentId,
        respondent_type: "humano",
        respondent_id: userId,
        answers: Object.fromEntries(COMPARE_FIELDS.map((field) => [field.name, field.options![option]])),
        answer_field_hashes: Object.fromEntries(COMPARE_FIELDS.map((field) => [field.name, field.hash])),
        is_latest: true,
        is_partial: false,
      })),
    ),
  );
  return projectId;
}
