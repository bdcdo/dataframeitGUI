import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { parseEnv } from "node:util";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { createSupabaseServer } from "@/lib/supabase/server";
import { saveResponse } from "@/actions/responses";
import { submitVerdict } from "@/actions/reviews";
import { attachPdf, preparePdfUpload, registerPdfDocument } from "@/actions/document-pdfs";
import { sendPdf } from "@/lib/browser/pdf-file";
import { pdfIsStored, signPdfRead } from "@/lib/server/document-pdfs";
import { excludeDocuments, hardDeleteDocuments, restoreDocuments } from "@/actions/documents";
import { GET as openPdf } from "@/app/api/projects/[id]/documents/[documentId]/pdf/route";
import { uploadDocuments } from "@/actions/documents";

// Só o emissor da sessão e o cache do Next ficam fora do teste. As actions
// resolvem o membro, passam pelo PostgREST e escrevem sob RLS como no app.
const session = vi.hoisted(() => ({ currentUser: vi.fn(), getToken: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({
  currentUser: session.currentUser,
  auth: async () => ({ getToken: session.getToken }),
}));
// O que roda depois da resposta precisa de uma requisição: fora deste teste.
vi.mock("next/server", async (original) => ({ ...(await original<object>()), after: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const PDF_TEST_BUCKET = "teste-pdfs";
const projectId = randomUUID();
const documentId = randomUUID();
const users = new Map<string, string>();
let db: ReturnType<typeof createSupabaseAdmin>;
let researcher: string;
let coordinator: string;
let roundId: string;
let secret: string;

async function createMember() {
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
    emailAddresses: [{
      id: "primary", emailAddress: users.get(id), verification: { status: "verified" },
    }],
  });
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "HS256", typ: "JWT" });
  const claims = encode({
    sub, supabase_uid: id, role: "authenticated", exp: Math.floor(Date.now() / 1000) + 120,
  });
  const body = `${header}.${claims}`;
  const signature = createHmac("sha256", secret).update(body).digest("base64url");
  session.getToken.mockResolvedValue(`${body}.${signature}`);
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
  db = createSupabaseAdmin();
  // No lugar do R2, o endpoint S3 do Supabase local: mesma assinatura, sem conta externa.
  vi.stubEnv("R2_BUCKET_URL", `${env.STORAGE_S3_URL}/${PDF_TEST_BUCKET}`);
  vi.stubEnv("R2_ACCESS_KEY_ID", env.S3_PROTOCOL_ACCESS_KEY_ID);
  vi.stubEnv("R2_SECRET_ACCESS_KEY", env.S3_PROTOCOL_ACCESS_KEY_SECRET);
  const bucket = await db.storage.createBucket(PDF_TEST_BUCKET, { public: false });
  if (bucket.error && !/already exists/i.test(bucket.error.message)) throw bucket.error;
  coordinator = await createMember();
  researcher = await createMember();
  await db.from("projects").insert({
    id: projectId, created_by: coordinator, name: "Persistência", automation_mode: "none",
    pydantic_fields: [
      { id: randomUUID(), hash: "666b31814034", name: "resumo", type: "text", description: "Resumo do documento" },
      { id: randomUUID(), hash: "0feea7dd6b3d", name: "observacao", type: "text", description: "Observação livre" },
    ],
  }).throwOnError();
  const { data } = await db.from("projects").select("current_round_id")
    .eq("id", projectId).single().throwOnError();
  roundId = data.current_round_id;
  await db.from("project_members").insert([
    { project_id: projectId, user_id: researcher, role: "pesquisador" },
    { project_id: projectId, user_id: coordinator, role: "coordenador" },
  ]).throwOnError();
  await db.from("documents").insert({
    id: documentId, project_id: projectId, title: "Documento", text: "Texto",
  }).throwOnError();
  await db.from("assignments").insert({
    project_id: projectId, document_id: documentId, user_id: researcher,
    type: "codificacao", status: "pendente", round_id: roundId,
  }).throwOnError();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (!users.size) return;
  const ids = [...users.keys()];
  await db.from("projects").delete().eq("id", projectId).throwOnError();
  await db.from("clerk_user_mapping").delete().in("supabase_user_id", ids).throwOnError();
  for (const id of ids) {
    const { error } = await db.auth.admin.deleteUser(id);
    if (error) throw error;
  }
});

it("enviar persiste os valores que o pesquisador relê e conclui a atribuição", async () => {
  signIn(researcher);
  const answers = { resumo: "Primeiro", observacao: "Segundo" };
  expect(await saveResponse(projectId, documentId, answers, { expectedRoundId: roundId, presentedHashes: {} }))
    .toEqual({ success: true, missingRequiredFields: [] });

  const reader = await createSupabaseServer();
  const { data: response } = await reader.from("responses")
    .select("answers, is_partial, is_latest, round_id, respondent_id")
    .eq("document_id", documentId).single().throwOnError();
  expect(response).toEqual({
    answers, is_partial: false, is_latest: true, round_id: roundId, respondent_id: researcher,
  });
  const { data: assignment } = await reader.from("assignments")
    .select("status, completed_at").eq("document_id", documentId)
    .eq("user_id", researcher).single().throwOnError();
  expect(assignment).toEqual({ status: "concluido", completed_at: expect.any(String) });
});

it("confirmar o segundo campo grava um único veredito nesse campo", async () => {
  signIn(coordinator);
  expect(await submitVerdict({
    projectId, documentId, fieldName: "observacao", verdict: "Segundo",
  })).toEqual({});
  const { data } = await db.from("reviews").select("field_name, verdict, reviewer_id")
    .eq("document_id", documentId).single().throwOnError();
  expect(data).toEqual({ field_name: "observacao", verdict: "Segundo", reviewer_id: coordinator });
});

// A lista de ids viaja na URL, e o mock não tem limite de URL: só um PostgREST
// real mostra que a seleção grande passa.
it("excluir, restaurar e apagar alcançam uma seleção de 1.200 documentos", async () => {
  signIn(coordinator);
  const ids = Array.from({ length: 1200 }, () => randomUUID());
  await db.from("documents").insert(ids.map((id) => ({
    id, project_id: projectId, title: id, text: "Texto",
  }))).throwOnError();
  const count = async (excluded: boolean) => {
    const query = db.from("documents").select("id", { count: "exact", head: true })
      .eq("project_id", projectId).neq("id", documentId);
    return (await (excluded ? query.not("excluded_at", "is", null) : query.is("excluded_at", null)).throwOnError()).count;
  };

  expect(await excludeDocuments(projectId, ids, "fora do escopo")).toEqual({ count: 1200 });
  expect(await count(true)).toBe(1200);
  expect(await restoreDocuments(projectId, ids)).toEqual({ count: 1200 });
  expect(await count(false)).toBe(1200);
  expect(await hardDeleteDocuments(projectId, ids)).toEqual({ count: 1200 });
  expect(await count(false)).toBe(0);
  // Repetir o apagar com a mesma lista, como depois de uma falha no meio.
  expect(await hardDeleteDocuments(projectId, ids)).toEqual({ count: 1200 });
});

/** Um PDF com conteúdo próprio, e o que a importação declara sobre ele. */
function pdfFile(content: string) {
  const bytes = new TextEncoder().encode(`%PDF-1.4\n%${content}\n%%EOF`);
  return {
    bytes,
    file: new File([bytes], "a.pdf"),
    pdfHash: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
  };
}

async function prepare({ pdfHash, size }: ReturnType<typeof pdfFile>, externalId: string) {
  const upload = await preparePdfUpload({ projectId, pdfHash, size, externalId });
  if (upload.status !== "upload") throw new Error(JSON.stringify(upload));
  return upload;
}

const isStored = async (id: string, pdfHash: string) =>
  (await pdfIsStored({ projectId, documentId: id, pdfHash })).data;

it("PDF: do envio assinado à leitura pelo membro, e o arquivo some com o documento", async () => {
  const pdf = pdfFile(randomUUID());
  const open = (id: string) => openPdf(new Request("http://app"), {
    params: Promise.resolve({ id: projectId, documentId: id }),
  });
  const request = { projectId, pdfHash: pdf.pdfHash, size: pdf.size, externalId: "Escaneado" };

  signIn(researcher);
  expect(await preparePdfUpload(request)).toMatchObject({ status: "error" });

  signIn(coordinator);
  expect(await preparePdfUpload({ ...request, size: 51 * 1024 * 1024 })).toMatchObject({ status: "error" });
  const upload = await prepare(pdf, "Escaneado");
  const document = { projectId, documentId: upload.documentId, pdfHash: pdf.pdfHash, title: "Escaneado", text: "" };
  // Sem o arquivo no bucket, o documento não nasce.
  expect(await registerPdfDocument(document)).toMatchObject({ status: "error" });
  // O endereço só vale para o tipo e o tamanho assinados.
  const { url, headers } = upload.file!;
  const html = { ...headers, "content-type": "text/html" };
  expect((await fetch(url, { method: "PUT", headers: html, body: pdf.bytes })).ok).toBe(false);
  expect((await fetch(url, { method: "PUT", headers, body: "%PDF- outro tamanho" })).ok).toBe(false);
  await sendPdf(upload.file!, pdf.file);
  expect(await registerPdfDocument(document)).toEqual({ status: "imported" });
  // Repetir o registro que deu certo falha pelo id, e não leva o arquivo junto.
  expect(await registerPdfDocument(document)).toEqual({ status: "duplicate" });
  expect(await isStored(upload.documentId, pdf.pdfHash)).toBe(true);
  expect(await preparePdfUpload(request)).toEqual({ status: "duplicate" });

  // Corrida: outra aba gravou o mesmo arquivo durante o envio. O que sobrou é descartado.
  const late = pdfFile(randomUUID());
  const second = await prepare(late, "Outro");
  await sendPdf(second.file!, late.file);
  const otherTab = randomUUID();
  await db.from("documents").insert({ id: otherTab, project_id: projectId, title: "Outra aba", text: "", pdf_hash: late.pdfHash }).throwOnError();
  expect(await registerPdfDocument({ ...document, documentId: second.documentId, pdfHash: late.pdfHash }))
    .toEqual({ status: "duplicate" });
  expect(await isStored(second.documentId, late.pdfHash)).toBe(false);
  // Linha com hash e sem arquivo: 404 do app, e não o XML de erro do bucket.
  expect((await open(otherTab)).status).toBe(404);

  signIn(researcher);
  const redirect = await open(upload.documentId);
  expect(redirect.status).toBe(307);
  const opened = await fetch(redirect.headers.get("location")!);
  expect(opened.headers.get("content-type")).toBe("application/pdf");
  expect(new Uint8Array(await opened.arrayBuffer())).toEqual(pdf.bytes);
  expect(await registerPdfDocument({ ...document, documentId: randomUUID() })).toMatchObject({ status: "error" });
  expect(await hardDeleteDocuments(projectId, [upload.documentId])).toMatchObject({ error: expect.any(String) });
  expect(await isStored(upload.documentId, pdf.pdfHash)).toBe(true);

  signIn(await createMember());
  expect((await open(upload.documentId)).status).toBe(404);
  // Sem a assinatura, o endereço do arquivo não abre.
  const signed = (await signPdfRead(document, 60)).data!;
  expect((await fetch(signed.split("?")[0])).ok).toBe(false);

  signIn(coordinator);
  expect(await hardDeleteDocuments(projectId, [upload.documentId])).toEqual({ count: 1 });
  expect(await isStored(upload.documentId, pdf.pdfHash)).toBe(false);
});

it("PDF com o nome do ID externo entra no documento só de texto, sem mudar o texto", async () => {
  const pdf = pdfFile(randomUUID());
  const rival = pdfFile(randomUUID());
  const id = randomUUID();
  const externalId = `EXT-${id}`;
  await db.from("documents").insert({ id, project_id: projectId, external_id: externalId, title: "T", text: "Texto do CSV" }).throwOnError();
  const saved = async () =>
    (await db.from("documents").select("text, pdf_hash").eq("id", id).single().throwOnError()).data;
  const attach = ({ pdfHash }: typeof pdf) => attachPdf({ projectId, documentId: id, pdfHash });

  signIn(coordinator);
  const upload = await prepare(pdf, externalId);
  expect(upload).toMatchObject({ documentId: id, attach: true });
  expect(await attach(pdf)).toMatchObject({ status: "error" });
  await sendPdf(upload.file!, pdf.file);
  // O envio parou antes do registro: tentar de novo aproveita o que já chegou.
  expect(await prepare(pdf, externalId)).toEqual({ status: "upload", documentId: id, file: null, attach: true });
  // Outro arquivo, enviado ao mesmo tempo para o mesmo documento, não encosta no primeiro.
  await sendPdf((await prepare(rival, externalId)).file!, rival.file);

  signIn(researcher);
  expect(await attach(pdf)).toMatchObject({ status: "error" });
  expect(await saved()).toEqual({ text: "Texto do CSV", pdf_hash: null });

  signIn(coordinator);
  expect(await attach(pdf)).toEqual({ status: "attached" });
  expect(await attach(rival)).toMatchObject({ status: "error" });
  expect(await attach(pdf)).toEqual({ status: "duplicate" });
  expect(await saved()).toEqual({ text: "Texto do CSV", pdf_hash: pdf.pdfHash });
  expect([await isStored(id, pdf.pdfHash), await isStored(id, rival.pdfHash)]).toEqual([true, false]);

  const again = ({ pdfHash, size }: typeof pdf, name: string) =>
    preparePdfUpload({ projectId, pdfHash, size, externalId: name });
  expect(await again(pdf, externalId)).toEqual({ status: "duplicate" });
  expect(await again(rival, externalId)).toMatchObject({
    status: "error", error: expect.stringContaining("já tem outro PDF"),
  });
  // O arquivo já entrou em outro documento: diz isso, em vez de só acusar repetição.
  const other = randomUUID();
  await db.from("documents").insert({ id: other, project_id: projectId, external_id: other, title: "O", text: "x" }).throwOnError();
  expect(await again(pdf, other)).toMatchObject({
    status: "error", error: expect.stringContaining("outro documento"),
  });
  expect(await hardDeleteDocuments(projectId, [id, other])).toEqual({ count: 2 });
});

it("equivalência sem autor é recusada para quem não coordena o projeto", async () => {
  signIn(researcher);
  const session = await createSupabaseServer();
  const { error } = await session.rpc("record_value_equivalences", {
    p_rows: [{ project_id: projectId, document_id: documentId, field_name: "resumo", reviewer_id: null, source: "comparacao" }],
  });
  expect(error?.message).toBe("not allowed to record equivalences for this reviewer/project");
});

it("substituir mantém título, ID externo e colunas que o arquivo não traz", async () => {
  signIn(coordinator);
  const id = randomUUID();
  await db.from("documents").insert({
    id, project_id: projectId, title: "Apelação 1", external_id: "PROC-001", text: "Teor",
    metadata: {
      original_row: { texto: "Teor", relator: "Fulano" },
      original_columns: ["texto", "relator"], text_column: "texto",
    },
  }).throwOnError();

  expect(await uploadDocuments(projectId, [{
    text: "Teor",
    metadata: {
      original_row: { texto: "Teor", vara: "2ª" },
      original_columns: ["texto", "vara"], text_column: "texto",
    },
  }], true, {
    mode: "replace_and_add",
    duplicateMap: [{ csvIndex: 0, existingDocId: id, matchType: "text_hash" }],
  })).toEqual({ count: 1, skipped: 0 });

  const { data } = await db.from("documents").select("title, external_id, metadata")
    .eq("id", id).single().throwOnError();
  expect(data).toEqual({
    title: "Apelação 1", external_id: "PROC-001",
    metadata: {
      original_row: { texto: "Teor", relator: "Fulano", vara: "2ª" },
      original_columns: ["texto", "relator", "vara"], text_column: "texto",
    },
  });
});
