import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { routineColumns, type RoutineColumn } from "@/lib/routine-list-view";
export type { RoutineColumn } from "@/lib/routine-list-view";

export function routineColumnGrid(columns: RoutineColumn[], selectMode = false) {
  return [
    selectMode ? "var(--routine-select-width)" : null,
    "minmax(var(--routine-title-min), 1fr)",
    ...columns.map((column) => `var(--routine-column-${column})`),
    "var(--routine-actions-width)",
  ].filter(Boolean).join(" ");
}

export function routineTableMinWidth(columns: RoutineColumn[], selectMode = false) {
  const tracks = [
    selectMode ? "var(--routine-select-width)" : null,
    "var(--routine-title-min)",
    ...columns.map((column) => `var(--routine-column-${column})`),
    "var(--routine-actions-width)",
  ].filter((track): track is string => track !== null);
  const gapAndPaddingSteps = (tracks.length - 1) * 3 + 6;
  return `calc(${tracks.join(" + ")} + var(--spacing) * ${gapAndPaddingSteps})`;
}

export function RoutineTable({
  columns,
  children,
  label,
  selectMode = false,
  grouped = false,
}: {
  columns: RoutineColumn[];
  children: ReactNode;
  label: string;
  selectMode?: boolean;
  grouped?: boolean;
}) {
  return (
    <div className="max-w-full overflow-x-auto">
      <div
        role="table"
        aria-label={label}
        className="routine-table"
        style={{ minWidth: routineTableMinWidth(columns, selectMode) }}
      >
        <div role="rowgroup">
          <div
            role="row"
            className="routine-table-grid border-b border-border px-3 py-2 text-xs text-muted-foreground"
            style={{ gridTemplateColumns: routineColumnGrid(columns, selectMode) }}
          >
            {selectMode ? <span role="columnheader"><span className="sr-only">Select</span></span> : null}
            <span role="columnheader">Routine</span>
            {columns.map((id) => (
              <span role="columnheader" key={id}>
                {routineColumns.find((column) => column.id === id)!.label}
              </span>
            ))}
            <span role="columnheader" className="text-right">Actions</span>
          </div>
        </div>
        {grouped ? children : <div role="rowgroup">{children}</div>}
      </div>
    </div>
  );
}

export function RoutineTableGroup({
  label,
  count,
  open,
  onOpenChange,
  children,
}: {
  label: string | null;
  count: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  if (!label) {
    return <div role="rowgroup">{children}</div>;
  }
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} asChild>
      <div role="rowgroup" aria-label={label} className="border-b border-border last:border-b-0">
        <div role="row" className="bg-muted/30">
          <div role="cell" className="px-3 py-2">
            <div className="sticky left-3 inline-flex items-center gap-2">
              <CollapsibleTrigger className="flex items-center gap-1.5 text-left">
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform [[data-state=open]>&]:rotate-90" />
                <span data-routine-section-label className="text-sm font-medium">
                  {label}
                </span>
              </CollapsibleTrigger>
              <span className="text-xs text-muted-foreground">
                {count}
              </span>
            </div>
          </div>
        </div>
        <CollapsibleContent>{children}</CollapsibleContent>
      </div>
    </Collapsible>
  );
}
