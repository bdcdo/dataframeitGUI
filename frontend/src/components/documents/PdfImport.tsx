"use client";

import { Card, CardContent } from "@/components/ui/card";
import { usePdfImport, type PdfImportResult } from "@/hooks/usePdfImport";
import { MAX_PDF_BYTES } from "@/lib/document-pdf";

// Só o que pede atenção vira lista; o que entrou inteiro fica na contagem.
const GROUPS = [
  {
    outcome: "failed",
    title: (count: number) => `${count} não importado(s)`,
    note: null,
  },
  {
    outcome: "without-text",
    title: (count: number) => `${count} importado(s) sem texto`,
    note: "O PDF não tem texto para extrair (costuma ser digitalização). As pessoas podem codificá-lo, mas o LLM vai pulá-lo.",
  },
  {
    outcome: "duplicate",
    title: (count: number) => `${count} ignorado(s): o mesmo arquivo já está no projeto`,
    note: null,
  },
] as const;

function PdfImportReport({ results }: { results: PdfImportResult[] }) {
  const imported = results.filter(
    ({ outcome }) => outcome === "imported" || outcome === "without-text",
  ).length;
  return (
    <div className="space-y-3 text-sm">
      <p className="font-medium">
        {imported} de {results.length} PDF(s) importado(s).
      </p>
      {GROUPS.map(({ outcome, title, note }) => {
        const files = results.filter((result) => result.outcome === outcome);
        if (files.length === 0) return null;
        return (
          <section key={outcome} className="space-y-1">
            <h3 className="font-medium">{title(files.length)}</h3>
            {note && <p className="text-muted-foreground">{note}</p>}
            <ul className="max-h-40 list-disc overflow-y-auto pl-5">
              {files.map(({ fileName, reason }, index) => (
                // Dois arquivos do lote podem ter o mesmo nome, e a lista não muda.
                // react-doctor-disable-next-line react-doctor/no-array-index-as-key
                <li key={`${index}:${fileName}`} className="break-words">
                  {fileName}
                  {reason && <span className="text-muted-foreground"> — {reason}</span>}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

export function PdfImport({ projectId }: { projectId: string }) {
  const { state, importFiles } = usePdfImport(projectId);
  const importing = state.kind === "importing";

  return (
    <div className="space-y-4">
      <Card
        onDragOver={(event) => {
          // Sempre cancelado: solto na página, o PDF abriria no lugar dela.
          event.preventDefault();
          if (importing) event.dataTransfer.dropEffect = "none";
        }}
        onDrop={(event) => {
          event.preventDefault();
          void importFiles([...event.dataTransfer.files]);
        }}
        className="border-dashed"
      >
        <CardContent className="flex flex-col items-center gap-2 py-8">
          <p className="text-sm text-muted-foreground">
            {importing
              ? "Espere esta importação terminar para enviar mais PDFs."
              : `Arraste PDFs ou clique para selecionar (até ${MAX_PDF_BYTES / 1024 / 1024} MB cada)`}
          </p>
          <input
            type="file"
            accept=".pdf,application/pdf"
            multiple
            disabled={importing}
            aria-label="Selecionar arquivos PDF"
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              // Sem limpar, escolher de novo o arquivo que falhou não dispara nada.
              event.target.value = "";
              void importFiles(files);
            }}
            className="text-sm"
          />
        </CardContent>
      </Card>

      <div role="status">
        {state.kind === "importing" && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <div className="size-4 animate-spin rounded-full border-2 border-brand border-t-transparent" />
            Importando PDFs: {state.done} de {state.total}. Mantenha esta página aberta.
          </div>
        )}
        {state.kind === "finished" && <PdfImportReport results={state.results} />}
      </div>
    </div>
  );
}
