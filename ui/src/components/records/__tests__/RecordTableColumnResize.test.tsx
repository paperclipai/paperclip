// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanyRecord, RecordColumn } from "@paperclipai/shared";
import {
  clearBrowserDataForSignOut,
  reconcileBrowserDataOwner,
} from "@/lib/account-browser-data";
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

  it("lets URL and email cell links expand to the resized column width without a 256px cap", async () => {
    const linkColumns: RecordColumn[] = [
      {
        ...SAMPLE_COLUMNS[0]!,
        id: "col-url",
        key: "website",
        name: "Website",
        kind: "url",
      },
      {
        ...SAMPLE_COLUMNS[1]!,
        id: "col-email",
        key: "contact",
        name: "Contact",
        kind: "email",
        config: {},
      },
    ];
    const linkRecord: CompanyRecord = {
      ...makeRecord(1),
      properties: {
        website: "https://example.com/very/long/path/that/benefits/from/widening/the/column",
        contact: "very.long.contact.address.for.testing@subdomain.example.com",
      },
      rawValues: {
        "col-url": "https://example.com/very/long/path/that/benefits/from/widening/the/column",
        "col-email": "very.long.contact.address.for.testing@subdomain.example.com",
      },
    };

    await act(async () => {
      root.render(
        <MemoryRouter>
          <RecordTableView
            databaseId="db-links"
            records={[linkRecord]}
            columns={linkColumns}
            primaryTitleLabel="Name"
            onOpenRecord={() => {}}
            onUpdateProperty={() => {}}
          />
        </MemoryRouter>,
      );
    });

    const urlHandle = getHandle("Website");
    urlHandle.setPointerCapture = vi.fn();
    await act(async () => {
      urlHandle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 10,
          button: 0,
          pointerType: "mouse",
          clientX: 180,
        }),
      );
      urlHandle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 10,
          clientX: 600,
        }),
      );
      urlHandle.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 10,
          clientX: 600,
        }),
      );
    });

    const emailHandle = getHandle("Contact");
    emailHandle.setPointerCapture = vi.fn();
    await act(async () => {
      emailHandle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 11,
          button: 0,
          pointerType: "mouse",
          clientX: 180,
        }),
      );
      emailHandle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 11,
          clientX: 500,
        }),
      );
      emailHandle.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 11,
          clientX: 500,
        }),
      );
    });

    expect(getCol("col-url").style.width).toBe(`${DEFAULT_COLUMN_WIDTH + 420}px`);
    expect(getCol("col-email").style.width).toBe(`${DEFAULT_COLUMN_WIDTH + 320}px`);

    const urlLink = container.querySelector<HTMLAnchorElement>(
      'a[href="https://example.com/very/long/path/that/benefits/from/widening/the/column"]',
    );
    const emailLink = container.querySelector<HTMLAnchorElement>(
      'a[href="mailto:very.long.contact.address.for.testing@subdomain.example.com"]',
    );
    expect(urlLink).not.toBeNull();
    expect(emailLink).not.toBeNull();
    expect(urlLink!.className).toContain("max-w-full");
    expect(urlLink!.className).toContain("min-w-0");
    expect(urlLink!.className).not.toContain("max-w-64");
    expect(emailLink!.className).toContain("max-w-full");
    expect(emailLink!.className).toContain("min-w-0");
    expect(emailLink!.className).not.toContain("max-w-64");
  });

  it("does not leak column widths across account changes after a failed localStorage write", async () => {
    const record = makeRecord(1);
    await reconcileBrowserDataOwner("user-a");

    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });

    await act(async () => {
      root.render(
        <MemoryRouter>
          <RecordTableView
            databaseId="db-shared"
            records={[record]}
            columns={SAMPLE_COLUMNS}
            primaryTitleLabel="Name"
            onOpenRecord={() => {}}
            onUpdateProperty={() => {}}
          />
        </MemoryRouter>,
      );
    });

    const queryHandle = getHandle("Query");
    queryHandle.setPointerCapture = vi.fn();
    await act(async () => {
      queryHandle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 21,
          button: 0,
          pointerType: "mouse",
          clientX: 180,
        }),
      );
      queryHandle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 21,
          clientX: 420,
        }),
      );
      queryHandle.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 21,
          clientX: 420,
        }),
      );
    });

    // Current view still reflects the drag in local component state
    expect(getCol("col-query").style.width).toBe(`${DEFAULT_COLUMN_WIDTH + 240}px`);

    // Account A signs out and Account B signs in on the same tab
    setItemSpy.mockRestore();
    await act(async () => {
      root.unmount();
    });
    await clearBrowserDataForSignOut();
    await reconcileBrowserDataOwner("user-b");

    root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <RecordTableView
            databaseId="db-shared"
            records={[record]}
            columns={SAMPLE_COLUMNS}
            primaryTitleLabel="Name"
            onOpenRecord={() => {}}
            onUpdateProperty={() => {}}
          />
        </MemoryRouter>,
      );
    });

    // Account B starts with clean default widths, never inheriting Account A's failed-write layout
    expect(getCol("col-query").style.width).toBe(`${DEFAULT_COLUMN_WIDTH}px`);

    // Account B can persist its own widths cleanly without being shadowed
    const accountBHandle = getHandle("Query");
    accountBHandle.setPointerCapture = vi.fn();
    await act(async () => {
      accountBHandle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 22,
          button: 0,
          pointerType: "mouse",
          clientX: 180,
        }),
      );
      accountBHandle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 22,
          clientX: 310,
        }),
      );
      accountBHandle.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 22,
          clientX: 310,
        }),
      );
    });

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <RecordTableView
            databaseId="db-shared"
            records={[record]}
            columns={SAMPLE_COLUMNS}
            primaryTitleLabel="Name"
            onOpenRecord={() => {}}
            onUpdateProperty={() => {}}
          />
        </MemoryRouter>,
      );
    });
    expect(getCol("col-query").style.width).toBe(`${DEFAULT_COLUMN_WIDTH + 130}px`);
  });

  it("fills its container width via an unsized trailing spacer column without stretching data columns", async () => {
    const record = makeRecord(1);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <RecordTableView
            databaseId="db-sparse"
            records={[record]}
            columns={SAMPLE_COLUMNS}
            primaryTitleLabel="Name"
            nextCursor="cursor-2"
            onLoadMore={() => {}}
            onOpenRecord={() => {}}
            onUpdateProperty={() => {}}
          />
        </MemoryRouter>,
      );
    });

    const table = container.querySelector<HTMLTableElement>("table");
    expect(table).not.toBeNull();
    expect(table!.style.width).toBe(
      `${DEFAULT_TITLE_COLUMN_WIDTH + DEFAULT_COLUMN_WIDTH * SAMPLE_COLUMNS.length}px`,
    );
    expect(table!.style.minWidth).toBe("100%");

    const cols = Array.from(table!.querySelectorAll("colgroup > col"));
    expect(cols).toHaveLength(SAMPLE_COLUMNS.length + 2);
    const spacerCol = cols[cols.length - 1] as HTMLTableColElement;
    expect(spacerCol.getAttribute("data-column-spacer")).toBe("true");
    expect(spacerCol.style.width).toBe("");

    const headerCells = table!.querySelectorAll("thead > tr > th");
    expect(headerCells).toHaveLength(SAMPLE_COLUMNS.length + 2);
    expect(headerCells[headerCells.length - 1]!.getAttribute("aria-hidden")).toBe("true");

    const bodyCells = table!.querySelectorAll("tbody > tr > td");
    expect(bodyCells).toHaveLength(SAMPLE_COLUMNS.length + 2);
    expect(bodyCells[bodyCells.length - 1]!.getAttribute("aria-hidden")).toBe("true");

    const footerCell = table!.querySelector<HTMLTableCellElement>("tfoot > tr > td");
    expect(footerCell).not.toBeNull();
    expect(footerCell!.colSpan).toBe(SAMPLE_COLUMNS.length + 2);
  });
});
