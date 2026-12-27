import { useCallback, useMemo, useState } from "react";
import type { PydanticField } from "@/lib/types";

/**
 * As perguntas alteradas que a pessoa confirmou no documento, com o hash da
 * pergunta que ela via: se a pergunta mudar de novo, a confirmação cai.
 */
export function useConfirmedQuestions(fields: PydanticField[], docId: string | undefined) {
  const [byDoc, setByDoc] = useState<Record<string, Record<string, string>>>({});
  const confirmed = docId ? byDoc[docId] : undefined;

  const confirmedFields = useMemo(
    () => fields.filter((f) => f.hash && confirmed?.[f.name] === f.hash).map((f) => f.name),
    [fields, confirmed],
  );
  const setConfirmed = useCallback(
    (fieldName: string, isConfirmed: boolean) => {
      const hash = fields.find((f) => f.name === fieldName)?.hash;
      if (!docId || !hash) return;
      setByDoc((current) => ({ ...current, [docId]: { ...current[docId], [fieldName]: isConfirmed ? hash : "" } }));
    },
    [fields, docId],
  );
  return { confirmedFields, setConfirmed };
}
