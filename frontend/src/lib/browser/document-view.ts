/** Em que formato a pessoa lê o documento que tem PDF e texto. */
export type DocumentView = "pdf" | "text";

const STORAGE_KEY = "document-view";
const listeners = new Set<() => void>();

// Vale quando o navegador nega o armazenamento: a escolha dura até recarregar.
let current: DocumentView | null = null;

export function readDocumentView(): DocumentView {
  if (current) return current;
  try {
    current = window.localStorage.getItem(STORAGE_KEY) === "text" ? "text" : "pdf";
  } catch {
    current = "pdf";
  }
  return current;
}

export function writeDocumentView(view: DocumentView): void {
  current = view;
  try {
    window.localStorage.setItem(STORAGE_KEY, view);
  } catch {
    // Só a lembrança entre sessões se perde.
  }
  for (const listener of listeners) listener();
}

export function subscribeDocumentView(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
