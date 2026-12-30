"use client";

import { useId } from "react";
import {
  formatLines,
  formatRepeated,
  rowsToImport,
  type ImportSummary,
} from "@/lib/import-summary";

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
  const radioName = useId();
  const { totalLines, withoutText, repeatedIds, repeatedTexts } = summary;
  const importCount = rowsToImport(summary, importRepeated).length;
  const hasNotes = withoutText.length + repeatedIds.length + repeatedTexts.length > 0;

  return (
    <div className="space-y-2 rounded-md border p-3 text-sm">
      <p role="status">
        <span className="font-medium">
          {importCount} de {totalLines} {totalLines === 1 ? "linha" : "linhas"}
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
        <fieldset className="space-y-1">
          <legend className="font-medium">Linhas com texto repetido</legend>
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="radio"
              name={radioName}
              checked={importRepeated}
              onChange={() => onImportRepeatedChange(true)}
            />
            Importar todas
          </label>
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="radio"
              name={radioName}
              checked={!importRepeated}
              onChange={() => onImportRepeatedChange(false)}
            />
            Importar só a primeira de cada texto
          </label>
        </fieldset>
      )}
      {hasNotes && (
        <p className="text-xs text-muted-foreground">
          Numeração da planilha: a linha 1 é o cabeçalho.
        </p>
      )}
    </div>
  );
}
