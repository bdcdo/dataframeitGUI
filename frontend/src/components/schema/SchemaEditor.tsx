"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { SchemaBuilderGUI } from "./SchemaBuilderGUI";
import { ValidationErrorPanel } from "./ValidationErrorPanel";
import { SchemaEditorHeader } from "./SchemaEditorHeader";
import { SchemaEditorBanners } from "./SchemaEditorBanners";
import { ReopenQuestionsDialog } from "./ReopenQuestionsDialog";
import { SchemaEditorDialogs } from "./SchemaEditorDialogs";
import { SchemaEditorFooter } from "./SchemaEditorFooter";
import { useSchemaEditorDialogs } from "./useSchemaEditorDialogs";
import { useSchemaEditorActions } from "./useSchemaEditorActions";
import {
  useSchemaDraft,
  type SchemaDraftConflict,
} from "@/hooks/useSchemaDraft";
import type { PydanticField } from "@/lib/types";
import { parsePydanticFields, validatePydanticFields } from "@/lib/pydantic-field-schema";
import { unresolvedSchemaConflicts } from "@/lib/schema-merge";

interface SchemaEditorSessionProps {
  projectId: string;
  // Usuário autenticado no Clerk, não a identidade efetiva de `viewAsUser`: é
  // ele que a RPC grava como autor em `schema_change_log`, e o rascunho precisa
  // pertencer a quem vai assinar a mudança.
  userId: string;
  initialFields: PydanticField[] | null;
  currentVersion: string;
  currentRevision: number;
}

interface SchemaEditorProps extends Omit<SchemaEditorSessionProps, "initialFields"> {
  initialFields: PydanticField[];
}

// Estado terminal: o schema gravado não corresponde ao contrato canônico. Não há
// ação na UI que resolva — `loadSchemaSaveContext` recusa salvar pelo mesmo
// motivo, porque precisa dos campos antigos para calcular o diff da auditoria —,
// então a tela informa em vez de oferecer uma saída que o servidor rejeitaria.
function SchemaEditorInvalidState() {
  return (
    <div className="flex h-[calc(100vh-148px)] items-center justify-center p-6">
      <div className="max-w-md space-y-2 text-center">
        <p className="text-sm font-medium">
          O schema gravado deste projeto está inválido.
        </p>
        <p className="text-xs text-muted-foreground">
          Ele precisa ser corrigido no banco antes que a edição seja liberada.
          Nenhuma alteração é possível enquanto isso — inclusive salvar, que
          depende de ler o schema atual para registrar o histórico.
        </p>
      </div>
    </div>
  );
}

// A identidade da sessão é o par projeto+usuário. Revisões novas entram no hook
// como snapshots remotos e passam pelo mesmo merge de três vias dos conflitos de
// save; já uma troca de usuário não tem merge possível — é outro rascunho.
export function SchemaEditorSession(props: SchemaEditorSessionProps) {
  // Lançar aqui derrubaria a rota inteira: este segmento não tem `error.tsx`, e
  // o usuário veria a tela genérica de erro do Next em vez de saber o que houve.
  // O servidor já trata a mesma condição devolvendo copy — a UI acompanha.
  const fields = parsePydanticFields(props.initialFields ?? []);
  if (!fields) return <SchemaEditorInvalidState />;

  return (
    <SchemaEditor
      key={`${props.userId}:${props.projectId}`}
      {...props}
      initialFields={fields}
    />
  );
}

function SchemaEditorLoadingState() {
  return (
    <div
      className="h-[calc(100vh-148px)] animate-pulse bg-muted/20"
      aria-label="Carregando editor de schema"
    />
  );
}

// Os dois helpers abaixo têm um chamador só, mas não são supérfluos: `SchemaEditor`
// já é grande, e inliná-los empurra o ramo para dentro dele e estoura o gate de
// complexidade cognitiva do fallow. Mantê-los aqui é o que segura o custo fora do
// componente.
function currentValidationErrors(
  attempted: boolean,
  fields: PydanticField[],
): string[] {
  return attempted ? validatePydanticFields(fields) : [];
}

function pendingConflictCount(conflict: SchemaDraftConflict | null): number | null {
  return conflict ? unresolvedSchemaConflicts(conflict.merge).length : null;
}

function SchemaEditor({
  projectId,
  userId,
  initialFields,
  currentVersion,
  currentRevision,
}: SchemaEditorProps) {
  const {
    fields,
    setFields,
    isDirty,
    origin,
    savedVersion,
    baseline,
    conflict,
    storageAvailable,
    storageBlocked,
    staleDraftDiscarded,
    draftPersisted,
    prepareSubmission,
    markSaved,
    registerRemoteConflict,
    resolveConflict,
    applyResolvedDraft,
    discardConflictingDraft,
    isHydrated,
  } = useSchemaDraft({
    projectId,
    userId,
    initialFields,
    currentVersion,
    currentRevision,
  });
  const [reopenDialogOpen, setReopenDialogOpen] = useState(false);
  const [validationAttempted, setValidationAttempted] = useState(false);
  const {
    majorDialogOpen,
    setMajorDialogOpen,
    helpDismissed,
    dismissHelp,
  } = useSchemaEditorDialogs();

  const {
    isPending,
    handlePublishMajor,
    handleSave,
    guardDialogs,
  } = useSchemaEditorActions({
    projectId,
    isDirty,
    conflict,
    baseline,
    markSaved,
    registerRemoteConflict,
    prepareSubmission,
    setValidationAttempted,
    setMajorDialogOpen,
  });

  // Cada proveniência anuncia o que de fato aconteceu. Antes as duas caíam na
  // mesma mensagem, e um merge automático durante a sessão dizia "rascunho
  // recuperado" para quem nunca tinha fechado a aba.
  useEffect(() => {
    if (origin === "recovered") {
      toast.info(
        "Rascunho local recuperado. Revise e salve para confirmar as alterações.",
      );
    }
  }, [origin]);

  // Um rebase só é anunciável quando FECHOU, e os dois termos abaixo são o que
  // distingue isso:
  //
  //  - `conflict === null` porque `stateAfterRemoteChange` preserva a
  //    proveniência no ramo de conflito (de propósito: quem decide é o usuário
  //    no diálogo) e a baseline de um estado em conflito já é o remoto novo.
  //    Sem esse termo, uma revisão que colide anunciava "suas alterações foram
  //    mescladas" enquanto o diálogo pedia a resolução. É o mesmo teste que o
  //    `statusMessage` do rodapé faz: conflito primeiro, proveniência depois.
  //  - `baseline.revision` nas deps porque `origin` fica em "rebased" após o
  //    primeiro merge automático, e sem a revisão um segundo rebase consecutivo
  //    trocava os campos no canvas sem aviso (#501). A guarda anti-retrocesso
  //    do useSchemaDraft garante que todo rebase avança a revisão.
  //
  // O predicado ainda cobre o rebase que fecha por resolução manual, em que a
  // revisão NÃO muda (a baseline já era o remoto) e só o conflito zera.
  const mergeSettled = origin === "rebased" && conflict === null;

  useEffect(() => {
    if (mergeSettled) {
      toast.info(
        "O schema mudou em outra sessão. Suas alterações foram mescladas com a versão mais recente.",
      );
    }
  }, [mergeSettled, baseline.revision]);

  if (!isHydrated) {
    return <SchemaEditorLoadingState />;
  }

  const guiErrors = currentValidationErrors(validationAttempted, fields);
  // O rodapé e o diálogo precisam do mesmo número; recomputá-lo em cada um
  // deixaria os dois livres para discordar.
  const conflictCount = pendingConflictCount(conflict);

  return (
    <div className="flex h-[calc(100vh-148px)] flex-col">
      <SchemaEditorHeader
        currentVersion={savedVersion}
        fieldCount={fields.length}
        llmOnlyCount={fields.filter((f) => f.target === "llm_only").length}
        isPending={isPending}
        onOpenMajor={() => setMajorDialogOpen(true)}
        onOpenReopen={() => setReopenDialogOpen(true)}
      />

      <SchemaEditorBanners
        helpDismissed={helpDismissed}
        onDismissHelp={dismissHelp}
        storageBlocked={storageBlocked}
        staleDraftDiscarded={staleDraftDiscarded}
      />

      {/* Conteúdo */}
      <div className="flex-1 overflow-hidden">
        <SchemaBuilderGUI fields={fields} onChange={setFields} />
      </div>

      {guiErrors.length > 0 && (
        <div className="border-t px-4 py-3">
          <ValidationErrorPanel
            errors={guiErrors}
            onDismiss={() => setValidationAttempted(false)}
          />
        </div>
      )}

      <SchemaEditorFooter
        onSave={handleSave}
        saveDisabled={isPending || conflict !== null || !isDirty}
        isDirty={isDirty}
        conflictCount={conflictCount}
        storageAvailable={storageAvailable}
        storageBlocked={storageBlocked}
        draftPersisted={draftPersisted}
        origin={origin}
      />

      <SchemaEditorDialogs
        majorOpen={majorDialogOpen}
        onMajorOpenChange={setMajorDialogOpen}
        onConfirmPublishMajor={handlePublishMajor}
        isPending={isPending}
        currentVersion={savedVersion}
        conflict={conflict}
        conflictCount={conflictCount}
        onResolveConflict={resolveConflict}
        onApplyResolvedDraft={applyResolvedDraft}
        onDiscardConflictingDraft={discardConflictingDraft}
      />

      {guardDialogs}
      {reopenDialogOpen && (
        <ReopenQuestionsDialog projectId={projectId} onClose={() => setReopenDialogOpen(false)} />
      )}
    </div>
  );
}
