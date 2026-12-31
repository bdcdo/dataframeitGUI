import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { parseEnv } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { createSupabaseServer } from "@/lib/supabase/server";
import { saveResponse } from "@/actions/responses";
import { submitVerdict } from "@/actions/reviews";
import { VALUE_EQUIVALENCE_SELECT, type ValueEquivalence } from "@/lib/equivalence";
import { withChosenLabels } from "@/lib/export/equivalence-labels";
import { confirmEquivalentVerdict, unmarkEquivalencePair } from "@/actions/equivalences";
import { cycleAssignment, restoreAssignments, smartRandomize } from "@/actions/assignments";
import { removeMember } from "@/actions/members";
import { reopenReviewComment, resolveReviewComment } from "@/actions/stats";
import { resyncProjectCompareAssignments } from "@/lib/server/compare-assignment-sync";
import { saveSchemaFromGUI } from "@/actions/schema";
import { previewOutdatedQuestions, requestOutdatedQuestions } from "@/actions/reopened-questions";
import { planReopening, presentedHashes, type ReopenPlan } from "@/lib/reopened-questions";
import { loadCodingTasks } from "@/lib/server/coding-tasks";
import { planSchemaPersistence } from "@/lib/schema-utils";
import { resolveCompareStatus } from "@/lib/compare-assignment-status";
import { reviewIsValid } from "@/lib/review-validity";
import type { SupabaseServerClient } from "@/lib/supabase/server";
import type { PydanticField } from "@/lib/types";

// Resposta e status da tarefa gravam juntos, ou nada grava. A segunda escrita é
// derrubada por um gatilho no banco local, e o dado é relido pela service key.
const session = vi.hoisted(() => ({ currentUser: vi.fn(), getToken: vi.fn(), claims: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({
  currentUser: session.currentUser,
  auth: async () => ({ getToken: session.getToken, ...session.claims() }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// O que roda depois da resposta (propagação, recálculo da comparação alheia) fica
// guardado, e só corre no teste que chama `runAfter`.
const deferred = vi.hoisted(() => [] as Array<() => unknown>);
vi.mock("next/server", async (original) => ({
  ...(await original<object>()), after: (callback: () => unknown) => void deferred.push(callback),
}));

const projectId = randomUUID();
const HASH = { resumo: "666b31814034", observacao: "0feea7dd6b3d", grau: "a28d20d56f9a" };
const FIELDS = [
  { id: randomUUID(), hash: HASH.resumo, name: "resumo", type: "text", options: null, description: "Resumo do documento" },
  { id: randomUUID(), hash: HASH.observacao, name: "observacao", type: "text", options: null, description: "Observação livre" },
  { id: randomUUID(), hash: HASH.grau, name: "grau", type: "single", options: ["Alto", "Baixo"], description: "Grau", required: false },
] as PydanticField[];
const COMPLETE = { resumo: "Primeiro", observacao: "Segundo" };
const users = new Map<string, string>();
let db: ReturnType<typeof createSupabaseAdmin>;
let researcher: string;
let colleague: string;
let coordinator: string;
let outsider: string;
let roundId: string;
let secret: string;
let anonKey: string;
let apiUrl: string;

async function createUser() {
  const email = `${randomUUID()}@example.test`;
  const { data, error } = await db.auth.admin.createUser({ email, email_confirm: true });
  if (error) throw error;
  const id = data.user.id;
  users.set(id, email);
  await db.from("clerk_user_mapping").insert({
    clerk_user_id: `test_${id}`, supabase_user_id: id, access_sync_version: 1,
  }).throwOnError();
  return id;
}

function signIn(id: string) {
  const sub = `test_${id}`;
  session.claims.mockReturnValue({ userId: sub, sessionClaims: { supabase_uid: id } });
  session.currentUser.mockResolvedValue({
    id: sub, publicMetadata: { supabase_uid: id },
    primaryEmailAddressId: "primary",
    emailAddresses: [{ id: "primary", emailAddress: users.get(id), verification: { status: "verified" } }],
  });
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    sub, supabase_uid: id, role: "authenticated", exp: Math.floor(Date.now() / 1000) + 300,
  })}`;
  session.getToken.mockResolvedValue(`${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`);
}

function sql(statement: string) {
  execFileSync("docker", [
    "exec", "-i", process.env.SUPABASE_DB_CONTAINER ?? "supabase_db_frontend",
    "psql", "-U", "postgres", "-d", process.env.SUPABASE_DB_NAME ?? "postgres", "-X", "-q", "-v", "ON_ERROR_STOP=1",
  ], { input: statement, stdio: ["pipe", "ignore", "inherit"] });
}

async function withTrigger<T>(name: string, when: string, table: string, documentId: string, run: () => Promise<T>) {
  sql(`CREATE TRIGGER aaa_${name} ${when} ON public.${table}
       FOR EACH ROW EXECUTE FUNCTION public.${name}('${documentId}');`);
  try {
    return await run();
  } finally {
    sql(`DROP TRIGGER aaa_${name} ON public.${table};`);
  }
}

// Toda escrita em `table` neste documento falha enquanto `run` roda.
async function whileFailing<T>(table: string, documentId: string, run: () => Promise<T>): Promise<T> {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    return await withTrigger("test_forced_failure", "BEFORE INSERT OR UPDATE OR DELETE", table, documentId, run);
  } finally {
    consoleError.mockRestore();
  }
}

async function newDocument() {
  const id = randomUUID();
  await db.from("documents").insert({ id, project_id: projectId, title: id, text: "Texto" }).throwOnError();
  return id;
}

async function createMember() {
  const userId = await createUser();
  const { data } = await db.from("project_members")
    .insert({ project_id: projectId, user_id: userId, role: "pesquisador" }).select("id").single().throwOnError();
  return { userId, memberId: data.id as string };
}

async function assign(documentId: string, userId: string, type: string, extra: object = {}) {
  const { data } = await db.from("assignments").insert({
    project_id: projectId, document_id: documentId, user_id: userId, type, status: "pendente", round_id: roundId, ...extra,
  }).select("id").single().throwOnError();
  return data.id as string;
}

const otherRound = async () =>
  (await db.from("rounds").insert({ project_id: projectId, label: randomUUID() }).select("id").single().throwOnError())
    .data.id as string;

async function seedResponse(documentId: string, userId: string, answers: Record<string, string>) {
  const { data } = await db.from("responses").insert({
    project_id: projectId, document_id: documentId, respondent_id: userId, respondent_type: "humano",
    respondent_name: "x", is_latest: true, is_partial: false, answers, answer_field_hashes: HASH, round_id: roundId,
    schema_version_major: 0, schema_version_minor: 1, schema_version_patch: 0,
  }).select("id").single().throwOnError();
  return data.id as string;
}

// Dois pesquisadores divergem no resumo e na observação; a coordenadora compara.
async function comparison() {
  const documentId = await newDocument();
  const first = await seedResponse(documentId, researcher, { resumo: "A", observacao: "X" });
  const second = await seedResponse(documentId, colleague, { resumo: "B", observacao: "Y" });
  const assignmentId = await assign(documentId, coordinator, "comparacao");
  return { documentId, first, second, assignmentId };
}

const status = async (documentId: string, userId: string, type = "codificacao") =>
  (await db.from("assignments").select("status").eq("document_id", documentId).eq("user_id", userId)
    .eq("type", type).single().throwOnError()).data.status;
const rows = async (table: string, documentId: string, columns = "id", column = "document_id") =>
  (await db.from(table).select(columns as "*").eq(column, documentId).limit(100).throwOnError()).data as Array<Record<string, unknown>>;
const save = (documentId: string, answers: Record<string, unknown>) =>
  saveResponse(projectId, documentId, answers, { expectedRoundId: roundId, presentedHashes: {} });
// O que `readComparison` manda, com os campos que o teste escolher.
const comparisonRead = async (documentId: string, fields: string[]) => ({
  fields_to_resolve: fields, schema_revision: 0,
  responses: Object.fromEntries((await rows("responses", documentId, "id, updated_at")).map((r) => [r.id, r.updated_at])),
});
const vote = (documentId: string, fieldName: string, verdict: string) =>
  submitVerdict({ projectId, documentId, fieldName, verdict });

const runAfter = async () => {
  await Promise.all(deferred.splice(0).map((callback) => callback()));
};

const later = <T>(run: () => PromiseLike<T>) => new Promise((resolve) => setTimeout(resolve, 200)).then(run);
const concluded = (at = new Date().toISOString()) => ({ status: "concluido", completed_at: at });

// Um cliente com a sessão presa a quem está logado agora: as chamadas simultâneas
// de duas pessoas não trocam de sessão no meio.
async function sessionClient() {
  const token = await session.getToken();
  return createClient(apiUrl, anonKey, { accessToken: async () => token });
}

// O envio completo de quem está logado agora, direto na função.
async function rpcSave(documentId: string) {
  const client = await sessionClient();
  return async () => client.rpc("save_coding_response", {
    p_project_id: projectId, p_document_id: documentId, p_round_id: roundId,
    p_expected_response_id: null, p_expected_updated_at: null, p_expected_schema_revision: 0,
    p_answers: COMPLETE, p_justifications: null, p_answer_field_hashes: HASH, p_stamps_schema_version: false,
    p_is_partial: false, p_completes_assignment: true, p_respondent_name: null, p_fallback_name: "x@example.test",
  }).throwOnError();
}

// O voto direto na função.
async function rpcVote(documentId: string, verdict: string, comparisonArg: object | null = null) {
  const client = await sessionClient();
  return async () => client.rpc("submit_compare_verdict", {
    p_project_id: projectId, p_document_id: documentId, p_field_name: "resumo", p_verdict: verdict, p_chosen_response_id: null,
    p_comment: null, p_response_snapshot: null, p_ambiguity_body: "Ambíguo", p_equivalences: null, p_comparison: comparisonArg,
  });
}

beforeAll(async () => {
  // Nunca usar o .env do app. O runner chama o binário local pelo npm.
  const env = parseEnv(execFileSync("supabase", ["status", "-o", "env"], { encoding: "utf8" }));
  if (!env.API_URL || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(env.API_URL) ||
      !env.ANON_KEY || !env.SERVICE_ROLE_KEY || !env.JWT_SECRET) {
    throw new Error("É preciso subir o Supabase local com npm run db:start.");
  }
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", env.API_URL);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", env.ANON_KEY);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", env.SERVICE_ROLE_KEY);
  secret = env.JWT_SECRET;
  apiUrl = env.API_URL;
  anonKey = env.ANON_KEY;
  db = createSupabaseAdmin();
  [coordinator, researcher, colleague, outsider] =
    [await createUser(), await createUser(), await createUser(), await createUser()];
  await db.from("projects").insert({
    id: projectId, created_by: coordinator, name: "Tudo ou nada", automation_mode: "none", pydantic_fields: FIELDS,
  }).throwOnError();
  roundId = (await db.from("projects").select("current_round_id").eq("id", projectId).single().throwOnError())
    .data.current_round_id;
  await db.from("project_members").insert([
    { project_id: projectId, user_id: researcher, role: "pesquisador" },
    { project_id: projectId, user_id: colleague, role: "pesquisador" },
    { project_id: projectId, user_id: coordinator, role: "coordenador" },
  ]).throwOnError();
  sql(`CREATE FUNCTION public.test_forced_failure() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
    BEGIN
      IF COALESCE(NEW.document_id, OLD.document_id)::text = TG_ARGV[0] THEN RAISE EXCEPTION 'falha forcada'; END IF;
      RETURN COALESCE(NEW, OLD);
    END $$;
    CREATE FUNCTION public.test_slow_write() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
    BEGIN
      IF COALESCE(NEW.document_id, OLD.document_id)::text = TG_ARGV[0] THEN PERFORM pg_catalog.pg_sleep(0.5); END IF;
      RETURN COALESCE(NEW, OLD);
    END $$;
    CREATE FUNCTION public.test_unnamed_check() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
    BEGIN
      IF NEW.document_id::text = TG_ARGV[0] THEN RAISE EXCEPTION 'outra regra' USING ERRCODE = '23514'; END IF;
      RETURN NEW;
    END $$;
    REVOKE ALL ON FUNCTION public.test_forced_failure(), public.test_slow_write(), public.test_unnamed_check()
      FROM PUBLIC, anon, authenticated;`);
});

afterAll(async () => {
  if (users.size) {
    sql("DROP FUNCTION IF EXISTS public.test_forced_failure(), public.test_slow_write(), public.test_unnamed_check() CASCADE;");
    const ids = [...users.keys()];
    await db.from("projects").delete().eq("id", projectId).throwOnError();
    await db.from("clerk_user_mapping").delete().in("supabase_user_id", ids).throwOnError();
    for (const id of ids) await db.auth.admin.deleteUser(id);
  }
  vi.unstubAllEnvs();
});

describe("a segunda gravação falha", () => {
  it("codificação nova: nem a resposta fica, e repetir grava as duas", async () => {
    signIn(researcher);
    const documentId = await newDocument();
    await assign(documentId, researcher, "codificacao");

    expect(await whileFailing("assignments", documentId, () => save(documentId, COMPLETE)))
      .toMatchObject({ success: false });
    expect(await rows("responses", documentId)).toEqual([]);
    expect(await status(documentId, researcher)).toBe("pendente");

    expect(await save(documentId, COMPLETE)).toEqual({ success: true, missingRequiredFields: [] });
    expect(await status(documentId, researcher)).toBe("concluido");
    // Um instante só: `updated_at` maior que `completed_at` quer dizer reenvio
    // depois da conclusão (lib/concluded-coding-draft.ts).
    const [{ updated_at }] = await rows("responses", documentId, "updated_at");
    expect(await rows("assignments", documentId, "completed_at")).toEqual([{ completed_at: updated_at }]);
  });

  it("codificação refeita: a resposta anterior continua inteira", async () => {
    signIn(researcher);
    const documentId = await newDocument();
    await assign(documentId, researcher, "codificacao");
    await save(documentId, { resumo: "Antes" });
    const before = await rows("responses", documentId, "answers, is_partial, updated_at");

    expect(await whileFailing("assignments", documentId, () => save(documentId, COMPLETE)))
      .toMatchObject({ success: false });
    expect(await rows("responses", documentId, "answers, is_partial, updated_at")).toEqual(before);
    expect(await status(documentId, researcher)).toBe("em_andamento");
  });

  it.each(["project_comments", "assignments"])("veredito: falha em %s não deixa veredito nem comentário", async (table) => {
    signIn(coordinator);
    const { documentId } = await comparison();

    expect(await whileFailing(table, documentId, () => vote(documentId, "resumo", "ambiguo")))
      .toMatchObject({ error: expect.any(String) });
    expect(await rows("reviews", documentId)).toEqual([]);
    expect(await rows("project_comments", documentId)).toEqual([]);
    expect(await status(documentId, coordinator, "comparacao")).toBe("pendente");
  });

  it("respostas equivalentes: nem a equivalência nem o veredito ficam", async () => {
    signIn(coordinator);
    const { documentId, first, second } = await comparison();
    const confirm = () => confirmEquivalentVerdict({
      projectId, documentId, fieldName: "resumo", responseIds: [first, second], gabaritoId: first, verdictDisplay: "A",
    });

    expect(await whileFailing("assignments", documentId, confirm)).toMatchObject({ error: expect.any(String) });
    expect(await rows("reviews", documentId)).toEqual([]);
    expect(await rows("value_equivalences", documentId, "id", "origin_document_id")).toEqual([]);

    expect(await confirm()).toEqual({});
    const [equivalence] = await rows("value_equivalences", documentId, VALUE_EQUIVALENCE_SELECT, "origin_document_id");
    // O export tira o rótulo do grupo do veredito gravado junto. A data vai para
    // depois do início da regra, que não depende do relógio do teste.
    const reviews = await rows("reviews", documentId, "document_id, field_name, reviewer_id, field_hash, verdict");
    expect(withChosenLabels(
      [{ ...equivalence, created_at: "2027-01-02T00:00:00Z" } as unknown as ValueEquivalence],
      reviews as unknown as Parameters<typeof withChosenLabels>[1],
    )).toMatchObject([{ label: "A" }]);
    await vote(documentId, "observacao", "X");
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");

    // Desfazer com o veredito apagado: a divergência volta a faltar.
    await db.from("reviews").delete().eq("document_id", documentId).eq("field_name", "resumo").throwOnError();
    const unmark = () => unmarkEquivalencePair(projectId, equivalence.id as string, documentId);
    expect(await whileFailing("assignments", documentId, unmark)).toMatchObject({ error: expect.any(String) });
    expect(await rows("value_equivalences", documentId, "id", "origin_document_id")).toHaveLength(1);
    expect(await unmark()).toEqual({});
    expect(await rows("value_equivalences", documentId, "id", "origin_document_id")).toEqual([]);
    expect(await status(documentId, coordinator, "comparacao")).toBe("em_andamento");
  });

  it("comentário da revisão ambígua: resolve e reabre junto com o da célula", async () => {
    signIn(coordinator);
    const { documentId } = await comparison();
    await submitVerdict({ projectId, documentId, fieldName: "resumo", verdict: "ambiguo", comment: "duas leituras" });
    const [review] = await rows("reviews", documentId);
    const resolved = async () => [
      (await rows("reviews", documentId, "resolved_by"))[0].resolved_by,
      (await rows("project_comments", documentId, "resolved_by"))[0].resolved_by,
    ];

    expect(await whileFailing("project_comments", documentId, () => resolveReviewComment(review.id as string, projectId)))
      .toMatchObject({ success: false });
    expect(await resolved()).toEqual([null, null]);
    expect(await resolveReviewComment(review.id as string, projectId)).toEqual({ success: true });
    expect(await resolved()).toEqual([coordinator, coordinator]);
    expect(await reopenReviewComment(review.id as string, projectId)).toEqual({ success: true });
    expect(await resolved()).toEqual([null, null]);

    // Pesquisador enxerga a revisão e não a altera.
    signIn(researcher);
    expect(await resolveReviewComment(review.id as string, projectId))
      .toEqual({ success: false, error: "Sem permissão para resolver este comentário" });
  });
});

describe("envios simultâneos", () => {
  it("dois envios do mesmo documento deixam uma resposta vigente, inteira, e a tarefa concluída", async () => {
    signIn(researcher);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let round = 0; round < 8; round++) {
      const documentId = await newDocument();
      await assign(documentId, researcher, "codificacao");
      const sent = [{ resumo: "1", observacao: "1" }, { resumo: "2", observacao: "2" }];
      const results = await Promise.all(sent.map((answers) => save(documentId, answers)));

      expect(results.map((result) => result.success)).toEqual([true, true]);
      const saved = await rows("responses", documentId, "answers, is_latest, is_partial");
      expect(saved).toEqual([{ answers: expect.anything(), is_latest: true, is_partial: false }]);
      expect(sent).toContainEqual(saved[0].answers);
      expect(await status(documentId, researcher)).toBe("concluido");
    }
    warn.mockRestore();
  });

  it("dois votos do mesmo documento em campos diferentes concluem a comparação", async () => {
    signIn(coordinator);
    const { documentId } = await comparison();
    // O primeiro para ao gravar o status, com o veredito dele ainda invisível.
    expect(await withTrigger("test_slow_write", "BEFORE UPDATE", "assignments", documentId, () =>
      Promise.all([vote(documentId, "resumo", "A"), vote(documentId, "observacao", "X")]))).toEqual([{}, {}]);
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
  });

  it("um revisor larga o ambíguo enquanto outro o marca: o comentário fica", async () => {
    const { documentId } = await comparison();
    signIn(coordinator);
    await vote(documentId, "resumo", "ambiguo");
    const leave = await rpcVote(documentId, "A");
    signIn(colleague);
    const mark = await rpcVote(documentId, "ambiguo");
    // Quem larga já decidiu apagar o comentário, e para antes de apagar.
    const votes = await withTrigger("test_slow_write", "BEFORE DELETE", "project_comments", documentId, () =>
      Promise.all([leave(), new Promise((resolve) => setTimeout(resolve, 200)).then(mark)]));
    expect(votes.map((vote) => vote.error)).toEqual([null, null]);
    expect(await rows("project_comments", documentId)).toHaveLength(1);
  });
});

describe("codificação: o que a função confere e preserva", () => {
  const call = async (documentId: string, over: object = {}) => (await createSupabaseServer()).rpc("save_coding_response", {
    p_project_id: projectId, p_document_id: documentId, p_round_id: roundId,
    p_expected_response_id: null, p_expected_updated_at: null, p_expected_schema_revision: 0,
    p_answers: COMPLETE, p_justifications: null, p_answer_field_hashes: HASH, p_stamps_schema_version: false,
    p_is_partial: false, p_completes_assignment: true, p_respondent_name: null, p_fallback_name: "x@example.test", ...over,
  });

  it("cálculo feito sobre resposta, schema ou rodada que já mudou é recusado, sem gravar", async () => {
    signIn(researcher);
    const documentId = await newDocument();
    expect((await call(documentId, { p_expected_schema_revision: 99 })).error?.code).toBe("P0R02");
    expect((await call(documentId, { p_expected_response_id: randomUUID() })).error?.code).toBe("P0R02");
    expect((await call(documentId, { p_round_id: randomUUID() })).error?.code).toBe("P0R01");
    expect(await rows("responses", documentId)).toEqual([]);

    expect((await call(documentId)).error).toBeNull();
    // A leitura de "não havia resposta" ficou velha.
    expect((await call(documentId, { p_answers: { resumo: "por cima" } })).error?.code).toBe("P0R02");
    const [saved] = await rows("responses", documentId, "answers, respondent_name, version_inferred_from, schema_version_minor");
    expect(saved).toEqual({
      answers: COMPLETE, respondent_name: "x@example.test", version_inferred_from: "live_save", schema_version_minor: 1,
    });
  });

  it("sem carimbo, nome ou hashes novos, a resposta mantém os que tinha", async () => {
    signIn(researcher);
    const documentId = await newDocument();
    const id = await seedResponse(documentId, researcher, COMPLETE);
    await db.from("responses").update({ schema_version_minor: 0, version_inferred_from: null }).eq("id", id).throwOnError();
    const [{ updated_at }] = await rows("responses", documentId, "updated_at");

    expect((await call(documentId, {
      p_expected_response_id: id, p_expected_updated_at: updated_at, p_answer_field_hashes: null, p_answers: { resumo: "novo" },
    })).error).toBeNull();
    expect(await rows("responses", documentId, "answers, respondent_name, answer_field_hashes, schema_version_minor, version_inferred_from"))
      .toEqual([{ answers: { resumo: "novo" }, respondent_name: "x", answer_field_hashes: HASH, schema_version_minor: 0, version_inferred_from: null }]);
  });

  it("envio incompleto não desfaz a conclusão", async () => {
    signIn(researcher);
    const documentId = await newDocument();
    await assign(documentId, researcher, "codificacao");
    await save(documentId, COMPLETE);
    expect(await save(documentId, { resumo: "só um" })).toEqual({ success: true, missingRequiredFields: ["observacao"] });
    expect(await rows("responses", documentId, "is_partial")).toEqual([{ is_partial: true }]);
    expect(await status(documentId, researcher)).toBe("concluido");
  });

  it("quem compara o documento não o codifica, e a recusa chega como veio", async () => {
    signIn(coordinator);
    const { documentId } = await comparison();
    expect(await save(documentId, COMPLETE))
      .toEqual({ success: false, error: "o revisor da comparação não pode codificar o mesmo documento" });
  });
});

describe("comparação: comentário de ambiguidade e status", () => {
  const ambiguity = async (documentId: string) => (await rows("project_comments", documentId, "body, author_id, kind"));

  it("o comentário existe enquanto algum veredito ambíguo valer", async () => {
    const { documentId } = await comparison();
    signIn(coordinator);
    await vote(documentId, "resumo", "ambiguo");
    await vote(documentId, "resumo", "ambiguo");
    signIn(colleague);
    await vote(documentId, "resumo", "ambiguo");
    expect(await ambiguity(documentId)).toEqual([
      { body: "Campo marcado como ambíguo na revisão (aba Comparar).", author_id: coordinator, kind: "ambiguity" },
    ]);

    // O da colega ainda vale; o dela muda, e não sobra nenhum.
    signIn(coordinator);
    await vote(documentId, "resumo", "A");
    expect(await ambiguity(documentId)).toHaveLength(1);
    signIn(colleague);
    await vote(documentId, "resumo", "A");
    expect(await ambiguity(documentId)).toEqual([]);
  });

  it("com outra comparação ativa, a concluída não reabre e o voto vale", async () => {
    signIn(coordinator);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { documentId, assignmentId } = await comparison();
    await db.from("assignments").update({ status: "concluido", completed_at: new Date().toISOString() })
      .eq("id", assignmentId).throwOnError();
    await assign(documentId, outsider, "comparacao");

    expect(await vote(documentId, "resumo", "A")).toEqual({});
    expect(await rows("reviews", documentId, "verdict")).toEqual([{ verdict: "A" }]);
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
    expect(warn.mock.calls[0][0]).toContain("regression_blocked_by_active_assignment");
    warn.mockRestore();
  });

  it("quem codificou depois de concluir vota sem reabrir a comparação", async () => {
    signIn(coordinator);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { documentId, assignmentId } = await comparison();
    await db.from("assignments").update({ status: "concluido", completed_at: new Date().toISOString() })
      .eq("id", assignmentId).throwOnError();
    await seedResponse(documentId, coordinator, { resumo: "C", observacao: "Z" });

    expect(await vote(documentId, "resumo", "A")).toEqual({});
    expect(await rows("reviews", documentId, "verdict")).toEqual([{ verdict: "A" }]);
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
    expect(warn.mock.calls[0][0]).toContain("regression_blocked_by_own_coding");
    warn.mockRestore();
  });

  it("cálculo feito sobre schema ou respostas que já mudaram é recusado, e o voto não entra", async () => {
    signIn(coordinator);
    const { documentId } = await comparison();
    const read = await comparisonRead(documentId, ["resumo"]);
    const send = async (over: object) =>
      (await (await rpcVote(documentId, "A", { ...read, ...over }))()).error?.code;

    expect(await send({ schema_revision: 99 })).toBe("P0R02");
    expect(await send({ responses: {} })).toBe("P0R02");
    expect(await send({ responses: { ...read.responses, [Object.keys(read.responses)[0]]: "2020-01-01T00:00:00+00:00" } }))
      .toBe("P0R02");
    expect(await rows("reviews", documentId)).toEqual([]);
    expect(await send({})).toBeUndefined();
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
  });

  // O status tem uma cópia SQL e uma TS (a da ressincronização do projeto).
  it("o banco e o TypeScript decidem o mesmo status", async () => {
    signIn(coordinator);
    const { documentId } = await comparison();
    const client = await createSupabaseServer();
    const cases: Array<[Array<[string, string]>, string[]]> = [
      [[], ["resumo"]],
      [[], []],
      [[["resumo", "A"]], ["resumo"]],
      [[["resumo", "A"]], ["resumo", "observacao"]],
      // Fora das opções e copiado de uma resposta: não vale.
      [[["grau", "Médio"]], ["grau"]],
      [[["grau", "Médio"], ["resumo", "A"]], ["grau", "resumo"]],
      [[["grau", "Alto"]], ["grau"]],
    ];
    const [{ id: chosen }] = await rows("responses", documentId);
    for (const [reviews, fields] of cases) {
      await db.from("reviews").delete().eq("document_id", documentId).throwOnError();
      if (reviews.length > 0) {
        await db.from("reviews").insert(reviews.map(([field_name, verdict]) => ({
          project_id: projectId, document_id: documentId, reviewer_id: coordinator, field_name, verdict, chosen_response_id: chosen,
        }))).throwOnError();
      }
      await client.rpc("sync_own_compare_assignment", {
        p_project_id: projectId, p_document_id: documentId, p_comparison: await comparisonRead(documentId, fields),
      }).throwOnError();

      const stored = await rows("reviews", documentId, "field_name, verdict, field_hash, chosen_response_id") as never as
        Array<Parameters<typeof reviewIsValid>[0]>;
      const valid = stored.filter((review) => reviewIsValid(review, FIELDS.find((field) => field.name === review.field_name)));
      expect([reviews, fields, await status(documentId, coordinator, "comparacao")])
        .toEqual([reviews, fields, resolveCompareStatus(fields, new Set(valid.map((review) => review.field_name)))]);
    }
  });
});

describe("ressincronização da comparação", () => {
  const resync = (client: SupabaseServerClient, documentId: string) =>
    resyncProjectCompareAssignments(client, projectId, { documentIds: [documentId] });

  // Os vereditos que concluíram as duas já não valem, como depois de mudar a
  // pergunta. A mais recente é a primeira a reabrir, e o banco a recusa.
  it.each([
    ["com a sessão da coordenação (schema salvo)", () => createSupabaseServer()],
    ["com a service key (equivalência propagada e script)", async () => db as unknown as SupabaseServerClient],
  ])("quem codificou depois de concluir não impede os revisores seguintes, %s", async (_label, makeClient) => {
    signIn(coordinator);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { documentId, assignmentId } = await comparison();
    await db.from("assignments").update(concluded()).eq("id", assignmentId).throwOnError();
    const { userId: reviewer } = await createMember();
    const next = await assign(documentId, reviewer, "comparacao", concluded("2026-01-01T00:00:00Z"));
    await seedResponse(documentId, coordinator, { resumo: "C", observacao: "Z" });

    const { changes } = await resync(await makeClient(), documentId);

    expect(changes).toEqual([{ assignmentId: next, documentId, userId: reviewer, from: "concluido", to: "pendente" }]);
    expect(await status(documentId, reviewer, "comparacao")).toBe("pendente");
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
    expect(warn.mock.calls[0][0]).toContain("regression_blocked_by_own_coding");
    warn.mockRestore();
  });

  it("o voto que chega durante a ressincronização não é desfeito", async () => {
    signIn(coordinator);
    const { documentId, assignmentId } = await comparison();
    await vote(documentId, "resumo", "A");
    // Status atrasado: a ressincronização tem o que gravar.
    await db.from("assignments").update({ status: "pendente" }).eq("id", assignmentId).throwOnError();
    await withTrigger("test_slow_write", "BEFORE UPDATE", "assignments", documentId, () =>
      Promise.all([vote(documentId, "observacao", "X"), later(() => resync(db as never, documentId))]));
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
  });

  it("tarefa de rodada que já fechou não é gravada", async () => {
    const documentId = await newDocument();
    const id = await assign(documentId, outsider, "comparacao", { round_id: await otherRound(), ...concluded() });
    await db.rpc("sync_compare_assignment", {
      p_assignment_id: id, p_comparison: await comparisonRead(documentId, ["resumo"]),
    }).throwOnError();
    expect(await status(documentId, outsider, "comparacao")).toBe("concluido");
  });

  it("23514 de outra regra não passa por recusa esperada", async () => {
    signIn(coordinator);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { documentId } = await comparison();
    await withTrigger("test_unnamed_check", "BEFORE UPDATE", "assignments", documentId, async () => {
      expect(await vote(documentId, "resumo", "A")).toMatchObject({ error: expect.any(String) });
    });
    expect(await rows("reviews", documentId)).toEqual([]);
    consoleError.mockRestore();
  });
});

// Tarefa sem nada a resolver não fica pendente: o documento não entra na fila, e o
// voto que a fecharia não chega.
describe("comparação sem divergência", () => {
  const FULL = { resumo: "A", observacao: "X" };

  it("o envio que acaba com a divergência conclui a comparação de outra pessoa", async () => {
    const { documentId } = await comparison();
    deferred.length = 0;
    signIn(colleague);
    expect(await save(documentId, FULL)).toMatchObject({ success: true });
    expect(await status(documentId, coordinator, "comparacao")).toBe("pendente");
    await runAfter();
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
  });

  it("espera quem ainda codifica o documento", async () => {
    const { documentId } = await comparison();
    const { userId: coder } = await createMember();
    await assign(documentId, coder, "codificacao");
    deferred.length = 0;
    signIn(colleague);
    await save(documentId, FULL);
    await runAfter();
    expect(await status(documentId, coordinator, "comparacao")).toBe("pendente");

    signIn(coordinator);
    // O ciclo da codificação de `coder`: as respostas concordam, e ela sai.
    expect(await cycleAssignment(projectId, documentId, coder)).toMatchObject({ notice: expect.any(String) });
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
  });

  it("o envio que ainda diverge a deixa pendente; o que diverge depois reabre a concluída sem voto, e não a votada", async () => {
    const { documentId, assignmentId } = await comparison();
    deferred.length = 0;
    signIn(colleague);
    await save(documentId, { resumo: "C", observacao: "X" });
    await runAfter();
    expect(await status(documentId, coordinator, "comparacao")).toBe("pendente");

    await db.from("assignments").update(concluded()).eq("id", assignmentId).throwOnError();
    await save(documentId, { resumo: "D", observacao: "X" });
    await runAfter();
    expect(await status(documentId, coordinator, "comparacao")).toBe("pendente");

    signIn(coordinator);
    await vote(documentId, "resumo", "D");
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
    signIn(colleague);
    await save(documentId, { resumo: "D", observacao: "Y" });
    await runAfter();
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
  });

  it("remover quem ainda ia codificar conclui a comparação que só esperava por isso", async () => {
    const { userId: leaver, memberId } = await createMember();
    const { documentId } = await comparison();
    await assign(documentId, leaver, "codificacao");
    deferred.length = 0;
    signIn(colleague);
    await save(documentId, FULL);
    await runAfter();
    expect(await status(documentId, coordinator, "comparacao")).toBe("pendente");

    signIn(coordinator);
    expect((await removeMember(memberId)).error).toBeUndefined();
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
  });

  it("vale também para a codificação que quem saiu tinha começado", async () => {
    const { userId: leaver, memberId } = await createMember();
    const { documentId } = await comparison();
    await assign(documentId, leaver, "codificacao", { status: "em_andamento" });
    signIn(colleague);
    await save(documentId, FULL);
    signIn(coordinator);
    expect((await removeMember(memberId)).error).toBeUndefined();
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
  });

  it("o sorteio só atribui o documento que diverge", async () => {
    signIn(coordinator);
    const documentIds = [await newDocument(), await newDocument()];
    for (const [index, documentId] of documentIds.entries()) {
      await seedResponse(documentId, researcher, FULL);
      await seedResponse(documentId, colleague, { ...FULL, resumo: index === 0 ? "A" : "B" });
    }
    const result = await smartRandomize({
      projectId, type: "comparacao", mode: "append", balancing: "round",
      participantIds: [coordinator], filters: { manualDocIds: documentIds },
    });
    expect(result).toMatchObject({ count: 1, nothingToCompare: 1 });
    expect(await rows("assignments", documentIds[0])).toEqual([]);
    expect(await status(documentIds[1], coordinator, "comparacao")).toBe("pendente");
  });

  it("a comparação dada a quem já tem veredito de outra rodada nasce e conclui", async () => {
    signIn(coordinator);
    const { documentId, assignmentId } = await comparison();
    await vote(documentId, "resumo", "A");
    await vote(documentId, "observacao", "X");
    // A mesma tarefa, como codificação pendente, volta a ser promovida.
    await db.from("assignments").delete().eq("id", assignmentId).throwOnError();
    await assign(documentId, coordinator, "codificacao");
    expect(await cycleAssignment(projectId, documentId, coordinator)).toEqual({});
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
  });
});

describe("desfazer a remoção de uma tarefa pendente", () => {
  const COLUMNS = "project_id, document_id, user_id, type, status, completed_at, round_id, batch_id, self_comparison_approved_by, reopened_fields";
  const snapshot = async (documentId: string) =>
    (await rows("assignments", documentId, COLUMNS)).sort((a, b) => String(a.type).localeCompare(String(b.type)));
  const newBatch = async () => (await db.from("assignment_batches").insert({
    project_id: projectId, round_id: roundId, type: "comparacao", created_by: coordinator,
  }).select("id").single().throwOnError()).data.id as string;

  it("as tarefas voltam como eram, com o lote e a liberação da autocomparação", async () => {
    signIn(coordinator);
    const documentId = await newDocument();
    const batch = { batch_id: await newBatch() };
    await assign(documentId, researcher, "codificacao", batch);
    await assign(documentId, researcher, "comparacao", { ...batch, self_comparison_approved_by: coordinator });
    const before = await snapshot(documentId);

    const { removed } = await cycleAssignment(projectId, documentId, researcher);
    expect(await snapshot(documentId)).toEqual([]);

    expect(await restoreAssignments(projectId, documentId, researcher, removed!)).toEqual({});
    expect(await snapshot(documentId)).toEqual(before);
  });

  it("não tira o documento de quem o recebeu nesse meio-tempo, e só a coordenação desfaz", async () => {
    signIn(coordinator);
    const documentId = await newDocument();
    await assign(documentId, researcher, "comparacao");
    const { removed } = await cycleAssignment(projectId, documentId, researcher);

    signIn(researcher);
    expect(await restoreAssignments(projectId, documentId, researcher, removed!)).toEqual({ error: expect.any(String) });
    expect(await snapshot(documentId)).toEqual([]);

    signIn(coordinator);
    await assign(documentId, colleague, "comparacao");
    expect(await restoreAssignments(projectId, documentId, researcher, removed!))
      .toEqual({ error: "Este documento já tem um revisor de comparação atribuído." });
    expect(await snapshot(documentId)).toEqual([expect.objectContaining({ user_id: colleague })]);
  });
});

// Achado 17: a tarefa em andamento de quem saiu ocupava o documento sem aparecer.
describe("remover um membro solta o trabalho em aberto", () => {
  const tasks = (documentId: string) => rows("assignments", documentId, "user_id, type, status");

  // Rita vota no resumo e sai no meio da comparação.
  async function leftHalfway() {
    const { userId: rita, memberId } = await createMember();
    const documentId = await newDocument();
    await seedResponse(documentId, researcher, { resumo: "A", observacao: "X" });
    await seedResponse(documentId, colleague, { resumo: "B", observacao: "Y" });
    await assign(documentId, rita, "comparacao");
    signIn(rita);
    expect((await vote(documentId, "resumo", "A")).error).toBeUndefined();
    expect(await status(documentId, rita, "comparacao")).toBe("em_andamento");
    signIn(coordinator);
    expect((await removeMember(memberId)).error).toBeUndefined();
    return { documentId, rita };
  }

  it("a comparação começada vai para outra pessoa pela tabela, e o voto dado fica com quem votou", async () => {
    const { documentId, rita } = await leftHalfway();
    expect(await tasks(documentId)).toEqual([]);
    const { userId: beto } = await createMember();
    // Vazio, codificação, comparação.
    expect(await cycleAssignment(projectId, documentId, beto)).toEqual({});
    expect(await cycleAssignment(projectId, documentId, beto)).toEqual({});
    expect(await tasks(documentId)).toEqual([{ user_id: beto, type: "comparacao", status: "pendente" }]);
    expect(await rows("reviews", documentId, "reviewer_id, field_name, verdict"))
      .toEqual([{ reviewer_id: rita, field_name: "resumo", verdict: "A" }]);

    // O voto de quem saiu não conta para a tarefa de quem chegou.
    signIn(beto);
    await vote(documentId, "observacao", "X");
    expect(await status(documentId, beto, "comparacao")).toBe("em_andamento");
    await vote(documentId, "resumo", "B");
    expect(await status(documentId, beto, "comparacao")).toBe("concluido");
  });

  it("e pelo sorteio; a codificação começada também devolve a vaga, com o rascunho guardado", async () => {
    const { documentId } = await leftHalfway();
    const { userId: beto } = await createMember();
    expect(await smartRandomize({
      projectId, type: "comparacao", mode: "append", balancing: "round",
      participantIds: [beto], filters: { manualDocIds: [documentId] },
    })).toMatchObject({ count: 1 });

    const { userId: leaver, memberId } = await createMember();
    const coded = await newDocument();
    await assign(coded, leaver, "codificacao", { status: "em_andamento" });
    const draft = await seedResponse(coded, leaver, { resumo: "A" });
    await db.from("responses").update({ is_partial: true }).eq("id", draft).throwOnError();
    expect((await removeMember(memberId)).error).toBeUndefined();
    expect(await rows("responses", coded, "id, is_partial, is_latest")).toEqual([{ id: draft, is_partial: true, is_latest: true }]);
    expect(await smartRandomize({
      projectId, type: "codificacao", mode: "append", balancing: "round", researchersPerDoc: 1,
      participantIds: [beto], filters: { manualDocIds: [coded] },
    })).toMatchObject({ count: 1 });
    expect(await tasks(coded)).toEqual([{ user_id: beto, type: "codificacao", status: "pendente" }]);
  });

  it("quem saiu não lê nem escreve mais nada; se voltar e receber o documento, continua de onde parou", async () => {
    const { documentId, rita } = await leftHalfway();
    signIn(rita);
    const client = await sessionClient();
    for (const table of ["projects", "project_members", "documents", "responses", "reviews", "assignments", "field_reviews"]) {
      const { data } = await client.from(table).select("id").eq(table === "projects" ? "id" : "project_id", projectId).limit(5).throwOnError();
      expect({ table, data }).toEqual({ table, data: [] });
    }
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await vote(documentId, "observacao", "X")).toMatchObject({ error: expect.any(String) });
    consoleError.mockRestore();
    expect(await rows("reviews", documentId)).toHaveLength(1);

    await db.from("project_members").insert({ project_id: projectId, user_id: rita, role: "pesquisador" }).throwOnError();
    // Voltar ao projeto não devolve a tarefa: o documento pode já ser de outro.
    expect(await tasks(documentId)).toEqual([]);
    signIn(coordinator);
    await cycleAssignment(projectId, documentId, rita);
    await cycleAssignment(projectId, documentId, rita);
    expect(await tasks(documentId)).toEqual([{ user_id: rita, type: "comparacao", status: "em_andamento" }]);
    signIn(rita);
    await vote(documentId, "observacao", "X");
    expect(await status(documentId, rita, "comparacao")).toBe("concluido");
  });

  it("a contestação que ele arbitrava vai para outro árbitro", async () => {
    const [leaving, staying] = [await createMember(), await createMember()];
    await db.from("project_members").update({ can_arbitrate: false }).eq("project_id", projectId).throwOnError();
    await db.from("project_members").update({ can_arbitrate: true }).in("id", [leaving.memberId, staying.memberId]).throwOnError();
    const documentId = await newDocument();
    const human = await seedResponse(documentId, researcher, { resumo: "A", observacao: "X" });
    const llm = randomUUID();
    await db.from("responses").insert({
      id: llm, project_id: projectId, document_id: documentId, round_id: roundId, respondent_type: "llm", respondent_name: "modelo",
      is_latest: true, is_partial: false, answers: { resumo: "B", observacao: "Y" }, answer_field_hashes: HASH,
      schema_version_major: 0, schema_version_minor: 1, schema_version_patch: 0,
    }).throwOnError();
    const contested = {
      project_id: projectId, document_id: documentId, human_response_id: human, llm_response_id: llm,
      self_reviewer_id: researcher, self_verdict: "contesta_llm", self_reviewed_at: new Date().toISOString(),
      self_justification: "difere", arbitrator_id: leaving.userId,
    };
    await db.from("field_reviews").insert([
      { ...contested, field_name: "resumo" },
      { ...contested, field_name: "observacao", final_verdict: "humano", final_decided_at: new Date().toISOString() },
    ]).throwOnError();
    await assign(documentId, leaving.userId, "arbitragem");

    signIn(coordinator);
    expect(await removeMember(leaving.memberId)).toEqual({ retried: { assigned: 1, stillNoPool: 0 } });
    expect(await tasks(documentId)).toEqual([{ user_id: staying.userId, type: "arbitragem", status: "pendente" }]);
    // O que já foi decidido segue com quem decidiu.
    expect((await rows("field_reviews", documentId, "field_name, arbitrator_id, final_verdict"))
      .sort((a, b) => String(a.field_name).localeCompare(String(b.field_name)))).toEqual([
      { field_name: "observacao", arbitrator_id: leaving.userId, final_verdict: "humano" },
      { field_name: "resumo", arbitrator_id: staying.userId, final_verdict: null },
    ]);
  });
});

describe("atribuição enquanto o pesquisador codifica", () => {
  const lottery = (documentId: string) => smartRandomize({
    projectId, type: "codificacao", mode: "append", balancing: "round", researchersPerDoc: 1,
    participantIds: [researcher], filters: { manualDocIds: [documentId] },
  });
  const manual = (documentId: string) => cycleAssignment(projectId, documentId, researcher);
  const setup = async () => {
    const documentId = await newDocument();
    signIn(researcher);
    const send = await rpcSave(documentId);
    signIn(coordinator);
    return { documentId, send };
  };

  it.each([["manual", manual], ["sorteio", lottery]])("%s: envio gravado depois da leitura nasce concluído", async (_label, run) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { documentId, send } = await setup();
    // A resposta está gravada e ainda invisível quando a atribuição a lê.
    const [, result] = await withTrigger("test_slow_write", "AFTER INSERT", "responses", documentId, () =>
      Promise.all([send(), later(() => run(documentId))]));
    expect((result as { error?: string }).error).toBeUndefined();
    const [{ updated_at }] = await rows("responses", documentId, "updated_at");
    expect(await rows("assignments", documentId, "status, completed_at")).toEqual([concluded(updated_at as string)]);
    warn.mockRestore();
  });

  it.each([["manual", manual], ["sorteio", lottery]])("%s: envio que chega durante a inserção conclui a tarefa", async (_label, run) => {
    const { documentId, send } = await setup();
    await withTrigger("test_slow_write", "BEFORE INSERT", "assignments", documentId, () =>
      Promise.all([run(documentId), later(send)]));
    expect(await status(documentId, researcher)).toBe("concluido");
  });

  it("promover a comparação não leva junto a conclusão que acabou de chegar", async () => {
    const { documentId, send } = await setup();
    await assign(documentId, researcher, "codificacao");
    const [, result] = await withTrigger("test_slow_write", "BEFORE UPDATE", "assignments", documentId, () =>
      Promise.all([send(), later(() => manual(documentId))]));
    expect(result).toEqual({ error: "Não foi possível alterar a atribuição. Tente novamente." });
    expect(await rows("assignments", documentId, "type, status")).toEqual([{ type: "codificacao", status: "concluido" }]);
  });

  it("remover a atribuição não apaga a conclusão que acabou de chegar", async () => {
    const { documentId, send } = await setup();
    await assign(documentId, researcher, "codificacao");
    await assign(documentId, researcher, "comparacao", { self_comparison_approved_by: coordinator });
    const [, result] = await withTrigger("test_slow_write", "BEFORE UPDATE", "assignments", documentId, () =>
      Promise.all([send(), later(() => manual(documentId))]));
    // A comparação, ainda pendente, saiu: a tela recarrega, em vez de dar erro.
    expect(result).toEqual({ removed: [expect.objectContaining({ type: "comparacao" })] });
    expect(await rows("assignments", documentId, "type, status")).toEqual([{ type: "codificacao", status: "concluido" }]);
  });

  it("só a coordenação cria a atribuição pela função, e só na rodada corrente", async () => {
    const { documentId } = await setup();
    const create = async (round: string) => (await (await sessionClient()).rpc("create_coding_assignment", {
      p_project_id: projectId, p_round_id: round, p_assignment: {
        document_id: documentId, user_id: researcher, ...concluded(), response_id: null, response_updated_at: null,
      },
    })).error;
    expect((await create(await otherRound()))?.code).toBe("P0R02");
    signIn(researcher);
    expect(await create(roundId)).not.toBeNull();
    expect(await rows("assignments", documentId)).toEqual([]);
  });
});

// Sem login, nada executa função do schema public: rls_audit.test.sql confere.
describe("quem pode o quê", () => {
  it("fora do projeto, nem codifica nem vota", async () => {
    signIn(outsider);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { documentId } = await comparison();
    expect(await save(documentId, COMPLETE)).toMatchObject({ success: false });
    expect(await vote(documentId, "resumo", "A")).toMatchObject({ error: expect.any(String) });
    // Direto na função, sem as leituras da action.
    const { error } = await (await rpcVote(documentId, "A"))();
    expect(error?.code).toBe("42501");
    expect(await rows("reviews", documentId)).toEqual([]);
    expect(await rows("responses", documentId)).toHaveLength(2);
    consoleError.mockRestore();
  });

  it("a função só alcança a tarefa de quem chama", async () => {
    const { documentId } = await comparison();
    signIn(researcher);
    expect(await vote(documentId, "resumo", "A")).toEqual({});
    const client = await createSupabaseServer();
    await client.rpc("sync_own_compare_assignment", {
      p_project_id: projectId, p_document_id: documentId, p_comparison: await comparisonRead(documentId, []),
    }).throwOnError();
    expect(await status(documentId, coordinator, "comparacao")).toBe("pendente");
  });

  it("sem atribuição, membro e coordenação codificam pelo Explorar", async () => {
    for (const user of [researcher, coordinator]) {
      signIn(user);
      const documentId = await newDocument();
      expect(await save(documentId, COMPLETE)).toMatchObject({ success: true });
      expect(await rows("responses", documentId, "respondent_id")).toEqual([{ respondent_id: user }]);
      expect(await rows("assignments", documentId)).toEqual([]);
    }
  });
});

// #1128. Por último: aqui o formulário do projeto muda, e os testes acima contam
// com o que o projeto nasceu com.
describe("pergunta alterada volta a ficar em aberto só nela", () => {
  const hashOf = (fields: PydanticField[]) => presentedHashes(fields);
  const project = async () =>
    (await db.from("projects").select("pydantic_fields, schema_revision").eq("id", projectId).single().throwOnError())
      .data as { pydantic_fields: PydanticField[]; schema_revision: number };
  const task = async (documentId: string, userId = researcher) =>
    (await db.from("assignments").select("status, completed_at, reopened_fields").eq("document_id", documentId)
      .eq("user_id", userId).eq("type", "codificacao").single().throwOnError()).data;
  const edited = (fields: PydanticField[], ...names: string[]) =>
    fields.map((f) => (names.includes(f.name) ? { ...f, description: `${f.name} ${randomUUID()}` } : f));
  // A coordenação muda `names` e salva; devolve as perguntas gravadas.
  const change = async (names: string[], keepAnswers: string[] = []) => {
    signIn(coordinator);
    const { pydantic_fields, schema_revision } = await project();
    const result = await saveSchemaFromGUI(projectId, edited(pydantic_fields, ...names), { revision: schema_revision }, keepAnswers);
    expect(result).toMatchObject({ status: "saved" });
    return (await project()).pydantic_fields;
  };
  const code = async (documentId: string, userId: string, answers: Record<string, unknown>, confirmedFields: string[] = []) => {
    signIn(userId);
    return saveResponse(projectId, documentId, answers, {
      expectedRoundId: roundId, presentedHashes: hashOf((await project()).pydantic_fields), confirmedFields,
    });
  };
  const coded = async (...userIds: string[]) => {
    const documentId = await newDocument();
    for (const userId of userIds) {
      await assign(documentId, userId, "codificacao");
      expect(await code(documentId, userId, { resumo: userId, observacao: userId })).toMatchObject({ missingRequiredFields: [] });
      expect(await status(documentId, userId)).toBe("concluido");
    }
    return documentId;
  };
  const answer = async (documentId: string) => (await rows("responses", documentId, "answers, answer_field_hashes"))[0];

  it("só ela reabre; confirmar carimba só ela, e a comparação volta a decidir só ela", async () => {
    const documentId = await coded(researcher, colleague);
    await assign(documentId, coordinator, "comparacao");
    signIn(coordinator);
    await vote(documentId, "resumo", researcher);
    await vote(documentId, "observacao", researcher);
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
    const before = await rows("responses", documentId, "id, answers, answer_field_hashes, updated_at");

    const fields = await change(["resumo"]);
    for (const userId of [researcher, colleague]) {
      expect(await task(documentId, userId)).toEqual({ status: "em_andamento", completed_at: null, reopened_fields: ["resumo"] });
    }
    expect(await rows("responses", documentId, "id, answers, answer_field_hashes, updated_at")).toEqual(before);
    expect(await status(documentId, coordinator, "comparacao")).not.toBe("concluido");
    expect(await vote(documentId, "resumo", researcher)).toEqual({ error: expect.stringContaining("ainda vai respondê-la") });

    // Reenviar sem confirmar não conta como revisar.
    const same = { resumo: researcher, observacao: researcher };
    expect(await code(documentId, researcher, same)).toEqual({ success: true, missingRequiredFields: ["resumo"] });
    expect((await task(documentId)).reopened_fields).toEqual(["resumo"]);
    expect(await code(documentId, researcher, same, ["resumo"])).toEqual({ success: true, missingRequiredFields: [] });
    expect(await task(documentId)).toMatchObject({ status: "concluido", reopened_fields: [] });
    const [mine] = (await rows("responses", documentId, "respondent_id, answers, answer_field_hashes"))
      .filter((r) => r.respondent_id === researcher);
    expect(mine).toMatchObject({ answers: same, answer_field_hashes: hashOf(fields.filter((f) => f.name !== "grau")) });

    // Falta a colega: a pergunta continua fora da comparação.
    signIn(coordinator);
    expect(await vote(documentId, "resumo", researcher)).toMatchObject({ error: expect.any(String) });
    await code(documentId, colleague, { resumo: "trocada", observacao: colleague });
    expect(await task(documentId, colleague)).toMatchObject({ status: "concluido", reopened_fields: [] });
    signIn(coordinator);
    expect(await vote(documentId, "resumo", "trocada")).toEqual({});
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
  });

  it("concordar na pergunta refeita conclui a comparação sem novo voto", async () => {
    const documentId = await coded(researcher, colleague);
    await assign(documentId, coordinator, "comparacao");
    signIn(coordinator);
    await vote(documentId, "resumo", researcher);
    await vote(documentId, "observacao", researcher);
    await change(["resumo"]);
    deferred.length = 0;
    await code(documentId, researcher, { resumo: "igual", observacao: researcher });
    await runAfter();
    expect(await status(documentId, coordinator, "comparacao")).not.toBe("concluido");
    await code(documentId, colleague, { resumo: "igual", observacao: colleague });
    await runAfter();
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
  });

  // Duas codificações iguais, com a comparação de `coordinator` no status dado.
  const agreeing = async (values: Record<string, unknown>) => {
    const documentId = await newDocument();
    for (const userId of [researcher, colleague]) {
      await assign(documentId, userId, "codificacao");
      await code(documentId, userId, COMPLETE);
    }
    await assign(documentId, coordinator, "comparacao", values);
    return documentId;
  };

  it("discordar na pergunta refeita reabre a comparação concluída, mesmo com colega ainda por responder", async () => {
    const documentId = await agreeing(concluded());
    await change(["resumo"]);
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
    deferred.length = 0;
    await code(documentId, researcher, { ...COMPLETE, resumo: "outra" });
    await runAfter();
    expect(await task(documentId, colleague)).toMatchObject({ reopened_fields: ["resumo"] });
    expect(await status(documentId, coordinator, "comparacao")).toBe("pendente");
  });

  it("retirar o pedido conclui a comparação que só esperava por ele", async () => {
    const documentId = await agreeing({});
    await change(["resumo"]);
    expect(await status(documentId, coordinator, "comparacao")).toBe("pendente");
    signIn(coordinator);
    expect(await requestOutdatedQuestions(projectId, { asked: [], kept: ["resumo"] })).toEqual({ codings: 0 });
    expect(await status(documentId, coordinator, "comparacao")).toBe("concluido");
  });

  it("desmarcada no aviso, nada muda; depois a coordenação pode pedir, escolhendo quais", async () => {
    const documentId = await coded(researcher);
    const before = await task(documentId);
    await change(["resumo", "observacao"], ["resumo", "observacao"]);
    expect(await task(documentId)).toEqual(before);

    signIn(coordinator);
    const preview = await previewOutdatedQuestions(projectId);
    expect("questions" in preview && preview.questions.map((q) => q.name)).toEqual(["resumo", "observacao"]);
    expect(await requestOutdatedQuestions(projectId, { asked: ["observacao"], kept: [] })).toEqual({ codings: expect.any(Number) });
    expect(await task(documentId)).toMatchObject({ status: "em_andamento", reopened_fields: ["observacao"] });

    // Desistir devolve a tarefa ao que era, com a resposta anterior.
    expect(await requestOutdatedQuestions(projectId, { asked: [], kept: ["observacao"] })).toEqual({ codings: 0 });
    expect(await task(documentId)).toEqual(before);
  });

  // Confirmar não muda `answers`, e o gatilho de rodada não segura o projeto: o
  // que ordena as duas gravações é o lock da tarefa.
  describe("envio e save do formulário ao mesmo tempo: nenhum desfaz o outro", () => {
    const reopenedOn = async () => {
      const documentId = await coded(researcher);
      await change(["resumo"]);
      expect((await task(documentId)).reopened_fields).toEqual(["resumo"]);
      return documentId;
    };
    const expectOnlyObservacaoOpen = async (documentId: string, shown: PydanticField[]) => {
      const now = hashOf((await project()).pydantic_fields);
      expect(await task(documentId)).toEqual({ status: "em_andamento", completed_at: null, reopened_fields: ["observacao"] });
      expect((await answer(documentId)).answer_field_hashes).toMatchObject({
        resumo: now.resumo, observacao: hashOf(shown).observacao,
      });
      expect(now.observacao).not.toBe(hashOf(shown).observacao);
    };

    it("o envio chega primeiro", async () => {
      const documentId = await reopenedOn();
      const { pydantic_fields: shown, schema_revision } = await project();
      const [current] = await rows("responses", documentId, "id, updated_at, answers");
      signIn(researcher);
      const client = await sessionClient();
      const confirm = async () => client.rpc("save_coding_response", {
        p_project_id: projectId, p_document_id: documentId, p_round_id: roundId,
        p_expected_response_id: current.id, p_expected_updated_at: current.updated_at,
        p_expected_schema_revision: schema_revision, p_answers: current.answers, p_justifications: null,
        p_answer_field_hashes: hashOf(shown), p_stamps_schema_version: false, p_is_partial: false,
        p_completes_assignment: true, p_respondent_name: null, p_fallback_name: "x@example.test",
        p_expected_reopened: ["resumo"], p_reopened: [],
      }).throwOnError();
      signIn(coordinator);
      await withTrigger("test_slow_write", "BEFORE UPDATE", "assignments", documentId, () =>
        Promise.all([confirm(), later(() => change(["observacao"]))]));
      await expectOnlyObservacaoOpen(documentId, shown);
    });

    it("o save chega primeiro", async () => {
      const documentId = await reopenedOn();
      const { pydantic_fields: shown, schema_revision } = await project();
      signIn(coordinator);
      const client = await sessionClient();
      const { fieldsWithHash } = planSchemaPersistence(shown, edited(shown, "observacao"), { major: 0, minor: 1, patch: 0 });
      const states = await loadCodingTasks(client as unknown as SupabaseServerClient, projectId, roundId);
      const { data: version } = await db.from("projects")
        .select("schema_version_major, schema_version_minor").eq("id", projectId).single().throwOnError();
      const saveForm = async () => client.rpc("commit_schema_and_reopen", {
        p_suggestion_id: null, p_project_id: projectId, p_expected_revision: schema_revision, p_pydantic_fields: fieldsWithHash,
        p_version_major: version.schema_version_major, p_version_minor: version.schema_version_minor + 1, p_version_patch: 0,
        p_change_type: "minor", p_changed_by: coordinator,
        p_log_entries: [{ field_name: "observacao", change_summary: "x", before_value: {}, after_value: {} }],
        p_reopen: planReopening(fieldsWithHash, states, { asked: ["observacao"], kept: [] }),
      }).throwOnError();
      signIn(researcher);
      const send = () => saveResponse(projectId, documentId, { resumo: researcher, observacao: researcher }, {
        expectedRoundId: roundId, presentedHashes: hashOf(shown), confirmedFields: ["resumo"],
      });
      const [, sent] = await withTrigger("test_slow_write", "BEFORE UPDATE", "assignments", documentId, () =>
        Promise.all([saveForm(), later(send)]));
      expect(sent).toEqual({ success: true, missingRequiredFields: ["observacao"] });
      await expectOnlyObservacaoOpen(documentId, shown);
    });
  });

  it("plano velho é recusado inteiro, e a versão anterior do app não conclui tarefa reaberta", async () => {
    const documentId = await coded(researcher);
    signIn(coordinator);
    const client = await sessionClient();
    const { pydantic_fields, schema_revision } = await project();
    const states = await loadCodingTasks(client as unknown as SupabaseServerClient, projectId, roundId);
    const plan = planReopening(edited(pydantic_fields, "resumo").map((f) => (f.name === "resumo" ? { ...f, hash: "outro" } : f)), states, { asked: ["resumo"], kept: [] });
    const request = async (p_plan: ReopenPlan, p_expected_revision = schema_revision) =>
      (await client.rpc("request_reopened_questions", { p_project_id: projectId, p_expected_revision, p_plan })).error?.code;

    expect(await request(plan, schema_revision - 1)).toBe("P0R02");
    const [{ id }] = await rows("responses", documentId);
    await db.from("responses").update({ updated_at: new Date().toISOString() }).eq("id", id).throwOnError();
    expect(await request(plan)).toBe("P0R02");
    expect(await task(documentId)).toMatchObject({ status: "concluido", reopened_fields: [] });

    await change(["resumo"]);
    const [current] = await rows("responses", documentId, "id, updated_at, answers");
    signIn(researcher);
    const old = await (await sessionClient()).rpc("save_coding_response", {
      p_project_id: projectId, p_document_id: documentId, p_round_id: roundId, p_expected_response_id: current.id,
      p_expected_updated_at: current.updated_at, p_expected_schema_revision: (await project()).schema_revision,
      p_answers: current.answers, p_justifications: null, p_answer_field_hashes: null, p_stamps_schema_version: false,
      p_is_partial: false, p_completes_assignment: true, p_respondent_name: null, p_fallback_name: "x@example.test",
    });
    expect(old.error?.code).toBe("P0R02");
    expect((await task(documentId)).reopened_fields).toEqual(["resumo"]);
  });

  it("quem codifica não reabre a tarefa de ninguém, e a marca só existe em codificação aberta", async () => {
    const documentId = await coded(researcher, colleague);
    const { schema_revision } = await project();
    const states = await loadCodingTasks(db as unknown as SupabaseServerClient, projectId, roundId);
    const { read } = planReopening([], states, { asked: [], kept: [] });
    const { data: target } = await db.from("assignments").select("id").eq("document_id", documentId)
      .eq("user_id", colleague).single().throwOnError();
    const p_plan: ReopenPlan = {
      read, updates: [{ id: target.id, reopened_fields: ["resumo"] }],
    };
    for (const userId of [researcher, outsider]) {
      signIn(userId);
      const { error } = await (await sessionClient()).rpc("request_reopened_questions", {
        p_project_id: projectId, p_expected_revision: schema_revision, p_plan,
      });
      expect(error?.code).toBe("42501");
    }
    expect(await task(documentId, colleague)).toMatchObject({ status: "concluido", reopened_fields: [] });
    const { error } = await db.from("assignments").update({ reopened_fields: ["resumo"] }).eq("id", target.id);
    expect(error?.code).toBe("23514");
  });

  // Quem decide o status é o banco, pela resposta: obrigatória criada depois do
  // envio não desfaz a conclusão, e a parcial continua aberta.
  it("pergunta que volta à versão respondida solta a tarefa com o status da resposta", async () => {
    const [whole, partial] = [await coded(researcher), await coded(researcher)];
    const before = (await project()).pydantic_fields;
    const [concluded] = await rows("responses", whole, "updated_at");
    await db.from("responses").update({ is_partial: true }).eq("document_id", partial).throwOnError();
    await change(["resumo"]);
    for (const id of [whole, partial]) expect((await task(id)).reopened_fields).toEqual(["resumo"]);

    signIn(coordinator);
    expect(await saveSchemaFromGUI(projectId, before, { revision: (await project()).schema_revision })).toMatchObject({ status: "saved" });
    expect(await task(whole)).toEqual({ status: "concluido", completed_at: concluded.updated_at, reopened_fields: [] });
    expect(await task(partial)).toEqual({ status: "em_andamento", completed_at: null, reopened_fields: [] });
  });

  it("quem sai do projeto deixa a tarefa concluída, com a resposta anterior", async () => {
    const leaver = await createUser();
    await db.from("project_members").insert({ project_id: projectId, user_id: leaver, role: "pesquisador" }).throwOnError();
    const documentId = await coded(leaver);
    await change(["resumo"]);
    expect(await task(documentId, leaver)).toMatchObject({ status: "em_andamento", reopened_fields: ["resumo"] });
    await db.from("project_members").delete().eq("project_id", projectId).eq("user_id", leaver).throwOnError();
    expect(await task(documentId, leaver)).toMatchObject({
      status: "concluido", completed_at: expect.any(String), reopened_fields: [],
    });
  });
});
