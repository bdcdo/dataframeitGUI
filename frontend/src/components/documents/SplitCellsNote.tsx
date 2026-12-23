import { WarningNote } from "@/components/shared/WarningNote";
import { XLSX_CELL_LIMIT } from "@/lib/export/xlsx-cell-limit";

/** Avisa que o XLSX tem células divididas em colunas de continuação. */
export function SplitCellsNote({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <WarningNote>
      {count === 1 ? "1 célula do XLSX passa" : `${count} células do XLSX passam`} do limite do Excel, de{" "}
      {XLSX_CELL_LIMIT.toLocaleString("pt-BR")} caracteres por célula. Nenhum texto foi cortado: o restante está nas
      colunas “(continuação 2)”, “(continuação 3)” etc., no fim da aba.
    </WarningNote>
  );
}
