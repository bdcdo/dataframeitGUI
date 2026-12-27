"use client";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { QueueAbsence } from "@/lib/compare-types";
import { absentCount } from "./compare-page-view";
import { QueueAbsenceList } from "./QueueAbsenceList";

/** "9 fora da fila", com os motivos ao clicar. Nada quando todos estão na fila. */
export function QueueAbsencePopover({ absence }: { absence: QueueAbsence }) {
  const absent = absentCount(absence);
  if (absent === 0) return null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground">
          {absent} fora da fila
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-80 space-y-2" align="end">
        <p className="text-sm font-medium">
          {absent} de {absence.total} documentos fora da fila
        </p>
        <QueueAbsenceList absence={absence} />
      </PopoverContent>
    </Popover>
  );
}
