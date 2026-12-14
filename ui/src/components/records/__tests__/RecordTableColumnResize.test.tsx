// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanyRecord, RecordColumn } from "@paperclipai/shared";
import { RecordTableView } from "@/components/records/RecordTableView";
import {
  DEFAULT_COLUMN_WIDTH,
  DEFAULT_TITLE_COLUMN_WIDTH,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  MIN_TITLE_COLUMN_WIDTH,
  RECORD_TABLE_TITLE_COLUMN_KEY,
  getRecordTableColumnWidthsStorageKey,
} from "@/components/records/useRecordTableColumnWidths";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.PointerEvent === "undefined") {
  class PointerEventPolyfill extends MouseEvent {
    pointerId: number;
    pointerType: string;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 1;
      this.pointerType = params.pointerType ?? "mouse";
    }
  }
  globalThis.PointerEvent = PointerEventPolyfill as typeof PointerEvent;
}

const SAMPLE_COLUMNS: RecordColumn[] = [
  {
    id: "col-query",
    companyId: "company-1",
    databaseId: "db-queries",
    key: "query",
    name: "Query",
    description: null,
    kind: "text",
    config: {},
    required: false,
    position: 0,
    relationTargetDatabaseId: null,
    pairedColumnId: null,
    isCanonicalEdgeOwner: false,
    archivedAt: null,
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
  },
  {
    id: "col-volume",
    companyId: "company-1",
    databaseId: "db-queries",
    key: "volume",
    name: "Volume",
    description: null,
    kind: "number",
    config: { format: "integer" },
    required: false,
    position: 1,
    relationTargetDatabaseId: null,
    pairedColumnId: null,
    isCanonicalEdgeOwner: false,
    archivedAt: null,
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
  },
];

function makeRecord(index: number): CompanyRecord {
  return {
    id: `rec-${index}`,
    companyId: "company-1",
    databaseId: "db-queries",
    recordKey: `query-${index}`,
    naturalKeyHash: null,
    documentId: null,
    title: `Best agentic control plane ${index}`,
    properties: {
      query: `how to orchestrate agents ${index}`,
      volume: 1000 + index,
    },
    rawValues: {
      "col-query": `how to orchestrate agents ${index}`,
      "col-volume": 1000 + index,
    },
    externalRef: null,
    generation: 1,
    position: index,
    createdByUserId: "user-1",
    createdByAgentId: null,
    updatedByUserId: "user-1",
    updatedByAgentId: null,
    archivedAt: null,
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
  };
}

describe("RecordTableView column resizing and persistence", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    window.localStorage.clear();
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    window.localStorage.clear();
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  });

  function getCol(columnKey: string): HTMLTableColElement {
    const col = container.querySelector<HTMLTableColElement>(
      `colgroup col[data-column-key="${columnKey}"]`,
    );
    expect(col).not.toBeNull();
    return col!;
  }

  function getHandle(label: string): HTMLDivElement {
    const handle = container.querySelector<HTMLDivElement>(
      `[role="separator"][aria-label="Resize ${label} column"]`,
    );
    expect(handle).not.toBeNull();
    return handle!;
  }

  it("renders resize handles with col-resize cursor, resizes by dragging, clamps bounds, and persists per database", async () => {
    const onSortColumn = vi.fn();
    const record = makeRecord(1);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <RecordTableView
            databaseId="db-queries"
            records={[record]}
            columns={SAMPLE_COLUMNS}
            primaryTitleLabel="Query"
            onSortColumn={onSortColumn}
            onOpenRecord={() => {}}
            onUpdateProperty={() => {}}
          />
        </MemoryRouter>,
      );
    });

    const titleCol = getCol(RECORD_TABLE_TITLE_COLUMN_KEY);
    const queryCol = getCol("col-query");
    const volumeCol = getCol("col-volume");
    expect(titleCol.style.width).toBe(`${DEFAULT_TITLE_COLUMN_WIDTH}px`);
    expect(queryCol.style.width).toBe(`${DEFAULT_COLUMN_WIDTH}px`);
    expect(volumeCol.style.width).toBe(`${DEFAULT_COLUMN_WIDTH}px`);

    const queryHandle = getHandle("Query");
    expect(queryHandle.className).toContain("cursor-col-resize");

    // Drag the primary title column wider by 90px
    const titleHandle = container.querySelectorAll<HTMLDivElement>('[role="separator"]')[0]!;
    titleHandle.setPointerCapture = vi.fn();

    await act(async () => {
      titleHandle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          pointerType: "mouse",
          clientX: 260,
        }),
      );
      titleHandle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          clientX: 350,
        }),
      );
    });

    expect(titleCol.style.width).toBe(`${DEFAULT_TITLE_COLUMN_WIDTH + 90}px`);
    expect(document.body.style.cursor).toBe("col-resize");
    expect(document.body.style.userSelect).toBe("none");
    expect(titleHandle.hasAttribute("data-dragging")).toBe(true);

    await act(async () => {
      titleHandle.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          clientX: 350,
        }),
      );
    });

    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
    expect(titleHandle.hasAttribute("data-dragging")).toBe(false);
    expect(onSortColumn).not.toHaveBeenCalled();

    // Drag Volume column below minimum to verify clamping
    const volumeHandle = getHandle("Volume");
    volumeHandle.setPointerCapture = vi.fn();

    await act(async () => {
      volumeHandle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 2,
          button: 0,
          pointerType: "mouse",
          clientX: 500,
        }),
      );
      volumeHandle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 2,
          clientX: 100,
        }),
      );
      volumeHandle.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 2,
          clientX: 100,
        }),
      );
    });

    expect(volumeCol.style.width).toBe(`${MIN_COLUMN_WIDTH}px`);

    const stored = JSON.parse(
      window.localStorage.getItem(getRecordTableColumnWidthsStorageKey("db-queries")) ?? "{}",
    );
    expect(stored).toEqual({
      [RECORD_TABLE_TITLE_COLUMN_KEY]: DEFAULT_TITLE_COLUMN_WIDTH + 90,
      "col-volume": MIN_COLUMN_WIDTH,
    });

    // Unmount and remount for the same database: widths are remembered
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <RecordTableView
            databaseId="db-queries"
            records={[record]}
            columns={SAMPLE_COLUMNS}
            primaryTitleLabel="Query"
            onOpenRecord={() => {}}
            onUpdateProperty={() => {}}
          />
        </MemoryRouter>,
      );
    });

    expect(getCol(RECORD_TABLE_TITLE_COLUMN_KEY).style.width).toBe(
      `${DEFAULT_TITLE_COLUMN_WIDTH + 90}px`,
    );
    expect(getCol("col-volume").style.width).toBe(`${MIN_COLUMN_WIDTH}px`);

    // Switch to a different database: uses its own widths (defaults here), not db-queries'
    await act(async () => {
      root.render(
        <MemoryRouter>
          <RecordTableView
            databaseId="db-competitors"
            records={[record]}
            columns={SAMPLE_COLUMNS}
            primaryTitleLabel="Competitor"
            onOpenRecord={() => {}}
            onUpdateProperty={() => {}}
          />
        </MemoryRouter>,
      );
    });

    expect(getCol(RECORD_TABLE_TITLE_COLUMN_KEY).style.width).toBe(
      `${DEFAULT_TITLE_COLUMN_WIDTH}px`,
    );
    expect(getCol("col-volume").style.width).toBe(`${DEFAULT_COLUMN_WIDTH}px`);
  });

  it("supports keyboard resizing and double-click reset to default width", async () => {
    const record = makeRecord(1);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <RecordTableView
            databaseId="db-kbd"
            records={[record]}
            columns={SAMPLE_COLUMNS}
            primaryTitleLabel="Name"
            onOpenRecord={() => {}}
            onUpdateProperty={() => {}}
          />
        </MemoryRouter>,
      );
    });

    const titleHandle = getHandle("Name");
    const titleCol = getCol(RECORD_TABLE_TITLE_COLUMN_KEY);

    await act(async () => {
      titleHandle.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    expect(titleCol.style.width).toBe(`${DEFAULT_TITLE_COLUMN_WIDTH + 16}px`);

    await act(async () => {
      titleHandle.dispatchEvent(
        new KeyboardEvent("keydown", { key: "End", bubbles: true }),
      );
    });
    expect(titleCol.style.width).toBe(`${MAX_COLUMN_WIDTH}px`);

    await act(async () => {
      titleHandle.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
      );
    });
    expect(titleCol.style.width).toBe(`${MIN_TITLE_COLUMN_WIDTH}px`);

    // Double-click resets back to default and removes empty storage key
    await act(async () => {
      titleHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(titleCol.style.width).toBe(`${DEFAULT_TITLE_COLUMN_WIDTH}px`);
    expect(
      window.localStorage.getItem(getRecordTableColumnWidthsStorageKey("db-kbd")),
    ).toBeNull();
  });

  it("does not re-render memoized rows while dragging a column resize handle", async () => {
    const records100 = Array.from({ length: 100 }, (_, idx) => makeRecord(idx));
    const stableOpenRecord = vi.fn();
    const stableUpdateProperty = vi.fn();
    let rowRenders = 0;

    const handleRowRender = () => {
      rowRenders += 1;
      if (rowRenders > 105) {
        throw new Error(`Unexpected row re-renders during resize: ${rowRenders}`);
      }
    };

    await act(async () => {
      root.render(
        <MemoryRouter>
          <RecordTableView
            databaseId="db-perf"
            records={records100}
            columns={SAMPLE_COLUMNS}
            primaryTitleLabel="Name"
            onOpenRecord={stableOpenRecord}
            onUpdateProperty={stableUpdateProperty}
            onRowRender={handleRowRender}
          />
        </MemoryRouter>,
      );
    });

    expect(rowRenders).toBe(100);
    rowRenders = 0;

    const queryHandle = getHandle("Query");
    queryHandle.setPointerCapture = vi.fn();

    await act(async () => {
      queryHandle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          pointerType: "mouse",
          clientX: 200,
        }),
      );
      queryHandle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          clientX: 280,
        }),
      );
      queryHandle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          clientX: 340,
        }),
      );
      queryHandle.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          clientX: 340,
        }),
      );
    });

    expect(getCol("col-query").style.width).toBe(`${DEFAULT_COLUMN_WIDTH + 140}px`);
    expect(rowRenders).toBe(0);
  });

  it("handles corrupted localStorage gracefully", async () => {
    window.localStorage.setItem(
      getRecordTableColumnWidthsStorageKey("db-corrupt"),
      "{not-json",
    );
    const record = makeRecord(1);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <RecordTableView
            databaseId="db-corrupt"
            records={[record]}
            columns={SAMPLE_COLUMNS}
            primaryTitleLabel="Name"
            onOpenRecord={() => {}}
            onUpdateProperty={() => {}}
          />
        </MemoryRouter>,
      );
    });

    expect(getCol(RECORD_TABLE_TITLE_COLUMN_KEY).style.width).toBe(
      `${DEFAULT_TITLE_COLUMN_WIDTH}px`,
    );
    expect(getCol("col-query").style.width).toBe(`${DEFAULT_COLUMN_WIDTH}px`);
  });
});
