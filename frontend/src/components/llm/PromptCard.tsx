"use client";

import { useState, type Dispatch, type SetStateAction } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";
import { savePrompt } from "@/actions/schema";
import { buildLlmPrompt } from "@/lib/llm-prompt";
import { actionErrorMessage } from "@/lib/server-error";

interface PromptCardProps {
  projectId: string;
  projectDescription: string | null;
  prompt: string;
  setPrompt: Dispatch<SetStateAction<string>>;
}

export function PromptCard({
  projectId,
  projectDescription,
  prompt,
  setPrompt,
}: PromptCardProps) {
  const [savingPrompt, setSavingPrompt] = useState(false);

  const handleSavePrompt = async () => {
    setSavingPrompt(true);
    try {
      const r = await savePrompt(projectId, prompt);
      if (r?.error) toast.error(r.error);
      else toast.success("Prompt salvo!");
    } catch (e: unknown) {
      toast.error(actionErrorMessage(e, "Erro ao salvar prompt"));
    }
    setSavingPrompt(false);
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle className="text-base">Prompt</CardTitle>
        <Button
          size="sm"
          onClick={() => void handleSavePrompt()}
          disabled={savingPrompt}
          className="bg-brand hover:bg-brand/90 text-brand-foreground"
        >
          Salvar
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">
          O prompt junta instruções fixas, a descrição do projeto e o que você
          escrever abaixo.
        </p>

        <div className="space-y-1.5">
          <Label htmlFor="llm-prompt-template" className="text-sm">
            Instruções adicionais (opcional)
          </Label>
          <Textarea
            id="llm-prompt-template"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Adicione aqui instruções específicas que complementam o prompt automático..."
            className="min-h-[100px] resize-y text-sm"
          />
        </div>

        <div className="space-y-1.5">
          <h3 id="llm-final-prompt" className="text-sm font-medium">
            Prompt completo enviado ao modelo
          </h3>
          <p className="text-xs text-muted-foreground">
            O documento entra no lugar de <code>{"{texto}"}</code>. As perguntas
            seguem à parte, no formato da resposta: descrição, opções e
            instruções de cada uma e, com as justificativas ligadas, o pedido de
            justificativa.
          </p>
          <pre
            role="region"
            aria-labelledby="llm-final-prompt"
            tabIndex={0}
            className="max-h-80 overflow-auto rounded-md border bg-muted/50 p-3 font-sans text-xs break-words whitespace-pre-wrap"
          >
            {buildLlmPrompt(projectDescription, prompt)}
          </pre>
        </div>
      </CardContent>
    </Card>
  );
}
