"use client";

import { memo } from "react";
import { DocumentReader } from "./DocumentReader";

/**
 * `DocumentReader` que só redesenha quando o documento muda. O `react-markdown`
 * refaz o parse do texto inteiro a cada render, então, nas telas em que a pessoa
 * digita ou clica ao lado do leitor, cada tecla reprocessava o documento todo.
 */
export const StableDocumentReader = memo(DocumentReader);
