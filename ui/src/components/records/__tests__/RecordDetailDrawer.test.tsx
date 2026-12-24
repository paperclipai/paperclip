// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanyRecordDetail, RecordColumn, RecordDatabase } from "@paperclipai/shared";
import { RecordDetailDrawer } from "@/components/records/RecordDetailContent";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";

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

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const mockGetRecord = vi.hoisted(() => vi.fn());
const mockPromoteRecord = vi.hoisted(() => vi.fn());

vi.mock("@/api/records", () => ({
  recordsApi: {
    getRecord: mockGetRecord,
  },
  useRecordDetailMutations: () => ({
    pending: false,
    uploadingFiles: false,
    error: null,
    conflictError: null,
    reloadConflict: vi.fn(),
    updateTitle: vi.fn(),
    updateRecordKey: vi.fn(),
    updateProperty: vi.fn(),
    uploadPropertyFiles: vi.fn(),
    removePropertyAttachment: vi.fn(),
    uploadInlineAttachment: vi.fn(),
    removeInlineAttachment: vi.fn(),
    linkRelation: vi.fn(),
    unlinkRelation: vi.fn(),
    linkTask: vi.fn(),
    unlinkTask: vi.fn(),
    saveDocumentBody: vi.fn(),
    promoteRecord: mockPromoteRecord,
    toggleArchive: vi.fn(),
  }),
}));

vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: ({ value }: { value: string }) => <div>{value}</div>,
}));

vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: string }) => <div>{children}</div>,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP" },
    companies: [{ id: "company-1", name: "Paperclip", issuePrefix: "PAP" }],
    loading: false,
  }),
  useOptionalCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP" },
  }),
}));

const SAMPLE_DATABASE: RecordDatabase = {
  id: "db-1",
  companyId: "company-1",
  path: "connectors",
  name: "Connectors",
  singularName: "Connector",
  description: null,
  icon: null,
  instructions: null,
  useTitleInNaturalKey: true,
  naturalKeyColumnIds: [],
  accessMode: "company_open",
  schemaVersion: 1,
  createdByUserId: "user-1",
  createdByAgentId: null,
  archivedAt: null,
  createdAt: "2026-12-10T00:00:00.000Z",
  updatedAt: "2026-12-10T00:00:00.000Z",
};

const SAMPLE_COLUMNS: RecordColumn[] = [];

const SAMPLE_RECORD: CompanyRecordDetail = {
  id: "rec-1",
  companyId: "company-1",
  databaseId: "db-1",
  recordKey: "jira",
  naturalKeyHash: null,
  documentId: null,
  title: "Jira",
  properties: {},
  rawValues: {},
  attachments: [],
  body: "Live proof",
  document: null,
  linkedIssues: [],
  externalRef: null,
  generation: 1,
  position: 0,
  createdByUserId: "user-1",
  createdByAgentId: null,
  updatedByUserId: "user-1",
  updatedByAgentId: null,
  archivedAt: null,
  createdAt: "2026-12-10T00:00:00.000Z",
  updatedAt: "2026-12-10T00:00:00.000Z",
};

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
}

describe("RecordDetailDrawer resizing and persistence", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    window.localStorage.clear();
    setViewportWidth(1440);
    mockGetRecord.mockResolvedValue(SAMPLE_RECORD);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    window.localStorage.clear();
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
  });

  async function renderDrawer(recordId: string | null = "rec-1", wrapper?: (node: ReactNode) => ReactNode) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const element = (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <RecordDetailDrawer
            companyId="company-1"
            recordId={recordId}
            database={SAMPLE_DATABASE}
            columns={SAMPLE_COLUMNS}
            onClose={() => {}}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(wrapper ? wrapper(element) : element);
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  function getSheetContent(): HTMLElement {
    const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]');
    expect(sheet).not.toBeNull();
    return sheet!;
  }

  function getResizeHandle(): HTMLDivElement {
    const handle = document.querySelector<HTMLDivElement>(
      '[role="separator"][aria-label="Resize record drawer"]',
    );
    expect(handle).not.toBeNull();
    return handle!;
  }

  it("uses the default width, resizes by dragging, clamps bounds, and remembers width across remounts", async () => {
    await renderDrawer("rec-1");
    const sheet = getSheetContent();
    const handle = getResizeHandle();
    handle.setPointerCapture = vi.fn();

    expect(sheet.style.width).toBe("672px");

    // Drag left by 200px to widen to 872px
    await act(async () => {
      handle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          button: 0,
          pointerType: "mouse",
          clientX: 768,
        }),
      );
      handle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          clientX: 568,
        }),
      );
    });
    expect(sheet.style.width).toBe("872px");
    expect(document.body.style.cursor).toBe("col-resize");

    await act(async () => {
      handle.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 1,
          clientX: 568,
        }),
      );
    });

    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.recordDetailDrawerWidth)).toBe("872");
    expect(document.body.style.cursor).toBe("");

    // Unmount and mount a new drawer (simulating navigation to another database page)
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await renderDrawer("rec-1");
    expect(getSheetContent().style.width).toBe("872px");

    // Drag right past minimum clamps to 400px
    const nextHandle = getResizeHandle();
    nextHandle.setPointerCapture = vi.fn();
    await act(async () => {
      nextHandle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 2,
          button: 0,
          pointerType: "mouse",
          clientX: 568,
        }),
      );
      nextHandle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 2,
          clientX: 1400,
        }),
      );
      nextHandle.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 2,
          clientX: 1400,
        }),
      );
    });
    expect(getSheetContent().style.width).toBe("400px");
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.recordDetailDrawerWidth)).toBe("400");
  });

  it("clamps a wide saved width to the viewport without overwriting the saved preference", async () => {
    window.localStorage.setItem(DEVICE_STORAGE_KEYS.recordDetailDrawerWidth, "1100");
    setViewportWidth(900);

    await renderDrawer("rec-1");
    // 900 - 48 margin = 852
    expect(getSheetContent().style.width).toBe("852px");
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.recordDetailDrawerWidth)).toBe("1100");

    // Widening the viewport restores the saved 1100px width
    await act(async () => {
      setViewportWidth(1440);
      window.dispatchEvent(new Event("resize"));
    });
    expect(getSheetContent().style.width).toBe("1100px");
  });

  it("resets to default width on double-click and supports keyboard resizing", async () => {
    window.localStorage.setItem(DEVICE_STORAGE_KEYS.recordDetailDrawerWidth, "900");
    await renderDrawer("rec-1");

    const handle = getResizeHandle();
    expect(getSheetContent().style.width).toBe("900px");

    // Double-click resets to default and clears storage
    await act(async () => {
      handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(getSheetContent().style.width).toBe("672px");
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.recordDetailDrawerWidth)).toBeNull();

    // ArrowLeft widens by 24px, ArrowRight narrows by 24px
    await act(async () => {
      handle.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowLeft" }));
    });
    expect(getSheetContent().style.width).toBe("696px");
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.recordDetailDrawerWidth)).toBe("696");

    await act(async () => {
      handle.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight", shiftKey: true }),
      );
    });
    expect(getSheetContent().style.width).toBe("632px");
    expect(window.localStorage.getItem(DEVICE_STORAGE_KEYS.recordDetailDrawerWidth)).toBe("632");
  });

  it("remembers resized width across remounts even when only localStorage.setItem throws", async () => {
    window.localStorage.setItem(DEVICE_STORAGE_KEYS.recordDetailDrawerWidth, "500");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });

    await renderDrawer("rec-1");
    expect(getSheetContent().style.width).toBe("500px");

    const handle = getResizeHandle();
    handle.setPointerCapture = vi.fn();

    await act(async () => {
      handle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 3,
          button: 0,
          pointerType: "mouse",
          clientX: 768,
        }),
      );
      handle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 3,
          clientX: 618,
        }),
      );
      handle.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 3,
          clientX: 618,
        }),
      );
    });
    expect(getSheetContent().style.width).toBe("650px");

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await renderDrawer("rec-1");
    expect(getSheetContent().style.width).toBe("650px");

    // Reset in-memory fallback so later tests start clean.
    await act(async () => {
      getResizeHandle().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    setItemSpy.mockRestore();
  });

  it("ignores overlapping pointerdown events during an active drag so body styles restore cleanly", async () => {
    document.body.style.userSelect = "text";
    document.body.style.cursor = "auto";

    await renderDrawer("rec-1");
    const handle = getResizeHandle();
    handle.setPointerCapture = vi.fn();

    await act(async () => {
      handle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 10,
          button: 0,
          pointerType: "touch",
          clientX: 768,
        }),
      );
      // Second overlapping touch while drag is active should be ignored.
      handle.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 11,
          button: 0,
          pointerType: "touch",
          clientX: 700,
        }),
      );
      handle.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 10,
          clientX: 768,
        }),
      );
    });

    expect(document.body.style.userSelect).toBe("text");
    expect(document.body.style.cursor).toBe("auto");
  });

  it("renders a Promote action for an editable quarantined record and invokes promoteRecord", async () => {
    mockPromoteRecord.mockReset();
    mockGetRecord.mockResolvedValue({
      ...SAMPLE_RECORD,
      sourceTrust: {
        preset: "low_trust_review",
        disposition: "quarantined",
      },
    });
    await renderDrawer("rec-1", (node) => <TooltipProvider>{node}</TooltipProvider>);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const promoteButton = Array.from(document.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Promote",
    );
    expect(promoteButton).toBeDefined();
    await act(async () => {
      promoteButton!.click();
    });
    expect(mockPromoteRecord).toHaveBeenCalledTimes(1);
  });
});
