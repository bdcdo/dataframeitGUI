// O limite de texto por célula do Excel, aplicado às abas antes de gravar o
// XLSX. O exceljs grava a célula mais longa sem avisar, e o Excel recusa o
// arquivo: diz que há um problema no conteúdo e oferece recuperá-lo.
//
// O texto que passa do limite continua em colunas novas, em vez de ser cortado:
// o inteiro teor (`document_text`) só sai no XLSX, e o export de vereditos não
// tem CSV, então o corte não deixaria de onde tirar o resto. As colunas novas
// vão no fim da aba para que as existentes fiquem na mesma posição, como as de
// controle em `assemble.ts`.
//
// Puro e client-safe.
import type { ExportSheet } from "./assemble";
import { claimHeader } from "./format";

/**
 * Em unidades UTF-16, a medida de `String.length`: emoji conta 2. Conferido no
 * Excel 16.118 para Mac: 32.767 unidades abrem, e 32.768 não, nem quando são
 * 16.385 caracteres (com emoji). O `NÚM.CARACT` dele conta o emoji como 1 e não serve de
 * medida.
 */
export const XLSX_CELL_LIMIT = 32_767;

export interface FittedSheet {
  sheet: ExportSheet;
  /** Células divididas em mais de uma coluna. */
  splitCells: number;
}

// Parte o texto sem separar as duas metades de um caractere fora do plano básico
// nem o par CRLF: o XML lê o par como uma quebra de linha, e cada metade sozinha
// como outra.
function splitText(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  while (text.length - start > XLSX_CELL_LIMIT) {
    let end = start + XLSX_CELL_LIMIT;
    if (text.codePointAt(end - 1)! > 0xffff || text.startsWith("\r\n", end - 1)) end -= 1;
    parts.push(text.slice(start, end));
    start = end;
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Faz a aba caber no Excel. Juntar a coluna e as continuações dela, na ordem,
 * devolve o texto original. Sem célula acima do limite, devolve a própria aba.
 */
export function fitSheetToExcel(sheet: ExportSheet): FittedSheet {
  const cells = sheet.rows.map((row) => row.map((cell) => splitText(cell)));
  const splitCells = cells.flat().filter((parts) => parts.length > 1).length;
  if (splitCells === 0) return { sheet, splitCells };

  // O nome da continuação pode já existir: uma planilha exportada e importada
  // de volta traz essas colunas como originais.
  const taken = new Set(sheet.headers);
  const continuations = sheet.headers.flatMap((header, column) => {
    const partCount = cells.reduce((max, row) => Math.max(max, row[column].length), 1);
    return Array.from({ length: partCount - 1 }, (_, i) => ({
      column,
      part: i + 1,
      header: claimHeader(`${header} (continuação ${i + 2})`, taken),
    }));
  });
  return {
    sheet: {
      headers: [...sheet.headers, ...continuations.map(({ header }) => header)],
      rows: cells.map((row) => [
        ...row.map(([first]) => first),
        ...continuations.map(({ column, part }) => row[column][part] ?? ""),
      ]),
    },
    splitCells,
  };
}
