"use client";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { CopyLinkButton } from "@/components/ui/CopyLinkButton";
import { Maximize2 } from "lucide-react";
import type { ReactNode } from "react";
import { FieldFilterSelect } from "@/components/shared/FieldFilterSelect";
import { QueueAbsencePopover } from "./QueueAbsencePopover";
import { DocPager } from "@/components/shared/DocPager";
import type { QueueAbsence } from "@/lib/compare-types";
import type { PydanticField } from "@/lib/types";

interface CompareNavProps {
  title: string;
  docIndex: number;
  totalDocs: number;
  onDocNavigate: (index: number) => void;
  filter: string;
  onFilterChange: (value: string) => void;
  fields: PydanticField[];
  reviewedDocsCount: number;
  onToggleFullscreen: () => void;
  parecerUrl?: string;
  currentProjectVersion: string;
  absence: QueueAbsence;
  filters: ReactNode;
}

export function CompareNav({
  title,
  docIndex,
  totalDocs,
  onDocNavigate,
  filter,
  onFilterChange,
  fields,
  reviewedDocsCount,
  onToggleFullscreen,
  parecerUrl,
  currentProjectVersion,
  absence,
  filters,
}: CompareNavProps) {
  return (
    <div className="flex h-10 items-center justify-between border-b px-4 text-sm shrink-0">
      <div className="flex min-w-0 items-center gap-1">
        <span className="truncate font-medium">{title}</span>
        {parecerUrl && <CopyLinkButton url={parecerUrl} />}
        <Badge
          variant="outline"
          className="ml-2 h-5 shrink-0 px-1.5 text-[10px] font-mono"
          title="Versão atual do schema do projeto"
        >
          v{currentProjectVersion}
        </Badge>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Badge variant="secondary" className="text-xs">
          {reviewedDocsCount}/{totalDocs} docs
        </Badge>
        <QueueAbsencePopover absence={absence} />
        {filters}
        <FieldFilterSelect
          value={filter}
          onChange={onFilterChange}
          fields={fields}
          className="h-8 w-[200px] text-xs"
        />
        <DocPager index={docIndex} total={totalDocs} onNavigate={onDocNavigate} />
        <Button variant="ghost" size="icon" className="size-6" onClick={onToggleFullscreen} title="Tela cheia">
          <Maximize2 className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
