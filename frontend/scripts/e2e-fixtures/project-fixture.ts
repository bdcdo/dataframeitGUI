import type { SupabaseClient } from "@supabase/supabase-js";
import { fieldHashOf } from "../../src/lib/schema-utils";
import { TEST_USERS } from "./test-users";

// As peças comuns dos projetos fixture. Todo projeto é apagado e recriado a
// cada execução: o banco é o local, e recomeçar do zero dispensa saber em que
// estado a execução anterior parou.

type Row = Record<string, unknown>;

/** Insere e devolve os ids, na ordem das linhas. */
export async function insertRows(supabase: SupabaseClient, table: string, rows: Row[]): Promise<string[]> {
  const { data, error } = await supabase.from(table).insert(rows).select("id");
  if (error) throw new Error(`insert ${table}: ${error.message}`);
  return data.map((row) => row.id as string);
}

interface FieldInput {
  /** Os 12 dígitos finais do UUID: a CHECK do banco exige `id` canônico em todo campo. */
  idSuffix: string;
  name: string;
  type: "text" | "single";
  options: string[] | null;
  description: string;
  help_text?: string;
}

/** Campo com o hash que o save do app gravaria, o que o banco carimba nas respostas. */
export function fixtureField({ idSuffix, ...field }: FieldInput) {
  return { id: `e2e00000-0000-4000-8000-${idSuffix.padStart(12, "0")}`, ...field, hash: fieldHashOf(field) };
}

type FixtureField = ReturnType<typeof fixtureField>;

export function schemaStamp(slug: string) {
  return {
    pydantic_hash: `e2e-${slug}-schema-hash`,
    schema_version_major: 1,
    schema_version_minor: 0,
    schema_version_patch: 0,
  };
}

interface ProjectFixture {
  name: string;
  slug: string;
  automationMode: string;
  fields: FixtureField[];
  documents: { title: string; text: string }[];
}

/** Recria o projeto com o coordenador, o pesquisador e os documentos. */
export async function recreateProject(
  supabase: SupabaseClient,
  { name, slug, automationMode, fields, documents }: ProjectFixture,
): Promise<{ projectId: string; documentIds: string[] }> {
  const { error } = await supabase.from("projects").delete().eq("name", name);
  if (error) throw new Error(`delete projects "${name}": ${error.message}`);
  const [projectId] = await insertRows(supabase, "projects", [
    {
      ...schemaStamp(slug),
      name,
      description: "Projeto sintético do e2e, recriado a cada execução.",
      created_by: TEST_USERS.coordinator.id,
      automation_mode: automationMode,
      pydantic_fields: fields,
    },
  ]);
  await insertRows(supabase, "project_members", [
    { project_id: projectId, user_id: TEST_USERS.coordinator.id, role: "coordenador" },
    { project_id: projectId, user_id: TEST_USERS.member.id, role: "pesquisador" },
  ]);
  const documentIds = await insertRows(
    supabase,
    "documents",
    documents.map((document, i) => ({ project_id: projectId, external_id: `E2E-${slug}-${i + 1}`, ...document })),
  );
  return { projectId, documentIds };
}
