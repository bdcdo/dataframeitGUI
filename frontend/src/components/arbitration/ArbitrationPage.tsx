"use client";

import { DocumentReader } from "@/components/coding/DocumentReader";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { ReviewQueueDocList } from "@/components/shared/ReviewQueueDocList";
import { useArbitrationDoc } from "@/hooks/useArbitrationDoc";
import { useReviewQueueNavigation } from "@/hooks/useReviewQueueNavigation";
import { ArbitrationEmptyState } from "./ArbitrationEmptyState";
import { ArbitrationFieldCard } from "./ArbitrationFieldCard";
import { ArbitrationPageHeader } from "./ArbitrationPageHeader";

interface ArbitrationAnswer {
  answer: unknown;
  justification: string | null;
}

export interface ArbitrationField {
  fieldReviewId: string;
  fieldName: string;
  description: string | undefined;
  a: ArbitrationAnswer;
  b: ArbitrationAnswer;
}

export interface ArbitrationDoc {
  docId: string;
  title: string | null;
  externalId: string | null;
  text: string;
  fields: ArbitrationField[];
}

export interface ArbitrationPageProps {
  projectId: string;
  docs: ArbitrationDoc[];
}

export function ArbitrationPage({ projectId, docs }: ArbitrationPageProps) {
  // Seleção persistida em sessionStorage e estado da lista vivem no hook
  // compartilhado pelas filas pessoais de revisão.
  const { docIndex, listCollapsed, navigate, toggleList } = useReviewQueueNavigation(
    `arbitration:docId:${projectId}`,
    docs,
  );
  const doc = docs[docIndex];
  const { drafts, onDraft, complete, submitting, submit } = useArbitrationDoc({
    doc,
    docIndex,
    docsLength: docs.length,
    projectId,
    onNavigate: navigate,
  });

  if (docs.length === 0) return <ArbitrationEmptyState />;

  // Trocar de documento durante o envio seria desfeito pelo avanço da fila.
  const select = (index: number) => {
    if (!submitting) navigate(index);
  };
  return (
    <div className="flex h-[calc(100vh-96px)] flex-col">
      <ArbitrationPageHeader
        docIndex={docIndex}
        docsLength={docs.length}
        submitting={submitting}
        complete={complete}
        onNavigate={select}
        onSubmit={() => void submit()}
      />
      <div className="flex flex-1 overflow-hidden">
        <ReviewQueueDocList
          label="Fila de arbitragem"
          docs={docs.map((d) => ({
            id: d.docId,
            title: d.title,
            externalId: d.externalId,
            totalFields: d.fields.length,
            decidedFields: d.fields.filter((f) => drafts[f.fieldReviewId]?.choice).length,
          }))}
          currentIndex={docIndex}
          onSelect={select}
          collapsed={listCollapsed}
          onToggle={toggleList}
        />
        <ResizablePanelGroup className="flex-1">
          <ResizablePanel defaultSize="50%" minSize="25%">
            <DocumentReader text={doc.text} />
          </ResizablePanel>
          <ResizableHandle withHandle />
          <ResizablePanel defaultSize="50%" minSize="25%">
            <div className="flex h-full flex-col">
              <p className="shrink-0 border-b px-4 py-2 text-xs text-muted-foreground">
                Compare as respostas e as justificativas e escolha a correta. O voto é único.
              </p>
              <fieldset disabled={submitting} className="flex-1 space-y-4 overflow-y-auto px-4 py-3">
                {doc.fields.map((field) => (
                  <ArbitrationFieldCard
                    key={field.fieldReviewId}
                    field={field}
                    draft={drafts[field.fieldReviewId]}
                    onDraft={(patch) => onDraft(field.fieldReviewId, patch)}
                  />
                ))}
              </fieldset>
            </div>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
    </div>
  );
}
