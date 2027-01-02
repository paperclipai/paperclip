import { describe, expect, it } from "vitest";
import {
  clampDataTableWidth,
  DATA_TABLE_MIN_COLUMN_WIDTH,
  dataTableMinWidth,
  dataTableFileName,
  dataTableToCsv,
  defaultDataTableState,
  filterDataTableRows,
  nextDataTableSort,
  pageDataTableRows,
  parseDataTableState,
  sortDataTableRows,
  type DataTableColumnSpec,
} from "./data-table";

type Row = { name: string; runs: number | null; note?: string };
const columns: DataTableColumnSpec<Row>[] = [
  { id: "name", header: "Name", value: (row) => row.name },
  { id: "runs", header: "Runs", value: (row) => row.runs },
  { id: "note", header: "Note", value: (row) => row.note, filterable: false },
];
const rows: Row[] = [
  { name: "agent 10", runs: 3 },
  { name: "Agent 2", runs: null, note: "idle" },
  { name: "agent 1", runs: 12 },
];

describe("data table", () => {
  it("sorts numbers and natural text, keeps empty values last in both directions", () => {
    expect(sortDataTableRows(rows, columns, { columnId: "runs", direction: "asc" }).map((row) => row.runs)).toEqual([3, 12, null]);
    expect(sortDataTableRows(rows, columns, { columnId: "runs", direction: "desc" }).map((row) => row.runs)).toEqual([12, 3, null]);
    expect(sortDataTableRows(rows, columns, { columnId: "name", direction: "asc" }).map((row) => row.name)).toEqual(["agent 1", "Agent 2", "agent 10"]);
    expect(sortDataTableRows(rows, columns, null)).toEqual(rows);
  });

  it("cycles sort ascending, descending, then off", () => {
    expect(nextDataTableSort(null, "name")).toEqual({ columnId: "name", direction: "asc" });
    expect(nextDataTableSort({ columnId: "name", direction: "asc" }, "name")).toEqual({ columnId: "name", direction: "desc" });
    expect(nextDataTableSort({ columnId: "name", direction: "desc" }, "name")).toBeNull();
    expect(nextDataTableSort({ columnId: "name", direction: "desc" }, "runs")).toEqual({ columnId: "runs", direction: "asc" });
  });

  it("filters by column and by search across columns, ignoring case and unfilterable columns", () => {
    expect(filterDataTableRows(rows, columns, { name: "AGENT 1" }, "").map((row) => row.name)).toEqual(["agent 10", "agent 1"]);
    expect(filterDataTableRows(rows, columns, { runs: "12" }, "").map((row) => row.name)).toEqual(["agent 1"]);
    expect(filterDataTableRows(rows, columns, { note: "nothing" }, "")).toHaveLength(3);
    expect(filterDataTableRows(rows, columns, {}, "idle").map((row) => row.name)).toEqual(["Agent 2"]);
  });

  it("pages rows and clamps the page into range", () => {
    const many = Array.from({ length: 23 }, (_, index) => index);
    expect(pageDataTableRows(many, 0, 10)).toMatchObject({ page: 0, pageCount: 3, start: 1, end: 10, total: 23 });
    expect(pageDataTableRows(many, 9, 10)).toMatchObject({ page: 2, start: 21, end: 23, rows: [20, 21, 22] });
    expect(pageDataTableRows([], 3, 10)).toMatchObject({ page: 0, pageCount: 1, start: 0, end: 0 });
  });

  it("exports CSV with quoting and neutralises spreadsheet formulas", () => {
    const csv = dataTableToCsv([{ name: 'say "hi", ok', runs: 1 }, { name: "=SUM(A1)", runs: -2 }], columns.slice(0, 2));
    expect(csv.split("\r\n")).toEqual(["Name,Runs", '"say ""hi"", ok",1', "'=SUM(A1),'-2"]);
  });

  it("names export files from the table name and date", () => {
    expect(dataTableFileName("Costs by user", new Date("2026-12-28T10:00:00Z"))).toBe("costs-by-user-2026-12-28.csv");
    expect(dataTableFileName("  ", new Date("2026-12-28T10:00:00Z"))).toBe("table-2026-12-28.csv");
  });

  it("clamps column widths", () => {
    expect(clampDataTableWidth(10)).toBe(48);
    expect(clampDataTableWidth(5000)).toBe(960);
    expect(clampDataTableWidth(80, 120)).toBe(120);
    expect(clampDataTableWidth(Number.NaN)).toBe(48);
  });

  it("restores saved state and drops anything malformed", () => {
    const fallback = defaultDataTableState(25);
    expect(parseDataTableState(null, fallback)).toBe(fallback);
    expect(parseDataTableState("not json", fallback)).toBe(fallback);
    expect(parseDataTableState(JSON.stringify({
      sort: { columnId: "runs", direction: "desc" },
      filters: { name: "a", runs: 3 },
      search: "x",
      widths: { name: 9999, runs: "wide" },
      pageSize: 50,
    }), fallback)).toEqual({ sort: { columnId: "runs", direction: "desc" }, filters: { name: "a" }, search: "x", widths: { name: 960 }, pageSize: 50 });
    expect(parseDataTableState(JSON.stringify({ sort: { columnId: "runs", direction: "up" }, pageSize: 7 }), fallback))
      .toMatchObject({ sort: null, pageSize: 25 });
  });

  it("searches and filters by the text people see when a column provides it", () => {
    const priced = [{ cents: 150 }, { cents: 20 }];
    const cost: DataTableColumnSpec<{ cents: number }>[] = [
      { id: "cost", header: "Cost", value: (row) => row.cents, searchValue: (row) => `$${(row.cents / 100).toFixed(2)}` },
    ];
    expect(filterDataTableRows(priced, cost, { cost: "1.50" }, "")).toEqual([{ cents: 150 }]);
    expect(filterDataTableRows(priced, cost, {}, "$0.20")).toEqual([{ cents: 20 }]);
    expect(sortDataTableRows(priced, cost, { columnId: "cost", direction: "asc" })).toEqual([{ cents: 20 }, { cents: 150 }]);
  });

  it("gives the table a minimum width from its columns", () => {
    const cols: DataTableColumnSpec<object>[] = [
      { id: "a", header: "A", value: () => "", defaultWidth: 220 },
      { id: "b", header: "B", value: () => "" },
      { id: "c", header: "C", value: () => "", minWidth: 140 },
    ];
    expect(dataTableMinWidth(cols, {})).toBe(220 + DATA_TABLE_MIN_COLUMN_WIDTH + 140);
    expect(dataTableMinWidth(cols, { b: 300 })).toBe(220 + 300 + 140);
  });
});
