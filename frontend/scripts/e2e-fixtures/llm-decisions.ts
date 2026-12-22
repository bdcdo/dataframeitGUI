import type { SupabaseClient } from "@supabase/supabase-js";
import { fixtureField, insertRows, recreateProject, schemaStamp } from "./project-fixture";
import { TEST_USERS } from "./test-users";

// Os dois projetos do smoke de decisões do LLM Insights
// (e2e/llm-decisions.smoke.spec.ts), um por modo, na ordem que o spec lê.
//
// O que o spec lê, e por isso não pode mudar sem mudar o spec junto:
//   • nome `LLM decision browser fixture <modo>` e `automation_mode` = modo;
//   • documento "Documento de teste de decisões";
//   • campo `x` ("Pergunta principal"): LLM responde "Resposta LLM", o
//     pesquisador "Resposta humana", e o veredito fica com o pesquisador. É
//     esse veredito contra o LLM que põe o card na fila; "Erro humano" leva
//     "Resposta LLM" ao gabarito, e "Erro do LLM" parte de "Resposta humana";
//   • campo `other`: no fim do spec, a linha `comparacao` do CSV traz
//     "Outra humana" em compare_llm e branco em auto_review_llm. Em
//     compare_llm o revisor arbitrou `other` a favor do pesquisador; em
//     auto_review_llm o pesquisador o marcou como ambíguo. É a prova de que
//     decidir `x` não mexe na célula vizinha.
const MODES = ["compare_llm", "auto_review_llm"] as const;
type Mode = (typeof MODES)[number];
const SLUG = "llm-decisions";
const FIELDS = [
  fixtureField({ idSuffix: "7a1", name: "x", type: "text", options: null, description: "Pergunta principal" }),
  fixtureField({ idSuffix: "7a2", name: "other", type: "text", options: null, description: "Outra pergunta" }),
];
const LLM_ANSWERS = { x: "Resposta LLM", other: "Outra LLM" };
const HUMAN_ANSWERS = { x: "Resposta humana", other: "Outra humana" };
const LLM_NAME = "LLM";
const HUMAN_NAME = "Pesquisador E2E";
const JUSTIFICATION = "Justificativa sintética do LLM.";

async function seedMode(supabase: SupabaseClient, mode: Mode): Promise<string> {
  const { projectId, documentIds } = await recreateProject(supabase, {
    name: `LLM decision browser fixture ${mode}`,
    slug: SLUG,
    automationMode: mode,
    fields: FIELDS,
    documents: [
      { title: "Documento de teste de decisões", text: "Texto sintético do documento de teste de decisões. ".repeat(20) },
    ],
  });
  const base = { project_id: projectId, document_id: documentIds[0] };
  const response = {
    ...base,
    ...schemaStamp(SLUG),
    answer_field_hashes: Object.fromEntries(FIELDS.map((field) => [field.name, field.hash])),
    is_latest: true,
    is_partial: false,
  };
  // Uma chamada por resposta: num insert só, o PostgREST exigiria as mesmas
  // colunas nas duas linhas.
  const [llmId] = await insertRows(supabase, "responses", [
    {
      ...response,
      respondent_type: "llm",
      respondent_name: LLM_NAME,
      answers: LLM_ANSWERS,
      justifications: { x: JUSTIFICATION, other: JUSTIFICATION },
    },
  ]);
  const [humanId] = await insertRows(supabase, "responses", [
    {
      ...response,
      respondent_type: "humano",
      respondent_id: TEST_USERS.member.id,
      respondent_name: HUMAN_NAME,
      answers: HUMAN_ANSWERS,
    },
  ]);

  if (mode === "compare_llm") {
    // O coordenador arbitrou as duas divergências na Comparação, a favor do
    // pesquisador. `response_snapshot` é o que o `submitVerdict` grava: as
    // respostas que o revisor viu, e sem elas a invariante
    // review-com-escolha-tem-snapshot-da-escolhida acusa a review.
    await insertRows(
      supabase,
      "reviews",
      (["x", "other"] as const).map((name) => ({
        ...base,
        field_name: name,
        reviewer_id: TEST_USERS.coordinator.id,
        verdict: HUMAN_ANSWERS[name],
        chosen_response_id: humanId,
        response_snapshot: [
          { id: llmId, respondent_name: LLM_NAME, respondent_type: "llm", answer: LLM_ANSWERS[name], justification: JUSTIFICATION },
          { id: humanId, respondent_name: HUMAN_NAME, respondent_type: "humano", answer: HUMAN_ANSWERS[name] },
        ],
      })),
    );
  } else {
    // Auto-revisão, os dois ciclos já fechados (nenhum espera atribuição): em
    // `x` o pesquisador contestou o LLM e o coordenador arbitrou a favor dele;
    // em `other` o pesquisador marcou "ambíguo", que não vai ao gabarito. Os
    // snapshots das respostas o banco grava sozinho, na inserção.
    const now = new Date().toISOString();
    const cycle = {
      ...base,
      human_response_id: humanId,
      llm_response_id: llmId,
      self_reviewer_id: TEST_USERS.member.id,
      self_reviewed_at: now,
    };
    await insertRows(supabase, "field_reviews", [
      {
        ...cycle,
        field_name: "x",
        self_verdict: "contesta_llm",
        self_justification: "O documento diz outra coisa.",
        arbitrator_id: TEST_USERS.coordinator.id,
        blind_verdict: "humano",
        blind_decided_at: now,
        final_verdict: "humano",
        final_decided_at: now,
      },
    ]);
    await insertRows(supabase, "field_reviews", [{ ...cycle, field_name: "other", self_verdict: "ambiguo" }]);
  }
  // A resposta do LLM enfileira a reconciliação da auto-revisão nos dois modos.
  // Enquanto a request existe, a view `final_answers` dá o documento como
  // "aguarda reconciliação" e o card não abre decisão. Os ciclos que o dreno
  // abriria já estão gravados acima (em compare_llm ele não abre nenhum), então
  // apagá-la é o estado pós-dreno.
  const { error } = await supabase
    .from("auto_review_reconciliation_requests")
    .delete()
    .eq("document_id", documentIds[0]);
  if (error) throw new Error(`delete auto_review_reconciliation_requests: ${error.message}`);
  return projectId;
}

export async function seedLlmDecisions(supabase: SupabaseClient): Promise<string> {
  const ids: string[] = [];
  for (const mode of MODES) ids.push(await seedMode(supabase, mode));
  return ids.join(",");
}
