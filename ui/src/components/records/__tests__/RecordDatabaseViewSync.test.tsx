// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecordDatabaseDetail as RecordDatabaseDetailDto, RecordView } from "@paperclipai/shared";
import {
  persistLastRecordDatabaseView,
  readLastRecordDatabaseView,
  resolveRecordDatabaseView,
} from "@/components/records/record-utils";
import { RecordDatabaseDetail } from "@/pages/RecordDatabaseDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const mockRecordsApi = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  listDatabases: vi.fn(),
  queryRecords: vi.fn(),
  createView: vi.fn(),
  updateView: vi.fn(),
  deleteView: vi.fn(),
  updateDatabase: vi.fn(),
  updateRecord: vi.fn(),
}));

vi.mock("@/api/records", () => ({
  recordsApi: mockRecordsApi,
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
    toggleArchive: vi.fn(),
  }),
}));

vi.mock("@/api/agents", () => ({
  agentsApi: { list: vi.fn().mockResolvedValue([]) },
}));

vi.mock("@/api/access", () => ({
  accessApi: { listUserDirectory: vi.fn().mockResolvedValue({ users: [] }) },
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

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({
    breadcrumbs: [],
    setBreadcrumbs: vi.fn(),
  }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn(), dismissToast: vi.fn() }),
}));

vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: ({ value }: { value: string }) => <div>{value}</div>,
}));

const TABLE_VIEW: RecordView = {
  id: "view-all-records",
  companyId: "company-1",
  databaseId: "db-connectors",
  name: "All Records",
  layout: "table",
  groupByColumnId: null,
  filters: [],
  sorts: [{ field: "position", direction: "asc" }],
  visibleColumnIds: null,
  position: 0,
  isDefault: true,
  createdAt: "2026-12-10T00:00:00.000Z",
  updatedAt: "2026-12-10T00:00:00.000Z",
};

const BOARD_VIEW: RecordView = {
  id: "view-by-status",
  companyId: "company-1",
  databaseId: "db-connectors",
  name: "By Status",
  layout: "board",
  groupByColumnId: "col-status",
  filters: [],
  sorts: [{ field: "position", direction: "asc" }],
  visibleColumnIds: null,
  position: 1,
  isDefault: false,
  createdAt: "2026-12-10T00:00:00.000Z",
  updatedAt: "2026-12-10T00:00:00.000Z",
};

const SAMPLE_DATABASE: RecordDatabaseDetailDto = {
  id: "db-connectors",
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
  columns: [
    {
      id: "col-status",
      companyId: "company-1",
      databaseId: "db-connectors",
      key: "status",
      name: "Status",
      description: null,
      kind: "status",
      config: {
        options: [
          { id: "opt-1", key: "ready", label: "Ready", tone: "success", group: "done" },
        ],
      },
      required: false,
      position: 0,
      relationTargetDatabaseId: null,
      pairedColumnId: null,
      isCanonicalEdgeOwner: false,
      archivedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    },
  ],
  views: [TABLE_VIEW, BOARD_VIEW],
  derivedJsonSchema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "connectors",
    title: "Connectors",
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
  recordCount: 0,
};

describe("resolveRecordDatabaseView", () => {
  it("prioritizes URL view param, then stored last view, then database default", () => {
    expect(
      resolveRecordDatabaseView({
        urlViewParam: BOARD_VIEW.id,
        storedViewToken: TABLE_VIEW.id,
        savedViews: [TABLE_VIEW, BOARD_VIEW],
      }),
    ).toEqual({ kind: "saved", view: BOARD_VIEW, token: BOARD_VIEW.id });

    expect(
      resolveRecordDatabaseView({
        urlViewParam: null,
        storedViewToken: BOARD_VIEW.id,
        savedViews: [TABLE_VIEW, BOARD_VIEW],
      }),
    ).toEqual({ kind: "saved", view: BOARD_VIEW, token: BOARD_VIEW.id });

    expect(
      resolveRecordDatabaseView({
        urlViewParam: "deleted-view-id",
        storedViewToken: BOARD_VIEW.id,
        savedViews: [TABLE_VIEW, BOARD_VIEW],
      }),
    ).toEqual({ kind: "saved", view: BOARD_VIEW, token: BOARD_VIEW.id });

    expect(
      resolveRecordDatabaseView({
        urlViewParam: null,
        storedViewToken: "stale-id",
        savedViews: [TABLE_VIEW, BOARD_VIEW],
      }),
    ).toEqual({ kind: "saved", view: TABLE_VIEW, token: TABLE_VIEW.id });

    expect(
      resolveRecordDatabaseView({
        urlViewParam: "board",
        storedViewToken: null,
        savedViews: [],
      }),
    ).toEqual({ kind: "fallback", layout: "board", token: "board" });
  });
});

describe("RecordDatabaseDetail URL sync and last-view persistence", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latestSearch = "";

  function LocationObserver() {
    const location = useLocation();
    latestSearch = location.search;
    return null;
  }

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    window.localStorage.clear();
    latestSearch = "";
    mockRecordsApi.getDatabase.mockResolvedValue(SAMPLE_DATABASE);
    mockRecordsApi.listDatabases.mockResolvedValue({ databases: [SAMPLE_DATABASE], folders: [] });
    mockRecordsApi.queryRecords.mockResolvedValue({ records: [], nextCursor: null });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  async function renderDatabasePage(initialEntry: string) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <LocationObserver />
            <Routes>
              <Route path="/records/:path" element={<RecordDatabaseDetail databasePath="connectors" />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  it("syncs the active view into the URL and defaults to the last visited view on return", async () => {
    await renderDatabasePage("/records/connectors");
    expect(latestSearch).toBe(`?view=${TABLE_VIEW.id}`);
    expect(readLastRecordDatabaseView(SAMPLE_DATABASE.id)).toBe(TABLE_VIEW.id);

    const byStatusTab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("By Status"),
    );
    expect(byStatusTab).toBeDefined();

    await act(async () => {
      byStatusTab!.click();
    });

    expect(latestSearch).toBe(`?view=${BOARD_VIEW.id}`);
    expect(readLastRecordDatabaseView(SAMPLE_DATABASE.id)).toBe(BOARD_VIEW.id);

    // Unmount and revisit without ?view= -> defaults to the last view ("By Status") and syncs URL
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await renderDatabasePage("/records/connectors");

    expect(latestSearch).toBe(`?view=${BOARD_VIEW.id}`);
    const activeTab = container.querySelector('button[aria-pressed="true"], button[data-active="true"]');
    expect(activeTab?.textContent ?? container.textContent).toContain("By Status");
  });

  it("honors a shared ?view= URL parameter over a different stored last view while preserving ?record=", async () => {
    persistLastRecordDatabaseView(SAMPLE_DATABASE.id, TABLE_VIEW.id);

    await renderDatabasePage(`/records/connectors?view=${BOARD_VIEW.id}&record=rec-42`);

    const params = new URLSearchParams(latestSearch);
    expect(params.get("view")).toBe(BOARD_VIEW.id);
    expect(params.get("record")).toBe("rec-42");
    expect(readLastRecordDatabaseView(SAMPLE_DATABASE.id)).toBe(BOARD_VIEW.id);
  });

  it("fires queryRecords once with resolved view params and defers listDatabases on cold open", async () => {
    const customDefaultView: RecordView = {
      ...TABLE_VIEW,
      id: "view-custom-sort",
      sorts: [{ field: "createdAt", direction: "desc" }],
    };
    mockRecordsApi.getDatabase.mockResolvedValue({
      ...SAMPLE_DATABASE,
      views: [customDefaultView, BOARD_VIEW],
    });
    mockRecordsApi.queryRecords.mockClear();
    mockRecordsApi.listDatabases.mockClear();

    await renderDatabasePage("/records/connectors");

    expect(mockRecordsApi.listDatabases).not.toHaveBeenCalled();
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "connectors",
      expect.objectContaining({
        sorts: [{ field: "createdAt", direction: "desc" }],
      }),
      { signal: expect.any(AbortSignal) },
    );
  });

  it("debounces rapid search input into a single queryRecords call and clears immediately", async () => {
    const alphaRecord = {
      id: "rec-alpha",
      companyId: "company-1",
      databaseId: SAMPLE_DATABASE.id,
      recordKey: "alpha",
      title: "Alpha Connector",
      properties: {},
      position: 0,
      generation: 1,
      archivedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    };
    const gitRecord = {
      ...alphaRecord,
      id: "rec-git",
      recordKey: "git",
      title: "GitHub Connector",
    };
    mockRecordsApi.queryRecords.mockImplementation(
      async (_companyId: string, _db: string, payload: { search?: string }) => ({
        records: payload.search === "git" ? [gitRecord] : [alphaRecord],
        nextCursor: null,
      }),
    );
    mockRecordsApi.queryRecords.mockClear();
    await renderDatabasePage("/records/connectors");
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Alpha Connector");

    const searchToggle = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("search"),
    );
    if (searchToggle) {
      await act(async () => {
        searchToggle.click();
      });
    }
    const searchInput = container.querySelector(
      'input[type="search"], input[placeholder*="Search"], input[aria-label*="Search"]',
    ) as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();

    const setInputValue = (el: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    mockRecordsApi.queryRecords.mockClear();
    await act(async () => {
      setInputValue(searchInput!, "g");
      setInputValue(searchInput!, "gi");
      setInputValue(searchInput!, "git");
    });

    // Debounce timer has not elapsed yet -> 0 queryRecords calls.
    expect(mockRecordsApi.queryRecords).not.toHaveBeenCalled();

    // After debounce window, fires exactly once with the final search term.
    await vi.waitFor(
      () => {
        expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
      },
      { timeout: 1000 },
    );
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "connectors",
      expect.objectContaining({ search: "git" }),
      { signal: expect.any(AbortSignal) },
    );
    await vi.waitFor(() => {
      expect(container.textContent).toContain("GitHub Connector");
    });

    // Clearing the search input resets the query immediately without waiting for debounce,
    // restoring the cached unfiltered records without a redundant refetch.
    mockRecordsApi.queryRecords.mockClear();
    await act(async () => {
      setInputValue(searchInput!, "");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.textContent).toContain("Alpha Connector");
    expect(mockRecordsApi.queryRecords).not.toHaveBeenCalled();
  });

  it("does not refetch getDatabase or queryRecords on window focus or immediate revisit within staleTime", async () => {
    const sharedQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mockRecordsApi.getDatabase.mockClear();
    mockRecordsApi.queryRecords.mockClear();

    const mountWithSharedClient = async (entry: string) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={sharedQueryClient}>
            <MemoryRouter initialEntries={[entry]}>
              <LocationObserver />
              <Routes>
                <Route path="/records/:path" element={<RecordDatabaseDetail databasePath="connectors" />} />
              </Routes>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      }
    };

    await mountWithSharedClient("/records/connectors");
    expect(mockRecordsApi.getDatabase).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);

    // Simulate window focus churn — neither query should refetch while fresh.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(mockRecordsApi.getDatabase).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);

    // Unmount and immediately revisit with the same QueryClient — cached data stays fresh.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await mountWithSharedClient("/records/connectors");
    expect(mockRecordsApi.getDatabase).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
  });

  it("waits for URL ?view= hydration before querying records when switching views via route state", async () => {
    const filteredBoardView: RecordView = {
      ...BOARD_VIEW,
      filters: [{ field: "status", operator: "eq", value: "ready" }],
    };
    mockRecordsApi.getDatabase.mockResolvedValue({
      ...SAMPLE_DATABASE,
      views: [TABLE_VIEW, filteredBoardView],
    });
    mockRecordsApi.queryRecords.mockClear();

    await renderDatabasePage(`/records/connectors?view=${filteredBoardView.id}`);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "connectors",
      expect.objectContaining({
        filters: [{ field: "status", operator: "eq", value: "ready" }],
      }),
      { signal: expect.any(AbortSignal) },
    );
  });

  it("keeps records loaded when switching fallback layout between Table and Board with no saved views", async () => {
    const sampleRecord = {
      id: "rec-fallback-1",
      companyId: "company-1",
      databaseId: SAMPLE_DATABASE.id,
      recordKey: "fallback-1",
      title: "Fallback Item",
      properties: { status: "ready" },
      position: 0,
      generation: 1,
      archivedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    };
    mockRecordsApi.getDatabase.mockResolvedValue({
      ...SAMPLE_DATABASE,
      views: [],
    });
    mockRecordsApi.queryRecords.mockResolvedValue({
      records: [sampleRecord],
      nextCursor: null,
    });
    mockRecordsApi.queryRecords.mockClear();

    await renderDatabasePage("/records/connectors?view=table");
    expect(latestSearch).toBe("?view=table");
    expect(container.textContent).toContain("Fallback Item");

    const boardButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Board",
    );
    expect(boardButton).toBeDefined();

    await act(async () => {
      boardButton!.click();
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    expect(latestSearch).toBe("?view=board");
    expect(container.textContent).toContain("Fallback Item");
  });
});
