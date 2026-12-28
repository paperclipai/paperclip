export type DataTableValue = string | number | boolean | Date | null | undefined;

export interface DataTableColumnSpec<T> {
  id: string;
  header: string;
  value: (row: T) => DataTableValue;
  exportValue?: (row: T) => DataTableValue;
  searchValue?: (row: T) => DataTableValue;
  sortable?: boolean;
  filterable?: boolean;
  defaultWidth?: number;
  minWidth?: number;
}

export type DataTableSortDirection = "asc" | "desc";

export interface DataTableSort {
  columnId: string;
  direction: DataTableSortDirection;
}

export interface DataTableState {
  sort: DataTableSort | null;
  filters: Record<string, string>;
  search: string;
  widths: Record<string, number>;
  pageSize: number;
}

export const DATA_TABLE_PAGE_SIZES = [10, 25, 50, 100] as const;
export const DATA_TABLE_MIN_WIDTH = 48;
export const DATA_TABLE_MAX_WIDTH = 960;
const STORAGE_PREFIX = "paperclip:data-table:";

export function defaultDataTableState(pageSize = 25): DataTableState {
  return { sort: null, filters: {}, search: "", widths: {}, pageSize };
}

export function dataTableText(value: DataTableValue): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  return String(value);
}

function compareValues(a: DataTableValue, b: DataTableValue): number {
  const aEmpty = a === null || a === undefined || a === "";
  const bEmpty = b === null || b === undefined || b === "";
  if (aEmpty || bEmpty) return aEmpty === bEmpty ? 0 : aEmpty ? 1 : -1;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return dataTableText(a).localeCompare(dataTableText(b), undefined, { numeric: true, sensitivity: "base" });
}

export function sortDataTableRows<T>(rows: readonly T[], columns: readonly DataTableColumnSpec<T>[], sort: DataTableSort | null): T[] {
  const column = sort ? columns.find((candidate) => candidate.id === sort.columnId) : undefined;
  if (!sort || !column) return [...rows];
  const direction = sort.direction === "asc" ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index, value: column.value(row) }))
    .sort((a, b) => {
      const aEmpty = a.value === null || a.value === undefined || a.value === "";
      const bEmpty = b.value === null || b.value === undefined || b.value === "";
      if (aEmpty !== bEmpty) return aEmpty ? 1 : -1;
      return compareValues(a.value, b.value) * direction || a.index - b.index;
    })
    .map((entry) => entry.row);
}

function dataTableSearchText<T>(column: DataTableColumnSpec<T>, row: T): string {
  return dataTableText((column.searchValue ?? column.value)(row)).toLocaleLowerCase();
}

export const DATA_TABLE_MIN_COLUMN_WIDTH = 96;

export function dataTableMinWidth<T>(columns: readonly DataTableColumnSpec<T>[], widths: Record<string, number>): number {
  return columns.reduce((total, column) => total + Math.max(
    widths[column.id] ?? column.defaultWidth ?? 0,
    column.minWidth ?? DATA_TABLE_MIN_COLUMN_WIDTH,
  ), 0);
}

export function filterDataTableRows<T>(
  rows: readonly T[],
  columns: readonly DataTableColumnSpec<T>[],
  filters: Record<string, string>,
  search: string,
): T[] {
  const active = columns
    .map((column) => ({ column, needle: (filters[column.id] ?? "").trim().toLocaleLowerCase() }))
    .filter((entry) => entry.needle.length > 0 && entry.column.filterable !== false);
  const needle = search.trim().toLocaleLowerCase();
  return rows.filter((row) => {
    for (const { column, needle: filter } of active) {
      if (!dataTableSearchText(column, row).includes(filter)) return false;
    }
    if (!needle) return true;
    return columns.some((column) => dataTableSearchText(column, row).includes(needle));
  });
}

export interface DataTablePage<T> {
  rows: T[];
  page: number;
  pageCount: number;
  total: number;
  start: number;
  end: number;
}

export function pageDataTableRows<T>(rows: readonly T[], page: number, pageSize: number): DataTablePage<T> {
  const size = Math.max(1, Math.floor(pageSize));
  const pageCount = Math.max(1, Math.ceil(rows.length / size));
  const current = Math.min(Math.max(0, Math.floor(page)), pageCount - 1);
  const startIndex = current * size;
  const slice = rows.slice(startIndex, startIndex + size);
  return {
    rows: slice,
    page: current,
    pageCount,
    total: rows.length,
    start: slice.length ? startIndex + 1 : 0,
    end: startIndex + slice.length,
  };
}

export function nextDataTableSort(current: DataTableSort | null, columnId: string): DataTableSort | null {
  if (!current || current.columnId !== columnId) return { columnId, direction: "asc" };
  if (current.direction === "asc") return { columnId, direction: "desc" };
  return null;
}

export function clampDataTableWidth(width: number, minWidth = DATA_TABLE_MIN_WIDTH): number {
  const floor = Math.max(DATA_TABLE_MIN_WIDTH, minWidth);
  if (!Number.isFinite(width)) return floor;
  return Math.round(Math.min(DATA_TABLE_MAX_WIDTH, Math.max(floor, width)));
}

function csvCell(value: DataTableValue): string {
  let text = dataTableText(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function dataTableToCsv<T>(rows: readonly T[], columns: readonly DataTableColumnSpec<T>[]): string {
  const header = columns.map((column) => csvCell(column.header)).join(",");
  const body = rows.map((row) => columns.map((column) => csvCell((column.exportValue ?? column.value)(row))).join(","));
  return [header, ...body].join("\r\n");
}

export function dataTableFileName(name: string, now = new Date()): string {
  const base = name.trim().toLocaleLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "table";
  return `${base}-${now.toISOString().slice(0, 10)}.csv`;
}

export function dataTableStorageKey(tableId: string): string {
  return `${STORAGE_PREFIX}${tableId}`;
}

export function parseDataTableState(raw: string | null, fallback: DataTableState): DataTableState {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<DataTableState>;
    const sort = parsed.sort && typeof parsed.sort.columnId === "string" && (parsed.sort.direction === "asc" || parsed.sort.direction === "desc")
      ? { columnId: parsed.sort.columnId, direction: parsed.sort.direction }
      : null;
    const strings = (input: unknown) => Object.fromEntries(
      Object.entries(input && typeof input === "object" ? input : {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
    const widths = Object.fromEntries(
      Object.entries(parsed.widths && typeof parsed.widths === "object" ? parsed.widths : {})
        .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))
        .map(([id, width]) => [id, clampDataTableWidth(width)]),
    );
    const pageSize = DATA_TABLE_PAGE_SIZES.includes(parsed.pageSize as (typeof DATA_TABLE_PAGE_SIZES)[number]) ? parsed.pageSize! : fallback.pageSize;
    return { sort, filters: strings(parsed.filters), search: typeof parsed.search === "string" ? parsed.search : "", widths, pageSize };
  } catch {
    return fallback;
  }
}
