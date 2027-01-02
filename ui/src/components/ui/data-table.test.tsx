// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DataTable, type DataTableColumn } from "./data-table";

type Row = { id: string; name: string; runs: number };
const columns: DataTableColumn<Row>[] = [
  { id: "name", header: "Name", value: (row) => row.name, rowHeader: true },
  { id: "runs", header: "Runs", value: (row) => row.runs, align: "right" },
];
const rows: Row[] = Array.from({ length: 30 }, (_, index) => ({ id: `r${index}`, name: `Agent ${index + 1}`, runs: (index * 7) % 11 }));

let container: HTMLDivElement;
let root: Root;

function render(tableRows: Row[] = rows) {
  act(() => {
    root.render(<DataTable tableId="test" label="Agents" columns={columns} rows={tableRows} getRowKey={(row) => row.id} defaultPageSize={10} />);
  });
}

const bodyNames = () => Array.from(container.querySelectorAll("tbody th")).map((cell) => cell.textContent);
const button = (text: string) => Array.from(container.querySelectorAll("button")).find((element) => element.textContent?.trim() === text)!;

function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("DataTable", () => {
  it("pages rows and moves between pages", () => {
    render();
    expect(bodyNames()).toHaveLength(10);
    expect(container.textContent).toContain("1–10 of 30");
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')!.click());
    expect(container.textContent).toContain("11–20 of 30");
    expect(bodyNames()[0]).toBe("Agent 11");
  });

  it("sorts by a column header and marks the sort for assistive technology", () => {
    render();
    act(() => button("Runs").click());
    const header = Array.from(container.querySelectorAll("thead th")).find((cell) => cell.textContent?.includes("Runs"))!;
    expect(header.getAttribute("aria-sort")).toBe("ascending");
    const values = Array.from(container.querySelectorAll("tbody td")).map((cell) => Number(cell.textContent));
    expect(values).toEqual([...values].sort((a, b) => a - b));
  });

  it("filters by column and remembers the table state", () => {
    render();
    act(() => button("Filters").click());
    type(container.querySelector<HTMLInputElement>('input[aria-label="Filter Name"]')!, "agent 3");
    expect(bodyNames()).toEqual(["Agent 3", "Agent 30"]);
    expect(JSON.parse(window.localStorage.getItem("paperclip:data-table:test")!).filters).toEqual({ name: "agent 3" });
    act(() => root.unmount());
    root = createRoot(container);
    render();
    expect(bodyNames()).toEqual(["Agent 3", "Agent 30"]);
  });

  it("resizes a column with the keyboard", () => {
    render();
    const handle = container.querySelector<HTMLElement>('[aria-label="Resize Name"]')!;
    act(() => handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    const width = (container.querySelector("col") as HTMLTableColElement).style.width;
    expect(width).toMatch(/px$/);
  });

  it("exports every filtered, sorted row as CSV, not only the current page", async () => {
    const created: Blob[] = [];
    vi.stubGlobal("URL", Object.assign(Object.create(URL), {
      createObjectURL: (blob: Blob) => { created.push(blob); return "blob:test"; },
      revokeObjectURL: () => undefined,
    }));
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render();
    act(() => button("Filters").click());
    type(container.querySelector<HTMLInputElement>('input[aria-label="Filter Name"]')!, "agent 1");
    act(() => button("Name").click());
    act(() => button("Name").click());
    expect(bodyNames()).toHaveLength(10);
    act(() => button("Export CSV").click());
    expect(created).toHaveLength(1);
    expect(created[0].type).toContain("text/csv");
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(created[0]);
    });
    const lines = text.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
    expect(lines[0]).toBe("Name,Runs");
    expect(lines.slice(1).map((line) => line.split(",")[0])).toEqual(
      ["Agent 19", "Agent 18", "Agent 17", "Agent 16", "Agent 15", "Agent 14", "Agent 13", "Agent 12", "Agent 11", "Agent 10", "Agent 1"],
    );
  });

  it("keeps every column readable on narrow screens by letting the table scroll", () => {
    render();
    const table = container.querySelector("table")!;
    expect(table.style.minWidth).toBe("192px");
    expect(table.parentElement?.className).toContain("overflow-x-auto");
  });

  it("shows the empty message, and a different one when filters hide every row", () => {
    render([]);
    expect(container.textContent).toContain("Nothing to show yet.");
    render();
    act(() => button("Filters").click());
    type(container.querySelector<HTMLInputElement>('input[aria-label="Filter Name"]')!, "zzz");
    expect(container.textContent).toContain("No rows match these filters.");
  });
});
