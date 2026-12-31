"use server";

import { createSupabaseServer, type SupabaseServerClient } from "@/lib/supabase/server";
import { resolveActor } from "@/lib/auth";
import { revalidatePath } from "next/cache";
import { buildPersistedResponseSnapshot, sanitizeStoredAnswers } from "@/lib/response-snapshot";
import { hasInvalidDate, isCodingComplete, missingRequiredHumanFields } from "@/lib/coding-completeness";
import { acceptedConfirmations, questionsLeftOpen, storedCoding } from "@/lib/reopened-questions";
import { STALE_STATE_SQLSTATE } from "@/lib/pg-errors";
import { scheduleComparisonSync } from "@/lib/server/coding-effects";
import { responseVersion } from "@/lib/server/response-version";
import type { AnswerFieldHashes, PydanticField } from "@/lib/types";
import { caughtErrorCopy, serverErrorCopy, type ServerError } from "@/lib/server-error";
import { profileFullName } from "@/lib/respondent-names";

/** A codificação como está gravada, na forma em que a tela a mostra. */
export interface SavedCoding {
  answers: Record<string, unknown>;
  notes: string;
  /** Ver `responseVersion`; `null` quando não há resposta gravada. */
  version: string | null;
}

export interface SaveResponseOpts {
  notes?: string;
  /**
   * A versão da resposta que o formulário abriu (`null`: não havia nenhuma). Se a
   * gravada for outra, o envio é recusado. Ausente na aba aberta antes de a tela
   * passar a mandá-la: vale como era, sem conferência.
   */
  openedVersion?: string | null;
  /** Rodada exibida quando o formulário foi aberto; evita salvar aba obsoleta. */
  expectedRoundId: string;
  /**
   * `field.hash` de cada pergunta como a tela a mostrava. Ausente na aba aberta
   * antes de a tela passar a mandá-lo: vale o hash atual, como era.
   */
  presentedHashes?: Record<string, string>;
  /** Perguntas alteradas cuja resposta anterior a pessoa confirmou, uma a uma. */
  confirmedFields?: string[];
}

export type SaveResponseResult =
  // `missingRequiredFields`: NOMES das obrigatórias ainda em branco no conjunto
  // GRAVADO e das perguntas alteradas que continuam à espera de resposta (vazio =
  // nada falta). A primeira parte é a mesma avaliação que decide
  // `is_partial`, e a lista vai ao cliente para o feedback distinguir "salvo" de
  // "concluído" (#519) e para apontar QUAL pergunta falta (#608).
  //
  // Nomes, e não uma contagem ao lado deles: `missingRequiredHumanFields` já
  // devolve os campos, e manter os dois permitiria representar contagem e lista
  // em desacordo — o tipo de divergência que a régua única de #519 existe para
  // impossibilitar. A contagem é `.length` no consumidor.
  //
  // OBRIGATÓRIA no membro de sucesso: todo save que grava avalia a régua, então
  // "gravou mas não sei o que falta" não é um estado que exista. O ramo de erro
  // de transporte do adapter `saveCodingResponse` não precisa dela porque é o
  // outro membro da união (`success: false`). Uma resposta legacy (sem schema)
  // chega aqui como lista vazia, não como ausência.
  //
  // União (não interface achatada) pelo mesmo motivo: manter irrepresentável o
  // estado `{ success: true, error }`.
  //
  // `version`: a do que acabou de ser gravado, para a mesma aba poder reenviar.
  | { success: true; missingRequiredFields: string[]; version: string | null }
  // `current`: a resposta mudou depois que o formulário abriu, e nada foi gravado.
  | { success: false; error: string; current?: SavedCoding };

// Response já existente do mesmo respondente para o mesmo documento. `answers`
// e `answer_field_hashes` são lidos porque o save PRESERVA o que a leitura
// descartou (#484) — ver `answersToPersist` em saveResponse.
interface ExistingResponseRow {
  id: string;
  /** Com o `id`, diz ao banco sobre qual leitura o save foi calculado. */
  updated_at: string;
  answers: Record<string, unknown> | null;
  justifications: Record<string, unknown> | null;
  answer_field_hashes: AnswerFieldHashes;
}

type SaveReadErrors = Array<[step: string, error: ServerError | null]>;

// Fetch profile, existing response, and project config in parallel.
// O lookup de existing filtra is_latest: a mesma pessoa pode ter respostas
// antigas (is_latest=false) no mesmo documento, e .single() sem o filtro
// erraria com múltiplas linhas. Desde a migration 20260727120000 quem garante a
// linha única é o índice responses_one_latest_human_per_document, não este
// filtro.
//
// O erro de cada leitura volta em `readErrors`, e `rejectedSaveContext` aborta o
// save no primeiro.
async function fetchSaveContext(
  supabase: SupabaseServerClient,
  projectId: string,
  documentId: string,
  userId: string,
  expectedRoundId: string,
) {
  const existingQuery = supabase
    .from("responses")
    .select("id, updated_at, answers, justifications, answer_field_hashes")
    .eq("project_id", projectId)
    .eq("document_id", documentId)
    .eq("respondent_id", userId)
    .eq("respondent_type", "humano")
    .eq("round_id", expectedRoundId);

  const [
    { data: profile, error: profileErr },
    { data: existing, error: existingErr },
    { data: project, error: projErr },
    { data: doc, error: docErr },
    { data: task, error: taskErr },
  ] = await Promise.all([
    supabase
      .from("profiles")
      .select("first_name, last_name, email")
      .eq("id", userId)
      .maybeSingle(),
    existingQuery
      .eq("is_latest", true)
      .maybeSingle<ExistingResponseRow>(),
    supabase
      .from("projects")
      .select(
        "pydantic_fields, schema_revision, current_round_id",
      )
      .eq("id", projectId)
      .single(),
    supabase
      .from("documents")
      .select("excluded_at")
      .eq("id", documentId)
      .eq("project_id", projectId)
      .maybeSingle(),
    supabase
      .from("assignments")
      .select("reopened_fields")
      .eq("project_id", projectId)
      .eq("document_id", documentId)
      .eq("user_id", userId)
      .eq("type", "codificacao")
      .eq("round_id", expectedRoundId)
      .maybeSingle<{ reopened_fields: string[] }>(),
  ]);
  return {
    profile,
    existing,
    project,
    doc,
    // Sem tarefa (codificação pelo Explorar), nada foi reaberto.
    reopenedFields: task?.reopened_fields ?? [],
    readErrors: [
      ["leitura do projeto", projErr],
      ["leitura da resposta corrente", existingErr],
      // Sem o perfil, a resposta ficaria sem autoria; sem o
      // documento, a resposta entraria num documento já excluído.
      ["leitura do perfil", profileErr],
      ["leitura do documento", docErr],
      ["leitura da tarefa", taskErr],
    ] satisfies SaveReadErrors,
  };
}

// SQLSTATE que `enforce_current_response_round_write` reserva para "a rodada
// fechou enquanto este formulário estava aberto". Deliberadamente NÃO é 40001:
// aquele código promete que repetir pode dar certo, e schedulers e drivers
// retentam nele sozinhos — o que aqui nunca converge, porque a condição só sai
// do lugar quando alguém recarrega a página. Fonte: a migration
// 20260820170000_round_write_allows_maintenance.sql.
const ROUND_CHANGED_SQLSTATE = "P0R01";

// Propaga o efeito do envio para as telas que leem a mesma resposta —
// Comparação, Revisões e o progresso do projeto. Até o #608 o auto-save pulava
// esta função inteira (para não re-buscar o servidor a cada troca de aba, com o
// flicker que isso trazia ao formulário); sem ele, todo save revalida.
function revalidateAfterSave(projectId: string): void {
  revalidatePath(`/projects/${projectId}/analyze/code`);
  revalidatePath(`/projects/${projectId}/analyze/compare`);
  revalidatePath(`/projects/${projectId}/analyze/auto-revisao`);
  revalidatePath(`/projects/${projectId}/analyze/arbitragem`);
  revalidatePath(`/projects/${projectId}/reviews`);
}

interface BuildSaveWriteParams {
  fields: PydanticField[];
  existing: ExistingResponseRow | null;
  answers: Record<string, unknown>;
  opts: SaveResponseOpts;
  /** As perguntas em aberto na tarefa (`assignments.reopened_fields`). */
  reopenedFields: string[];
}

// Tudo que é derivado do que está gravado AGORA. Separado da tentativa porque é
// puro, e porque a repetição precisa refazer tudo a partir da releitura, nunca
// reaproveitar o da tentativa anterior.
function buildSaveWrite({
  fields,
  existing,
  answers,
  opts: { notes, presentedHashes = {}, confirmedFields = [] },
  reopenedFields,
}: BuildSaveWriteParams) {
  const before = existing && storedCoding(existing);
  // O formulário devolve um snapshot sanitizado, não um patch. A reconciliação
  // compara esse snapshot com a projeção que foi apresentada e preserva o
  // valor bruto + sua proveniência quando o campo não mudou (#484).
  const snapshot = buildPersistedResponseSnapshot({
    fields,
    existing: before,
    rawSubmittedAnswers: answers,
    presentedHashes,
    confirmedFields: acceptedConfirmations(fields, answers, reopenedFields, confirmedFields),
  });

  // Régua de completude aplicada UMA vez, ao conjunto que vai ser gravado
  // (`snapshot.persistedAnswers`) e com o carimbo per-campo da própria escrita —
  // não ao que a tela mostrava. Dela saem os dois consumidores: o `is_partial`
  // gravado e a lista devolvida ao cliente. Se o schema mudou desde o
  // carregamento do formulário, é esta avaliação que impede o feedback de
  // sucesso de anunciar uma conclusão que não houve (#519), e é dela que sai o
  // nome da pergunta até a qual a tela leva a pesquisadora (#608).
  const missingRequiredFields = missingRequiredHumanFields(
    fields,
    snapshot.persistedAnswers,
    snapshot.provenance,
  ).map((f) => f.name);

  const { provenance } = snapshot;
  const leftOpen = questionsLeftOpen({
    fields,
    before,
    after: { answers: snapshot.persistedAnswers, provenance },
    reopenedFields,
  });

  // A atribuição conclui pela régua sem o carimbo por campo, sobre o que foi
  // enviado: obrigatória nova em branco não conclui. A tarefa reaberta conclui
  // pelo que foi gravado: só a pergunta alterada estava em aberto. Pergunta à
  // espera de resposta nunca conclui, e projeto sem perguntas não tem fila.
  const completes =
    leftOpen.length === 0 &&
    (reopenedFields.length > 0
      ? missingRequiredFields.length === 0
      : isCodingComplete(fields, snapshot.submittedAnswers));

  return {
    missingRequiredFields: [...new Set([...missingRequiredFields, ...leftOpen])],
    args: {
      p_answers: snapshot.persistedAnswers,
      p_justifications: notes ? { _notes: notes } : null,
      // Sem proveniência por campo a coluna fica como está (NULL no INSERT).
      // Mandar `{}` seria erro para quem codifica:
      // `responses_answer_field_hashes_not_empty_check` recusa.
      p_answer_field_hashes: provenance.kind === "per_field" ? provenance.hashes : null,
      // Falso quando este save não gravou proveniência do schema de hoje no mapa
      // per-campo. É o sinal ÚNICO da decisão, então as colunas de versão ficam
      // simétricas ao mapa. Dois casos:
      //
      // 1. LEGADO (#520/#528/#548). Sem proveniência, `isFieldStale` compara a
      //    versão do schema inteiro. Promovê-la aqui faria a codificação antiga
      //    ser lida como feita contra o schema de hoje, e nada apareceria stale.
      //    O legado só acaba quando um envio recodifica tudo.
      // 2. SEM REVISÃO DE VALOR (#529). Reenviar os mesmos valores não os torna
      //    da versão corrente, e promover só as colunas faria a linha contar no
      //    piso `latest_major` da Comparação sem revisão alguma.
      //
      // Resposta nova sempre leva a versão atual: é o INSERT da função.
      p_stamps_schema_version: snapshot.stampsCurrentSchema,
      // `is_partial` descreve O QUE FOI GRAVADO, da MESMA avaliação que vai ao
      // cliente (#519). Um envio que encolhe o conjunto o rebaixa a `true`, mas
      // não desfaz a conclusão da atribuição: a função preserva a concluída.
      p_is_partial: missingRequiredFields.length > 0,
      p_completes_assignment: fields.length === 0 ? null : completes,
      p_expected_reopened: reopenedFields,
      p_reopened: leftOpen,
    },
  };
}

// Leitura que falha antes do save: o texto do Postgres vai para o log, e o
// toast recebe esta copy (#502).
const SAVE_READ_FAILED = "Não foi possível carregar a codificação para salvar. Tente novamente.";
const SAVE_WRITE_FAILED = "Não foi possível salvar a codificação. Tente novamente.";

// Recusa de enforce_comparison_response_actor (20261113120000): quem revisa a
// comparação do documento não o codifica. Só ela, entre os 23514 da escrita,
// é recusa a mostrar; outro CHECK é falha real e vai ao log.
const COMPARISON_REVIEWER_TRIGGER_MESSAGE =
  "o revisor da comparação não pode codificar o mesmo documento";

function isComparisonReviewerRefusal(error: ServerError): boolean {
  return (
    error.code === "23514" &&
    error.message.includes(COMPARISON_REVIEWER_TRIGGER_MESSAGE)
  );
}

// Os motivos para não gravar, avaliados antes de montar qualquer payload.
// Nenhum deles depende do que foi digitado — só do estado do projeto, da
// leitura da resposta corrente e do documento.
function rejectedSaveContext({
  readErrors,
  doc,
}: {
  readErrors: SaveReadErrors;
  doc: { excluded_at: string | null } | null;
}): SaveResponseResult | null {
  // Falha em qualquer leitura aborta o save. Na da resposta corrente, seguir como
  // se não existisse gravaria por cima dela um snapshot construído sem os valores
  // preservados (#484) — perda silenciosa, sem rastro. Falhar fechado aqui é
  // o que a #609 corrige junto com o índice.
  for (const [step, error] of readErrors) {
    if (error) return { success: false, error: serverErrorCopy(`[responses] ${step} falhou`, error, { generic: SAVE_READ_FAILED }) };
  }

  // Doc já excluído (soft delete) não aceita mais respostas. Pedido de
  // exclusão apenas PENDENTE não bloqueia: é reversível e o dado humano
  // digitado é preservado.
  if (doc?.excluded_at) {
    return { success: false, error: "Documento removido do escopo do projeto" };
  }

  return null;
}

// A tela já barra a data inválida. Aqui é para a aba aberta antes de ela passar a
// barrar. A que já estava gravada assim não impede o envio do resto.
function refusedDate(
  fields: PydanticField[],
  existing: ExistingResponseRow | null,
  answers: Record<string, unknown>,
): SaveResponseResult | null {
  const field = fields.find(
    (f) => hasInvalidDate(f, answers[f.name]) && answers[f.name] !== existing?.answers?.[f.name],
  );
  if (!field) return null;
  return {
    success: false,
    error: `A data em "${field.description?.trim() || field.name}" é inválida. Corrija e envie de novo.`,
  };
}

const RESPONSE_CHANGED =
  "As respostas deste documento mudaram depois que ele foi aberto aqui. Nada foi enviado: compare antes de decidir.";

// A resposta gravada, quando ela não é a que o formulário abriu. Se o envio gravaria
// exatamente o que já está lá, não há o que decidir: é o caso de repetir um envio que
// chegou ao banco e cuja confirmação se perdeu no caminho.
//
// A conferência vale na mesma transação da escrita: `save_coding_response` recusa com
// P0R02 se a linha lida aqui mudou, e a repetição passa por aqui de novo.
function changedSinceOpened(
  fields: PydanticField[],
  existing: ExistingResponseRow | null,
  openedVersion: string | null | undefined,
  savingVersion: string | null,
): SavedCoding | null {
  if (openedVersion === undefined) return null;
  const version = responseVersion(existing);
  if (version === openedVersion || version === savingVersion) return null;
  const notes = existing?.justifications?._notes;
  return {
    answers: sanitizeStoredAnswers(fields, existing?.answers),
    notes: typeof notes === "string" ? notes : "",
    version,
  };
}

interface SaveAttemptParams {
  supabase: SupabaseServerClient;
  projectId: string;
  documentId: string;
  userId: string;
  answers: Record<string, unknown>;
  opts: SaveResponseOpts;
}

// Uma tentativa completa: lê o contexto, monta o snapshot a partir do que está
// gravado AGORA e grava resposta e atribuição na mesma transação
// (`save_coding_response`). Devolve "conflict" quando a resposta ou o schema
// mudou depois da leitura: o payload foi montado sobre o que já não vale, e
// reaplicá-lo apagaria os valores e hashes que a linha vencedora preservou
// (#484). Por isso a releitura faz parte da tentativa.
async function runSaveAttempt({
  supabase,
  projectId,
  documentId,
  userId,
  answers,
  opts,
}: SaveAttemptParams): Promise<SaveResponseResult | { conflict: true }> {
  const { expectedRoundId } = opts;
  const { profile, existing, project, doc, reopenedFields, readErrors } =
    await fetchSaveContext(
      supabase,
      projectId,
      documentId,
      userId,
      expectedRoundId,
    );

  const rejection = rejectedSaveContext({ readErrors, doc });
  if (rejection) return rejection;

  if (!project?.current_round_id) {
    return { success: false, error: "O projeto não possui uma rodada atual." };
  }
  if (project.current_round_id !== expectedRoundId) {
    return {
      success: false,
      error: "A rodada mudou enquanto este formulário estava aberto. Recarregue a página.",
    };
  }

  const fields = (project.pydantic_fields as PydanticField[]) || [];
  const { missingRequiredFields, args } = buildSaveWrite({
    fields,
    existing,
    answers,
    opts,
    reopenedFields,
  });

  const version = responseVersion({
    answers: args.p_answers,
    justifications: args.p_justifications,
  });
  const current = changedSinceOpened(fields, existing, opts.openedVersion, version);
  if (current) return { success: false, error: RESPONSE_CHANGED, current };

  const invalidDate = refusedDate(fields, existing, args.p_answers);
  if (invalidDate) return invalidDate;

  const { error } = await supabase.rpc("save_coding_response", {
    p_project_id: projectId,
    p_document_id: documentId,
    p_round_id: expectedRoundId,
    // A leitura de que o resto foi calculado.
    p_expected_response_id: existing?.id ?? null,
    p_expected_updated_at: existing?.updated_at ?? null,
    p_expected_schema_revision: project.schema_revision,
    // O nome acompanha o perfil preenchido depois da primeira gravação (#622);
    // sem nome no perfil, a função não toca a autoria já gravada.
    p_respondent_name: profileFullName(profile),
    p_fallback_name: profile?.email ?? null,
    ...args,
  });
  if (error?.code === STALE_STATE_SQLSTATE) return { conflict: true };
  if (error) {
    // A recusa do gatilho é a razão real e já vem em pt-BR: passa como veio.
    if (isComparisonReviewerRefusal(error)) return { success: false, error: error.message };
    // O texto do Postgres vai para o log, e o toast recebe a copy (#502). A
    // rodada trocada é estado esperado, com copy própria e sem log.
    return {
      success: false,
      error: serverErrorCopy("[responses] gravação da codificação falhou", error, {
        generic: SAVE_WRITE_FAILED,
        byCode: {
          [ROUND_CHANGED_SQLSTATE]:
            "A rodada mudou enquanto este formulário estava aberto. Recarregue a página.",
        },
      }),
    };
  }

  revalidateAfterSave(projectId);
  scheduleComparisonSync(projectId, documentId, { answeredReopened: reopenedFields.length > 0 });
  return { success: true, missingRequiredFields, version };
}

// Duas tentativas, não mais: o conflito só acontece quando outra gravação entrou
// entre a leitura e a escrita desta, e a segunda tentativa já parte dela. Um
// terceiro conflito seguido indicaria algo além de corrida — girar em cima disso
// esconderia o problema em vez de reportá-lo.
const SAVE_ATTEMPTS = 2;

export async function saveResponse(
  projectId: string,
  documentId: string,
  answers: Record<string, unknown>,
  opts: SaveResponseOpts,
): Promise<SaveResponseResult> {
  try {
    const actor = await resolveActor();
    if (!actor.ok) return { success: false, error: actor.error };
    const { id: userId } = actor.user;

    const supabase = await createSupabaseServer();

    for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt++) {
      const result = await runSaveAttempt({
        supabase,
        projectId,
        documentId,
        userId,
        answers,
        opts,
      });
      if (!("conflict" in result)) return result;

      // Sinal de frequência da corrida. Fica síncrono: roda entre tentativas, não
      // no fim da resposta, e `after()` o separaria da repetição.
      // react-doctor-disable-next-line react-doctor/server-after-nonblocking
      console.warn(
        `[saveResponse] conflito de resposta corrente (tentativa ${attempt}/${SAVE_ATTEMPTS})`,
        { projectId, documentId, respondentId: userId },
      );
    }

    return {
      success: false,
      error:
        "Outra gravação desta mesma codificação chegou primeiro; tente novamente",
    };
  } catch (e) {
    return {
      success: false,
      error: caughtErrorCopy("[responses] save falhou", e, SAVE_WRITE_FAILED),
    };
  }
}
