"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { updateProject } from "@/actions/projects";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { AUTOMATION_MODES, type AutomationMode } from "@/lib/types";
import { maxMinResponses, minResponsesError, usesMinResponses } from "@/lib/min-responses";
import { actionErrorMessage } from "@/lib/server-error";

interface RulesFormProps {
  projectId: string;
  minResponses: number;
  memberCount: number;
  automationMode: AutomationMode;
  outOfScopeEnabled: boolean;
}

// Controlador do formulário de regras: o estado é semeado uma vez a partir dos
// valores salvos do projeto e editado localmente (capture-once — re-sincronizar
// com as props no meio da edição apagaria o que o usuário digitou). Extrair para
// hook mantém o componente focado em layout e agrupa os campos do form.
function useRulesFormState({
  projectId,
  minResponses,
  memberCount,
  automationMode,
  outOfScopeEnabled,
}: RulesFormProps) {
  const { refresh } = useRouter();
  const [isPending, startTransition] = useTransition();
  // Texto, e não número: o campo apagado é vazio, que `Number` leria como 0.
  const [min, setMin] = useState(String(minResponses));
  const [mode, setMode] = useState<AutomationMode>(automationMode);
  const [outOfScope, setOutOfScope] = useState(outOfScopeEnabled);
  const [saved, setSaved] = useState(false);

  const modeMeta = AUTOMATION_MODES.find((m) => m.value === mode);

  // O mínimo só é conferido e gravado quando está à vista e quem edita mexeu
  // nele, ou acabou de escolher o modo em que ele vale. O valor já gravado
  // (o 1 de um projeto de auto-revisão, ou o 3 de um projeto que perdeu um
  // membro) não impede salvar as outras regras.
  const showMin = usesMinResponses(mode);
  const minChanged = min !== String(minResponses) || mode !== automationMode;
  const minValue = min.trim() === "" ? NaN : Number(min);
  const minError = showMin && minChanged ? minResponsesError(minValue, memberCount) : null;

  function handleSave() {
    startTransition(async () => {
      try {
        const r = await updateProject(projectId, {
          ...(showMin && minChanged ? { min_responses_for_comparison: minValue } : {}),
          automation_mode: mode,
          out_of_scope_enabled: outOfScope,
        });
        if (r?.error) {
          toast.error(r.error);
          return;
        }
      } catch (e) {
        toast.error(actionErrorMessage(e, "Erro ao salvar as regras"));
        return;
      }
      setSaved(true);
      refresh();
      setTimeout(() => setSaved(false), 2000);
    });
  }

  return {
    min,
    setMin,
    showMin,
    minError,
    mode,
    setMode,
    outOfScope,
    setOutOfScope,
    saved,
    isPending,
    modeMeta,
    handleSave,
  };
}

export function RulesForm(props: RulesFormProps) {
  const {
    min,
    setMin,
    showMin,
    minError,
    mode,
    setMode,
    outOfScope,
    setOutOfScope,
    saved,
    isPending,
    modeMeta,
    handleSave,
  } = useRulesFormState(props);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Regras de Revisão</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="space-y-2">
          <Label className="text-sm">Modo de automação</Label>
          <Select value={mode} onValueChange={(v) => setMode(v as AutomationMode)}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {AUTOMATION_MODES.map((m) => (
                <SelectItem key={m.value} value={m.value}>
                  {m.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {modeMeta && (
            <p className="text-xs text-muted-foreground">{modeMeta.description}</p>
          )}
          <p className="text-xs text-muted-foreground">
            Determina quais abas de revisão aparecem no projeto. Só a
            auto-revisão começa sozinha, e a mudança vale na hora, também para
            o que já foi codificado.
          </p>
        </div>

        {showMin && (
          <div className="space-y-2">
            <Label htmlFor="minResponses" className="text-sm">
              Mínimo de codificações para entrar na fila de comparação
            </Label>
            <Input
              id="minResponses"
              type="number"
              min={2}
              max={maxMinResponses(props.memberCount)}
              value={min}
              onChange={(e) => setMin(e.target.value)}
              aria-invalid={minError !== null}
              aria-describedby={minError ? "minResponsesHelp minResponsesError" : "minResponsesHelp"}
            />
            <p id="minResponsesHelp" className="text-xs text-muted-foreground">
              Vale para a fila e para o sorteio. O gabarito aceita dois
              pesquisadores que concordam, mesmo com um mínimo maior.
            </p>
            {minError && (
              <p id="minResponsesError" role="alert" className="text-xs text-destructive">
                {minError}
              </p>
            )}
          </div>
        )}

        <div className="flex items-start gap-3">
          <Switch
            id="outOfScope"
            checked={outOfScope}
            onCheckedChange={setOutOfScope}
            aria-label="Permitir sinalizar documento fora do escopo"
          />
          <div className="space-y-1">
            <Label htmlFor="outOfScope" className="text-sm">
              Permitir sinalizar documento fora do escopo
            </Label>
            <p className="text-xs text-muted-foreground">
              Mostra a pergunta &quot;Documento fora do escopo?&quot; no topo do
              formulário de codificação. Documento sinalizado sai das filas de
              todos até o coordenador aprovar (remoção) ou rejeitar (retorno) em
              Comentários. Desligar só esconde a pergunta; sinalizações
              pendentes continuam valendo.
            </p>
          </div>
        </div>

        <Button onClick={handleSave} disabled={isPending || minError !== null} className="w-full">
          {isPending ? "Salvando..." : saved ? "Salvo!" : "Salvar Regras"}
        </Button>
      </CardContent>
    </Card>
  );
}
