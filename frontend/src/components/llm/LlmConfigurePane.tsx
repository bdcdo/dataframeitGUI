"use client";

import { useState } from "react";
import { Info } from "lucide-react";
import type {
  LlmConfig,
  PydanticField,
  SchemaBaselineIdentity,
} from "@/lib/types";
import { PromptCard } from "./PromptCard";
import { ModelConfigCard } from "./ModelConfigCard";

interface LlmConfigurePaneProps {
  projectId: string;
  projectDescription: string | null;
  promptTemplate: string;
  config: LlmConfig;
  pydanticFields: PydanticField[] | null;
  schemaBaseline: SchemaBaselineIdentity;
}

/**
 * Aba "Configurar LLM": edita o prompt complementar e o modelo que o projeto
 * guarda. A execução não sai daqui: roda fora da plataforma, pelo CLI local do
 * backend, que lê `prompt_template`, `llm_provider`, `llm_model` e `llm_kwargs`
 * do projeto. Cada card salva o próprio estado.
 */
export function LlmConfigurePane({
  projectId,
  projectDescription,
  promptTemplate: initialPrompt,
  config: initialConfig,
  pydanticFields,
  schemaBaseline,
}: LlmConfigurePaneProps) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [config, setConfig] = useState<LlmConfig>(initialConfig);

  return (
    <div className="mx-auto max-w-3xl space-y-8 p-6">
      <p className="flex items-start gap-2 rounded-md border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span>
          A execução do LLM é feita fora da plataforma, pelo CLI local (
          <code>backend/cli.py</code>). Esta tela guarda o prompt e a
          configuração do modelo que a execução usa.
        </span>
      </p>
      <PromptCard
        projectId={projectId}
        projectDescription={projectDescription}
        prompt={prompt}
        setPrompt={setPrompt}
      />
      <ModelConfigCard
        projectId={projectId}
        config={config}
        setConfig={setConfig}
        pydanticFields={pydanticFields}
        schemaBaseline={schemaBaseline}
      />
    </div>
  );
}
