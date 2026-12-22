"use client";

import { useMemo } from "react";
import { useArbitrationDoc } from "@/hooks/useArbitrationDoc";
import { useReviewQueueNavigation } from "@/hooks/useReviewQueueNavigation";
import type { PydanticField } from "@/lib/types";
import type { ArbitrationDoc, ArbitrationField } from "@/lib/arbitration-types";
import { type ArbitrationDocListEntry } from "./ArbitrationDocList";
import { ArbitrationEmptyState } from "./ArbitrationEmptyState";
import { ArbitrationPageHeader } from "./ArbitrationPageHeader";
import { ArbitrationPageContent } from "./ArbitrationPageContent";

export type { ArbitrationDoc, ArbitrationField };

export interface ArbitrationPageProps {
  projectId: string;
  projectName: string;
  fields: PydanticField[];
  docs: ArbitrationDoc[];
  arbitrationBlind: boolean;
}

const STORAGE_KEY_PREFIX = "arbitration:docId:";

export function ArbitrationPage({
  projectId,
  fields,
  docs,
  arbitrationBlind,
}: ArbitrationPageProps) {
  // Seleção persistida em sessionStorage e estado da lista vivem no hook
  // compartilhado pelas filas pessoais de revisão.
  const { docIndex, listCollapsed, navigate, toggleList } =
    useReviewQueueNavigation(`${STORAGE_KEY_PREFIX}${projectId}`, docs);

  const fieldMeta = useMemo(
    () => new Map(fields.map((f) => [f.name, f])),
    [fields],
  );

  const doc = docs[docIndex];
  const arb = useArbitrationDoc({
    doc,
    docIndex,
    docsLength: docs.length,
    projectId,
    onNavigate: navigate,
  });

  const docListEntries: ArbitrationDocListEntry[] = useMemo(
    () =>
      docs.map((d) => ({
        id: d.docId,
        title: d.title,
        externalId: d.externalId,
        totalFields: d.fields.length,
        blindDecided: d.fields.filter((f) => f.blindVerdict !== null).length,
        // finalDecided deriva de effectiveFinalChoices: para o doc atual inclui
        // o piso do verdict cego (fase reveal); para os demais, só os overrides
        // já feitos. Os campos vêm do server com final_verdict=NULL.
        finalDecided: d.fields.filter(
          (f) => arb.effectiveFinalChoices[f.fieldReviewId] != null,
        ).length,
      })),
    [docs, arb.effectiveFinalChoices],
  );

  if (docs.length === 0) {
    return <ArbitrationEmptyState />;
  }

  return (
    <div className="flex h-[calc(100vh-96px)] flex-col">
      <ArbitrationPageHeader
        phase={arb.phase}
        docIndex={docIndex}
        docsLength={docs.length}
        submitting={arb.submitting}
        allBlindChosen={arb.allBlindChosen}
        allFinalChosen={arb.allFinalChosen}
        onNavigate={navigate}
        onBackToBlind={arb.onBackToBlind}
        onBlindSubmit={() => void arb.handleBlindSubmit()}
        onFinalSubmit={() => void arb.handleFinalSubmit()}
      />
      <ArbitrationPageContent
        doc={doc}
        fieldMeta={fieldMeta}
        phase={arb.phase}
        arbitrationBlind={arbitrationBlind}
        docListEntries={docListEntries}
        docIndex={docIndex}
        listCollapsed={listCollapsed}
        onSelectDoc={navigate}
        onToggleList={toggleList}
        blindChoices={arb.blindChoices}
        finalChoices={arb.effectiveFinalChoices}
        suggestions={arb.suggestions}
        comments={arb.comments}
        onChooseBlind={arb.onChooseBlind}
        onChooseFinal={arb.onChooseFinal}
        onSuggestion={arb.onSuggestion}
        onComment={arb.onComment}
      />
    </div>
  );
}
