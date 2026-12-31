import { describe, expect, it } from "vitest";
import {
  buildPersistedResponseSnapshot,
  sanitizeStoredAnswers,
} from "@/lib/response-snapshot";
import { OTHER_PREFIX } from "@/lib/other-option";
import {
  buildFieldHashMap,
  isFieldStale,
  parseAnswerProvenance,
} from "@/lib/answer-staleness";
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";

const field = (input: Partial<PydanticField> & { name: string }): PydanticField =>
  ({ type: "text", options: null, description: input.name, ...input }) as PydanticField;

describe("sanitizeStoredAnswers", () => {
  it("mantém valores atuais e omite single ou multi sem nenhuma opção válida", () => {
    const fields = [
      field({ name: "single", type: "single", options: ["X", "Y"] }),
      field({ name: "multi", type: "multi", options: ["X", "Y"] }),
      field({ name: "vazio", type: "multi", options: ["X"] }),
    ];

    expect(
      sanitizeStoredAnswers(fields, {
        single: "X",
        multi: ["X", "Z"],
        vazio: ["Z"],
      }),
    ).toEqual({ single: "X", multi: ["X"] });
    expect(sanitizeStoredAnswers(fields, { single: "A" })).toEqual({});
  });

  it("preserva Outro permitido e filtra só opções comuns inválidas", () => {
    const fields = [
      field({ name: "single", type: "single", options: ["X"], allow_other: true }),
      field({ name: "multi", type: "multi", options: ["X"], allow_other: true }),
    ];

    expect(
      sanitizeStoredAnswers(fields, {
        single: `${OTHER_PREFIX}livre`,
        multi: ["X", "Z", `${OTHER_PREFIX}livre`],
      }),
    ).toEqual({
      single: `${OTHER_PREFIX}livre`,
      multi: ["X", `${OTHER_PREFIX}livre`],
    });
  });

  it("usa apenas propriedades próprias e não fabrica constructor", () => {
    const fields = [field({ name: "constructor", type: "single", options: ["X"] })];
    expect(sanitizeStoredAnswers(fields, {})).toEqual({});
  });

  it("omite campos sem widget humano e condicionais ocultas", () => {
    const fields = [
      field({ name: "gatilho", type: "single", options: ["sim", "nao"] }),
      field({ name: "detalhe", condition: { field: "gatilho", equals: "sim" } }),
      field({ name: "llm", target: "llm_only" }),
      field({ name: "none", target: "none" }),
    ];

    expect(
      sanitizeStoredAnswers(fields, {
        gatilho: "nao",
        detalhe: "órfão",
        llm: "segredo",
        none: "ignorado",
      }),
    ).toEqual({ gatilho: "nao" });
  });

  it("normaliza resposta ausente para objeto vazio", () => {
    expect(sanitizeStoredAnswers([field({ name: "q" })], null)).toEqual({});
    expect(sanitizeStoredAnswers([field({ name: "q" })], undefined)).toEqual({});
  });

  it("sem schema preserva a resposta bruta", () => {
    const answers = { legado: "valor" };
    expect(sanitizeStoredAnswers([], answers)).toBe(answers);
  });
});

describe("buildPersistedResponseSnapshot", () => {
  it("preserva campos não revisados e atualiza somente mudanças explícitas", () => {
    const fields = [
      field({ name: "partial", type: "multi", options: ["X", "Y"], hash: "partial-new" }),
      field({
        name: "other",
        type: "multi",
        options: ["X"],
        allow_other: true,
        hash: "other-new",
      }),
      field({ name: "edited", hash: "edited-new" }),
      field({ name: "cleared", type: "multi", options: ["X"], hash: "cleared-new" }),
      field({ name: "stale", type: "single", options: ["X", "Y"], hash: "stale-new" }),
      field({
        name: "constructor",
        type: "single",
        options: ["X", "Y"],
        hash: "constructor-new",
      }),
      field({ name: "fresh", hash: "fresh-new" }),
    ];
    const storedAnswers = {
      partial: ["X", "Z"],
      other: ["X", `${OTHER_PREFIX}livre`],
      edited: "antigo",
      cleared: ["X"],
      stale: "A",
      constructor: "A",
      removed: "legado",
    };
    const storedHashes: AnswerFieldHashes = {
      partial: "partial-old",
      other: "other-old",
      edited: "edited-old",
      cleared: "cleared-old",
      stale: "stale-old",
      constructor: "constructor-old",
      removed: "removed-old",
    };
    const rawSubmittedAnswers = {
      partial: ["X"],
      other: ["X", `${OTHER_PREFIX}livre`],
      edited: "novo",
      cleared: [],
      fresh: "primeiro",
    };
    const originalInputs = structuredClone({ storedAnswers, storedHashes, rawSubmittedAnswers });

    const result = buildPersistedResponseSnapshot({
      fields,
      existing: { answers: storedAnswers, provenance: parseAnswerProvenance(storedHashes) },
      presentedHashes: {},
      rawSubmittedAnswers,
    });

    expect(result.persistedAnswers).toEqual({
      partial: ["X", "Z"],
      other: ["X", `${OTHER_PREFIX}livre`],
      edited: "novo",
      cleared: [],
      stale: "A",
      constructor: "A",
      removed: "legado",
      fresh: "primeiro",
    });
    expect(result.provenance).toEqual(parseAnswerProvenance({
      partial: "partial-old",
      other: "other-old",
      edited: "edited-new",
      cleared: "cleared-new",
      stale: "stale-old",
      constructor: "constructor-old",
      removed: "removed-old",
      fresh: "fresh-new",
    }));
    expect(Object.hasOwn(result.persistedAnswers, "constructor")).toBe(true);
    expect({ storedAnswers, storedHashes, rawSubmittedAnswers }).toEqual(originalInputs);
  });

  it("remove filho quando o pesquisador muda deliberadamente o gatilho", () => {
    const fields = [
      field({ name: "gatilho", type: "single", options: ["sim", "nao"], hash: "g-new" }),
      field({ name: "detalhe", hash: "d-new", condition: { field: "gatilho", equals: "sim" } }),
    ];

    const result = buildPersistedResponseSnapshot({
      fields,
      existing: {
        answers: { gatilho: "sim", detalhe: "texto" },
        provenance: parseAnswerProvenance({ gatilho: "g-old", detalhe: "d-old" }),
      },
      presentedHashes: {},
      rawSubmittedAnswers: { gatilho: "nao" },
    });

    // Só o gatilho foi revisado, então só ele ganha a proveniência de hoje. O
    // filho foi invalidado por consequência, com o formulário já o ocultando:
    // carimbar `d-new` afirmaria que o pesquisador viu a versão nova do campo.
    expect(result.persistedAnswers).toEqual({ gatilho: "nao" });
    expect(result.provenance).toEqual(parseAnswerProvenance({ gatilho: "g-new", detalhe: "d-old" }));
  });

  it("remove filho stale oculto da projeção quando o gatilho muda", () => {
    const fields = [
      field({ name: "gatilho", type: "single", options: ["sim", "nao"], hash: "g-new" }),
      field({
        name: "detalhe",
        type: "single",
        options: ["atual"],
        hash: "d-new",
        condition: { field: "gatilho", equals: "sim" },
      }),
    ];

    const result = buildPersistedResponseSnapshot({
      fields,
      existing: {
        answers: { gatilho: "sim", detalhe: "antigo" },
        provenance: parseAnswerProvenance({ gatilho: "g-old", detalhe: "d-old" }),
      },
      presentedHashes: {},
      rawSubmittedAnswers: { gatilho: "nao" },
    });

    expect(result.submittedAnswers).toEqual({ gatilho: "nao" });
    expect(result.persistedAnswers).toEqual({ gatilho: "nao" });
    expect(result.provenance).toEqual(parseAnswerProvenance({ gatilho: "g-new", detalhe: "d-old" }));
  });

  it("remove em cascata condicionais ocultadas pela mudança deliberada", () => {
    const fields = [
      field({ name: "gatilho", type: "single", options: ["sim", "nao"], hash: "g-new" }),
      field({
        name: "filho",
        type: "single",
        options: ["atual"],
        hash: "f-new",
        condition: { field: "gatilho", equals: "sim" },
      }),
      field({
        name: "neto",
        hash: "n-new",
        condition: { field: "filho", exists: true },
      }),
    ];

    const result = buildPersistedResponseSnapshot({
      fields,
      existing: {
        answers: { gatilho: "sim", filho: "antigo", neto: "texto" },
        provenance: parseAnswerProvenance({ gatilho: "g-old", filho: "f-old", neto: "n-old" }),
      },
      presentedHashes: {},
      rawSubmittedAnswers: { gatilho: "nao" },
    });

    expect(result.persistedAnswers).toEqual({ gatilho: "nao" });
    expect(result.provenance).toEqual(parseAnswerProvenance({
      gatilho: "g-new",
      filho: "f-old",
      neto: "n-old",
    }));
  });

  it("preserva descendente já oculto quando o intermediário continua visível", () => {
    const fields = [
      field({ name: "gatilho", type: "single", options: ["A", "B"], hash: "g-new" }),
      field({
        name: "intermediario",
        type: "single",
        options: ["mostrar", "ocultar"],
        hash: "i-new",
        condition: { field: "gatilho", exists: true },
      }),
      field({
        name: "descendente",
        hash: "d-new",
        condition: { field: "intermediario", equals: "mostrar" },
      }),
    ];

    const result = buildPersistedResponseSnapshot({
      fields,
      existing: {
        answers: {
          gatilho: "A",
          intermediario: "ocultar",
          descendente: "preservado",
        },
        provenance: parseAnswerProvenance({ gatilho: "g-old", intermediario: "i-old", descendente: "d-old" }),
      },
      presentedHashes: {},
      rawSubmittedAnswers: { gatilho: "B", intermediario: "ocultar" },
    });

    expect(result.persistedAnswers).toEqual({
      gatilho: "B",
      intermediario: "ocultar",
      descendente: "preservado",
    });
    expect(result.provenance).toEqual(parseAnswerProvenance({
      gatilho: "g-new",
      intermediario: "i-old",
      descendente: "d-old",
    }));
  });

  it("preserva pai e filho ocultados por uma mudança do schema", () => {
    const fields = [
      field({ name: "gatilho", type: "single", options: ["X"], hash: "g-new" }),
      field({ name: "detalhe", hash: "d-new", condition: { field: "gatilho", equals: "X" } }),
      field({ name: "outro", hash: "o-new" }),
    ];

    const result = buildPersistedResponseSnapshot({
      fields,
      existing: {
        answers: { gatilho: "sim", detalhe: "texto" },
        provenance: parseAnswerProvenance({ gatilho: "g-old", detalhe: "d-old" }),
      },
      presentedHashes: {},
      rawSubmittedAnswers: { outro: "novo" },
    });

    expect(result.persistedAnswers).toEqual({
      gatilho: "sim",
      detalhe: "texto",
      outro: "novo",
    });
    expect(result.provenance).toEqual(parseAnswerProvenance({
      gatilho: "g-old",
      detalhe: "d-old",
      outro: "o-new",
    }));
  });

  it.each<AnswerFieldHashes>([null, {}])(
    "mantém o sentinela legacy de uma response já existente (%j)",
    (storedHashes) => {
      // `null`/`{}` significam "não dá para inferir quais campos existiam" e
      // `fieldExistedWhenCoded` os lê como "todos existiam". Estampar chaves aqui
      // inverteria o sentinela em "só os campos que estampei existiam", tornando
      // qualquer codificação antiga trivialmente completa — inclusive as que de
      // fato ficaram com obrigatórios em branco. Ver #520. As duas formas do
      // sentinela precisam se comportar igual, daí o `it.each`.
      //
      // `em_branco` é o que sustenta a asserção: a via de saída da #548 promove
      // quando a recodificação fica COMPLETA contra o schema atual, então só um
      // conjunto incompleto conserva o sentinela. Até o #608 este caso passava
      // `promoteLegacyIfComplete: false` e ficava completo — provava a supressão
      // do auto-save, não a regra que o título enuncia; sob envio explícito o
      // mesmo cenário já promovia desde a #548.
      const fields = [
        field({ name: "stale", type: "single", options: ["X"], hash: "stale-new" }),
        field({ name: "outro", hash: "outro-new" }),
        field({ name: "em_branco", hash: "branco-new" }),
      ];

      const result = buildPersistedResponseSnapshot({
        fields,
        existing: { answers: { stale: "A" }, provenance: parseAnswerProvenance(storedHashes) },
        presentedHashes: {},
        rawSubmittedAnswers: { outro: "novo" },
      });

      expect(result.persistedAnswers).toEqual({ stale: "A", outro: "novo" });
      expect(result.provenance).toEqual({ kind: "legacy_unknown" });
    },
  );

  it("submit explícito que recodifica a response legacy por completo estampa o schema atual (#548)", () => {
    // Único momento em que dá para afirmar que todos os campos de hoje existiam:
    // o submit está completo contra o schema atual. Estampar o mapa inteiro
    // desliga o sentinela e habilita a promoção de versão em save_coding_response.
    const fields = [
      field({ name: "q1", type: "single", options: ["a", "b"], hash: "h1" }),
      field({ name: "q2", hash: "h2" }),
    ];

    const result = buildPersistedResponseSnapshot({
      fields,
      existing: { answers: { q1: "a", q2: "velho" }, provenance: parseAnswerProvenance(null) },
      presentedHashes: {},
      rawSubmittedAnswers: { q1: "b", q2: "novo" },
    });

    expect(result.provenance).toEqual(parseAnswerProvenance({ q1: "h1", q2: "h2" }));
  });

  it("a proveniência promovida não marca nenhum campo falsamente stale (#548)", () => {
    // Outra metade do par que answer-staleness.ts sustenta: depois que a
    // recodificação completa desliga o sentinela, `isFieldStale` sai do fallback
    // do schema INTEIRO e passa a comparar per-campo. Como o mapa estampado é o
    // schema corrente, todo campo bate consigo mesmo e nada aparece stale — o
    // que é o correto, já que tudo foi recodificado contra o schema de hoje.
    const fields = [
      field({ name: "q1", type: "single", options: ["a", "b"], hash: "h1" }),
      field({ name: "q2", hash: "h2" }),
    ];

    const { provenance } = buildPersistedResponseSnapshot({
      fields,
      existing: { answers: { q1: "a", q2: "velho" }, provenance: parseAnswerProvenance(null) },
      presentedHashes: {},
      rawSubmittedAnswers: { q1: "b", q2: "novo" },
    });

    const currentFieldHashes = buildFieldHashMap(fields);
    for (const f of fields) {
      expect(
        isFieldStale({
          provenance,
          // A versão antiga (legacy) está abaixo da atual: se o snapshot
          // per-campo NÃO tivesse sido promovido, o fallback marcaria stale.
          responseVersion: { major: 0, minor: 1, patch: 0 },
          fieldName: f.name,
          currentFieldHashes,
          projectVersion: { major: 0, minor: 2, patch: 0 },
        }),
      ).toBe(false);
    }
  });

  it("submit incompleto de response legacy conserva o sentinela mesmo com promoção habilitada (#548)", () => {
    // q2 é obrigatório e ficou em branco: a codificação NÃO está completa contra
    // o schema atual, então não dá para afirmar proveniência — segue legado.
    const fields = [
      field({ name: "q1", type: "single", options: ["a", "b"], hash: "h1" }),
      field({ name: "q2", hash: "h2" }),
    ];

    const result = buildPersistedResponseSnapshot({
      fields,
      existing: { answers: { q1: "a" }, provenance: parseAnswerProvenance(null) },
      presentedHashes: {},
      rawSubmittedAnswers: { q1: "b" },
    });

    expect(result.provenance).toEqual({ kind: "legacy_unknown" });
  });

  it("codificação nova estampa o schema atual inteiro", () => {
    // Não há response anterior: o schema de hoje É o schema da codificação, e
    // todo campo obrigatório dele deve ser cobrado (nada a perdoar).
    const fields = [
      field({ name: "respondido", hash: "r-hash" }),
      field({ name: "em_branco", hash: "b-hash" }),
      field({ name: "sem_hash" }),
    ];

    const result = buildPersistedResponseSnapshot({
      fields,
      existing: null,
      presentedHashes: {},
      rawSubmittedAnswers: { respondido: "x" },
    });

    expect(result.provenance).toEqual(parseAnswerProvenance({
      respondido: "r-hash",
      em_branco: "b-hash",
      sem_hash: null,
    }));
  });

  it("não estampa campo criado depois da codificação (#520)", () => {
    // O pesquisador reabre um doc codificado antes do bump e toca um campo
    // qualquer. O campo novo nunca foi respondido: estampá-lo faria a
    // codificação antiga "passar a dever" e voltar para a fila de pendentes.
    const fields = [
      field({ name: "antigo", hash: "antigo-hash" }),
      field({ name: "novo_obrigatorio", hash: "novo-hash" }),
    ];

    const result = buildPersistedResponseSnapshot({
      fields,
      existing: { answers: { antigo: "a" }, provenance: parseAnswerProvenance({ antigo: "antigo-hash" }) },
      presentedHashes: {},
      rawSubmittedAnswers: { antigo: "b" },
    });

    expect(result.persistedAnswers).toEqual({ antigo: "b" });
    expect(result.provenance).toEqual(parseAnswerProvenance({ antigo: "antigo-hash" }));
  });

  it("campo criado depois entra quando o pesquisador de fato o responde", () => {
    const fields = [
      field({ name: "antigo", hash: "antigo-hash" }),
      field({ name: "novo_obrigatorio", hash: "novo-hash" }),
    ];

    const result = buildPersistedResponseSnapshot({
      fields,
      existing: { answers: { antigo: "a" }, provenance: parseAnswerProvenance({ antigo: "antigo-hash" }) },
      presentedHashes: {},
      rawSubmittedAnswers: { antigo: "a", novo_obrigatorio: "resposta" },
    });

    expect(result.provenance).toEqual(parseAnswerProvenance({
      antigo: "antigo-hash",
      novo_obrigatorio: "novo-hash",
    }));
  });

  it("preserva o snapshot bruto quando não há controles no schema", () => {
    const result = buildPersistedResponseSnapshot({
      fields: [],
      existing: { answers: { legado: "valor" }, provenance: parseAnswerProvenance({ legado: "hash-antigo" }) },
      presentedHashes: {},
      rawSubmittedAnswers: {},
    });

    expect(result.persistedAnswers).toEqual({ legado: "valor" });
    expect(result.provenance).toEqual(parseAnswerProvenance({ legado: "hash-antigo" }));
  });

  // Caracterização do write path para a resposta em texto de um campo que
  // virou grupo de subcampos (#607). A UI garante que nenhuma tecla descarte
  // esse valor; aqui se fixa a outra metade da garantia — que a projeção
  // apresentada ao formulário não seja a via que o elimina. `keepIfStillPresentable`
  // devolve o valor cru porque esses campos têm `options: null`, e o campo não
  // revisado fica fora de `changedFieldNames`.
  //
  // O fixture diverge do #607 real de propósito: `computeFieldHash` é
  // `name|type|options|description` (schema-utils.ts) e NÃO inclui `subfields`,
  // então ganhar subcampos não muda o hash — no banco, `q7-antigo` e `q7-novo`
  // seriam o mesmo valor. Com hashes iguais a asserção não discriminaria nada
  // ("preservou o da época" e "estampou o de hoje" dariam o mesmo resultado);
  // a diferença artificial é o que faz o teste distinguir os dois caminhos.
  describe("grupo de subcampos com valor coletado em outra forma (#607)", () => {
    const grupo = field({
      name: "q7",
      type: "text",
      options: null,
      hash: "q7-novo",
      subfields: [
        { key: "anos", label: "Anos" },
        { key: "meses", label: "Meses" },
      ],
      subfield_rule: "at_least_one",
    });

    it("o texto legado sobrevive quando o campo não é tocado", () => {
      const result = buildPersistedResponseSnapshot({
        fields: [grupo],
        existing: {
          answers: { q7: "18 anos e 6 meses" },
          provenance: parseAnswerProvenance({ q7: "q7-antigo" }),
        },
        presentedHashes: {},
        rawSubmittedAnswers: { q7: "18 anos e 6 meses" },
      });

      expect(result.persistedAnswers.q7).toBe("18 anos e 6 meses");
      // Hash da época preservado: o campo não entrou como revisado.
      expect(result.provenance).toEqual(parseAnswerProvenance({ q7: "q7-antigo" }));
    });

    it("mover o texto para um subcampo grava o registro sob o schema de hoje", () => {
      const result = buildPersistedResponseSnapshot({
        fields: [grupo],
        existing: {
          answers: { q7: "18 anos e 6 meses" },
          provenance: parseAnswerProvenance({ q7: "q7-antigo" }),
        },
        presentedHashes: {},
        rawSubmittedAnswers: { q7: { anos: "18 anos e 6 meses" } },
      });

      expect(result.persistedAnswers.q7).toEqual({ anos: "18 anos e 6 meses" });
      expect(result.provenance).toEqual(parseAnswerProvenance({ q7: "q7-novo" }));
      expect(result.stampsCurrentSchema).toBe(true);
    });
  });
});

describe("buildPersistedResponseSnapshot — stampsCurrentSchema (#529/#548)", () => {
  const single = (name: string, hash: string): PydanticField =>
    field({ name, type: "single", options: ["a", "b"], hash });

  it("false quando o pesquisador re-confirma o mesmo valor (toque/auto-save)", () => {
    // O sinal que autoriza promover as colunas de versão. Re-submeter o valor
    // já apresentado não é revisão: `samePresentedValue` o exclui de
    // changedFieldNames, então nenhum campo ganha o hash de hoje.
    const result = buildPersistedResponseSnapshot({
      fields: [single("q1", "h1")],
      existing: { answers: { q1: "a" }, provenance: parseAnswerProvenance({ q1: "h1" }) },
      presentedHashes: {},
      rawSubmittedAnswers: { q1: "a" },
    });

    expect(result.stampsCurrentSchema).toBe(false);
  });

  it("true quando um valor é de fato alterado (#529)", () => {
    const result = buildPersistedResponseSnapshot({
      fields: [single("q1", "h1")],
      existing: { answers: { q1: "a" }, provenance: parseAnswerProvenance({ q1: "h1" }) },
      presentedHashes: {},
      rawSubmittedAnswers: { q1: "b" },
    });

    expect(result.stampsCurrentSchema).toBe(true);
  });

  it("true quando um campo criado depois é de fato respondido (#529)", () => {
    // Simétrico com o hash: o campo novo ganha o hash de hoje, e o save promove.
    const result = buildPersistedResponseSnapshot({
      fields: [single("antigo", "antigo-hash"), single("novo", "novo-hash")],
      existing: { answers: { antigo: "a" }, provenance: parseAnswerProvenance({ antigo: "antigo-hash" }) },
      presentedHashes: {},
      rawSubmittedAnswers: { antigo: "a", novo: "b" },
    });

    expect(result.stampsCurrentSchema).toBe(true);
  });

  it("false quando a revisão apenas apaga o valor (fora de persistedAnswers)", () => {
    // Limpar um campo muda changedFieldNames, mas o valor não persiste — nada
    // é escrito sob o schema de hoje, então a linha conserva a época.
    const result = buildPersistedResponseSnapshot({
      fields: [single("q1", "h1")],
      existing: { answers: { q1: "a" }, provenance: parseAnswerProvenance({ q1: "h1" }) },
      presentedHashes: {},
      rawSubmittedAnswers: {},
    });

    expect(result.persistedAnswers).toEqual({});
    expect(result.stampsCurrentSchema).toBe(false);
  });

  it("codificação nova com resposta real estampa o schema de hoje", () => {
    const result = buildPersistedResponseSnapshot({
      fields: [single("q1", "h1")],
      existing: null,
      presentedHashes: {},
      rawSubmittedAnswers: { q1: "a" },
    });

    expect(result.stampsCurrentSchema).toBe(true);
  });

  it("via de saída legacy: recodificação completa desliga o sentinela e estampa (#548)", () => {
    // A interação que exige o sinal UNIFICADO: aqui `changedFieldNames` pode até
    // estar vazio (valores iguais aos apresentados), mas a recodificação completa
    // desliga o sentinela e estampa o mapa inteiro — então `stampsCurrentSchema`
    // tem de ser true para o gate `latest_major` promover, alinhado ao mapa. Um
    // sinal derivado só de `revisedPersistedFieldNames` (pré-#548) diria false e
    // reverteria a promoção.
    const result = buildPersistedResponseSnapshot({
      fields: [single("q1", "h1")],
      existing: { answers: { q1: "a" }, provenance: parseAnswerProvenance(null) },
      presentedHashes: {},
      rawSubmittedAnswers: { q1: "a" },
    });

    expect(result.provenance).toEqual(parseAnswerProvenance({ q1: "h1" }));
    expect(result.stampsCurrentSchema).toBe(true);
  });
});

// #1128: confirmar é revisar, e o carimbo é o da pergunta que a tela mostrou.
describe("buildPersistedResponseSnapshot: pergunta alterada", () => {
  const q = (options = ["a", "b"]) =>
    ({ id: "id-q1", name: "q1", type: "single", options, description: "q1", hash: "novo" }) as PydanticField;
  const build = (over: Partial<Parameters<typeof buildPersistedResponseSnapshot>[0]> = {}) =>
    buildPersistedResponseSnapshot({
      fields: [q()],
      existing: { answers: { q1: "a" }, provenance: parseAnswerProvenance({ q1: "velho" }) },
      presentedHashes: { q1: "novo" },
      rawSubmittedAnswers: { q1: "a" },
      ...over,
    });
  const hashes = (result: ReturnType<typeof build>) =>
    result.provenance.kind === "per_field" ? result.provenance.hashes : null;

  it("reenviar o mesmo valor não conta como revisar", () => {
    expect(hashes(build())).toEqual({ q1: "velho" });
    expect(build().stampsCurrentSchema).toBe(false);
  });

  it("confirmar conta, sem mudar a resposta", () => {
    const result = build({ confirmedFields: ["q1"] });
    expect(result.persistedAnswers).toEqual({ q1: "a" });
    expect(hashes(result)).toEqual({ q1: "novo" });
    expect(result.stampsCurrentSchema).toBe(true);
  });

  it("confirmar opcional em branco grava a revisão sem valor", () => {
    const result = build({
      fields: [{ ...q(["b"]), required: false }], rawSubmittedAnswers: {}, confirmedFields: ["q1"],
    });
    expect(result.persistedAnswers).toEqual({});
    expect(hashes(result)).toEqual({ q1: "novo" });
  });

  it("formulário que mudou com a tela aberta: o carimbo é o da pergunta mostrada", () => {
    const result = build({ presentedHashes: { q1: "do-meio" }, rawSubmittedAnswers: { q1: "b" } });
    expect(hashes(result)).toEqual({ q1: "do-meio" });
    expect(result.stampsCurrentSchema).toBe(false);
  });

  it("codificação nova também leva o carimbo do que foi mostrado", () => {
    expect(hashes(build({ existing: null, presentedHashes: { q1: "do-meio" } }))).toEqual({ q1: "do-meio" });
  });

  it.each([["   "], ["Outro: "]])("reenviar sem mexer o %j já gravado não conta como revisar", (stored) => {
    const result = build({
      fields: [stored.trim() ? { ...q(), allow_other: true } : { ...q(), type: "text", options: null }],
      existing: { answers: { q1: stored }, provenance: parseAnswerProvenance({ q1: "velho" }) },
      rawSubmittedAnswers: { q1: stored },
    });
    expect(hashes(result)).toEqual({ q1: "velho" });
    expect(result.stampsCurrentSchema).toBe(false);
  });

  it("a condicional por diferença respondida com Outro sem texto continua na tela ao reabrir", () => {
    const fields: PydanticField[] = [
      { ...q(["Sim", "Não"]), required: false, allow_other: true },
      { id: "id-q2", name: "q2", type: "text", options: null, description: "", condition: { field: "q1", not_equals: "Não" } },
    ];
    const saved = build({ fields, existing: null, rawSubmittedAnswers: { q1: "Outro: ", q2: "x" } });
    expect(saved.persistedAnswers).toEqual({ q1: "", q2: "x" });
    expect(sanitizeStoredAnswers(fields, saved.persistedAnswers)).toEqual({ q1: "", q2: "x" });
  });

  it("a resposta de pergunta criada depois que o formulário abriu não é apagada", () => {
    const later: PydanticField = { id: "id-q9", name: "q9", type: "text", options: null, description: "", hash: "h9" };
    const existing = { answers: { q1: "a", q9: "outra aba" }, provenance: parseAnswerProvenance({ q1: "novo", q9: "h9" }) };
    const fields = [q(), later];
    expect(build({ fields, existing, rawSubmittedAnswers: { q1: "b" } }).persistedAnswers).toEqual({ q1: "b", q9: "outra aba" });
    // Enviada de volta igual, por uma tela que não sabia da pergunta: não é revisão.
    const old = { ...existing, provenance: parseAnswerProvenance({ q1: "novo", q9: "h8" }) };
    expect(hashes(build({ fields, existing: old, rawSubmittedAnswers: { q1: "a", q9: "outra aba" } }))?.q9).toBe("h8");
    // Mostrada e retirada, sai.
    expect(
      build({ fields, existing, rawSubmittedAnswers: { q1: "b" }, presentedHashes: { q1: "novo", q9: "h9" } }).persistedAnswers,
    ).toEqual({ q1: "b" });
  });
});
