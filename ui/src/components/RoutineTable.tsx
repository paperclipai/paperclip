import type { ReactNode } from "react";
import { IssueGroupHeader } from "@/components/IssueGroupHeader";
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
  groupKey,
  label,
  count,
  open,
  onOpenChange,
  actions,
  children,
}: {
  groupKey: string;
  label: string | null;
  count: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Group menu shown after the count. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  if (!label) {
    return <div role="rowgroup">{children}</div>;
  }
  return (
    <div role="rowgroup" aria-label={label} data-routine-group={groupKey} className="scroll-mt-16 md:scroll-mt-0">
      <div role="row">
        <div role="cell">
          <IssueGroupHeader
            label={label}
            collapsible
            collapsed={!open}
            onToggle={() => onOpenChange(!open)}
            // Stays in view while the table scrolls sideways.
            className="sticky left-0 mt-4 w-fit max-w-xs gap-2 pl-3 sm:max-w-xl"
            trailing={
              <span className="flex h-6 items-center gap-1">
                <span className="count-badge text-xs text-muted-foreground">{count}</span>
                {actions}
              </span>
            }
          />
        </div>
      </div>
      {open ? children : null}
      {open && count === 0 ? (
        <div role="row">
          <div role="cell" className="sticky left-0 w-fit py-2 pl-9 text-sm text-muted-foreground">
            No routines
          </div>
        </div>
      ) : null}
    </div>
  );
}
