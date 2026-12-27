import type { ReactNode } from "react";
import type { QueueAbsence } from "@/lib/compare-types";
import { absentCount } from "./compare-page-view";
import { QueueAbsenceList } from "./QueueAbsenceList";

interface CompareEmptyQueueProps {
  message: string;
  absence: QueueAbsence;
  /** O botão de filtros: sem ele aqui, um filtro que esvazia a fila não teria como ser desfeito. */
  filters: ReactNode;
}

export function CompareEmptyQueue({ message, absence, filters }: CompareEmptyQueueProps) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-muted-foreground">
      <p className="max-w-md text-center">{message}</p>
      {absentCount(absence) > 0 && <QueueAbsenceList absence={absence} />}
      {filters}
    </div>
  );
}
