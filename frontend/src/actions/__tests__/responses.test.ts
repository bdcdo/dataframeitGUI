import { beforeAll, describe, it, expect, vi, beforeEach } from "vitest";
import { copyWithRef, loggedLine } from "@/test-utils/error-ref";
import { revalidatePath } from "next/cache";
import { parseAnswerProvenance } from "@/lib/answer-staleness";
import { isCodingComplete } from "@/lib/coding-completeness";
import { responseQualifiesForVersion } from "@/lib/compare-version";
import type { VersionedResponse } from "@/lib/compare-version";
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";
import type { SaveResponseOpts } from "@/actions/responses";

// Mocks precisam ser declarados antes do import dinamico do modulo sob teste.
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

// O recálculo da comparação corre depois da resposta ao clique; o módulo de
// verdade, com o banco, está em integration/atomic-writes.test.ts.
const { scheduleComparisonSync } = vi.hoisted(() => ({ scheduleComparisonSync: vi.fn() }));
vi.mock("@/lib/server/coding-effects", () => ({ scheduleComparisonSync }));

vi.mock("@/lib/auth", () => ({
  resolveActor: vi.fn(async () => ({
    ok: true,
    user: { id: "user-1" },
  })),
}));

interface State {
  // Argumentos da última chamada de `save_coding_response`; null = não chamou.
  saved: Record<string, unknown> | null;
  // Erros devolvidos pela RPC, na ordem das tentativas.
  saveErrorQueue: Array<{ message: string; code?: string }>;
  existingResponse: {
    id: string;
    updated_at?: string;
    answers?: Record<string, unknown>;
    justifications?: Record<string, unknown> | null;
    answer_field_hashes?: Record<string, string | null> | null;
  } | null;
  existingResponseError: { message: string; code?: string } | null;
  // Respostas sucessivas do lookup de `existing`, na ordem das leituras.
  // Vazia = todas as leituras devolvem `existingResponse`.
  existingResponseQueue: Array<State["existingResponse"]>;
  existingReadCount: number;
  pydanticFields: Array<{
    name: string;
    type: string;
    required?: boolean;
    options?: string[];
    target?: string;
    hash?: string;
  }>;
  documentExcludedAt: string | null;
  // Erros do PostgREST na leitura do documento e do perfil de quem grava.
  documentError: { message: string } | null;
  profileError: { message: string } | null;
  // Linha de `profiles` de quem grava; `null` = leitura sem linha.
  profile: { first_name: string | null; last_name: string | null; email?: string } | null;
  /** `assignments.reopened_fields` da tarefa de quem grava. */
  reopenedFields: string[];
}

let state: State;

// A resposta ou o schema mudou entre a leitura e a escrita.
const STALE = { code: "P0R02", message: "a resposta mudou depois da leitura" };

beforeEach(() => {
  state = {
    saved: null,
    saveErrorQueue: [],
    existingResponse: null,
    existingResponseError: null,
    existingResponseQueue: [],
    existingReadCount: 0,
    pydanticFields: [
      { name: "q1", type: "single", required: true, options: ["a", "b"] },
    ],
    documentExcludedAt: null,
    documentError: null,
    profileError: null,
    profile: { first_name: "Test", last_name: "User" },
    reopenedFields: [],
  };
  vi.mocked(revalidatePath).mockClear();
  scheduleComparisonSync.mockClear();
});

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => {
      expect(fn).toBe("save_coding_response");
      state.saved = args;
      return { data: null, error: state.saveErrorQueue.shift() ?? null };
    },
    from: (table: string) => {
      if (table === "profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: state.profileError ? null : state.profile,
                error: state.profileError,
              }),
            }),
          }),
        };
      }
      if (table === "projects") {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  pydantic_fields: state.pydanticFields,
                  schema_revision: 7,
                  current_round_id: "round-1",
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "responses") {
        return {
          select: () => {
            const c: Record<string, unknown> = {};
            c.eq = () => c;
            const read = async () => {
              state.existingReadCount += 1;
              // Fila opcional: permite que a releitura do retry veja um estado
              // diferente do da primeira tentativa, que é o cenário real de
              // conflito (outra sessão criou a linha no meio).
              const queued = state.existingResponseQueue?.shift();
              if (queued !== undefined) return { data: queued, error: null };
              return { data: state.existingResponse, error: state.existingResponseError };
            };
            c.single = read;
            c.maybeSingle = read;
            return c;
          },
        };
      }
      if (table === "documents") {
        return {
          select: () => {
            const c: Record<string, unknown> = {};
            c.eq = () => c;
            c.maybeSingle = async () => ({
              data: state.documentError ? null : { excluded_at: state.documentExcludedAt },
              error: state.documentError,
            });
            return c;
          },
        };
      }
      if (table === "assignments") {
        const c: Record<string, unknown> = {};
        c.select = () => c;
        c.eq = () => c;
        c.maybeSingle = async () => ({ data: { reopened_fields: state.reopenedFields }, error: null });
        return c;
      }
      return {};
    },
  }),
}));

async function loadSaveResponse() {
  const saveResponse = (await import("@/actions/responses")).saveResponse;
  return (
    projectId: string,
    documentId: string,
    answers: Record<string, unknown>,
    opts: Partial<SaveResponseOpts> = {},
  ) =>
    saveResponse(projectId, documentId, answers, {
      expectedRoundId: "round-1",
      presentedHashes: {},
      ...opts,
    });
}

// Carga a frio fora do primeiro teste (eslint-rules/test-cold-imports.mjs).
beforeAll(async () => {
  await import("@/actions/responses");
  await import("@/lib/server/response-version");
}, 30_000);

describe("saveResponse — gravação pelo envio explícito", () => {
  it("com todos os campos preenchidos promove assignment para concluido", async () => {
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });
    expect(r.success).toBe(true);
    expect(state.saved?.p_completes_assignment).toBe(true);
  });

  it("recalcula a comparação do documento depois de gravar, e só depois de gravar", async () => {
    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "a" });
    expect(scheduleComparisonSync.mock.calls).toEqual([["proj-1", "doc-1", { answeredReopened: false }]]);

    scheduleComparisonSync.mockClear();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    state.saveErrorQueue = [{ code: "XX000", message: "caiu" }];
    await saveResponse("proj-1", "doc-1", { q1: "a" });
    expect(scheduleComparisonSync).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("grava response com is_partial=false", async () => {
    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "a" });
    expect(state.saved?.p_is_partial).toBe(false);
  });

  it("envio sobre response parcial sobrescreve is_partial: true -> false (UPDATE)", async () => {
    // A linha parcial pode vir de um envio incompleto anterior ou, nas anteriores
    // ao #608, do auto-save que marcava "nunca submetida". Completar o conjunto
    // e enviar deve fazer UPDATE com is_partial=false nos dois casos.
    state.existingResponse = { id: "resp-1" };
    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "a" });
    expect(state.saved?.p_is_partial).toBe(false);
    expect(state.saved?.p_completes_assignment).toBe(true);
  });

  it("submit explicito com obrigatoria em branco grava is_partial=true e devolve a contagem", async () => {
    // O sinal descreve o conjunto GRAVADO, nao o canal da escrita: sem isso, um
    // envio incompleto ficava indistinguivel de uma conclusao — o documento
    // voltava a fila e o pesquisador lia como "nao salvou" (#519).
    state.pydanticFields = [
      { name: "q1", type: "text", required: true, hash: "h-q1" },
      { name: "q2", type: "text", required: true, hash: "h-q2" },
    ];
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });
    expect(state.saved?.p_is_partial).toBe(true);
    // E o cliente recebe os NOMES, não uma contagem: é deles que sai o enunciado
    // no toast e o campo até o qual a tela rola (#608). Uma contagem ao lado da
    // lista permitiria representar as duas em desacordo.
    expect(r.success && r.missingRequiredFields).toEqual(["q2"]);
  });

  it("envio que ENCOLHE uma response submetida devolve is_partial=true", async () => {
    // A heranca do sinal ("ja foi submetida uma vez") sobrevivia a uma escrita
    // posterior com menos respostas, carimbando de submetido um conjunto
    // incompleto. Distinto do caso vizinho, onde o conjunto continua completo.
    state.pydanticFields = [
      { name: "q1", type: "text", required: true, hash: "h-q1" },
      { name: "q2", type: "text", required: true, hash: "h-q2" },
    ];
    state.existingResponse = {
      id: "resp-1",
      answers: { q1: "a", q2: "b" },
      answer_field_hashes: { q1: "h-q1", q2: "h-q2" },
    };
    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "a" });
    expect(state.saved?.p_answers).toEqual({ q1: "a" });
    expect(state.saved?.p_is_partial).toBe(true);
  });

  it("campo obrigatorio criado depois NAO rebaixa codificacao antiga", async () => {
    // Espelho do caso real: a codificacao estava completa contra o schema da
    // epoca; o campo novo so entra na regua se o carimbo provar que ele existia.
    state.pydanticFields = [
      { name: "q1", type: "text", required: true, hash: "h-q1" },
      { name: "q_novo", type: "text", required: true, hash: "h-novo" },
    ];
    state.existingResponse = {
      id: "resp-1",
      answers: { q1: "a" },
      answer_field_hashes: { q1: "h-q1" },
    };
    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "a" });
    expect(state.saved?.p_is_partial).toBe(false);
    expect(state.saved?.p_answer_field_hashes).toEqual({ q1: "h-q1" });
  });

  it("preserva resposta stale e seu hash sem usá-la para concluir a codificação", async () => {
    state.pydanticFields = [
      {
        name: "q_stale",
        type: "single",
        required: true,
        options: ["X", "Y"],
        hash: "h-stale-new",
      },
      { name: "q_txt", type: "text", required: true, hash: "h-text" },
    ];
    state.existingResponse = {
      id: "resp-1",
      answers: { q_stale: "A", q_txt: "antigo" },
      answer_field_hashes: { q_stale: "h-stale-old", q_txt: "h-text" },
    };

    const saveResponse = await loadSaveResponse();
    const result = await saveResponse("proj-1", "doc-1", { q_txt: "novo" });

    expect(result.success).toBe(true);
    expect(state.saved?.p_answers).toEqual({
      q_stale: "A",
      q_txt: "novo",
    });
    expect(state.saved?.p_answer_field_hashes).toEqual({
      q_stale: "h-stale-old",
      q_txt: "h-text",
    });
    expect(state.saved?.p_completes_assignment).toBe(false);
  });

  it("doc codificado antes do bump NAO passa a dever o campo novo (#520)", async () => {
    // Critério de aceite da #520: a codificação foi completa à época; o schema
    // ganhou um obrigatório depois. Basta o pesquisador reabrir o doc e tocar
    // qualquer coisa para o save reestampar o mapa — e a leitura retroativa
    // (backlog, reconciliação) passar a considerar a codificação incompleta.
    state.pydanticFields = [
      { name: "q1", type: "single", required: true, options: ["a", "b"], hash: "h1" },
      { name: "q_novo", type: "single", required: true, options: ["x"], hash: "h-novo" },
    ];
    state.existingResponse = {
      id: "resp-1",
      answers: { q1: "a" },
      answer_field_hashes: { q1: "h1" },
    };

    const saveResponse = await loadSaveResponse();
    const result = await saveResponse("proj-1", "doc-1", { q1: "b" });

    expect(result.success).toBe(true);
    const gravado = state.saved?.p_answer_field_hashes as AnswerFieldHashes;
    expect(gravado).toEqual({ q1: "h1" });
    // A leitura retroativa continua enxergando a codificação como completa.
    expect(
      isCodingComplete(
        state.pydanticFields as PydanticField[],
        state.saved?.p_answers as Record<string, unknown>,
        parseAnswerProvenance(gravado),
      ),
    ).toBe(true);
  });

  it("campo criado depois entra no mapa quando o pesquisador o responde (#520)", async () => {
    state.pydanticFields = [
      { name: "q1", type: "single", required: true, options: ["a", "b"], hash: "h1" },
      { name: "q_novo", type: "single", required: true, options: ["x"], hash: "h-novo" },
    ];
    state.existingResponse = {
      id: "resp-1",
      answers: { q1: "a" },
      answer_field_hashes: { q1: "h1" },
    };

    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "a", q_novo: "x" });

    expect(state.saved?.p_answer_field_hashes).toEqual({
      q1: "h1",
      q_novo: "h-novo",
    });
    expect(state.saved?.p_completes_assignment).toBe(true);
  });

  it("response legacy INCOMPLETA conserva o sentinela em vez de ganhar chaves (#520)", async () => {
    // `q_novo` fica em branco, então a recodificação não fica completa contra o
    // schema atual e o sentinela é conservado. Desde o #608 a incompletude é a
    // condição inteira — antes o auto-save também suprimia a promoção, e era ele
    // que este caso exercitava.
    state.pydanticFields = [
      { name: "q1", type: "single", required: true, options: ["a", "b"], hash: "h1" },
      { name: "q_novo", type: "single", required: true, options: ["x"], hash: "h-novo" },
    ];
    state.existingResponse = {
      id: "resp-1",
      answers: { q1: "a" },
      answer_field_hashes: null,
    };

    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "b" });

    expect(state.saved?.p_answer_field_hashes).toBeNull();
  });

  it("codificacao nova estampa o schema atual inteiro (INSERT)", async () => {
    state.pydanticFields = [
      { name: "q1", type: "single", required: true, options: ["a", "b"], hash: "h1" },
      { name: "q2", type: "text", required: true, hash: "h2" },
    ];

    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(state.saved?.p_answer_field_hashes).toEqual({
      q1: "h1",
      q2: "h2",
    });
  });

  it("response legacy preserva a proveniencia de schema ja gravada (#520)", async () => {
    // Conservar o legado (NULL) joga a leitura de staleness no fallback do
    // schema inteiro (`isFieldStale`), que compara a versao. Promover as
    // colunas no mesmo save tornaria esse fallback permissivo — a codificacao
    // antiga passaria a ser lida como feita contra o schema de hoje, e nenhum
    // campo apareceria stale. Omitir as colunas preserva o que esta na linha.
    //
    // `q2` em branco mantém a recodificação incompleta, que é o que conserva o
    // sentinela. O caso simétrico — recodificação COMPLETA, que promove tudo —
    // é o teste da #548 mais abaixo, e é ele que fixa a fronteira entre os dois.
    state.pydanticFields = [
      { name: "q1", type: "single", required: true, options: ["a", "b"], hash: "h1" },
      { name: "q2", type: "text", required: true, hash: "h2" },
    ];
    state.existingResponse = {
      id: "resp-1",
      answers: { q1: "a" },
      answer_field_hashes: null,
    };

    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "b" });

    expect(state.saved?.p_stamps_schema_version).toBe(false);
    // O resto do save segue normal. E o ramo legacy de reconcileProvenance
    // NAO recarimba hash (a coluna sai do UPDATE), mesmo com revisao real de
    // valor — liga o mapa per-campo as colunas preservadas no mesmo caso.
    expect(state.saved?.p_answers).toEqual({ q1: "b" });
    expect(state.saved?.p_answer_field_hashes).toBeNull();
  });

  it("response com proveniencia per-campo promove as colunas ao REVISAR um valor", async () => {
    // Com o mapa herdado nao vazio, a leitura de staleness usa o snapshot
    // per-campo (nao a versao), entao promover as colunas de versao aqui
    // e seguro. E `q1` mudou de "a" para "b": houve revisao real, entao as
    // colunas avancam para o schema de hoje.
    state.pydanticFields = [
      { name: "q1", type: "single", required: true, options: ["a", "b"], hash: "h1" },
    ];
    state.existingResponse = {
      id: "resp-1",
      answers: { q1: "a" },
      answer_field_hashes: { q1: "h1" },
    };

    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "b" });

    expect(state.saved?.p_stamps_schema_version).toBe(true);
  });

  it("toque sem revisao preserva as colunas de versao da epoca (#529)", async () => {
    // Prova do vermelho do #529: o pesquisador reabre um doc codificado sob a
    // versao anterior e re-envia o MESMO valor, sem editar nada (o gatilho
    // original era o auto-save por navegacao; hoje e um clique em Enviar sobre
    // um formulario intocado). Nenhum campo e revisado, entao o mapa per-campo (#528) ja
    // conserva a epoca — as colunas de versao devem acompanhar e NAO promover
    // para o schema de hoje. Antes do #529, o save as promovia em
    // todo save, deixando a linha assimetrica (hashes de epoca x versao de hoje)
    // e fazendo-a contar como da versao corrente no gate `latest_major`.
    state.pydanticFields = [
      { name: "q1", type: "single", required: true, options: ["a", "b"], hash: "h1" },
    ];
    state.existingResponse = {
      id: "resp-1",
      answers: { q1: "a" },
      answer_field_hashes: { q1: "h1" },
    };

    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(state.saved?.p_stamps_schema_version).toBe(false);
  });

  it("codificacao nova sem campos no projeto grava sem proveniencia por campo", async () => {
    // Nao ha campo a declarar. A versao do schema entra pelo INSERT da funcao,
    // que a grava em toda resposta nova (integration/atomic-writes.test.ts).
    state.pydanticFields = [];

    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", {});

    expect(state.saved?.p_answer_field_hashes).toBeNull();
    expect(state.saved?.p_expected_response_id).toBeNull();
  });

  it("submit que recodifica a response legacy por completo a devolve à fila latest_major (#548)", async () => {
    // Critério de aceite da #548, acoplando saveResponse a
    // responseQualifiesForVersion: uma response legacy (sentinela) recodificada
    // por inteiro num submit explícito precisa (a) estampar a proveniência
    // corrente, (b) promover schema_version e (c) voltar a
    // qualificar para o piso `latest_major`. Antes do #548 o mapa saía vazio, as
    // colunas eram omitidas e a linha ficava abaixo do piso.
    state.pydanticFields = [
      { name: "q1", type: "single", required: true, options: ["a", "b"], hash: "h1" },
    ];
    state.existingResponse = {
      id: "resp-1",
      answers: { q1: "a" },
      answer_field_hashes: null,
    };

    const saveResponse = await loadSaveResponse();
    // Envio que completa o schema atual.
    await saveResponse("proj-1", "doc-1", { q1: "b" });

    // (a) proveniência corrente estampada — deixa de ser o sentinela.
    expect(state.saved?.p_answer_field_hashes).toEqual({ q1: "h1" });
    // (b) colunas de versão promovidas.
    expect(state.saved?.p_stamps_schema_version).toBe(true);

    // (c) o payload gravado qualifica para o piso da major corrente.
    const saved = state.saved as Record<string, unknown>;
    const versioned: VersionedResponse = {
      respondent_type: "humano",
      is_latest: true,
      // Derivado do payload, não fixado: assim o caso também prova que um
      // submit grava `is_partial: false` e portanto passa pela regra 2 do
      // predicado (#678). Fixar `false` aqui tornaria a asserção vácua quanto
      // a isso.
      is_partial: saved.p_is_partial as boolean,
      schema_version_major: 1,
      schema_version_minor: 0,
      schema_version_patch: 0,
    };
    expect(
      responseQualifiesForVersion(
        versioned,
        { major: 1, minor: 0, patch: 0 },
      ),
    ).toBe(true);
  });

  it("envio com campo obrigatorio vazio mantem pendente em em_andamento", async () => {
    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "" });
    expect(state.saved?.p_completes_assignment).toBe(false);
  });

  it("envio incompleto rebaixa is_partial e nao pede a conclusao", async () => {
    // Os dois sinais divergem de propósito, e é este o caso que os separa: o
    // conjunto gravado deixou de estar completo (`is_partial` volta a true),
    // mas a conclusão foi um ato do pesquisador e só ele a desfaz. Quem sustenta
    // a segunda metade é `save_coding_response`, que preserva a concluída
    // (integration/atomic-writes.test.ts).
    //
    // Até o #608 o mesmo cenário era alcançado pelo auto-save de navegação; hoje
    // exige um clique em Enviar, mas a invariante é a mesma.
    state.existingResponse = {
      id: "resp-1",
      answers: { q1: "a" },
      answer_field_hashes: { q1: "h1" },
    };
    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "" });

    expect(state.saved?.p_is_partial).toBe(true);
    expect(state.saved?.p_completes_assignment).toBe(false);
  });

  it("o envio dispara revalidatePath das rotas relevantes", async () => {
    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "a" });
    expect(revalidatePath).toHaveBeenCalledWith("/projects/proj-1/analyze/code");
    expect(revalidatePath).toHaveBeenCalledWith("/projects/proj-1/analyze/compare");
    expect(revalidatePath).toHaveBeenCalledWith("/projects/proj-1/reviews");
  });

  it("opts.notes serializa em justifications._notes", async () => {
    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "a" }, { notes: "comentario" });
    expect(state.saved?.p_justifications).toEqual({
      _notes: "comentario",
    });
  });
});

describe("saveResponse — documento excluído (fora do escopo aprovado)", () => {
  it("rejeita save quando o doc tem excluded_at", async () => {
    state.documentExcludedAt = "2026-07-01T00:00:00Z";
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });
    expect(r).toEqual({
      success: false,
      error: "Documento removido do escopo do projeto",
    });
    expect(state.saved).toBeNull();
  });

  it("pedido apenas PENDENTE não bloqueia o save (reversível)", async () => {
    // O guard olha só excluded_at; pendência não impede persistir dado humano.
    state.documentExcludedAt = null;
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });
    expect(r.success).toBe(true);
  });
});

describe("saveResponse — autoria acompanha o perfil (#622)", () => {
  // `respondent_name` da linha corrente, que é o que as telas exibem.
  function displayedAuthorship(): unknown {
    return state.saved?.p_respondent_name ?? state.saved?.p_fallback_name;
  }

  it("quem grava antes de preencher o perfil troca o e-mail pelo nome ao gravar de novo", async () => {
    state.profile = { first_name: null, last_name: null, email: "u@test.com" };
    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "a" });
    expect(displayedAuthorship()).toBe("u@test.com");

    state.profile = { first_name: "Ana", last_name: "Lima" };
    state.existingResponse = { id: "resp-1", answers: { q1: "a" } };
    const r = await saveResponse("proj-1", "doc-1", { q1: "b" });

    expect(r.success).toBe(true);
    expect(displayedAuthorship()).toBe("Ana Lima");
  });

  it("sem nome no perfil, a autoria é o e-mail do perfil", async () => {
    state.profile = { first_name: null, last_name: null, email: "membro@test.com" };
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(r.success).toBe(true);
    expect(displayedAuthorship()).toBe("membro@test.com");
  });

  it.each([
    // Leitura do perfil sem linha, ou que falhou.
    ["ausente", null],
    ["só com espaços", { first_name: " ", last_name: null }],
  ])("perfil %s não sobrescreve a autoria já gravada", async (_caso, profile) => {
    state.profile = profile;
    state.existingResponse = { id: "resp-1", answers: { q1: "a" } };
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "b" });

    expect(r.success).toBe(true);
    expect(state.saved?.p_respondent_name).toBeNull();
  });
});

describe("saveResponse — unicidade da resposta corrente (#609)", () => {
  it("manda ao banco a leitura sobre a qual o save foi calculado", async () => {
    state.existingResponse = { id: "resp-1", updated_at: "2026-12-26T10:00:00.123456+00:00" };
    const saveResponse = await loadSaveResponse();
    await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(state.saved).toMatchObject({
      p_expected_response_id: "resp-1",
      p_expected_updated_at: "2026-12-26T10:00:00.123456+00:00",
      p_expected_schema_revision: 7,
      p_round_id: "round-1",
    });
  });

  it("P0R02 relê o estado e o segundo payload preserva o que a vencedora gravou", async () => {
    // Primeira leitura não vê linha, e outra gravação entra antes da escrita. A releitura
    // enxerga a linha da vencedora, e é dela que sai o snapshot preservado
    // (#484): reaplicar o payload da primeira tentativa apagaria esse valor.
    //
    // `q2` guarda um valor que o schema atual não sabe exibir (fora das
    // opções). É exatamente o caso que o #484 protege: o formulário nunca o
    // apresentou, então o submit sem ele não significa apagar — e só se
    // preserva quem leu a linha da vencedora.
    state.existingResponse = null;
    state.existingResponseQueue = [
      null,
      {
        id: "resp-vencedora",
        answers: { q1: "a", q2: "valor-da-vencedora" },
        answer_field_hashes: null,
      },
    ];
    state.saveErrorQueue = [STALE];
    state.pydanticFields = [
      { name: "q1", type: "single", required: true, options: ["a", "b"] },
      { name: "q2", type: "single", options: ["x", "y"] },
    ];

    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(r.success).toBe(true);
    expect(state.existingReadCount).toBe(2);
    expect(state.saved?.p_expected_response_id).toBe("resp-vencedora");
    const answers = state.saved?.p_answers as Record<string, unknown>;
    expect(answers.q2).toBe("valor-da-vencedora");
  });

  it("23505 não vira nova tentativa — propaga o erro", async () => {
    state.existingResponse = null;
    state.saveErrorQueue = [
      { code: "23505", message: 'duplicate key value violates unique constraint "outra_coisa"' },
    ];
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(r.success).toBe(false);
    expect(state.existingReadCount).toBe(1);
  });

  it("recusa do gatilho de comparação (23514) chega ao toast como veio, sem retry", async () => {
    state.existingResponse = null;
    state.saveErrorQueue = [
      { code: "23514", message: "o revisor da comparação não pode codificar o mesmo documento" },
    ];
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(r).toEqual({
      success: false,
      error: "o revisor da comparação não pode codificar o mesmo documento",
    });
    expect(state.existingReadCount).toBe(1);
  });

  // Outro 23514 é falha real: o texto vai ao log e o toast recebe a copy (#502).
  it("outro 23514 na escrita vira copy pt-BR com código e log", async () => {
    state.existingResponse = null;
    state.saveErrorQueue = [
      { code: "23514", message: "new row violates check constraint \"responses_x\"" },
    ];
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(r).toEqual({
      success: false,
      error: copyWithRef("Não foi possível salvar a codificação. Tente novamente."),
    });
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine("[responses] gravação da codificação falhou", { code: "23514" }),
    );
    consoleError.mockRestore();
  });

  // O SQLSTATE aqui é contrato, não detalhe: 40001 (serialization_failure) faz
  // drivers e schedulers retentarem sozinhos, e esta condição só sai do lugar
  // quando alguém recarrega a página. Em 2026-08-20 essa promessa falsa
  // saturou os 2 vCPU do banco com ~1.700 transações/s, 99,9% em rollback.
  // Se este teste voltar a aceitar 40001, o loop volta junto.
  it("rodada alterada atomicamente no banco devolve mensagem de recarga", async () => {
    state.existingResponse = null;
    state.saveErrorQueue = [
      { code: "P0R01", message: "a rodada atual mudou; recarregue o formulario" },
    ];
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(r).toEqual({
      success: false,
      error: "A rodada mudou enquanto este formulário estava aberto. Recarregue a página.",
    });
  });

  it("40001 deixa de significar rodada alterada e propaga como erro cru", async () => {
    state.existingResponse = null;
    state.saveErrorQueue = [
      { code: "40001", message: "could not serialize access" },
    ];
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(r).toEqual({
      success: false,
      error: copyWithRef("Não foi possível salvar a codificação. Tente novamente."),
    });
  });

  it("conflito nas DUAS tentativas devolve erro explícito, sem girar", async () => {
    state.existingResponse = null;
    state.saveErrorQueue = [STALE, STALE];
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(r).toEqual({
      success: false,
      error: "Outra gravação desta mesma codificação chegou primeiro; tente novamente",
    });
    expect(state.existingReadCount).toBe(2);
  });

  it("projeto sem schema grava a resposta e NÃO sincroniza fila de codificação", async () => {
    // Sem campos não há régua de completude a aplicar, então não há status de
    // assignment a derivar. É o único caso em que o sync é pulado.
    state.pydanticFields = [];
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", {});

    expect(r.success).toBe(true);
    expect(state.saved?.p_completes_assignment).toBeNull();
  });

  it("falha ao LER a resposta corrente aborta o save — não cria linha nova", async () => {
    // O bug que transformava uma duplicata em série: o erro do SELECT era
    // descartado, `existing` vinha nulo e o save seguia para o INSERT.
    // E o texto do Postgres vai ao log, não ao toast pt-BR (#502).
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    state.existingResponseError = { message: "timeout ao ler responses" };
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(r).toEqual({
      success: false,
      error: copyWithRef("Não foi possível carregar a codificação para salvar. Tente novamente."),
    });
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine("[responses] leitura da resposta corrente falhou", { message: "timeout ao ler responses" }),
    );
    consoleError.mockRestore();
    expect(state.saved).toBeNull();
  });

  // O documento que não se leu pode estar excluído, e sem o perfil a autoria
  // sairia com o e-mail da conta logada.
  it.each(["documentError", "profileError"] as const)("%s aborta o save, sem gravar", async (read) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    state[read] = { message: "timeout" };
    const saveResponse = await loadSaveResponse();

    expect(await saveResponse("proj-1", "doc-1", { q1: "a" })).toEqual({
      success: false,
      error: copyWithRef("Não foi possível carregar a codificação para salvar. Tente novamente."),
    });
    consoleError.mockRestore();
    expect(state.saved).toBeNull();
  });
});

describe("saveResponse — falha na gravação", () => {
  // Resposta e atribuição são uma transação só: a falha de qualquer das duas é a
  // da RPC, e nada foi gravado que as telas precisem reler.
  it("vira copy pt-BR, com o texto do banco só no log, e não revalida", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    state.saveErrorQueue = [{ message: "canceling statement due to statement timeout", code: "57014" }];
    const saveResponse = await loadSaveResponse();
    const r = await saveResponse("proj-1", "doc-1", { q1: "a" });

    expect(r).toEqual({
      success: false,
      error: copyWithRef("Não foi possível salvar a codificação. Tente novamente."),
    });
    expect(consoleError).toHaveBeenCalledWith(
      loggedLine("[responses] gravação da codificação falhou", {
        code: "57014",
        message: "canceling statement due to statement timeout",
      }),
    );
    consoleError.mockRestore();
    expect(state.existingReadCount).toBe(1);
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("saveResponse — pergunta alterada em aberto (#1128)", () => {
  const field = (name: string) => ({ name, type: "single", required: true, options: ["a", "b"], hash: `${name}-novo` });
  const presentedHashes = { q1: "q1-novo", q2: "q2-novo" };

  beforeEach(() => {
    state.pydanticFields = [field("q1"), field("q2")];
    state.reopenedFields = ["q1"];
    state.existingResponse = {
      id: "r1", updated_at: "em-r1", answers: { q1: "a", q2: "a" }, answer_field_hashes: { q1: "velho", q2: "q2-novo" },
    };
  });

  it("confirmar conclui a tarefa e refaz a comparação do documento", async () => {
    const save = await loadSaveResponse();
    expect(await save("p1", "d1", { q1: "a", q2: "a" }, { presentedHashes, confirmedFields: ["q1"] }))
      .toMatchObject({ success: true, missingRequiredFields: [] });
    expect(state.saved).toMatchObject({
      p_answers: { q1: "a", q2: "a" },
      p_answer_field_hashes: { q1: "q1-novo", q2: "q2-novo" },
      p_expected_reopened: ["q1"], p_reopened: [], p_completes_assignment: true, p_is_partial: false,
    });
    expect(scheduleComparisonSync.mock.calls).toEqual([["p1", "d1", { answeredReopened: true }]]);
  });

  it("reenviar sem confirmar deixa a pergunta em aberto e a aponta", async () => {
    const save = await loadSaveResponse();
    expect(await save("p1", "d1", { q1: "a", q2: "b" }, { presentedHashes }))
      .toMatchObject({ success: true, missingRequiredFields: ["q1"] });
    expect(state.saved).toMatchObject({ p_reopened: ["q1"], p_completes_assignment: false });
  });

  it("confirmação de pergunta que ninguém reabriu não recarimba", async () => {
    state.reopenedFields = [];
    const save = await loadSaveResponse();
    await save("p1", "d1", { q1: "a", q2: "a" }, { presentedHashes, confirmedFields: ["q1"] });
    expect(state.saved).toMatchObject({ p_answer_field_hashes: { q1: "velho" }, p_expected_reopened: [], p_reopened: [] });
    expect(scheduleComparisonSync.mock.calls).toEqual([["p1", "d1", { answeredReopened: false }]]);
  });

  it("formulário salvo com a tela aberta: a resposta à versão antiga fica em aberto", async () => {
    state.reopenedFields = [];
    state.existingResponse = null;
    const save = await loadSaveResponse();
    expect(await save("p1", "d1", { q1: "a", q2: "a" }, { presentedHashes: { ...presentedHashes, q2: "do-meio" } }))
      .toMatchObject({ success: true, missingRequiredFields: ["q2"] });
    expect(state.saved).toMatchObject({
      p_answer_field_hashes: { q1: "q1-novo", q2: "do-meio" }, p_reopened: ["q2"], p_completes_assignment: false,
    });
  });

  // Aba aberta antes do deploy que passou a mandar os hashes.
  it("envio sem os hashes apresentados grava com os atuais", async () => {
    state.reopenedFields = [];
    state.existingResponse = null;
    const save = await loadSaveResponse();
    expect(await save("p1", "d1", { q1: "a", q2: "a" }, { presentedHashes: undefined }))
      .toMatchObject({ success: true, missingRequiredFields: [] });
    expect(state.saved).toMatchObject({ p_answer_field_hashes: { q1: "q1-novo", q2: "q2-novo" }, p_reopened: [] });
  });
});

describe("saveResponse — o que não é resposta não é gravado como resposta", () => {
  it("só espaços grava em branco e deixa a obrigatória faltando", async () => {
    state.pydanticFields = [
      { name: "t", type: "text", required: true },
      { name: "s", type: "single", options: ["a"], required: true },
      { name: "m", type: "multi", options: ["a"], required: true },
    ];
    const saveResponse = await loadSaveResponse();
    const result = await saveResponse("p1", "d1", { t: "   ", s: "Outro:   ", m: ["a", "Outro:  "] });
    expect(result).toMatchObject({ success: true, missingRequiredFields: ["t", "s"] });
    expect(state.saved).toMatchObject({ p_answers: { t: "", s: "", m: ["a"] }, p_is_partial: true, p_completes_assignment: false });
  });

  it("data que não existe é recusada, também na opcional", async () => {
    state.pydanticFields = [{ name: "d", type: "date", required: false }];
    const saveResponse = await loadSaveResponse();
    expect(await saveResponse("p1", "d1", { d: "31/02/2024" })).toMatchObject({ success: false });
    expect(state.saved).toBeNull();
    expect(await saveResponse("p1", "d1", { d: "XX/02/2024" })).toMatchObject({ success: true });
  });

  it("data inválida que já estava gravada não impede o envio do resto", async () => {
    state.pydanticFields = [{ name: "d", type: "date", required: false }, { name: "t", type: "text" }];
    state.existingResponse = { id: "r1", updated_at: "x", answers: { d: "31/02/2024" }, answer_field_hashes: { d: "h" } };
    const saveResponse = await loadSaveResponse();
    expect(await saveResponse("p1", "d1", { d: "31/02/2024", t: "x" })).toMatchObject({ success: true });
  });
});

describe("saveResponse — a resposta mudou depois que o formulário abriu", () => {
  const stored = (q1: string, notes?: string) => ({
    id: "resp-1",
    updated_at: `t-${q1}`,
    answers: { q1 },
    justifications: notes ? { _notes: notes } : null,
    answer_field_hashes: null,
  });
  const versionOf = async (row: ReturnType<typeof stored>) =>
    (await import("@/lib/server/response-version")).responseVersion(row);

  it("grava quando a resposta ainda é a que foi aberta, e devolve a versão nova", async () => {
    state.existingResponse = stored("a");
    const save = await loadSaveResponse();
    const result = await save("p1", "d1", { q1: "b" }, { openedVersion: await versionOf(stored("a")) });
    expect(result).toEqual({ success: true, missingRequiredFields: [], version: await versionOf(stored("b")) });
  });

  it("recusa quando ela mudou, sem gravar, e devolve a que está lá", async () => {
    state.existingResponse = stored("b", "nota de lá");
    const save = await loadSaveResponse();
    const result = await save("p1", "d1", { q1: "a" }, { openedVersion: "versão-aberta" });
    expect(result).toMatchObject({
      success: false,
      current: { answers: { q1: "b" }, notes: "nota de lá", version: await versionOf(stored("b", "nota de lá")) },
    });
    expect(state.saved).toBeNull();
  });

  it("recusa quando o formulário abriu sem resposta e outra aba criou uma", async () => {
    state.existingResponse = stored("b");
    const save = await loadSaveResponse();
    expect(await save("p1", "d1", { q1: "a" }, { openedVersion: null })).toMatchObject({ success: false });
    expect(state.saved).toBeNull();
  });

  it("só a nota mudou: também recusa", async () => {
    state.existingResponse = stored("a", "nota nova");
    const save = await loadSaveResponse();
    const result = await save("p1", "d1", { q1: "b" }, { openedVersion: await versionOf(stored("a")) });
    expect(result).toMatchObject({ success: false, current: { notes: "nota nova" } });
  });

  it("repetir o envio cuja confirmação se perdeu não é conflito", async () => {
    state.existingResponse = stored("b");
    const save = await loadSaveResponse();
    expect(await save("p1", "d1", { q1: "b" }, { openedVersion: await versionOf(stored("a")) })).toMatchObject({ success: true });
  });

  it("a outra aba grava entre a leitura e a escrita: a repetição confere de novo e recusa", async () => {
    vi.spyOn(console, "warn").mockImplementationOnce(() => {});
    state.existingResponseQueue = [stored("a"), stored("b")];
    state.saveErrorQueue = [STALE];
    const save = await loadSaveResponse();
    const result = await save("p1", "d1", { q1: "a" }, { notes: "minha", openedVersion: await versionOf(stored("a")) });
    expect(result).toMatchObject({ success: false, current: { answers: { q1: "b" } } });
    expect(state.existingReadCount).toBe(2);
  });

  it("aba aberta antes do deploy não manda a versão: grava como antes", async () => {
    state.existingResponse = stored("b");
    const save = await loadSaveResponse();
    expect(await save("p1", "d1", { q1: "a" })).toMatchObject({ success: true });
  });
});
