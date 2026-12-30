"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getDocumentText } from "@/actions/documents";

const NOT_FOUND = "(Documento não encontrado)";
const LOAD_ERROR = "(Erro ao carregar o documento)";

type LoadedDocument = { text: string; pdfUrl: string | null };
type DocumentCache = { entries: Record<string, LoadedDocument>; order: string[] };

/** O cache com o documento `id`, despejando os mais antigos acima do teto, menos o aberto. */
function withDocument(
  cache: DocumentCache,
  id: string,
  loaded: LoadedDocument,
  openId: string,
  maxEntries: number | undefined,
): DocumentCache {
  const entries = { ...cache.entries, [id]: loaded };
  const order = cache.order.includes(id) ? cache.order : [...cache.order, id];
  if (!maxEntries || order.length <= maxEntries) return { entries, order };
  const evicted = new Set(
    order.filter((k) => k !== openId && k !== id).slice(0, order.length - maxEntries),
  );
  for (const k of evicted) delete entries[k];
  return { entries, order: order.filter((k) => !evicted.has(k)) };
}

/** O que a tela mostra do documento aberto, derivado do cache e das falhas. */
function documentState(
  documentId: string | null | undefined,
  cache: DocumentCache,
  failed: Record<string, true>,
): { text: string | undefined; pdfUrl: string | null; loading: boolean; error: boolean } {
  if (!documentId) return { text: undefined, pdfUrl: null, loading: false, error: false };
  if (documentId in cache.entries) return { ...cache.entries[documentId], loading: false, error: false };
  const error = documentId in failed;
  return { text: error ? LOAD_ERROR : undefined, pdfUrl: null, loading: !error, error };
}

/**
 * Lazy-load do texto de um documento e do endereço do PDF, quando há, com cache por id e flag `loading`.
 *
 * O `loading` é derivado (`!!documentId && !(documentId in cache) && !(documentId
 * in failed)`) em vez de guardado num `useState` — isso elimina o `setState`
 * síncrono no effect que antes exigia `eslint-disable
 * react-hooks/set-state-in-effect`. Os `setCache`/`setFailed` ficam no
 * `.then`/`.catch` (assíncrono), que a regra não sinaliza. O `cache` entra nas
 * deps do effect com um early-return (`documentId in cache`), dispensando o
 * `eslint-disable react-hooks/exhaustive-deps`.
 *
 * Sucesso/inexistência são memoizados em `cache` (resultados estáveis). Já o
 * erro de fetch vai para um mapa `failed` SEPARADO, fora da guarda do effect
 * (`documentId in cache`): assim ele destrava o `loading` e mostra `LOAD_ERROR`
 * (distinto de `NOT_FOUND`), mas NÃO envenena o cache — reabrir/renavegar para o
 * mesmo doc dispara nova tentativa (erro transitório, ex.: blip de rede, se
 * recupera). `setFailed` não está nas deps, então registrar a falha não
 * re-dispara o effect (sem loop de refetch); só uma troca de `documentId`/`cache`
 * o faz.
 *
 * Além do auto-retry ao renavegar, o hook expõe `error` + `retry()` para o caso
 * de o usuário ficar parado no doc que falhou: `retry()` limpa a marca em
 * `failed` (setState num event handler, não no effect — react-doctor-limpo) e
 * re-busca imperativamente. Limpar `failed` destrava o `loading`, então a
 * re-tentativa manual exibe o skeleton (em vez do erro antigo) enquanto a busca
 * está em voo. O refetch é imperativo de propósito: `failed` não está nas deps
 * do effect, então só limpar a marca não re-dispararia a busca.
 *
 * Cobre os consumidores do texto de documento: `DocumentPreview`,
 * `CommentsSplitView`, `MyVerdictsView` e o modo Atribuídos da tela Codificar.
 *
 * `maxEntries` (opt-in) limita o cache por despejo FIFO — mesma razão do
 * `MAX_CACHED_DOCS` de `useDocumentForCoding`: sem teto, o cache reteria o
 * texto integral de todo doc visitado pelo tempo de vida do componente. Quem
 * abre um documento por vez (preview, veredito) não precisa; quem percorre uma
 * fila deve passar um teto.
 *
 * `nextDocumentId` (opt-in) é o documento que a pessoa deve abrir em seguida. O
 * texto dele é buscado depois do aberto, e a troca deixa de esperar o servidor:
 * o Next enfileira a busca atrás da navegação do `?doc=`, então sem isto cada
 * troca esperava as duas. A falha dessa busca é silenciosa enquanto
 * ele não é aberto, e abri-lo depois dela busca de novo.
 */
export function useDocumentText(
  projectId: string,
  documentId: string | null | undefined,
  maxEntries?: number,
  nextDocumentId?: string | null,
): {
  text: string | undefined;
  pdfUrl: string | null;
  loading: boolean;
  error: boolean;
  retry: () => void;
} {
  // `order` acompanha `entries` para o despejo FIFO quando há `maxEntries`.
  // Reabrir uma chave já em cache NÃO renova sua posição — não é LRU por
  // acesso, que exigiria escrita em tempo de render. O custo é um eventual
  // refetch de chave reaberta após despejo; o ganho é o heap limitado.
  const [cache, setCache] = useState<DocumentCache>({ entries: {}, order: [] });
  const [failed, setFailed] = useState<Record<string, true>>({});

  // Buscas em voo por id: abrir o documento que já está sendo adiantado
  // aproveita a mesma busca.
  const inFlight = useRef(new Map<string, ReturnType<typeof getDocumentText>>());

  // Busca compartilhada pelos effects (documento aberto e seguinte) e pelo
  // `retry()` manual. O setState fica no `.then`/`.catch` (assíncrono), que a
  // regra `set-state-in-effect` não sinaliza. Retorna o cleanup de cancelamento.
  // `openId` é o documento aberto, que o despejo não pode tirar da tela.
  const fetchText = useCallback(
    (id: string, openId: string) => {
      let cancelled = false;
      let request = inFlight.current.get(id);
      if (!request) {
        const started = getDocumentText(projectId, id).finally(() => inFlight.current.delete(id));
        inFlight.current.set(id, started);
        request = started;
      }
      request
        .then((result) => {
          if (cancelled) return;
          const loaded = { text: result?.text ?? NOT_FOUND, pdfUrl: result?.pdfUrl ?? null };
          setCache((prev) => withDocument(prev, id, loaded, openId, maxEntries));
        })
        .catch(() => {
          if (cancelled || id !== openId) return;
          setFailed((prev) => ({ ...prev, [id]: true }));
        });
      return () => {
        cancelled = true;
      };
    },
    [projectId, maxEntries],
  );

  useEffect(() => {
    if (!documentId || documentId in cache.entries) return;
    return fetchText(documentId, documentId);
  }, [documentId, cache, fetchText]);

  const nextToFetch =
    documentId && documentId in cache.entries && nextDocumentId && !(nextDocumentId in cache.entries)
      ? nextDocumentId
      : null;
  useEffect(() => {
    if (!documentId || !nextToFetch) return;
    return fetchText(nextToFetch, documentId);
  }, [documentId, nextToFetch, fetchText]);

  const retry = useCallback(() => {
    if (!documentId) return;
    // Limpa a marca de falha (no handler) para destravar o skeleton e re-busca.
    setFailed((prev) => {
      if (!(documentId in prev)) return prev;
      const rest = { ...prev };
      delete rest[documentId];
      return rest;
    });
    fetchText(documentId, documentId);
  }, [documentId, fetchText]);

  return { ...documentState(documentId, cache, failed), retry };
}
