import { createSupabaseServer } from "@/lib/supabase/server";
import { rowOrThrow } from "@/lib/supabase/fetch-all-paged";
import { LlmConfigurePane } from "@/components/llm/LlmConfigurePane";
import {
  buildKwargsForCapabilities,
  defaultModelForProvider,
  getModelCapabilities,
  isProvider,
} from "@/lib/model-registry";
import type { PydanticField } from "@/lib/types";

// fallow-ignore-next-line complexity -- esta mudança só propaga a revisão do schema; a composição preexistente da página permanece fora deste refactor.
export default async function LlmConfigurePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const [{ id }, supabase] = await Promise.all([params, createSupabaseServer()]);

  const projectRead = await supabase
    .from("projects")
    .select(
      "description, prompt_template, llm_provider, llm_model, llm_kwargs, pydantic_fields, schema_revision"
    )
    .eq("id", id)
    .maybeSingle();
  // Prompt e modelo em branco por falha seriam salvos por cima dos atuais.
  const project = rowOrThrow("[llm] projeto", projectRead);

  // Projeto que nunca teve o modelo tocado na UI cai neste fallback. Ele tem
  // de ser o mesmo default do registry: quando divergiam, a página abria num
  // modelo que o próprio registry não conhecia e, por cair em
  // DEFAULT_CAPABILITIES, escondia o select de raciocínio enquanto seguia
  // mandando thinking_level nos kwargs.
  //
  // `llm_provider` é TEXT livre no banco; o guard é a fronteira que converte a
  // string persistida no tipo `Provider`. Um cast no lugar dele deixaria um
  // valor desconhecido render `""` em defaultModelForProvider.
  const provider = isProvider(project?.llm_provider)
    ? project.llm_provider
    : "google_genai";
  const model = project?.llm_model || defaultModelForProvider(provider);

  return (
    <LlmConfigurePane
      projectId={id}
      projectDescription={project?.description ?? null}
      promptTemplate={project?.prompt_template ?? ""}
      config={{
        llm_provider: provider,
        llm_model: model,
        // Mesma regra que a UI aplica ao trocar de modelo e que saveLlmConfig
        // reaplica ao gravar: um literal aqui era a terceira cópia do default.
        llm_kwargs:
          (project?.llm_kwargs as Record<string, unknown>) ||
          buildKwargsForCapabilities(
            {},
            getModelCapabilities(provider, model),
          ),
      }}
      pydanticFields={(project?.pydantic_fields as PydanticField[]) || null}
      schemaBaseline={{
        revision: project?.schema_revision ?? 0,
      }}
    />
  );
}
