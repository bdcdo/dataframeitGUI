"use client";

import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  uploadDocuments,
  revalidateProjectDocuments,
  type DuplicateMatch,
  type UploadDoc,
  type UploadOptions,
} from "@/actions/documents";
import {
  MAX_CHUNK_BYTES,
  TEXT_CHANGE_WITH_RESPONSES_MESSAGE,
  buildDocs,
  buildUploadErrorMessage,
  buildUploadSuccessMessage,
  chunkByBytes,
  docBytes,
  uploadFailureMessage,
  remapDuplicateMapToChunk,
  type ColumnMapping,
} from "@/lib/upload-chunking";
import { fileLine, parseCsv, type ParsedCsv } from "@/lib/csv-file";
import {
  formatLines,
  planReplacement,
  rowsToImport,
  summarizeImport,
} from "@/lib/import-summary";
import { errorMessage } from "@/lib/utils";
import { checkDuplicatesInChunks } from "./document-upload-helpers";

// Re-exportado para não quebrar `import type { ColumnMapping } from
// "@/hooks/useDocumentUpload"` em MappingStep.tsx — a definição canônica
// agora vive em lib/upload-chunking.ts, junto de buildDocs (que a consome).
export type { ColumnMapping };

interface AnalysisResult {
  docs: UploadDoc[];
  duplicates: DuplicateMatch[];
  duplicatesWithResponses: number;
  respondedDuplicatesWithNewText: number;
  replacement: ReturnType<typeof planReplacement>;
  /** Linhas do arquivo que a substituição deixa de fora (ver planReplacement). */
  leftOutLines: number[];
}

// The upload flow is one discriminated `phase`: each variant carries exactly the
// data that state needs (analysis carries its result; uploading carries progress),
// so a state like "analysis without a result" is unrepresentable.
type UploadPhase =
  | { kind: "idle" }
  | { kind: "mapping" }
  | { kind: "checking" }
  | { kind: "analysis"; analysis: AnalysisResult }
  | { kind: "uploading"; current: number; total: number };

export function useDocumentUpload(projectId: string) {
  const [phase, setPhase] = useState<UploadPhase>({ kind: "idle" });
  const [csv, setCsv] = useState<ParsedCsv | null>(null);
  const [mapping, setMapping] = useState<ColumnMapping>({
    text: "",
    title: "",
    external_id: "",
  });
  const [importRepeated, setImportRepeated] = useState(true);
  const summary = useMemo(
    () => (csv && mapping.text ? summarizeImport(csv, mapping) : null),
    [csv, mapping],
  );

  // `loading` is derived, not stored: true exactly while a request is in flight
  // (checking/uploading), false in idle/mapping/analysis.
  const loading = phase.kind === "checking" || phase.kind === "uploading";

  const handleFile = useCallback(async (file: File) => {
    try {
      const parsed = await parseCsv(await file.arrayBuffer());
      if (parsed.warningLines.length > 0) {
        toast.warning(
          `Confira no arquivo: ${formatLines(parsed.warningLines)}, com aspas sem par ou número de colunas diferente do cabeçalho.`,
          { duration: Infinity, closeButton: true }
        );
      }
      setCsv(parsed);
      setMapping({ text: "", title: "", external_id: "" });
      setImportRepeated(true);
      setPhase({ kind: "mapping" });
    } catch (e) {
      // Sem sair da fase atual: a dropzone continua visível para nova tentativa.
      console.error("[useDocumentUpload] leitura do CSV falhou", e);
      toast.error(`Não foi possível ler o CSV: ${errorMessage(e)}`);
    }
  }, []);

  // `returnTo` is the phase to restore if the upload fails, so a failure on the
  // no-duplicates path lands back on mapping (retryable) instead of a blank panel.
  const doUpload = async (
    docs: UploadDoc[],
    returnTo: UploadPhase,
    options?: UploadOptions,
    // Bytes UTF-8 por doc já medidos pelo chamador (handleCheckAndUpload mede uma
    // vez no check de oversize); repassados a chunkByBytes para não re-encodar.
    sizes?: number[]
  ) => {
    setPhase({ kind: "uploading", current: 0, total: docs.length });

    // Hoisted out of the try so the catch can revalidate/report based on how many
    // docs landed before a failure (count-based, como o caminho de sucesso).
    let processed = 0;
    let totalInserted = 0;
    try {
      const chunks = chunkByBytes(docs, sizes);
      for (let ci = 0; ci < chunks.length; ci++) {
        const { items, startIndex } = chunks[ci];
        const endIndex = startIndex + items.length;
        const isLast = ci === chunks.length - 1;

        const localOptions = remapDuplicateMapToChunk(options, startIndex, endIndex);

        // Serial on purpose: progress is reported sequentially, and `isLast` is the
        // `revalidate` arg — true only on the last chunk revalidates the documents
        // cache once instead of once per chunk. Parallelizing would break both.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        const result = await uploadDocuments(
          projectId,
          items,
          isLast,
          localOptions
        );
        if (result.error) throw new Error(result.error);
        // `count` is the rows actually inserted this chunk (< items in
        // add_new_only, where duplicates are skipped server-side).
        totalInserted += result.count ?? 0;
        processed += items.length;
        setPhase({ kind: "uploading", current: processed, total: docs.length });
      }
      toast.success(buildUploadSuccessMessage(totalInserted, docs.length, options?.mode));
      setCsv(null);
      setPhase({ kind: "idle" });
    } catch (e) {
      console.error("[useDocumentUpload] doUpload falhou", e);
      const destructiveReplace =
        options?.mode === "replace_and_add" && !!options?.deleteResponses;
      // Revalida sempre que o banco pode ter mudado: algo entrou (totalInserted > 0)
      // ou um replace destrutivo já pode ter apagado responses/reviews mesmo sem
      // inserção. Guarda: revalidateProjectDocuments é Server Action e pode rejeitar
      // no transporte — sem o try, setPhase(returnTo) abaixo não rodaria (UI presa).
      if (totalInserted > 0 || destructiveReplace) {
        try {
          await revalidateProjectDocuments(projectId);
        } catch (revalErr) {
          console.error("[useDocumentUpload] revalidate no catch falhou", revalErr);
        }
      }
      toast.error(
        buildUploadErrorMessage({
          totalInserted,
          totalDocs: docs.length,
          mode: options?.mode,
          deleteResponses: options?.deleteResponses,
          error: e,
        })
      );
      setPhase(returnTo);
    }
  };

  const handleCheckAndUpload = async () => {
    const rowIndexes = summary ? rowsToImport(summary, importRepeated) : [];
    const docs = csv
      ? buildDocs({ ...csv, rows: rowIndexes.map((i) => csv.rows[i]) }, mapping)
      : [];
    if (docs.length === 0) {
      toast.error("Nenhum documento válido encontrado");
      return;
    }

    // Mede os bytes UTF-8 do doc serializado completo (inclui metadata) uma única
    // vez: reusado no check de oversize e repassado a chunkByBytes (via doUpload)
    // para não re-encodar. Medir só o texto subestimaria o payload real (a linha
    // original preservada quase dobra o tamanho por doc — ver docBytes).
    const sizes = docs.map(docBytes);

    // Fail early if a single doc exceeds the per-chunk byte budget — chunking can't rescue it.
    const oversizeIdx = sizes.findIndex((b) => b > MAX_CHUNK_BYTES);
    if (oversizeIdx !== -1) {
      const sizeMb = (sizes[oversizeIdx] / 1_000_000).toFixed(2);
      const limitMb = (MAX_CHUNK_BYTES / 1_000_000).toFixed(1);
      toast.error(
        `Documento na linha ${fileLine(rowIndexes[oversizeIdx])} tem ${sizeMb} MB, acima do limite de ${limitMb} MB por documento. Remova-o ou divida o texto antes de importar.`
      );
      return;
    }

    setPhase({ kind: "checking" });

    try {
      const { duplicates, duplicatesWithResponses, respondedDuplicatesWithNewText } =
        await checkDuplicatesInChunks(projectId, docs);

      if (duplicates.length === 0) {
        // No duplicates — upload directly; a failure returns to mapping.
        await doUpload(docs, { kind: "mapping" }, undefined, sizes);
      } else {
        // Has duplicates — show analysis panel.
        const replacement = planReplacement(docs, duplicates);
        setPhase({
          kind: "analysis",
          analysis: {
            docs,
            duplicates,
            duplicatesWithResponses,
            respondedDuplicatesWithNewText,
            replacement,
            leftOutLines: replacement.leftOut.map((i) => fileLine(rowIndexes[i])),
          },
        });
      }
    } catch (e) {
      console.error("[useDocumentUpload] handleCheckAndUpload falhou", e);
      toast.error(uploadFailureMessage(e, "Erro ao verificar duplicatas"));
      setPhase({ kind: "mapping" });
    }
  };

  // The three analysis actions return to the analysis panel on a failed upload.
  const handleImportNewOnly = () => {
    if (phase.kind !== "analysis") return;
    const { analysis } = phase;
    void doUpload(analysis.docs, phase, {
      mode: "add_new_only",
      duplicateMap: analysis.duplicates,
    });
  };

  const handleReplaceAndImport = (deleteResponses: boolean) => {
    if (phase.kind !== "analysis") return;
    const { analysis } = phase;
    // Pré-checagem só de leitura: o banco recusaria esse envio na guarda de
    // replace_and_add_documents, mas por chunk. Se a recusa caísse num chunk
    // posterior, os anteriores já estariam gravados, e o novo envio com
    // "apagar" reenviaria o CSV inteiro, duplicando os documentos novos sem
    // external_id. Recusando aqui, nada é gravado. A guarda do banco segue
    // sendo a autoridade (text_hash NULL escapa desta conta).
    if (!deleteResponses && analysis.respondedDuplicatesWithNewText > 0) {
      // A mensagem é longa (explica o motivo e os dois caminhos) e some no
      // tempo padrão do sonner antes de ser lida: fica até o usuário fechar.
      toast.error(TEXT_CHANGE_WITH_RESPONSES_MESSAGE, {
        duration: Infinity,
        closeButton: true,
      });
      return;
    }
    void doUpload(analysis.replacement.docs, phase, {
      mode: "replace_and_add",
      duplicateMap: analysis.replacement.duplicates,
      deleteResponses,
    });
  };

  const handleImportAll = () => {
    if (phase.kind !== "analysis") return;
    const { analysis } = phase;
    void doUpload(analysis.docs, phase, { mode: "add_all" });
  };

  const cancelAnalysis = () => setPhase({ kind: "mapping" });

  return {
    phase,
    csv,
    mapping,
    setMapping,
    summary,
    importRepeated,
    setImportRepeated,
    loading,
    handleFile,
    handleCheckAndUpload,
    handleImportNewOnly,
    handleReplaceAndImport,
    handleImportAll,
    cancelAnalysis,
  };
}
