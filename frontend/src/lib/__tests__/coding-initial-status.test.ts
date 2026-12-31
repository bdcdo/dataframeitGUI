import { describe, it, expect } from "vitest";
import {
  resolveInitialCodingStatus,
  type CodingResponseRow,
} from "@/lib/coding-initial-status";
import { OTHER_PREFIX } from "@/lib/other-option";
import type { PydanticField } from "@/lib/types";

// Regressão da issue #521: o assignment de codificação criado DEPOIS da response
// (sorteio ou atribuição manual sobre documento já codificado pelo Explorar)
// nascia 'pendente' e nada o promovia: só o save atualiza o
// status. Aqui trava a régua que decide o status inicial.

function field(partial: Partial<PydanticField> & { name: string }): PydanticField {
  return {
    type: "single",
    options: ["a", "b"],
    description: "",
    ...partial,
  } as PydanticField;
}

const FIELDS = [field({ name: "q1" }), field({ name: "q2" })];
const COMPLETE = { q1: "a", q2: "b" };
const UPDATED_AT = "2026-07-20T10:00:00.000Z";

function response(partial: Partial<CodingResponseRow> = {}): CodingResponseRow {
  return {
    answers: COMPLETE,
    updated_at: UPDATED_AT,
    is_partial: false,
    ...partial,
  };
}

describe("resolveInitialCodingStatus", () => {
  it("sem response → pendente", () => {
    expect(resolveInitialCodingStatus(undefined, FIELDS)).toEqual({
      status: "pendente",
      completed_at: null,
    });
  });

  it("codificação completa → concluido com completed_at da response", () => {
    expect(resolveInitialCodingStatus(response(), FIELDS)).toEqual({
      status: "concluido",
      completed_at: UPDATED_AT,
    });
  });

  it("codificação parcial → em_andamento", () => {
    const partial = response({ answers: { q1: "a" } });
    expect(resolveInitialCodingStatus(partial, FIELDS)).toEqual({
      status: "em_andamento",
      completed_at: null,
    });
  });

  it("codificação COMPLETA mas nunca enviada (is_partial) → em_andamento, não concluido", () => {
    // Nas linhas ANTERIORES ao #608 `is_partial` marca "não clicou em Enviar",
    // não "faltam campos": o auto-save gravava true com o formulário inteiro
    // preenchido, e essas linhas continuam no banco. Nascer
    // `concluido` aqui seria a #521 ao contrário, e definitivo —
    // `save_coding_response` nunca regride de `concluido`. O par com
    // o caso acima prova que o veredito vem do is_partial, e não do conteúdo:
    // as mesmas respostas completas, só a flag muda.
    const naoEnviada = response({ is_partial: true });
    expect(resolveInitialCodingStatus(naoEnviada, FIELDS)).toEqual({
      status: "em_andamento",
      completed_at: null,
    });
  });

  it("opção 'outro' sem texto → em_andamento; com texto → concluido", () => {
    // O par prova que o veredito vem do complemento vazio, e não do campo em si:
    // muda só o texto livre e o status vira concluido.
    const fields = [field({ name: "q1" }), field({ name: "q2", options: ["a", "b", "Outro"] })];
    const semTexto = response({ answers: { q1: "a", q2: OTHER_PREFIX } });
    const comTexto = response({ answers: { q1: "a", q2: `${OTHER_PREFIX}liminar` } });

    expect(resolveInitialCodingStatus(semTexto, fields).status).toBe(
      "em_andamento",
    );
    expect(resolveInitialCodingStatus(comTexto, fields).status).toBe(
      "concluido",
    );
  });

  it("campo obrigatório adicionado DEPOIS da codificação não a torna incompleta", () => {
    // Avaliação retroativa: `answer_field_hashes` é o snapshot do schema contra
    // o qual a resposta foi codificada. Sem ele, `q3` (novo) faria toda
    // codificação anterior parecer em andamento.
    const withHashes = response({
      answer_field_hashes: { q1: "h1", q2: "h2" },
    });
    const fieldsComNovo = [...FIELDS, field({ name: "q3" })];
    expect(resolveInitialCodingStatus(withHashes, fieldsComNovo)).toEqual(
      { status: "concluido", completed_at: UPDATED_AT },
    );
  });

  it.each([["31/02/2024"], ["12/03/20"], ["   "]])(
    "a codificação enviada com %j, que a tela aceitava, continua concluída",
    (stored) => {
      const fields = [field({ name: "q1", type: stored.trim() ? "date" : "text", options: null })];
      expect(resolveInitialCodingStatus(response({ answers: { q1: stored } }), fields).status).toBe("concluido");
    },
  );
});
