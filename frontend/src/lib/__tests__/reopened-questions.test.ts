import { describe, expect, it } from "vitest";
import {
  acceptedConfirmations,
  awaitingByDocument,
  awaitingQuestions,
  countReopenable,
  outdatedQuestions,
  planReopening,
  questionsLeftOpen,
  storedCoding,
  type CodedResponse,
  type CodingTaskState,
} from "@/lib/reopened-questions";
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";

const field = (name: string, over: Partial<PydanticField> = {}): PydanticField => ({
  id: `id-${name}`, name, type: "single", options: ["sim", "não"], description: name, hash: `${name}-novo`, ...over,
});
const detail = field("detalhe", { type: "text", options: null, condition: { field: "gatilho", equals: "sim" } });
const FIELDS = [field("gatilho"), detail, field("outra")];
const current = { gatilho: "gatilho-novo", detalhe: "detalhe-novo", outra: "outra-novo" };

const coding = (answers: Record<string, unknown>, hashes: AnswerFieldHashes) =>
  storedCoding({ answers, answer_field_hashes: hashes });

describe("outdatedQuestions", () => {
  const answers = { gatilho: "sim", detalhe: "x", outra: "sim" };

  it.each<[string, PydanticField[], Record<string, unknown>, AnswerFieldHashes, string[]]>([
    ["só a que mudou", FIELDS, answers, { ...current, outra: "velho" }, ["outra"]],
    ["condicional escondida não conta", FIELDS, { ...answers, gatilho: "não" }, { ...current, detalhe: "velho" }, []],
    ["condicional à vista conta", FIELDS, answers, { ...current, detalhe: "velho" }, ["detalhe"]],
    ["resposta legada não prova qual mudou", FIELDS, answers, null, []],
    ["campo sem carimbo próprio também não", FIELDS, answers, { ...current, outra: null }, []],
    ["pergunta nova, sem hash na resposta, fica para a #216", FIELDS, answers, { gatilho: "gatilho-novo", detalhe: "detalhe-novo" }, []],
    ["pergunta só do LLM", [field("outra", { target: "llm_only" })], answers, { outra: "velho" }, []],
  ])("%s", (_label, fields, given, hashes, expected) => {
    expect(outdatedQuestions(fields, coding(given, hashes))).toEqual(expected);
  });

  // A tela não mostra a opção que saiu; o que dependia dela não está à vista.
  it("opção que saiu do gatilho não abre a condicional", () => {
    const renamed = [field("gatilho", { options: ["Sim", "não"] }), detail];
    expect(outdatedQuestions(renamed, coding(answers, { gatilho: "velho", detalhe: "velho" }))).toEqual(["gatilho"]);
  });
});

describe("awaitingQuestions", () => {
  it("só a marcada espera, e a marca de pergunta já respondida não vale mais", () => {
    const answers = { gatilho: "sim", detalhe: "x", outra: "sim" };
    const hashes = { gatilho: "velho", detalhe: "velho", outra: "outra-novo" };
    expect(awaitingQuestions(FIELDS, coding(answers, hashes), ["gatilho", "outra"])).toEqual(["gatilho"]);
    expect(awaitingQuestions(FIELDS, coding(answers, hashes), [])).toEqual([]);
  });
});

describe("acceptedConfirmations", () => {
  const optional = field("opcional", { required: false });
  const fields = [...FIELDS, optional];
  const accepted = (answers: Record<string, unknown>, reopened: string[], confirmed: string[]) =>
    acceptedConfirmations(fields, answers, reopened, confirmed);

  it("vale para a pergunta em aberto, respondida e à vista", () => {
    expect(accepted({ outra: "sim" }, ["outra"], ["outra"])).toEqual(["outra"]);
  });
  it("não vale para pergunta que ninguém reabriu", () => {
    expect(accepted({ outra: "sim" }, [], ["outra"])).toEqual([]);
  });
  it("obrigatória em branco não se confirma; opcional, sim", () => {
    expect(accepted({}, ["outra", "opcional"], ["outra", "opcional"])).toEqual(["opcional"]);
  });
  it("escondida pela nova resposta não se confirma", () => {
    expect(accepted({ gatilho: "não", detalhe: "x" }, ["detalhe"], ["detalhe"])).toEqual([]);
  });
});

describe("questionsLeftOpen", () => {
  const before = coding({ gatilho: "sim", detalhe: "x", outra: "sim" }, { gatilho: "velho", detalhe: "velho", outra: "outra-novo" });

  it("a não respondida continua, a respondida sai, e a que não foi pedida não entra", () => {
    const after = coding({ gatilho: "não", outra: "sim" }, { gatilho: "gatilho-novo", detalhe: "velho", outra: "outra-novo" });
    expect(questionsLeftOpen({ fields: FIELDS, before, after: before, reopenedFields: ["gatilho"] })).toEqual(["gatilho"]);
    expect(questionsLeftOpen({ fields: FIELDS, before, after, reopenedFields: ["gatilho"] })).toEqual([]);
  });

  it("a nova resposta que faz aparecer pergunta também alterada a põe em aberto", () => {
    const hidden = coding({ gatilho: "não", detalhe: "x" }, { gatilho: "velho", detalhe: "velho" });
    const shown = coding({ gatilho: "sim", detalhe: "x" }, { gatilho: "gatilho-novo", detalhe: "velho" });
    expect(questionsLeftOpen({ fields: FIELDS, before: hidden, after: shown, reopenedFields: ["gatilho"] })).toEqual(["detalhe"]);
    // Tarefa que ninguém reabriu: o envio de sempre não reabre nada.
    expect(questionsLeftOpen({ fields: FIELDS, before: hidden, after: shown, reopenedFields: [] })).toEqual([]);
  });

  it("resposta dada a uma versão que mudou com a tela aberta fica em aberto", () => {
    const after = coding({ outra: "sim" }, { outra: "outra-velho" });
    expect(questionsLeftOpen({ fields: FIELDS, before: null, after, reopenedFields: [] })).toEqual(["outra"]);
  });
});

const response = (over: Partial<CodedResponse> = {}): CodedResponse => ({
  answers: { gatilho: "não", detalhe: "x", outra: "sim" },
  answer_field_hashes: { gatilho: "gatilho-novo", detalhe: "velho", outra: "velho" },
  is_partial: false,
  updated_at: "2026-12-01T00:00:00+00:00",
  ...over,
});
const state = (over: Partial<CodingTaskState> = {}, reopened_fields: string[] = []): CodingTaskState => ({
  task: { id: "t1", document_id: "d1", user_id: "ana", reopened_fields }, response: response(), isMember: true, ...over,
});

describe("planReopening", () => {
  it("abre só o que foi pedido e a pessoa vê, e registra o que leu", () => {
    expect(planReopening(FIELDS, [state()], ["outra", "detalhe"])).toEqual({
      read: { t1: ["2026-12-01T00:00:00+00:00", []] },
      updates: [{ id: "t1", reopened_fields: ["outra"], status: "em_andamento", completed_at: null }],
    });
  });

  it.each([
    ["sem nada pedido", state()],
    ["quem saiu do projeto", state({ isMember: false })],
    ["tarefa sem resposta", state({ response: null })],
    ["resposta legada", state({ response: response({ answer_field_hashes: null }) })],
    ["já em aberto nela", state({}, ["outra"])],
  ])("não mexe: %s", (label, given) => {
    expect(planReopening(FIELDS, [given], label === "sem nada pedido" ? [] : ["outra"]).updates).toEqual([]);
  });

  it("pergunta que voltou à versão respondida solta a tarefa, com a conclusão que ela tinha", () => {
    const reverted = [FIELDS[0], detail, field("outra", { hash: "velho" })];
    expect(planReopening(reverted, [state({}, ["outra"])], []).updates).toEqual([
      { id: "t1", reopened_fields: [], status: "concluido", completed_at: "2026-12-01T00:00:00+00:00" },
    ]);
  });
});

// A tarefa concluída não pode voltar em aberto sem nada a fazer: a fila esconde o
// documento de resposta completa, e ela ficaria presa.
it("obrigatória criada depois do envio não prende a tarefa que perdeu a marca", () => {
  const fields = [FIELDS[0], detail, field("outra", { hash: "velho" }), field("nova")];
  const given = state({ response: response({ answer_field_hashes: { gatilho: "gatilho-novo", outra: "velho", nova: "nova-novo" } }) }, ["outra"]);
  expect(planReopening(fields, [given], []).updates).toMatchObject([{ reopened_fields: [], status: "concluido" }]);
});

describe("countReopenable", () => {
  it("conta por pergunta, sem quem já a tem em aberto nem quem saiu", () => {
    expect(countReopenable(FIELDS, [state(), state(), state({}, ["outra"]), state({ isMember: false })])).toEqual({ outra: 2 });
  });
});

describe("awaitingByDocument", () => {
  it("junta as perguntas em aberto de quem codificou o documento, e ignora o LLM", () => {
    const row = (respondent_id: string | null, hashes: AnswerFieldHashes) => ({
      document_id: "d1", respondent_type: respondent_id ? "humano" : "llm", respondent_id,
      answers: { gatilho: "sim", outra: "sim" }, answer_field_hashes: hashes,
    });
    const task = (user_id: string, reopened_fields: string[]) => ({ document_id: "d1", user_id, reopened_fields });
    const awaiting = awaitingByDocument(
      FIELDS,
      [task("ana", ["outra"]), task("bia", ["gatilho", "outra"])],
      [row("ana", { outra: "velho" }), row("bia", { gatilho: "velho", outra: "outra-novo" }), row(null, { outra: "velho" })],
    );
    expect([...(awaiting.get("d1") ?? [])].toSorted()).toEqual(["gatilho", "outra"]);
  });
});
