"use client";

import { memo, useCallback, useMemo, useState } from "react";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { PanelLeftClose } from "lucide-react";
import { CommentCard, type ReviewComment } from "./CommentCard";
import { matchesCommentFilter } from "./comment-card-utils";
import { useCommentResolution } from "./useCommentResolution";
import { CommentsSplitView } from "./CommentsSplitView";
import { EditFieldDialog, type PendingSuggestion } from "@/components/shared/field-editor/EditFieldDialog";
import { SuggestFieldDialog } from "@/components/shared/field-editor/SuggestFieldDialog";
import { ListFillNotice } from "@/components/shared/ListFillNotice";
import { AddNoteButton } from "@/components/shared/AddNoteButton";
import { FieldFilterSelect } from "@/components/shared/FieldFilterSelect";
import { useProgressiveCount } from "@/hooks/useProgressiveCount";
import type { PydanticField, SchemaBaselineIdentity } from "@/lib/types";

interface ReviewCommentsViewProps {
  projectId: string;
  comments: ReviewComment[];
  fields: PydanticField[];
  isCoordinator: boolean;
  schemaBaseline: SchemaBaselineIdentity;
  totalLlmDocs?: number;
  llmDocsWithoutAmbiguities?: number;
}

// Fontes que alimentam a visao "split" (revisao + dificuldade). Constante de
// modulo: estavel entre renders, entao nao precisa entrar nas deps do useMemo.
const splitSources = new Set(["review", "dificuldade"]);

// Agrupa os filtros (campo, status, tipo, busca) e os estados de dialog/split
// view desta tela, junto dos derivados que dependem só deles (lista filtrada e
// contagem de documentos da split view). Extrair para hook mantém o componente
// focado em layout e tira os useState do corpo top-level.
function useReviewCommentsFilters(comments: ReviewComment[]) {
  const [fieldFilter, setFieldFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("open");
  const [verdictFilter, setVerdictFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [editingField, setEditingField] = useState<string | null>(null);
  const [pendingSuggestion, setPendingSuggestion] =
    useState<PendingSuggestion | null>(null);
  const [suggestingField, setSuggestingField] = useState<string | null>(null);
  const [splitDocId, setSplitDocId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    return comments.filter((c) => {
      if (fieldFilter !== "all" && c.fieldName !== fieldFilter) return false;
      if (statusFilter === "open" && c.resolvedAt) return false;
      if (statusFilter === "resolved" && !c.resolvedAt) return false;
      if (!matchesCommentFilter(c, verdictFilter)) return false;
      if (
        searchQuery &&
        !c.documentTitle.toLowerCase().includes(searchQuery.toLowerCase()) &&
        !c.comment.toLowerCase().includes(searchQuery.toLowerCase())
      )
        return false;
      return true;
    });
  }, [comments, fieldFilter, statusFilter, verdictFilter, searchQuery]);

  // Count unique documents with review/difficulty comments (for split view button)
  const reviewDocCount = useMemo(() => {
    const docs = new Set<string>();
    for (const c of comments) {
      if (splitSources.has(c.source) && c.documentId) docs.add(c.documentId);
    }
    return docs.size;
  }, [comments]);

  return {
    fieldFilter,
    setFieldFilter,
    statusFilter,
    setStatusFilter,
    verdictFilter,
    setVerdictFilter,
    searchQuery,
    setSearchQuery,
    editingField,
    setEditingField,
    pendingSuggestion,
    setPendingSuggestion,
    suggestingField,
    setSuggestingField,
    splitDocId,
    setSplitDocId,
    filtered,
    reviewDocCount,
  };
}

/**
 * O card de um comentário, memoizado para a busca não redesenhar os que continuam
 * à vista. Os callbacks recebem o comentário em vez de fechar sobre ele, e
 * precisam manter a identidade entre renders.
 */
const CommentRow = memo(function CommentRow({
  comment,
  projectId,
  isPending,
  isCoordinator,
  fieldExists,
  onResolve,
  onReopen,
  onEditField,
  onSuggestField,
  onOpenDocument,
}: {
  comment: ReviewComment;
  projectId: string;
  isPending: boolean;
  isCoordinator: boolean;
  fieldExists: boolean;
  onResolve: (comment: ReviewComment) => void;
  onReopen: (comment: ReviewComment) => void;
  onEditField: (fieldName: string) => void;
  onSuggestField: (fieldName: string) => void;
  onOpenDocument: (documentId: string) => void;
}) {
  return (
    <CommentCard
      comment={comment}
      projectId={projectId}
      isPending={isPending}
      isCoordinator={isCoordinator}
      onResolve={() => onResolve(comment)}
      onReopen={() => onReopen(comment)}
      onEditField={fieldExists ? () => onEditField(comment.fieldName) : undefined}
      onSuggestField={fieldExists ? () => onSuggestField(comment.fieldName) : undefined}
      onOpenDocument={comment.documentId ? onOpenDocument : undefined}
    />
  );
});

/** Altura de um card, por alto: guarda na rolagem o lugar dos que faltam. Melhor
 *  sobrar do que faltar: quem volta ao fim da lista perderia a posição. */
const CARD_HEIGHT_PX = 300;

export function ReviewCommentsView({
  projectId,
  comments,
  fields,
  isCoordinator,
  schemaBaseline,
  totalLlmDocs = 0,
  llmDocsWithoutAmbiguities = 0,
}: ReviewCommentsViewProps) {
  const {
    fieldFilter,
    setFieldFilter,
    statusFilter,
    setStatusFilter,
    verdictFilter,
    setVerdictFilter,
    searchQuery,
    setSearchQuery,
    editingField,
    setEditingField,
    pendingSuggestion,
    setPendingSuggestion,
    suggestingField,
    setSuggestingField,
    splitDocId,
    setSplitDocId,
    filtered,
    reviewDocCount,
  } = useReviewCommentsFilters(comments);
  const shownCount = useProgressiveCount(filtered.length, { initial: 20, step: 120 });
  const missingCount = filtered.length - shownCount;

  const { activeId, handleResolve: resolve, handleReopen } = useCommentResolution(projectId);
  const handleResolve = useCallback((comment: ReviewComment) => {
    // Sugestão: abre EditFieldDialog pré-preenchido com a proposta.
    // Ao salvar o dialog, a sugestão é marcada como aprovada.
    if (comment.source === "sugestao" && comment.suggestionId) {
      setPendingSuggestion({ id: comment.suggestionId, changes: comment.suggestionChanges ?? {} });
      setEditingField(comment.fieldName);
      return;
    }
    resolve(comment);
  }, [resolve, setEditingField, setPendingSuggestion]);

  const fieldNames = useMemo(() => new Set(fields.map((f) => f.name)), [fields]);

  if (splitDocId) {
    const reviewComments = comments.filter((c) => splitSources.has(c.source) && c.documentId);
    return (
      <CommentsSplitView
        projectId={projectId}
        comments={reviewComments}
        initialDocId={splitDocId}
        onBack={() => setSplitDocId(null)}
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <AddNoteButton
          projectId={projectId}
          fields={fields}
          variant="outline"
          size="sm"
          label="Nova nota"
        />
        {reviewDocCount > 0 && (
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5 text-xs"
            onClick={() => {
              const first = comments.find((c) => splitSources.has(c.source) && c.documentId);
              if (first) setSplitDocId(first.documentId);
            }}
          >
            <PanelLeftClose className="size-3.5" />
            Revisar por documento
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          placeholder="Buscar documento ou comentário..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="w-56"
        />
        <FieldFilterSelect
          value={fieldFilter}
          onChange={setFieldFilter}
          fields={fields}
          className="w-44"
        />
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-32" aria-label="Filtrar por status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="open">Abertos</SelectItem>
            <SelectItem value="resolved">Resolvidos</SelectItem>
            <SelectItem value="all">Todos</SelectItem>
          </SelectContent>
        </Select>
        <Select value={verdictFilter} onValueChange={setVerdictFilter}>
          <SelectTrigger className="w-44" aria-label="Filtrar por tipo">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Todos os tipos</SelectItem>
            <SelectItem value="answer">Resposta escolhida</SelectItem>
            <SelectItem value="ambiguo">Veredito ambíguo</SelectItem>
            <SelectItem value="pular">Pular</SelectItem>
            <SelectItem value="nota">Notas</SelectItem>
            <SelectItem value="sugestao">Sugestões</SelectItem>
            <SelectItem value="dificuldade">Dificuldade LLM</SelectItem>
            <SelectItem value="duvida">Dúvidas do gabarito</SelectItem>
            <SelectItem value="anotacao">Anotações</SelectItem>
            <SelectItem value="ambiguidade">Campos ambíguos</SelectItem>
            <SelectItem value="exclusao">Sugestões de exclusão</SelectItem>
          </SelectContent>
        </Select>
        <span className="ml-auto text-sm text-muted-foreground">
          {filtered.length} comentário{filtered.length !== 1 ? "s" : ""}
        </span>
      </div>

      {filtered.length === 0 ? (
        <div className="py-12 text-center space-y-2">
          <p className="text-sm text-muted-foreground">
            Nenhum comentário encontrado.
          </p>
          {verdictFilter === "dificuldade" && totalLlmDocs > 0 && llmDocsWithoutAmbiguities > 0 && (
            <p className="text-xs text-muted-foreground">
              {llmDocsWithoutAmbiguities === totalLlmDocs
                ? `${totalLlmDocs} documento${totalLlmDocs !== 1 ? "s" : ""} com respostas LLM, mas o campo de ambiguidades não estava habilitado durante o processamento.`
                : `${llmDocsWithoutAmbiguities} de ${totalLlmDocs} documentos LLM não têm o campo de ambiguidades.`}
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.slice(0, shownCount).map((c) => (
            <CommentRow
              key={c.id}
              comment={c}
              projectId={projectId}
              isPending={activeId === c.id}
              isCoordinator={isCoordinator}
              fieldExists={fieldNames.has(c.fieldName)}
              onResolve={handleResolve}
              onReopen={handleReopen}
              onEditField={setEditingField}
              onSuggestField={setSuggestingField}
              onOpenDocument={setSplitDocId}
            />
          ))}
          {missingCount > 0 && <ListFillNotice height={missingCount * CARD_HEIGHT_PX} />}
        </div>
      )}

      {isCoordinator && editingField && (
        <EditFieldDialog
          projectId={projectId}
          fieldName={editingField}
          allFields={fields}
          schemaBaseline={schemaBaseline}
          open={!!editingField}
          pendingSuggestion={pendingSuggestion}
          onOpenChange={(open) => {
            if (!open) {
              setEditingField(null);
              setPendingSuggestion(null);
            }
          }}
        />
      )}

      {!isCoordinator && suggestingField && (
        <SuggestFieldDialog
          // Remonta ao trocar de campo: o form renasce semeado pelo novo campo.
          key={suggestingField}
          projectId={projectId}
          fieldName={suggestingField}
          allFields={fields}
          open={!!suggestingField}
          onOpenChange={(open) => {
            if (!open) setSuggestingField(null);
          }}
        />
      )}
    </div>
  );
}
