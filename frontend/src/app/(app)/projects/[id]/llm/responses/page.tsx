import { createSupabaseServer } from "@/lib/supabase/server";
import { rowOrThrow } from "@/lib/supabase/fetch-all-paged";
import {
  getLlmResponsesForProject,
  getLlmRuns,
} from "@/actions/llm";
import { LlmResponsesPane } from "@/components/llm/LlmResponsesPane";
import { toListItem } from "@/components/llm/classify";
import type { PydanticField } from "@/lib/types";

export default async function LlmResponsesPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ job?: string }>;
}) {
  const [{ id }, { job }, supabase] = await Promise.all([
    params,
    searchParams,
    createSupabaseServer(),
  ]);

  const [projectRead, responses, runs] = await Promise.all([
    supabase
      .from("projects")
      .select("pydantic_fields")
      .eq("id", id)
      .maybeSingle(),
    getLlmResponsesForProject(id, { jobId: job, limit: 500 }),
    getLlmRuns(id, 50),
  ]);

  const project = rowOrThrow("[llm] projeto", projectRead);

  const fieldLabels: Record<string, string> = {};
  const fields = (project?.pydantic_fields as PydanticField[] | null) ?? [];
  for (const f of fields) {
    if (f?.name && f?.description) fieldLabels[f.name] = f.description;
  }

  return (
    <LlmResponsesPane
      projectId={id}
      responses={responses.map(toListItem)}
      runs={runs}
      fieldLabels={fieldLabels}
      activeJobId={job ?? null}
    />
  );
}
