import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { parseEnv } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { createSupabaseServer } from "@/lib/supabase/server";
import { saveResponse } from "@/actions/responses";
import { submitVerdict } from "@/actions/reviews";
import { confirmEquivalentVerdict, unmarkEquivalencePair } from "@/actions/equivalences";
import { cycleAssignment, smartRandomize } from "@/actions/assignments";
import { reopenReviewComment, resolveReviewComment } from "@/actions/stats";
import { resyncProjectCompareAssignments } from "@/lib/server/compare-assignment-sync";
import { resolveCompareStatus } from "@/lib/compare-assignment-status";
import { reviewIsValid } from "@/lib/review-validity";
import type { SupabaseServerClient } from "@/lib/supabase/server";
import type { PydanticField } from "@/lib/types";

// Resposta e status da tarefa gravam juntos, ou nada grava. A segunda escrita é
// derrubada por um gatilho no banco local, e o dado é relido pela service key.
const session = vi.hoisted(() => ({ currentUser: vi.fn(), getToken: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({
  currentUser: session.currentUser,
  auth: async () => ({ getToken: session.getToken }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// A propagação aos outros documentos roda depois da resposta: fora deste teste.
vi.mock("next/server", async (original) => ({ ...(await original<object>()), after: vi.fn() }));

const projectId = randomUUID();
const HASH = { resumo: "666b31814034", observacao: "0feea7dd6b3d", grau: "abcabcabcabc" };
const FIELDS = [
  { id: randomUUID(), hash: HASH.resumo, name: "resumo", type: "text", description: "Resumo do documento" },
  { id: randomUUID(), hash: HASH.observacao, name: "observacao", type: "text", description: "Observação livre" },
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
  saveResponse(projectId, documentId, answers, { expectedRoundId: roundId });
// O que `readComparison` manda, com os campos que o teste escolher.
const comparisonRead = async (documentId: string, fields: string[]) => ({
  fields_to_resolve: fields, schema_revision: 0,
  responses: Object.fromEntries((await rows("responses", documentId, "id, updated_at")).map((r) => [r.id, r.updated_at])),
});
const vote = (documentId: string, fieldName: string, verdict: string) =>
  submitVerdict({ projectId, documentId, fieldName, verdict });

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
    const [equivalence] = await rows("value_equivalences", documentId, "id", "origin_document_id");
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
    const next = await assign(documentId, outsider, "comparacao", concluded("2026-01-01T00:00:00Z"));
    await seedResponse(documentId, coordinator, { resumo: "C", observacao: "Z" });

    const { changes } = await resync(await makeClient(), documentId);

    expect(changes).toEqual([{ assignmentId: next, documentId, userId: outsider, from: "concluido", to: "pendente" }]);
    expect(await status(documentId, outsider, "comparacao")).toBe("pendente");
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
    expect(result).toEqual({});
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
