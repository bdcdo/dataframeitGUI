"use client";

import { cn, resolveDocTitle } from "@/lib/utils";
import { DocListPanel } from "@/components/shared/DocListPanel";
import {
  DocListItem,
  DocListDoneIcon,
  DocListBadge,
} from "@/components/shared/DocListItem";

export interface ReviewQueueDocListEntry {
  id: string;
  title: string | null;
  externalId: string | null;
  totalFields: number;
  /** Campos já decididos, enviados ou não. */
  decidedFields: number;
}

interface ReviewQueueDocListProps {
  label: string;
  docs: ReviewQueueDocListEntry[];
  currentIndex: number;
  onSelect: (index: number) => void;
  collapsed: boolean;
  onToggle: () => void;
}

export function ReviewQueueDocList({
  label,
  docs,
  currentIndex,
  onSelect,
  collapsed,
  onToggle,
}: ReviewQueueDocListProps) {
  return (
    <DocListPanel
      collapsed={collapsed}
      onToggle={onToggle}
      headerLabel={label}
    >
      {!collapsed &&
        docs.map((d, idx) => {
          const isDone = d.decidedFields === d.totalFields;
          const title = resolveDocTitle(d.title, d.externalId, d.id);
          const isCurrent = idx === currentIndex;
          return (
            <DocListItem
              key={d.id}
              icon={<DocListDoneIcon isDone={isDone} />}
              title={title}
              isCurrent={isCurrent}
              onClick={() => onSelect(idx)}
            >
              <DocListBadge
                variant={isDone ? "outline" : "secondary"}
                className={cn(isDone && "text-muted-foreground")}
                title="campos decididos / total"
              >
                {d.decidedFields}/{d.totalFields} ✓
              </DocListBadge>
            </DocListItem>
          );
        })}
    </DocListPanel>
  );
}
