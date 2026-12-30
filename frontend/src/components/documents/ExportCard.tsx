"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Label } from "@/components/ui/label";
import { Download, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { ExportOption } from "@/components/documents/ExportOption";
import { SplitCellsNote } from "@/components/documents/SplitCellsNote";
import { WarningNote } from "@/components/shared/WarningNote";
import { getExportDataset } from "@/actions/export";
import { formatDateForFilename } from "@/lib/date-format";
import { downloadBlob } from "@/lib/browser/download-blob";
import type { ExportDataset, ExportSheet } from "@/lib/export/assemble";
import { fitSheetToExcel, type FittedSheet } from "@/lib/export/xlsx-cell-limit";

// BOM + escaping manual herdados do antigo ExportPanel (comportamento validado
// em produção): garante acentuação correta ao abrir o CSV no Excel.
function escapeCsvField(val: string): string {
  if (/^\s*[=+@-]|^[\t\r\n]/u.test(val) && !/^[+-]?\d+(\.\d+)?$/u.test(val)) val = "'" + val;
  if (val.includes(",") || val.includes('"') || val.includes("\n")) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

function buildCsv(sheet: ExportSheet): string {
  const bom = "﻿"; // BOM: força o Excel a ler o CSV como UTF-8 (acentos).
  const headerLine = sheet.headers.map(escapeCsvField).join(",");
  const dataLines = sheet.rows.map((row) => row.map(escapeCsvField).join(","));
  return bom + [headerLine, ...dataLines].join("\n");
}

// As abas do XLSX que têm linhas, já dentro do limite de célula do Excel. Sem
// documento não há download, então Documentos está sempre entre elas.
function xlsxSheets(data: ExportDataset): Array<FittedSheet & { name: string }> {
  const sheets: Array<[string, ExportSheet]> = [
    ["Documentos", data.documents],
    ["Respostas", data.responses],
    ["Gabarito", data.verdicts],
    ["Pendências", data.pending],
    ["Só LLM", data.llmOnly],
  ];
  return sheets
    .filter(([, sheet]) => sheet.rows.length > 0)
    .map(([name, sheet]) => ({ name, ...fitSheetToExcel(sheet) }));
}

// Monta o XLSX com exceljs (import dinâmico — pesado, lazy).
async function buildXlsxBlob(data: ExportDataset): Promise<Blob> {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  for (const { name, sheet } of xlsxSheets(data)) {
    const ws = wb.addWorksheet(name);
    ws.addRow(sheet.headers);
    ws.addRows(sheet.rows);
  }
  const buffer = await wb.xlsx.writeBuffer();
  return new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}

const PREVIEW_LIMIT = 10;

type ExportFormat = "csv" | "xlsx";

// Controles do card: seletor de formato + botões "Gerar prévia"/"Baixar".
function ExportControls({
  format,
  onFormatChange,
  loading,
  hasDataset,
  isEmpty,
  onPreview,
  onDownload,
}: {
  format: ExportFormat;
  onFormatChange: (f: ExportFormat) => void;
  loading: boolean;
  hasDataset: boolean;
  isEmpty: boolean;
  onPreview: () => void;
  onDownload: () => void;
}) {
  return (
    <div className="flex flex-wrap items-end gap-6">
      <div className="space-y-2">
        <p className="text-sm font-medium">Formato</p>
        <RadioGroup
          value={format}
          onValueChange={(v) => onFormatChange(v as ExportFormat)}
          className="flex gap-4"
        >
          <div className="flex items-center gap-1.5">
            <RadioGroupItem value="csv" id="export-fmt-csv" />
            <Label htmlFor="export-fmt-csv" className="text-sm">
              CSV
            </Label>
          </div>
          <div className="flex items-center gap-1.5">
            <RadioGroupItem value="xlsx" id="export-fmt-xlsx" />
            <Label htmlFor="export-fmt-xlsx" className="text-sm">
              XLSX
            </Label>
          </div>
        </RadioGroup>
      </div>

      <div className="flex gap-2">
        {!hasDataset && (
          <Button variant="outline" onClick={onPreview} disabled={loading}>
            {loading && <Loader2 className="mr-1.5 size-4 animate-spin" />}
            Gerar prévia
          </Button>
        )}
        <Button
          onClick={onDownload}
          disabled={loading || isEmpty}
          className="bg-brand text-brand-foreground hover:bg-brand/90"
        >
          {loading ? (
            <Loader2 className="mr-1.5 size-4 animate-spin" />
          ) : (
            <Download className="mr-1.5 size-4" />
          )}
          Baixar {format.toUpperCase()}
        </Button>
      </div>
    </div>
  );
}

// Tabela de prévia estática (read-only): renderiza os primeiros `limit` registros
// da visão unificada. Extraída para manter o ExportCard enxuto.
function PreviewTable({ sheet, limit }: { sheet: ExportSheet; limit: number }) {
  const preview = sheet.rows.slice(0, limit);
  return (
    <div>
      <p className="mb-2 text-sm font-medium">
        Prévia ({sheet.rows.length} linha{sheet.rows.length !== 1 ? "s" : ""})
      </p>
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b">
              {sheet.headers.map((h) => (
                <th
                  key={h}
                  className="px-2 py-1.5 text-left font-medium whitespace-nowrap text-muted-foreground"
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {/* Prévia estática read-only (slice das linhas): nunca reordena/
                filtra/edita, e as linhas são string[] sem id estável — o índice
                é a chave idiomática correta aqui. */}
            {preview.map((row, i) => (
              // react-doctor-disable-next-line react-doctor/no-array-index-as-key
              <tr key={i} className="border-b last:border-0">
                {row.map((cell, j) => (
                  // react-doctor-disable-next-line react-doctor/no-array-index-as-key
                  <td
                    key={j}
                    className="max-w-48 truncate px-2 py-1.5 whitespace-nowrap"
                    title={cell}
                  >
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
            {sheet.rows.length > limit && (
              <tr>
                <td
                  colSpan={sheet.headers.length}
                  className="px-2 py-1.5 text-center text-muted-foreground"
                >
                  ... e mais {sheet.rows.length - limit} linhas
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DivergenceNote({ count }: { count: number }) {
  return (
    <WarningNote>
      {count === 1
        ? "1 célula do Gabarito tem vereditos divergentes."
        : `${count} células do Gabarito têm vereditos divergentes.`}{" "}
      O arquivo traz o do coordenador e, entre revisores do mesmo papel, o mais recente. Os demais estão na coluna
      “vereditos_divergentes”.
    </WarningNote>
  );
}

export function ExportCard({ projectId }: { projectId: string }) {
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [fillFromLlm, setFillFromLlm] = useState(false);
  const [includeDrafts, setIncludeDrafts] = useState(false);
  const [dataset, setDataset] = useState<ExportDataset | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const splitCells = useMemo(
    () =>
      dataset && format === "xlsx"
        ? xlsxSheets(dataset).reduce((total, sheet) => total + sheet.splitCells, 0)
        : 0,
    [dataset, format],
  );

  // Busca o dataset SÓ em interação explícita — nunca no mount — para a página
  // Documentos não pagar o custo (metadata + respostas) em toda visita.
  const loadDataset = async (): Promise<ExportDataset | null> => {
    setLoading(true);
    setError(null);
    try {
      const result = await getExportDataset(projectId, { fillFromLlm, includeDrafts });
      if ("error" in result) {
        setError(result.error);
        return null;
      }
      setDataset(result);
      return result;
    } catch {
      setError("Não foi possível carregar os dados de exportação.");
      return null;
    } finally {
      setLoading(false);
    }
  };

  const doDownload = async (data: ExportDataset) => {
    const timestamp = formatDateForFilename(new Date());
    const base = `${data.projectName}-completo-${timestamp}`;
    if (format === "csv") {
      const blob = new Blob([buildCsv(data.csv)], {
        type: "text/csv;charset=utf-8",
      });
      downloadBlob(blob, `${base}.csv`);
      return;
    }
    const blob = await buildXlsxBlob(data);
    downloadBlob(blob, `${base}.xlsx`);
  };

  // Uma decisão em outra aba pode ter tornado a prévia obsoleta.
  const handleDownload = async () => {
    const data = await loadDataset();
    if (!data) return;
    // Guarda o clique em base vazia (baixar sem prévia num projeto sem
    // documentos): evita gerar um arquivo só com cabeçalhos.
    if (data.csv.rows.length === 0) {
      toast.info("Nenhum documento para exportar.");
      return;
    }
    try {
      await doDownload(data);
    } catch {
      toast.error("Não foi possível gerar o arquivo de exportação.");
    }
  };

  const isEmpty = dataset !== null && dataset.csv.rows.length === 0;

  // A prévia foi montada com a outra opção.
  const toggleOption = (set: (checked: boolean) => void) => (checked: boolean) => {
    set(checked);
    setDataset(null);
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Exportar documentos</CardTitle>
        <p className="text-sm text-muted-foreground">
          Baixa o conjunto completo — documentos, respostas individuais e
          gabarito — com as colunas originais de cada documento.
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        <ExportControls
          format={format}
          onFormatChange={setFormat}
          loading={loading}
          hasDataset={dataset !== null}
          isEmpty={isEmpty}
          onPreview={() => void loadDataset()}
          onDownload={() => void handleDownload()}
        />

        <ExportOption
          id="export-fill-from-llm"
          label="Preencher com o LLM onde nenhum pesquisador respondeu"
          help={"As células preenchidas pelo LLM saem marcadas na coluna \"origem_gabarito\", e a lista delas vai na aba \"Só LLM\" do XLSX. Elas não servem para medir o LLM."}
          checked={fillFromLlm}
          disabled={loading}
          onCheckedChange={toggleOption(setFillFromLlm)}
        />

        <ExportOption
          id="export-include-drafts"
          label="Incluir rascunhos"
          help={"Rascunho é resposta não entregue, e a Comparação não o considera. Desmarcado, ele não conta no Gabarito nem nas Pendências. Nas respostas individuais ele sempre aparece, marcado na coluna \"rascunho\"."}
          checked={includeDrafts}
          disabled={loading}
          onCheckedChange={toggleOption(setIncludeDrafts)}
        />

        {error && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}

        {isEmpty && (
          <p className="text-sm text-muted-foreground">
            Nenhum documento para exportar.
          </p>
        )}

        {dataset !== null && dataset.divergentCells > 0 && (
          <DivergenceNote count={dataset.divergentCells} />
        )}

        <SplitCellsNote count={splitCells} />

        {dataset !== null && !isEmpty && (
          <PreviewTable sheet={dataset.csv} limit={PREVIEW_LIMIT} />
        )}
      </CardContent>
    </Card>
  );
}
