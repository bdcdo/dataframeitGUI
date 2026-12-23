"use client";

import { Card, CardContent } from "@/components/ui/card";

interface FileDropzoneProps {
  prompt: string;
  /** Nome acessível do campo de arquivo. */
  label: string;
  accept: string;
  multiple?: boolean;
  disabled?: boolean;
  onFiles: (files: File[]) => void;
}

export function FileDropzone({ prompt, label, accept, multiple, disabled, onFiles }: FileDropzoneProps) {
  return (
    <Card
      onDragOver={(event) => {
        // Sempre cancelado: solto na página, o arquivo abriria no lugar dela.
        event.preventDefault();
        if (disabled) event.dataTransfer.dropEffect = "none";
      }}
      onDrop={(event) => {
        event.preventDefault();
        if (!disabled) onFiles([...event.dataTransfer.files]);
      }}
      className="border-dashed"
    >
      <CardContent className="flex flex-col items-center gap-2 py-8">
        <p className="text-sm text-muted-foreground">{prompt}</p>
        <input
          type="file"
          accept={accept}
          multiple={multiple}
          disabled={disabled}
          aria-label={label}
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            // Sem limpar, escolher de novo o arquivo que falhou não dispara nada.
            event.target.value = "";
            onFiles(files);
          }}
          className="text-sm"
        />
      </CardContent>
    </Card>
  );
}
