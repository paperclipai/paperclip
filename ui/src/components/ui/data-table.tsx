import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Download, ListFilter } from "lucide-react";
import { CollectionToolbar } from "@/components/CollectionToolbar";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  DATA_TABLE_PAGE_SIZES,
  clampDataTableWidth,
  dataTableFileName,
  dataTableStorageKey,
  dataTableMinWidth,
  dataTableToCsv,
  defaultDataTableState,
  filterDataTableRows,
  nextDataTableSort,
  pageDataTableRows,
  parseDataTableState,
  sortDataTableRows,
  type DataTableColumnSpec,
  type DataTableState,
} from "@/lib/data-table";

export interface DataTableColumn<T> extends DataTableColumnSpec<T> {
  cell?: (row: T) => ReactNode;
  align?: "left" | "right";
  rowHeader?: boolean;
}

export interface DataTableProps<T> {
  tableId: string;
  label: string;
  columns: DataTableColumn<T>[];
  rows: readonly T[];
  getRowKey: (row: T) => string;
  emptyMessage?: ReactNode;
  exportName?: string;
  defaultPageSize?: number;
  context?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

function readState(tableId: string, fallback: DataTableState): DataTableState {
  try {
    return parseDataTableState(window.localStorage.getItem(dataTableStorageKey(tableId)), fallback);
  } catch {
    return fallback;
  }
}

function downloadCsv(fileName: string, csv: string) {
  const url = URL.createObjectURL(new Blob([`﻿${csv}`], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function DataTable<T>({
  tableId,
  label,
  columns,
  rows,
  getRowKey,
  emptyMessage = "Nothing to show yet.",
  exportName,
  defaultPageSize = 25,
  context,
  actions,
  className,
}: DataTableProps<T>) {
  const [state, setState] = useState<DataTableState>(() => readState(tableId, defaultDataTableState(defaultPageSize)));
  const [page, setPage] = useState(0);
  const [showFilters, setShowFilters] = useState(() => Object.values(state.filters).some((value) => value.trim()));
  const drag = useRef<{ columnId: string; startX: number; startWidth: number; minWidth?: number } | null>(null);
  const headerRefs = useRef<Record<string, HTMLTableCellElement | null>>({});

  useEffect(() => {
    try {
      window.localStorage.setItem(dataTableStorageKey(tableId), JSON.stringify(state));
    } catch {
      return;
    }
  }, [tableId, state]);

  const filtered = useMemo(() => filterDataTableRows(rows, columns, state.filters, state.search), [rows, columns, state.filters, state.search]);
  const sorted = useMemo(() => sortDataTableRows(filtered, columns, state.sort), [filtered, columns, state.sort]);
  const current = pageDataTableRows(sorted, page, state.pageSize);
  const filtering = state.search.trim().length > 0 || Object.values(state.filters).some((value) => value.trim());

  const update = (patch: Partial<DataTableState>, resetPage = true) => {
    setState((previous) => ({ ...previous, ...patch }));
    if (resetPage) setPage(0);
  };

  const widthOf = (column: DataTableColumn<T>) => state.widths[column.id] ?? column.defaultWidth;

  const setWidth = (column: DataTableColumn<T>, width: number) =>
    update({ widths: { ...state.widths, [column.id]: clampDataTableWidth(width, column.minWidth) } }, false);

  const startResize = (column: DataTableColumn<T>, event: PointerEvent<HTMLSpanElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const header = headerRefs.current[column.id];
    drag.current = { columnId: column.id, startX: event.clientX, startWidth: widthOf(column) ?? header?.offsetWidth ?? 120, minWidth: column.minWidth };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveResize = (column: DataTableColumn<T>, event: PointerEvent<HTMLSpanElement>) => {
    const active = drag.current;
    if (!active || active.columnId !== column.id) return;
    setWidth(column, active.startWidth + event.clientX - active.startX);
  };

  const endResize = (event: PointerEvent<HTMLSpanElement>) => {
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const resizeWithKeys = (column: DataTableColumn<T>, event: KeyboardEvent<HTMLSpanElement>) => {
    const step = event.shiftKey ? 40 : 10;
    const base = widthOf(column) ?? headerRefs.current[column.id]?.offsetWidth ?? 120;
    if (event.key === "ArrowLeft") setWidth(column, base - step);
    else if (event.key === "ArrowRight") setWidth(column, base + step);
    else if (event.key === "Home") update({ widths: Object.fromEntries(Object.entries(state.widths).filter(([id]) => id !== column.id)) }, false);
    else return;
    event.preventDefault();
  };

  const exportCsv = () => downloadCsv(dataTableFileName(exportName ?? label), dataTableToCsv(sorted, columns));

  return (
    <div data-slot="data-table" className={cn("flex min-w-0 flex-col gap-3", className)}>
      <CollectionToolbar
        ariaLabel={`${label} controls`}
        context={context}
        search={<ToolbarSearch query={state.search} onQueryChange={(search) => update({ search })} label={`Search ${label}`} placeholder="Search" size="compact" />}
        controls={(
          <>
            <Button type="button" variant="ghost" size="xs" aria-pressed={showFilters} onClick={() => setShowFilters((open) => !open)}>
              <ListFilter />
              Filters
            </Button>
            <Button type="button" variant="ghost" size="xs" onClick={exportCsv} disabled={sorted.length === 0}>
              <Download />
              Export CSV
            </Button>
          </>
        )}
        actions={actions}
      />
      <div className="max-w-full overflow-x-auto">
        <table aria-label={label} className="w-full table-fixed text-sm" style={{ minWidth: dataTableMinWidth(columns, state.widths) }}>
          <colgroup>
            {columns.map((column) => {
              const width = widthOf(column);
              return <col key={column.id} style={width ? { width } : undefined} />;
            })}
          </colgroup>
          <thead className="text-muted-foreground">
            <tr className="border-b border-border">
              {columns.map((column) => {
                const sorted = state.sort?.columnId === column.id ? state.sort.direction : null;
                const sortable = column.sortable !== false;
                return (
                  <th
                    key={column.id}
                    ref={(element) => { headerRefs.current[column.id] = element; }}
                    scope="col"
                    aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
                    className={cn("relative px-3 py-2 font-medium", column.align === "right" ? "text-right" : "text-left")}
                  >
                    {sortable ? (
                      <button
                        type="button"
                        className={cn("inline-flex max-w-full items-center gap-1 truncate hover:text-foreground", column.align === "right" && "flex-row-reverse")}
                        onClick={() => update({ sort: nextDataTableSort(state.sort, column.id) }, false)}
                      >
                        <span className="truncate">{column.header}</span>
                        {sorted === "asc" ? <ArrowUp className="size-3 shrink-0" /> : sorted === "desc" ? <ArrowDown className="size-3 shrink-0" /> : null}
                      </button>
                    ) : (
                      <span className="truncate">{column.header}</span>
                    )}
                    <span
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={`Resize ${column.header}`}
                      tabIndex={0}
                      className="absolute inset-y-0 right-0 w-2 cursor-col-resize touch-none select-none hover:bg-border focus-visible:bg-ring focus-visible:outline-none"
                      onPointerDown={(event) => startResize(column, event)}
                      onPointerMove={(event) => moveResize(column, event)}
                      onPointerUp={endResize}
                      onPointerCancel={endResize}
                      onDoubleClick={() => update({ widths: Object.fromEntries(Object.entries(state.widths).filter(([id]) => id !== column.id)) }, false)}
                      onKeyDown={(event) => resizeWithKeys(column, event)}
                    />
                  </th>
                );
              })}
            </tr>
            {showFilters ? (
              <tr className="border-b border-border">
                {columns.map((column) => (
                  <th key={column.id} scope="col" className="px-3 py-1.5 font-normal">
                    {column.filterable === false ? null : (
                      <input
                        type="text"
                        aria-label={`Filter ${column.header}`}
                        placeholder="Filter"
                        value={state.filters[column.id] ?? ""}
                        onChange={(event) => update({ filters: { ...state.filters, [column.id]: event.target.value } })}
                        className={cn(
                          "h-7 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                          column.align === "right" && "text-right",
                        )}
                      />
                    )}
                  </th>
                ))}
              </tr>
            ) : null}
          </thead>
          <tbody>
            {current.rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="px-3 py-3 text-muted-foreground">
                  {filtering && rows.length > 0 ? "No rows match these filters." : emptyMessage}
                </td>
              </tr>
            ) : current.rows.map((row) => (
              <tr key={getRowKey(row)} className="border-b border-border last:border-0">
                {columns.map((column) => {
                  const content = column.cell ? column.cell(row) : String(column.value(row) ?? "");
                  const cellClass = cn("px-3 py-3 align-top", column.align === "right" ? "text-right tabular-nums" : "text-left", "overflow-hidden text-ellipsis");
                  return column.rowHeader ? (
                    <th key={column.id} scope="row" className={cn(cellClass, "font-normal")}>{content}</th>
                  ) : (
                    <td key={column.id} className={cellClass}>{content}</td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {current.total > 0 ? (
        <nav aria-label={`${label} pages`} className="flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
          <span aria-live="polite">{`${current.start}–${current.end} of ${current.total}`}</span>
          <label className="inline-flex items-center gap-1">
            <span>Rows</span>
            <select
              value={state.pageSize}
              onChange={(event) => update({ pageSize: Number(event.target.value) })}
              className="h-6 rounded-md border border-input bg-background px-1 text-xs text-foreground"
            >
              {DATA_TABLE_PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
            </select>
          </label>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Previous page" disabled={current.page === 0} onClick={() => setPage(current.page - 1)}>
            <ChevronLeft />
          </Button>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Next page" disabled={current.page >= current.pageCount - 1} onClick={() => setPage(current.page + 1)}>
            <ChevronRight />
          </Button>
        </nav>
      ) : null}
    </div>
  );
}
