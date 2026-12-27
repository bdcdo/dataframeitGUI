"use server";

import { getAuthUser } from "@/lib/auth";
import { createSupabaseServer } from "@/lib/supabase/server";
import { fetchAllAfterId, rowOrThrow, rowsOrThrow } from "@/lib/supabase/fetch-all-paged";
import { projectSchemaVersion, type ProjectVersionRow } from "@/lib/compare-version";
import { parseSaveablePydanticFields } from "@/lib/pydantic-field-schema";
import {
  computeSchemaImpact,
  type ImpactResponse,
  type ImpactReview,
  type SchemaImpact,
} from "@/lib/schema-impact";
import { loadCodingTasks } from "@/lib/server/coding-tasks";
import { planSchemaPersistence } from "@/lib/schema-utils";
import { caughtErrorCopy } from "@/lib/server-error";
import type { PydanticField } from "@/lib/types";

const IMPACT_FAILED = "Não foi possível contar as respostas afetadas.";

type ImpactProjectRow = ProjectVersionRow & {
  pydantic_fields: PydanticField[] | null;
  current_round_id: string | null;
};

/**
 * O que salvar as `questions` alteradas em `draftFields` mudaria nas respostas do
 * projeto. As outras perguntas ficam como estão gravadas: o rascunho pode ter
 * partido de um formulário que outra sessão já mudou, e o save faz o merge. Só lê,
 * com o client de quem edita: a RLS decide o que ele vê, e nada daqui autoriza o
 * save.
 */
export async function previewSchemaImpact(
  projectId: string,
  draftFields: PydanticField[],
  questions: string[],
): Promise<{ impact: SchemaImpact } | { error: string }> {
  const [supabase, user] = await Promise.all([createSupabaseServer(), getAuthUser()]);
  if (!user) return { error: "Não autenticado" };
  const { fields: draft } = parseSaveablePydanticFields(draftFields);
  if (!draft) return { error: IMPACT_FAILED };

  try {
    const project = rowOrThrow(
      "projects",
      await supabase
        .from("projects")
        .select("pydantic_fields, current_round_id, schema_version_major, schema_version_minor, schema_version_patch")
        .eq("id", projectId)
        .maybeSingle(),
    ) as ImpactProjectRow | null;
    if (!project) return { error: IMPACT_FAILED };
    const saved = project.pydantic_fields ?? [];
    const version = projectSchemaVersion(project);
    const draftByName = new Map(draft.map((field) => [field.name, field]));
    const editedNames = new Set(questions);
    const edited = saved.flatMap((field) =>
      editedNames.has(field.name) ? (draftByName.get(field.name) ?? []) : field,
    );
    const plan = planSchemaPersistence(saved, edited, version);

    const [responses, reviews, comparisons, codingTasks] = await Promise.all([
      fetchAllAfterId<ImpactResponse & { id: string }>(() =>
        supabase
          .from("responses")
          .select("id, document_id, respondent_type, is_latest, is_partial, answer_field_hashes, schema_version_major, schema_version_minor, schema_version_patch, documents!inner(id)")
          .eq("project_id", projectId)
          .eq("is_latest", true)
          .is("documents.excluded_at", null),
      ),
      fetchAllAfterId<ImpactReview & { id: string }>(() =>
        supabase
          .from("reviews")
          .select("id, document_id, field_name, verdict, field_hash, chosen_response_id, documents!inner(id)")
          .eq("project_id", projectId)
          .in("field_name", questions)
          .is("documents.excluded_at", null),
      ),
      project.current_round_id
        ? fetchAllAfterId<{ id: string; document_id: string }>(() =>
            supabase
              .from("assignments")
              .select("id, document_id, documents!inner(id)")
              .eq("project_id", projectId)
              .eq("type", "comparacao")
              .eq("round_id", project.current_round_id)
              .is("documents.excluded_at", null),
          )
        : { data: [], error: null },
      loadCodingTasks(supabase, projectId, project.current_round_id),
    ]);
    return {
      impact: computeSchemaImpact({
        before: { fields: saved, version },
        after: { fields: plan.fieldsWithHash, version: plan.bumped },
        responses: rowsOrThrow("responses", responses),
        reviews: rowsOrThrow("reviews", reviews),
        comparisonDocumentIds: rowsOrThrow("assignments", comparisons).map((row) => row.document_id),
        codingTasks: codingTasks.filter((state) => !state.isArchived),
      }),
    };
  } catch (e) {
    return { error: caughtErrorCopy("[schema] contagem do impacto falhou", e, IMPACT_FAILED) };
  }
}
