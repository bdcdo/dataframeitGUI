"use client";

import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Collapsible,
  CollapsibleContent,
} from "@/components/ui/collapsible";
import { Switch } from "@/components/ui/switch";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { cn } from "@/lib/utils";
import { ConditionEditor } from "@/components/shared/field-editor/ConditionEditor";
import { candidateTriggersFor } from "@/lib/conditional";
import { RemoveOptionDialog } from "@/components/shared/field-editor/RemoveOptionDialog";
import { FieldCardHeader } from "./FieldCardHeader";
import { TYPE_LABELS } from "@/lib/field-labels";
import { SubfieldsEditor } from "@/components/shared/field-editor/SubfieldsEditor";
import { JustificationPromptField } from "@/components/shared/field-editor/JustificationPromptField";
import { OptionsAllowOtherEditor } from "@/components/shared/field-editor/OptionsAllowOtherEditor";
import { DateSentinelEditor } from "@/components/shared/field-editor/DateSentinelEditor";
import { useOptionRemovalGuard } from "@/components/shared/field-editor/useOptionRemovalGuard";
import { stripOptionFromConditions } from "@/lib/schema-utils";
import { fieldTypeChangePatch } from "@/lib/field-type-change";
import type { PydanticField } from "@/lib/types";
import {
  pydanticFieldNameIssue,
  RESERVED_NAME_REASON,
  resolveAllowOther,
  resolveRequired,
  resolveTarget,
  stripLikePython,
} from "@/lib/pydantic-field";

interface FieldCardProps {
  id: string;
  field: PydanticField;
  allFields: PydanticField[];
  isExpanded: boolean;
  onToggle: () => void;
  onChange: (field: PydanticField) => void;
  onRemove: () => void;
  // Opcional: callback para substituir TODA a lista de campos. Usado quando
  // remover uma opção exige também atualizar `condition` de outros campos.
  onAllFieldsChange?: (fields: PydanticField[]) => void;
}

function FieldNameInput({
  field,
  allFields,
  onChange,
}: {
  field: PydanticField;
  allFields: PydanticField[];
  onChange: (name: string) => void;
}) {
  const nameIssue = pydanticFieldNameIssue(field.name);
  // Toda tecla propaga (#473): com a identidade no `field.id`, nome duplicado
  // é estado transitório legítimo do editor — "q2" -> "q10" passa por "q1" sem
  // travar. O aviso é derivado do estado no render, e a duplicata real só é
  // barrada na fronteira de save (`saveablePydanticFieldsSchema`).
  const duplicateName = allFields.some(
    (candidate) => candidate.id !== field.id && candidate.name === field.name,
  );

  return (
    <div className="space-y-1.5">
      <Label className="text-xs">Nome do campo</Label>
      <Input
        value={field.name}
        onChange={(event) => onChange(event.target.value)}
        placeholder="nome_do_campo"
        className={cn(
          "font-mono text-sm h-8",
          nameIssue && field.name && "border-destructive",
        )}
      />
      {nameIssue === "invalid" && field.name && (
        <p className="text-xs text-destructive">
          Use apenas letras minúsculas, números e _ (ex: tipo_documento)
        </p>
      )}
      {nameIssue && nameIssue !== "invalid" && (
        <p className="text-xs text-destructive">
          Nome {RESERVED_NAME_REASON[nameIssue]}.
        </p>
      )}
      {duplicateName && (
        <p className="text-xs text-destructive">
          Já existe um campo com esse nome.
        </p>
      )}
    </div>
  );
}

type UpdateField = (patch: Partial<PydanticField>) => void;

function FieldTypeControls({
  field,
  updateField,
}: {
  field: PydanticField;
  updateField: UpdateField;
}) {
  return (
    <div className="space-y-1.5">
      <Label className="text-xs">Tipo de resposta</Label>
      <div className="flex gap-1">
        {(["single", "multi", "text", "date"] as const).map((type) => (
          <Button
            key={type}
            variant="outline"
            size="sm"
            className={cn(
              "text-xs",
              field.type === type && "bg-brand/10 text-brand border-brand/40",
            )}
            onClick={() => updateField(fieldTypeChangePatch(field, type))}
          >
            {TYPE_LABELS[type]}
          </Button>
        ))}
      </div>
    </div>
  );
}

function FieldTargetControls({
  field,
  updateField,
}: {
  field: PydanticField;
  updateField: UpdateField;
}) {
  const target = resolveTarget(field.target);
  return (
    <>
      <div className="space-y-1.5">
        <Label className="text-xs">Quem responde</Label>
        <div className="flex gap-1 flex-wrap">
          {(
            [
              ["all", "Todos"],
              ["llm_only", "Apenas LLM"],
              ["human_only", "Apenas humano"],
              ["none", "Oculto (ninguém vê)"],
            ] as const
          ).map(([value, label]) => (
            <Button
              key={value}
              variant="outline"
              size="sm"
              className={cn(
                "text-xs",
                target === value && "bg-brand/10 text-brand border-brand/40",
              )}
              onClick={() =>
                updateField(
                  value === "human_only" || value === "none"
                    ? { target: value, justification_prompt: undefined }
                    : { target: value },
                )
              }
            >
              {label}
            </Button>
          ))}
        </div>
      </div>

      {target !== "llm_only" && target !== "none" && (
        <div className="flex items-center justify-between">
          <div>
            <Label className="text-xs">Obrigatório</Label>
            <p className="text-xs text-muted-foreground">
              Campos opcionais não bloqueiam a conclusão da tarefa
            </p>
          </div>
          <Switch
            checked={resolveRequired(field.required)}
            onCheckedChange={(checked) =>
              updateField({ required: checked ? undefined : false })
            }
          />
        </div>
      )}
    </>
  );
}

function FieldAnswerEditors({
  field,
  allFields,
  updateField,
  onBeforeRemoveOption,
}: {
  field: PydanticField;
  allFields: PydanticField[];
  updateField: UpdateField;
  onBeforeRemoveOption: (option: string) => Promise<boolean>;
}) {
  const options = field.options ?? [];
  const isChoiceField = ["single", "multi"].includes(field.type);
  const target = resolveTarget(field.target);
  return (
    <>
      {isChoiceField && (
        <OptionsAllowOtherEditor
          options={options}
          onChange={(options) => updateField({ options })}
          onBeforeRemoveOption={onBeforeRemoveOption}
          allowOther={resolveAllowOther(field.allow_other)}
          onAllowOtherChange={(checked) =>
            updateField({ allow_other: checked ? true : undefined })
          }
        />
      )}
      {field.type === "date" && (
        <DateSentinelEditor
          options={options}
          onChange={(options) =>
            updateField({ options: options.length > 0 ? options : null })
          }
          onBeforeRemoveOption={onBeforeRemoveOption}
        />
      )}
      {field.type === "text" && (
        <SubfieldsEditor
          subfields={field.subfields}
          subfieldRule={field.subfield_rule}
          options={options}
          onChange={updateField}
          onBeforeRemoveOption={onBeforeRemoveOption}
        />
      )}

      <ConditionEditor
        fieldName={field.name}
        condition={field.condition}
        candidateTriggers={candidateTriggersFor(allFields, field.name)}
        onChange={(condition) => updateField({ condition })}
      />

      {target !== "human_only" && target !== "none" && (
        <JustificationPromptField
          value={field.justification_prompt || ""}
          onChange={(value) =>
            updateField({ justification_prompt: value || undefined })
          }
          onBlur={(value) =>
            updateField({ justification_prompt: stripLikePython(value) || undefined })
          }
        />
      )}
    </>
  );
}

export function FieldCard({
  id,
  field,
  allFields,
  isExpanded,
  onToggle,
  onChange,
  onRemove,
  onAllFieldsChange,
}: FieldCardProps) {
  const updateField = (patch: Partial<PydanticField>) => {
    onChange({ ...field, ...patch });
  };

  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id });
  const sortableStyle = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  const { confirmRemoval, dialogProps } = useOptionRemovalGuard(
    allFields,
    field.name,
  );

  const handleBeforeRemoveOption = async (opt: string): Promise<boolean> => {
    if (!onAllFieldsChange) return true;
    const { confirmed, conflicts } = await confirmRemoval(opt);
    if (conflicts.length === 0) return true;
    if (!confirmed) return false;

    const stripped = stripOptionFromConditions(allFields, field.name, opt);
    const filteredOpts = (field.options || []).filter((o) => o !== opt);
    const final = stripped.map((f) =>
      f.name === field.name
        ? { ...f, options: filteredOpts.length > 0 ? filteredOpts : null }
        : f,
    );
    onAllFieldsChange(final);
    return false; // já aplicado pelo onAllFieldsChange
  };

  return (
    <div ref={setNodeRef} style={sortableStyle}>
      <Collapsible open={isExpanded} onOpenChange={onToggle}>
      <div
        className={cn(
          "rounded-lg border transition-colors",
          isExpanded ? "border-brand/40 bg-card" : "border-border bg-card"
        )}
      >
        <FieldCardHeader
          field={field}
          isDragging={isDragging}
          dragHandleProps={{ ...attributes, ...listeners }}
          onRemove={onRemove}
        />

        {/* Body expandido */}
        <CollapsibleContent>
          <div className="border-t p-4 space-y-4">
            {/* Nome do campo */}
            <FieldNameInput
              field={field}
              allFields={allFields}
              onChange={(name) => updateField({ name })}
            />

            {/* Descrição */}
            <div className="space-y-1.5">
              <Label className="text-xs">
                Descrição (visível para pesquisadores)
              </Label>
              <Input
                value={field.description}
                onChange={(e) => updateField({ description: e.target.value })}
                placeholder="O que este campo representa?"
                className="text-sm h-8"
              />
            </div>

            {/* Texto de ajuda */}
            <div className="space-y-1.5">
              <Label className="text-xs">
                Instruções complementares (opcional)
              </Label>
              <Textarea
                value={field.help_text || ""}
                onChange={(e) => updateField({ help_text: e.target.value || undefined })}
                onBlur={(e) => updateField({ help_text: stripLikePython(e.target.value) || undefined })}
                placeholder="Explicações adicionais sobre como responder esta pergunta"
                className="text-sm min-h-[60px] resize-y"
              />
            </div>

            <FieldTypeControls field={field} updateField={updateField} />
            <FieldTargetControls field={field} updateField={updateField} />
            <FieldAnswerEditors
              field={field}
              allFields={allFields}
              updateField={updateField}
              onBeforeRemoveOption={handleBeforeRemoveOption}
            />
          </div>
        </CollapsibleContent>
      </div>

      {dialogProps && <RemoveOptionDialog open {...dialogProps} />}
      </Collapsible>
    </div>
  );
}
