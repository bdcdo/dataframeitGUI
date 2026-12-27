"use client";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { RotateCcw, Rocket } from "lucide-react";

interface SchemaEditorHeaderProps {
  currentVersion: string;
  fieldCount: number;
  llmOnlyCount: number;
  isPending: boolean;
  onOpenMajor: () => void;
  onOpenReopen: () => void;
}

/** Header do editor de schema: versão, contadores e ações. */
export function SchemaEditorHeader({
  currentVersion,
  fieldCount,
  llmOnlyCount,
  isPending,
  onOpenMajor,
  onOpenReopen,
}: SchemaEditorHeaderProps) {
  return (
    <div className="flex items-center justify-between border-b px-4 py-2">
      <Badge
        variant="outline"
        className="h-6 px-2 font-mono text-xs"
        title="Versão atual do schema"
      >
        v{currentVersion}
      </Badge>

      <div className="flex items-center gap-2">
        {fieldCount > 0 && (
          <Badge className="bg-green-500/10 text-green-700 text-xs">
            {fieldCount} {fieldCount === 1 ? "campo" : "campos"}
          </Badge>
        )}
        {llmOnlyCount > 0 && (
          <Badge className="bg-blue-500/10 text-blue-700 text-xs">
            {llmOnlyCount} LLM-only
          </Badge>
        )}
        <Button
          variant="outline"
          size="sm"
          className="h-7 gap-1.5 text-xs"
          onClick={onOpenReopen}
          disabled={isPending}
          title="Pedir nova resposta às perguntas que mudaram depois de respondidas"
        >
          <RotateCcw className="size-3.5" />
          Perguntas alteradas
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="h-7 gap-1.5 text-xs"
          onClick={onOpenMajor}
          disabled={isPending}
          title="Consolidar baseline e bumpar MAJOR"
        >
          <Rocket className="size-3.5" />
          Publicar MAJOR
        </Button>
      </div>
    </div>
  );
}
