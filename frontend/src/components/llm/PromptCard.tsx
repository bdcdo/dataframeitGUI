"use client";

import { useState, type Dispatch, type SetStateAction } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";
import { savePrompt } from "@/actions/schema";
import { actionErrorMessage } from "@/lib/server-error";

interface PromptCardProps {
  projectId: string;
  prompt: string;
  setPrompt: Dispatch<SetStateAction<string>>;
}

export function PromptCard({
  projectId,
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
          O prompt é montado automaticamente a partir da descrição do projeto e
          das instruções de cada campo (help text no schema). Use o campo abaixo
          para adicionar instruções complementares. O prompt final montado
          pode ser conferido no CLI local, que executa o LLM.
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
      </CardContent>
    </Card>
  );
}
