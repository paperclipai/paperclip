// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecordDatabaseDetail as RecordDatabaseDetailDto, RecordView } from "@paperclipai/shared";
import {
  persistLastRecordDatabaseView,
  readLastRecordDatabaseView,
  resolveRecordDatabaseView,
} from "@/components/records/record-utils";
import { RecordDatabaseDetail } from "@/pages/RecordDatabaseDetail";
import { RecordPathRoute } from "@/pages/RecordDatabases";
import { recordDatabaseQueryOptions } from "@/pages/records/records-queries";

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
    window.history.replaceState(null, "", "/");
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

  it("canonicalizes database refs and seeds id/path alias cache entries on fetch", async () => {
    const aeoDatabase: RecordDatabaseDetailDto = {
      ...SAMPLE_DATABASE,
      id: "db-aeo-citations",
      path: "aeo/citations",
      name: "Citations",
      views: [
        {
          ...TABLE_VIEW,
          id: "view-aeo-all",
          databaseId: "db-aeo-citations",
        },
      ],
    };
    mockRecordsApi.getDatabase.mockReset();
    mockRecordsApi.getDatabase.mockResolvedValue(aeoDatabase);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await queryClient.fetchQuery(recordDatabaseQueryOptions("company-1", "AEO/Citations"));
    expect(mockRecordsApi.getDatabase).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.getDatabase).toHaveBeenCalledWith(
      "company-1",
      "aeo/citations",
      { signal: expect.any(AbortSignal) },
    );

    // Percent-encoded path, trimmed/slashed path, and database UUID alias must all hit cache with 0 extra fetches.
    const byEncoded = await queryClient.fetchQuery(
      recordDatabaseQueryOptions("company-1", "aeo%2Fcitations"),
    );
    const byId = await queryClient.fetchQuery(
      recordDatabaseQueryOptions("company-1", "db-aeo-citations"),
    );
    const bySlashed = await queryClient.fetchQuery(
      recordDatabaseQueryOptions("company-1", "/aeo/citations/"),
    );

    expect(byEncoded.id).toBe("db-aeo-citations");
    expect(byId.path).toBe("aeo/citations");
    expect(bySlashed.id).toBe("db-aeo-citations");
    expect(mockRecordsApi.getDatabase).toHaveBeenCalledTimes(1);
  });

  it("remounts RecordDatabaseDetail cleanly on cross-database navigation with 1x getDatabase and 0 stale previous-DB queries", async () => {
    const campaignsDb: RecordDatabaseDetailDto = {
      ...SAMPLE_DATABASE,
      id: "db-campaigns",
      path: "marketing/campaigns",
      name: "Campaigns",
      views: [
        {
          ...TABLE_VIEW,
          id: "view-campaigns-all",
          databaseId: "db-campaigns",
          filters: [{ field: "status", operator: "eq", value: "ready" }],
        },
      ],
    };
    const citationsDb: RecordDatabaseDetailDto = {
      ...SAMPLE_DATABASE,
      id: "db-citations",
      path: "aeo/citations",
      name: "Citations",
      views: [
        {
          ...TABLE_VIEW,
          id: "view-citations-all",
          databaseId: "db-citations",
          filters: [],
        },
      ],
    };

    mockRecordsApi.listDatabases.mockResolvedValue({
      databases: [campaignsDb, citationsDb],
      folders: [],
    });
    mockRecordsApi.getDatabase.mockReset();
    mockRecordsApi.getDatabase.mockImplementation(async (_companyId: string, dbRef: string) => {
      if (dbRef === "marketing/campaigns" || dbRef === "db-campaigns") return campaignsDb;
      if (dbRef === "aeo/citations" || dbRef === "db-citations") return citationsDb;
      throw new Error(`Unexpected dbRef: ${dbRef}`);
    });
    mockRecordsApi.queryRecords.mockReset();
    mockRecordsApi.queryRecords.mockResolvedValue({ records: [], nextCursor: null });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let navigateFn: ReturnType<typeof useNavigate> | null = null;
    function NavHarness() {
      navigateFn = useNavigate();
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/records/marketing/campaigns"]}>
            <LocationObserver />
            <NavHarness />
            <Routes>
              <Route path="/records/*" element={<RecordPathRoute />} />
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

    expect(mockRecordsApi.getDatabase).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);

    // Type a search query in Campaigns to verify cross-DB navigation does not leak stale local state.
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
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(searchInput!, "launch");
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await vi.waitFor(
      () => {
        expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
          "company-1",
          "marketing/campaigns",
          expect.objectContaining({ search: "launch" }),
          { signal: expect.any(AbortSignal) },
        );
      },
      { timeout: 1000 },
    );

    mockRecordsApi.getDatabase.mockClear();
    mockRecordsApi.queryRecords.mockClear();

    // Navigate cross-database from marketing/campaigns -> aeo/citations
    await act(async () => {
      navigateFn!("/records/aeo/citations");
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    expect(mockRecordsApi.getDatabase).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.getDatabase).toHaveBeenCalledWith(
      "company-1",
      "aeo/citations",
      { signal: expect.any(AbortSignal) },
    );
    // Must not fire any stale marketing/campaigns queries or leak Campaigns search/filters into Citations.
    const staleCampaignCalls = mockRecordsApi.queryRecords.mock.calls.filter(
      (call) => call[1] === "marketing/campaigns",
    );
    expect(staleCampaignCalls).toHaveLength(0);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "aeo/citations",
      expect.objectContaining({
        search: undefined,
        filters: [],
      }),
      { signal: expect.any(AbortSignal) },
    );
  });

  it("fires exactly 1x queryRecords on saved-view tab click and preserves Back/Forward URL sync and manual edits", async () => {
    const filteredBoardView: RecordView = {
      ...BOARD_VIEW,
      filters: [{ field: "status", operator: "eq", value: "ready" }],
      sorts: [{ field: "createdAt", direction: "desc" }],
      settings: { cardPreview: "document" },
    };
    const sampleRecord = {
      id: "rec-view-1",
      companyId: "company-1",
      databaseId: SAMPLE_DATABASE.id,
      recordKey: "view-1",
      title: "View Switch Item",
      properties: { status: "ready" },
      position: 0,
      generation: 1,
      archivedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    };
    mockRecordsApi.getDatabase.mockResolvedValue({
      ...SAMPLE_DATABASE,
      views: [TABLE_VIEW, filteredBoardView],
    });
    mockRecordsApi.queryRecords.mockResolvedValue({
      records: [sampleRecord],
      nextCursor: null,
    });
    mockRecordsApi.queryRecords.mockClear();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let navigateFn: ReturnType<typeof useNavigate> | null = null;
    function NavHarness() {
      navigateFn = useNavigate();
      return null;
    }

    window.history.replaceState(null, "", "/records/connectors");
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <BrowserRouter>
            <LocationObserver />
            <NavHarness />
            <Routes>
              <Route path="/records/:path" element={<RecordDatabaseDetail databasePath="connectors" />} />
            </Routes>
          </BrowserRouter>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
    expect(latestSearch).toBe(`?view=${TABLE_VIEW.id}`);

    // Click "By Status" tab -> must fire exactly 1x POST .../records/query with board view params.
    mockRecordsApi.queryRecords.mockClear();
    const byStatusTab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("By Status"),
    );
    expect(byStatusTab).toBeDefined();

    await act(async () => {
      byStatusTab!.click();
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    expect(latestSearch).toBe(`?view=${filteredBoardView.id}`);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "connectors",
      expect.objectContaining({
        filters: [{ field: "status", operator: "eq", value: "ready" }],
        sorts: [{ field: "createdAt", direction: "desc" }],
        includeBody: true,
      }),
      { signal: expect.any(AbortSignal) },
    );

    // Browser Back returns to All Records (already fresh in cache -> 0 redundant fetches).
    mockRecordsApi.queryRecords.mockClear();
    await act(async () => {
      navigateFn!(-1);
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(latestSearch).toBe(`?view=${TABLE_VIEW.id}`);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(0);

    // Browser Forward returns to By Status (already fresh in cache -> 0 redundant fetches).
    await act(async () => {
      navigateFn!(1);
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(latestSearch).toBe(`?view=${filteredBoardView.id}`);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(0);

    // Switch back to All Records and verify manual sort edit updates queryPayload,
    // updates the visible column aria-sort, and survives a database metadata refresh.
    const allRecordsTab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("All Records"),
    );
    expect(allRecordsTab).toBeDefined();
    await act(async () => {
      allRecordsTab!.click();
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(latestSearch).toBe(`?view=${TABLE_VIEW.id}`);

    mockRecordsApi.queryRecords.mockClear();
    mockRecordsApi.updateView.mockResolvedValue({
      ...TABLE_VIEW,
      sorts: [{ field: "title", direction: "asc" }],
    });

    const findTitleHeader = () =>
      Array.from(container.querySelectorAll("th")).find(
        (th) => th.hasAttribute("aria-sort") && th.textContent?.includes("Connector"),
      );
    const titleHeader = findTitleHeader();
    expect(titleHeader).toBeDefined();
    expect(titleHeader?.getAttribute("aria-sort")).toBe("none");
    const sortButton = titleHeader!.querySelector("button");
    expect(sortButton).not.toBeNull();

    await act(async () => {
      sortButton!.click();
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    expect(findTitleHeader()?.getAttribute("aria-sort")).toBe("ascending");
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "connectors",
      expect.objectContaining({
        sorts: [{ field: "title", direction: "asc" }],
      }),
      { signal: expect.any(AbortSignal) },
    );

    // Metadata refresh for the database must not wipe the local manual sort edit.
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["records", "company-1", "database", "connectors", false],
      });
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(findTitleHeader()?.getAttribute("aria-sort")).toBe("ascending");
  });

  it("preserves local sort overrides across fallback layout changes via View Settings (Table -> Board -> Table)", async () => {
    const sampleRecord = {
      id: "rec-fallback-sort-1",
      companyId: "company-1",
      databaseId: SAMPLE_DATABASE.id,
      recordKey: "fallback-sort-1",
      title: "Fallback Sort Item",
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

    await renderDatabasePage("/records/connectors?view=table");
    expect(latestSearch).toBe("?view=table");

    const findTitleHeader = () =>
      Array.from(container.querySelectorAll("th")).find(
        (th) => th.hasAttribute("aria-sort") && th.textContent?.includes("Connector"),
      );
    const initialHeader = findTitleHeader();
    expect(initialHeader?.getAttribute("aria-sort")).toBe("none");

    // Apply a manual sort edit on the fallback table view.
    mockRecordsApi.queryRecords.mockClear();
    await act(async () => {
      initialHeader!.querySelector("button")!.click();
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(findTitleHeader()?.getAttribute("aria-sort")).toBe("ascending");
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "connectors",
      expect.objectContaining({
        sorts: [{ field: "title", direction: "asc" }],
      }),
      { signal: expect.any(AbortSignal) },
    );

    // Open View Settings -> Layout and switch Table -> Board.
    const viewSettingsTrigger = container.querySelector(
      'button[aria-label="View settings"]',
    ) as HTMLButtonElement | null;
    expect(viewSettingsTrigger).not.toBeNull();
    await act(async () => {
      viewSettingsTrigger!.click();
    });
    const layoutMenuBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Layout") && btn.textContent?.includes("Table"),
    );
    expect(layoutMenuBtn).toBeDefined();
    await act(async () => {
      layoutMenuBtn!.click();
    });

    mockRecordsApi.queryRecords.mockClear();
    const boardOptionBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Board" && !container.contains(btn),
    );
    expect(boardOptionBtn).toBeDefined();
    await act(async () => {
      boardOptionBtn!.click();
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(latestSearch).toBe("?view=board");
    expect(container.textContent).toContain("Fallback Sort Item");
    // Query payload did not reset back to default position sort (0 redundant fetches because payload is unchanged).
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(0);

    // Switch back Board -> Table via View Settings and verify the manual sort survived.
    const tableOptionBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Table" && !container.contains(btn),
    );
    expect(tableOptionBtn).toBeDefined();
    await act(async () => {
      tableOptionBtn!.click();
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(latestSearch).toBe("?view=table");
    expect(findTitleHeader()?.getAttribute("aria-sort")).toBe("ascending");
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(0);
  });
});
