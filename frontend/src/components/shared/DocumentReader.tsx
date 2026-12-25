"use client";

import { useMemo, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import { ExternalLink } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  readDocumentView,
  subscribeDocumentView,
  writeDocumentView,
  type DocumentView,
} from "@/lib/browser/document-view";
import { normalizeExtractedText } from "@/lib/document-text";

const ReactMarkdown = dynamic(() => import("react-markdown"), {
  ssr: false,
  loading: () => <div className="h-32 animate-pulse rounded bg-muted" />,
});

interface DocumentReaderProps {
  text: string;
  /** Endereço do PDF original (`documentPdfUrl`); null = documento só de texto. */
  pdfUrl: string | null;
}

export function DocumentReader({ text, pdfUrl }: DocumentReaderProps) {
  return pdfUrl ? <PdfOrText text={text} pdfUrl={pdfUrl} /> : <TextReader text={text} />;
}

function TextReader({ text }: { text: string }) {
  const normalized = useMemo(() => normalizeExtractedText(text), [text]);

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="prose prose-sm dark:prose-invert max-w-3xl break-words">
        <ReactMarkdown>{normalized}</ReactMarkdown>
      </div>
    </div>
  );
}

function PdfOrText({ text, pdfUrl }: { text: string; pdfUrl: string }) {
  const preferred = useSyncExternalStore<DocumentView>(
    subscribeDocumentView,
    readDocumentView,
    () => "pdf",
  );
  const hasText = text.trim() !== "";

  return (
    <Tabs
      value={hasText ? preferred : "pdf"}
      onValueChange={(view) => writeDocumentView(view as DocumentView)}
      className="h-full gap-0"
    >
      <div className="flex shrink-0 items-center gap-3 border-b px-3 py-1">
        <TabsList aria-label="Formato do documento" className="group-data-[orientation=horizontal]/tabs:h-7">
          <TabsTrigger value="pdf" className="text-xs">PDF</TabsTrigger>
          <TabsTrigger value="text" className="text-xs" disabled={!hasText}>Texto</TabsTrigger>
        </TabsList>
        {!hasText && (
          <span className="text-xs text-muted-foreground">Este PDF não tem texto extraído.</span>
        )}
        <a
          href={pdfUrl}
          target="_blank"
          rel="noreferrer"
          className="ml-auto inline-flex items-center gap-1 rounded text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          Abrir PDF em nova aba
          <ExternalLink className="size-3" aria-hidden />
        </a>
      </div>
      {/* O PDF fica montado ao ir para o texto, para voltar na mesma página. O
          `lazy` evita baixá-lo enquanto a pessoa só lê o texto. A `key` recria o
          iframe ao trocar de documento: mudar o `src` empilharia uma entrada no
          histórico, e o Voltar do navegador passaria a voltar PDFs. Sem
          `sandbox`, que impede o leitor de PDF do Chrome de abrir; o envio assinado
          só aceita `application/pdf`, e o arquivo vem de outra origem. */}
      <TabsContent value="pdf" forceMount className="min-h-0 data-[state=inactive]:hidden">
        {/* react-doctor-disable-next-line react-doctor/iframe-missing-sandbox */}
        <iframe
          key={pdfUrl}
          src={pdfUrl}
          title="PDF do documento"
          loading="lazy"
          className="size-full border-0"
        />
      </TabsContent>
      <TabsContent value="text" className="min-h-0">
        <TextReader text={text} />
      </TabsContent>
    </Tabs>
  );
}
