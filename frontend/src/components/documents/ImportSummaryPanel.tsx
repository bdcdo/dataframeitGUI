"use client";

import { useId } from "react";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  formatLines,
  formatRepeated,
  type ImportSummary,
} from "@/lib/import-summary";
import { plural } from "@/lib/utils";

interface ImportSummaryPanelProps {
  summary: ImportSummary;
  importRepeated: boolean;
  onImportRepeatedChange: (importRepeated: boolean) => void;
}

export function ImportSummaryPanel({
  summary,
  importRepeated,
  onImportRepeatedChange,
}: ImportSummaryPanelProps) {
  const id = useId();
  const { totalLines, withoutText, repeatedIds, repeatedTexts } = summary;
  const importCount = summary.rowsToImport.length;
  const hasNotes = withoutText.length + repeatedIds.length + repeatedTexts.length > 0;

  return (
    <div className="space-y-2 rounded-md border p-3 text-sm">
      <p role="status">
        <span className="font-medium">
          {importCount} de {plural(totalLines, "linha", "linhas")}
        </span>{" "}
        para importar.
      </p>
      {hasNotes && (
        <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
          {withoutText.length > 0 && (
            <li>
              {withoutText.length} sem texto, fora da importação: {formatLines(withoutText)}.
            </li>
          )}
          {repeatedIds.length > 0 && (
            <li>
              {repeatedIds.length} com ID externo repetido no arquivo, fora da importação (só a
              primeira entra): {formatRepeated(repeatedIds)}.
            </li>
          )}
          {repeatedTexts.length > 0 && (
            <li>
              {repeatedTexts.length} com texto repetido no arquivo: {formatRepeated(repeatedTexts)}.
            </li>
          )}
        </ul>
      )}
      {repeatedTexts.length > 0 && (
        <div className="space-y-1.5">
          <p id={`${id}-legend`} className="font-medium">
            Linhas com texto repetido
          </p>
          <RadioGroup
            aria-labelledby={`${id}-legend`}
            className="gap-1.5"
            value={importRepeated ? "all" : "first"}
            onValueChange={(value) => onImportRepeatedChange(value === "all")}
          >
            <div className="flex items-center gap-2">
              <RadioGroupItem value="all" id={`${id}-all`} />
              <Label htmlFor={`${id}-all`} className="font-normal">
                Importar todas
              </Label>
            </div>
            <div className="flex items-center gap-2">
              <RadioGroupItem value="first" id={`${id}-first`} />
              <Label htmlFor={`${id}-first`} className="font-normal">
                Importar só a primeira de cada texto
              </Label>
            </div>
          </RadioGroup>
        </div>
      )}
      {hasNotes && (
        <p className="text-xs text-muted-foreground">
          Numeração da planilha: a linha 1 é o cabeçalho.
        </p>
      )}
    </div>
  );
}
