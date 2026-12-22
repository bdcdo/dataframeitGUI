// Ordem de exibição dos documentos de um projeto. As leituras vêm pelo cursor
// (`fetchAllAfterId`), na ordem da PK, que é aleatória; quem mostra a lista
// ordena aqui.
//
// Os documentos de um mesmo envio entram num INSERT só e têm o mesmo
// `created_at`: sem o identificador do CSV no desempate, um envio inteiro
// apareceria embaralhado.
interface OrderedDocument {
  id: string;
  created_at: string;
  external_id: string | null;
  title: string | null;
}

// Um só collator: com locale e opções, `localeCompare` monta um por chamada.
export const documentCollator = new Intl.Collator("pt-BR", { numeric: true });

export function byUploadOrder(a: OrderedDocument, b: OrderedDocument): number {
  return (
    Date.parse(a.created_at) - Date.parse(b.created_at) ||
    documentCollator.compare(a.external_id ?? a.title ?? "", b.external_id ?? b.title ?? "") ||
    (a.id < b.id ? -1 : 1)
  );
}
