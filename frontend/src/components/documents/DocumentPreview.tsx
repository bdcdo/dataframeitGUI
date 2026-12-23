"use client";

import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { DocumentReader } from "@/components/shared/DocumentReader";
import { cn } from "@/lib/utils";
import { useDocumentText } from "@/hooks/useDocumentText";

interface DocumentPreviewProps {
  documentId: string | null;
  title: string;
  open: boolean;
  onClose: () => void;
  /** projectId do documento — usado pelo fetch de texto via `getDocumentText`. */
  projectId: string;
}

export function DocumentPreview({
  documentId,
  title,
  open,
  onClose,
  projectId,
}: DocumentPreviewProps) {
  const { text, pdfUrl, loading, error, retry } = useDocumentText(
    projectId,
    open ? documentId : null,
  );

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        className={cn("max-h-[80vh] overflow-y-auto", pdfUrl ? "sm:max-w-5xl" : "max-w-2xl")}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {loading ? (
          <div className="space-y-2">
            <div className="h-4 w-full animate-pulse rounded bg-muted" />
            <div className="h-4 w-3/4 animate-pulse rounded bg-muted" />
            <div className="h-4 w-1/2 animate-pulse rounded bg-muted" />
          </div>
        ) : error ? (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{text}</p>
            <Button variant="outline" size="sm" onClick={retry}>
              Tentar novamente
            </Button>
          </div>
        ) : pdfUrl ? (
          <div className="h-[65vh] overflow-hidden rounded border">
            <DocumentReader text={text ?? ""} pdfUrl={pdfUrl} />
          </div>
        ) : (
          <div className="whitespace-pre-wrap text-sm leading-relaxed">
            {text}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
