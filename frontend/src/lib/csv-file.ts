// Bytes de um CSV → linhas e colunas. Puro: quem lê o File é o hook.

export type CsvEncoding = "UTF-8" | "UTF-16" | "Windows-1252";

export interface ParsedCsv {
  /**
   * Uma entrada por linha da planilha, inclusive as vazias do meio, para a
   * posição continuar dizendo a linha no arquivo (`fileLine`). Só as vazias do
   * fim saem.
   */
  rows: Record<string, string>[];
  columns: string[];
  encoding: CsvEncoding;
  /** Linhas do arquivo com defeito de aspas ou de número de colunas. */
  warningLines: number[];
}

/**
 * Linha como a planilha a numera: o cabeçalho é a 1, e uma célula com quebras
 * de linha dentro continua sendo uma linha só.
 */
export const fileLine = (rowIndex: number) => rowIndex + 2;

// O Excel salva "CSV" em Windows-1252 e "CSV UTF-8" com BOM, que o TextDecoder
// retira. Texto acentuado em Windows-1252 quase nunca é UTF-8 válido, e por isso
// a recusa do modo `fatal` basta para distinguir os dois.
function decode(bytes: ArrayBuffer): { text: string; encoding: CsvEncoding } {
  const [first, second] = new Uint8Array(bytes);
  if (first === 0xff && second === 0xfe) {
    return { text: new TextDecoder("utf-16le").decode(bytes), encoding: "UTF-16" };
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "UTF-8" };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { text: new TextDecoder("windows-1252").decode(bytes), encoding: "Windows-1252" };
  }
}

const isBlank = (row: Record<string, unknown>) =>
  Object.values(row).flat().every((cell) => !String(cell ?? "").trim());

export async function parseCsv(bytes: ArrayBuffer): Promise<ParsedCsv> {
  const Papa = (await import("papaparse")).default;
  const { text, encoding } = decode(bytes);

  // O separador é escolhido à parte: `skipEmptyLines` tira as linhas vazias
  // dessa conta (uma no fim fazia o `;` perder para a vírgula), mas na leitura
  // de verdade faria a numeração das linhas se perder.
  // O começo do arquivo basta, e evita percorrê-lo uma vez por separador.
  const { delimiter } = Papa.parse(text.slice(0, 1_000_000), { preview: 1, skipEmptyLines: true }).meta;
  const { data, meta, errors } = Papa.parse<Record<string, string>>(text, {
    header: true,
    delimiter,
  });

  const warningLines = new Set<number>();
  for (const { type, row } of errors) {
    if (row === undefined) continue;
    if (type === "FieldMismatch") {
      if (!isBlank(data[row])) warningLines.add(fileLine(row));
    } else {
      // Erro de aspas conta o cabeçalho como linha 0.
      warningLines.add(row + 1);
    }
  }

  return {
    rows: data.slice(0, data.findLastIndex((row) => !isBlank(row)) + 1),
    columns: meta.fields ?? [],
    encoding,
    warningLines: [...warningLines].sort((a, b) => a - b),
  };
}
