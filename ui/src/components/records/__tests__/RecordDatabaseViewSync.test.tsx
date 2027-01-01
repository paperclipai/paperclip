// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecordDatabaseDetail as RecordDatabaseDetailDto, RecordView } from "@paperclipai/shared";
import {
  buildRecordDatabaseHref,
  mergeRecordFilterClauses,
  parseRecordFilterParam,
  parseRecordFiltersFromSearchParams,
  persistLastRecordDatabaseView,
  readLastRecordDatabaseView,
  resolveRecordDatabaseView,
  serializeRecordFilterClause,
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
  getRecord: vi.fn(),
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
  useOptionalToastActions: () => ({ pushToast: vi.fn(), dismissToast: vi.fn() }),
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

describe("URL record filter serialization and parsing", () => {
  const columns = [
    ...SAMPLE_DATABASE.columns,
    {
      ...SAMPLE_DATABASE.columns[0]!,
      id: "col-score",
      key: "score",
      name: "Score",
      kind: "number" as const,
      config: {},
      position: 1,
    },
    {
      ...SAMPLE_DATABASE.columns[0]!,
      id: "col-published",
      key: "published",
      name: "Published",
      kind: "boolean" as const,
      config: {},
      position: 2,
    },
    {
      ...SAMPLE_DATABASE.columns[0]!,
      id: "col-url",
      key: "url",
      name: "URL",
      kind: "url" as const,
      config: {},
      position: 3,
    },
    {
      ...SAMPLE_DATABASE.columns[0]!,
      id: "col-due-date",
      key: "dueDate",
      name: "Due Date",
      kind: "date" as const,
      config: {},
      position: 4,
    },
    {
      ...SAMPLE_DATABASE.columns[0]!,
      id: "col-campaign",
      key: "campaign",
      name: "Campaign",
      kind: "relation" as const,
      config: { cardinality: "one" as const },
      position: 5,
    },
  ];

  it("round-trips scalar, colon-containing, unary, and array filter clauses", () => {
    const clauses = [
      { field: "status", operator: "eq" as const, value: "ready" },
      { field: "url", operator: "eq" as const, value: "https://paperclip.app/docs:latest" },
      { field: "score", operator: "gte" as const, value: 42 },
      { field: "published", operator: "eq" as const, value: true },
      { field: "hasLinkedTasks", operator: "eq" as const, value: false },
      { field: "createdAt", operator: "gte" as const, value: "2026-12-01T00:00:00Z" },
      { field: "dueDate", operator: "contains" as const, value: "2026-12" },
      { field: "status", operator: "is_not_empty" as const },
      { field: "status", operator: "in" as const, value: ["ready", "draft"] },
    ];

    const href = buildRecordDatabaseHref("marketing/assets", {
      view: "view-1",
      filters: clauses,
    });
    const parsedUrl = new URL(href, "https://example.test");
    expect(parsedUrl.pathname).toBe("/databases/marketing/assets");
    expect(parsedUrl.searchParams.get("view")).toBe("view-1");

    expect(parseRecordFiltersFromSearchParams(parsedUrl.searchParams, columns)).toEqual(clauses);
  });

  it("ignores malformed, unsupported-operator, invalid-date, or unknown-column filter params and deduplicates merged filters", () => {
    expect(parseRecordFilterParam("bad", columns)).toBeNull();
    expect(parseRecordFilterParam("status:unknown_op:ready", columns)).toBeNull();
    expect(parseRecordFilterParam("nonexistent:eq:foo", columns)).toBeNull();
    expect(parseRecordFilterParam("score:gt:not-a-number", columns)).toBeNull();
    expect(parseRecordFilterParam("status:eq:", columns)).toBeNull();
    expect(parseRecordFilterParam("hasLinkedTasks:contains:true", columns)).toBeNull();
    expect(parseRecordFilterParam("published:gt:true", columns)).toBeNull();
    expect(parseRecordFilterParam("score:contains:42", columns)).toBeNull();
    expect(parseRecordFilterParam("campaign:gt:rec-1", columns)).toBeNull();
    expect(parseRecordFilterParam("createdAt:eq:not-a-date", columns)).toBeNull();
    expect(parseRecordFilterParam("createdAt:contains:2026", columns)).toBeNull();
    expect(parseRecordFilterParam("dueDate:gte:not-a-date", columns)).toBeNull();

    const merged = mergeRecordFilterClauses(
      [{ field: "col-status", operator: "eq", value: "ready" }],
      [
        { field: "status", operator: "eq", value: "ready" },
        { field: "published", operator: "eq", value: true },
      ],
      columns,
    );
    expect(merged).toEqual([
      { field: "col-status", operator: "eq", value: "ready" },
      { field: "published", operator: "eq", value: true },
    ]);
    expect(serializeRecordFilterClause({ field: "status", operator: "is_empty" })).toBe(
      "status:is_empty",
    );
  });

  it("parses and builds record ID URL parameters (?ids=..., ?id=..., and filter=id:in:...) without shadowing custom id columns", () => {
    const id1 = "11111111-1111-4111-8111-111111111111";
    const id2 = "22222222-2222-4222-8222-222222222222";

    const href = buildRecordDatabaseHref("support/plain-requests", {
      ids: [id1, id2, "not-a-uuid", id1],
      overrideFilters: true,
    });
    const parsedUrl = new URL(href, "https://example.test");
    expect(parsedUrl.pathname).toBe("/databases/support/plain-requests");
    expect(parsedUrl.searchParams.get("ids")).toBe(`${id1},${id2}`);
    expect(parsedUrl.searchParams.get("filterOverride")).toBe("1");
    expect(parseRecordFiltersFromSearchParams(parsedUrl.searchParams, columns)).toEqual([
      { field: "recordId", operator: "in", value: [id1, id2] },
    ]);

    const singleParams = new URLSearchParams(`id=${id1}`);
    expect(parseRecordFiltersFromSearchParams(singleParams, columns)).toEqual([
      { field: "recordId", operator: "eq", value: id1 },
    ]);

    const filterParams = new URLSearchParams(`filter=id:in:${id1},${id2}`);
    expect(parseRecordFiltersFromSearchParams(filterParams, columns)).toEqual([
      { field: "recordId", operator: "in", value: [id1, id2] },
    ]);

    expect(parseRecordFilterParam("id:eq:not-a-uuid", columns)).toBeNull();
    expect(parseRecordFilterParam(`id:contains:${id1}`, columns)).toBeNull();

    const columnsWithCustomId = [
      ...columns,
      {
        ...columns[0]!,
        id: "col-custom-id",
        key: "id",
        name: "External ID",
        kind: "text" as const,
        config: {},
        position: 6,
      },
    ];
    expect(parseRecordFilterParam("id:eq:INV-001", columnsWithCustomId)).toEqual({
      field: "id",
      operator: "eq",
      value: "INV-001",
    });
    expect(parseRecordFiltersFromSearchParams(parsedUrl.searchParams, columnsWithCustomId)).toEqual([
      { field: "recordId", operator: "in", value: [id1, id2] },
    ]);

    // Custom `recordid` column: `filter=id:eq:<uuid>` must resolve to `record_id`, not `recordId`
    const columnsWithCustomRecordid = [
      ...columns,
      {
        ...columns[0]!,
        id: "col-custom-recordid",
        key: "recordid",
        name: "Legacy Record ID",
        kind: "text" as const,
        config: {},
        position: 6,
      },
    ];
    expect(parseRecordFilterParam(`id:eq:${id1}`, columnsWithCustomRecordid)).toEqual({
      field: "record_id",
      operator: "eq",
      value: id1,
    });
    expect(parseRecordFilterParam("recordId:eq:LEG-01", columnsWithCustomRecordid)).toEqual({
      field: "recordId",
      operator: "eq",
      value: "LEG-01",
    });

    // Three-way collision (`id`, `recordid`, `record_id`): falls back to reserved `$recordId`
    const columnsWithAllThree = [
      ...columnsWithCustomId,
      {
        ...columns[0]!,
        id: "col-custom-recordid",
        key: "recordid",
        name: "Legacy Record ID",
        kind: "text" as const,
        config: {},
        position: 7,
      },
      {
        ...columns[0]!,
        id: "col-custom-record-snake-id",
        key: "record_id",
        name: "Snake Record ID",
        kind: "text" as const,
        config: {},
        position: 8,
      },
    ];
    expect(parseRecordFiltersFromSearchParams(parsedUrl.searchParams, columnsWithAllThree)).toEqual([
      { field: "$recordId", operator: "in", value: [id1, id2] },
    ]);
    expect(parseRecordFilterParam(`$recordId:eq:${id1}`, columnsWithAllThree)).toEqual({
      field: "$recordId",
      operator: "eq",
      value: id1,
    });

    // Overflow (>100 unique valid IDs): falls back to unfiltered database href instead of silently truncating
    const overflowIds = Array.from({ length: 101 }, (_, idx) => {
      const hex = (idx + 1).toString(16).padStart(12, "0");
      return `11111111-1111-4111-8111-${hex}`;
    });
    expect(
      buildRecordDatabaseHref("support/plain-requests", {
        ids: overflowIds,
        overrideFilters: true,
      }),
    ).toBe("/databases/support/plain-requests");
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

  async function flushTicks(count = 4) {
    for (let i = 0; i < count; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  function makeSampleRecord(id: string, title: string) {
    return {
      id,
      companyId: "company-1",
      databaseId: SAMPLE_DATABASE.id,
      recordKey: id,
      title,
      properties: { status: "ready" },
      position: 0,
      generation: 1,
      archivedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    };
  }

  function findTitleHeader() {
    return Array.from(container.querySelectorAll("th")).find(
      (th) => th.hasAttribute("aria-sort") && th.textContent?.includes("Connector"),
    );
  }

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
              <Route path="/databases/:path" element={<RecordDatabaseDetail databasePath="connectors" />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushTicks();
  }

  it("syncs the active view into the URL and defaults to the last visited view on return", async () => {
    await renderDatabasePage("/databases/connectors");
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
    await renderDatabasePage("/databases/connectors");

    expect(latestSearch).toBe(`?view=${BOARD_VIEW.id}`);
    const activeTab = container.querySelector('button[aria-pressed="true"], button[data-active="true"]');
    expect(activeTab?.textContent ?? container.textContent).toContain("By Status");
  });

  it("honors a shared ?view= URL parameter over a different stored last view while preserving ?record=", async () => {
    persistLastRecordDatabaseView(SAMPLE_DATABASE.id, TABLE_VIEW.id);

    await renderDatabasePage(`/databases/connectors?view=${BOARD_VIEW.id}&record=rec-42`);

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

    await renderDatabasePage("/databases/connectors");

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
    await renderDatabasePage("/databases/connectors");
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
                <Route path="/databases/:path" element={<RecordDatabaseDetail databasePath="connectors" />} />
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

    await mountWithSharedClient("/databases/connectors");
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
    await mountWithSharedClient("/databases/connectors");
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

    await renderDatabasePage(`/databases/connectors?view=${filteredBoardView.id}`);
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

    await renderDatabasePage("/databases/connectors?view=table");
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
          <MemoryRouter initialEntries={["/databases/marketing/campaigns"]}>
            <LocationObserver />
            <NavHarness />
            <Routes>
              <Route path="/databases/*" element={<RecordPathRoute />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushTicks();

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
      navigateFn!("/databases/aeo/citations");
    });
    await flushTicks(6);

    expect(mockRecordsApi.getDatabase).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.getDatabase).toHaveBeenCalledWith(
      "company-1",
      "aeo/citations",
      { signal: expect.any(AbortSignal) },
    );
    const staleCampaignCalls = mockRecordsApi.queryRecords.mock.calls.filter(
      (call) => call[1] === "marketing/campaigns",
    );
    expect(staleCampaignCalls).toHaveLength(0);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "aeo/citations",
      expect.objectContaining({ search: undefined, filters: [] }),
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
    mockRecordsApi.getDatabase.mockResolvedValue({
      ...SAMPLE_DATABASE,
      views: [TABLE_VIEW, filteredBoardView],
    });
    mockRecordsApi.queryRecords.mockResolvedValue({
      records: [makeSampleRecord("rec-view-1", "View Switch Item")],
      nextCursor: null,
    });
    mockRecordsApi.queryRecords.mockClear();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let navigateFn: ReturnType<typeof useNavigate> | null = null;
    function NavHarness() {
      navigateFn = useNavigate();
      return null;
    }

    window.history.replaceState(null, "", "/databases/connectors");
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <BrowserRouter>
            <LocationObserver />
            <NavHarness />
            <Routes>
              <Route path="/databases/:path" element={<RecordDatabaseDetail databasePath="connectors" />} />
            </Routes>
          </BrowserRouter>
        </QueryClientProvider>,
      );
    });
    await flushTicks();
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
    await flushTicks();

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

    // Browser Back/Forward reuse fresh cached results with 0 redundant fetches.
    mockRecordsApi.queryRecords.mockClear();
    await act(async () => {
      navigateFn!(-1);
    });
    await flushTicks();
    expect(latestSearch).toBe(`?view=${TABLE_VIEW.id}`);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(0);

    await act(async () => {
      navigateFn!(1);
    });
    await flushTicks();
    expect(latestSearch).toBe(`?view=${filteredBoardView.id}`);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(0);

    // Switch back to All Records and verify manual sort edit updates queryPayload,
    // updates aria-sort, and survives a database metadata refresh.
    const allRecordsTab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("All Records"),
    );
    expect(allRecordsTab).toBeDefined();
    await act(async () => {
      allRecordsTab!.click();
    });
    await flushTicks();
    expect(latestSearch).toBe(`?view=${TABLE_VIEW.id}`);

    mockRecordsApi.queryRecords.mockClear();
    mockRecordsApi.updateView.mockResolvedValue({
      ...TABLE_VIEW,
      sorts: [{ field: "title", direction: "asc" }],
    });

    const titleHeader = findTitleHeader();
    expect(titleHeader?.getAttribute("aria-sort")).toBe("none");
    await act(async () => {
      titleHeader!.querySelector("button")!.click();
    });
    await flushTicks();

    expect(findTitleHeader()?.getAttribute("aria-sort")).toBe("ascending");
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "connectors",
      expect.objectContaining({ sorts: [{ field: "title", direction: "asc" }] }),
      { signal: expect.any(AbortSignal) },
    );

    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["records", "company-1", "database", "connectors", false],
      });
    });
    await flushTicks();
    expect(findTitleHeader()?.getAttribute("aria-sort")).toBe("ascending");
  });

  it("preserves local sort overrides across fallback layout changes via View Settings (Table -> Board -> Table)", async () => {
    mockRecordsApi.getDatabase.mockResolvedValue({ ...SAMPLE_DATABASE, views: [] });
    mockRecordsApi.queryRecords.mockResolvedValue({
      records: [makeSampleRecord("rec-fallback-sort-1", "Fallback Sort Item")],
      nextCursor: null,
    });

    await renderDatabasePage("/databases/connectors?view=table");
    expect(latestSearch).toBe("?view=table");
    expect(findTitleHeader()?.getAttribute("aria-sort")).toBe("none");

    // Apply a manual sort edit on the fallback table view.
    mockRecordsApi.queryRecords.mockClear();
    await act(async () => {
      findTitleHeader()!.querySelector("button")!.click();
    });
    await flushTicks();
    expect(findTitleHeader()?.getAttribute("aria-sort")).toBe("ascending");
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "connectors",
      expect.objectContaining({ sorts: [{ field: "title", direction: "asc" }] }),
      { signal: expect.any(AbortSignal) },
    );

    // Open View Settings -> Layout and switch Table -> Board -> Table without losing the sort override.
    const viewSettingsTrigger = container.querySelector('button[aria-label="View settings"]') as HTMLButtonElement | null;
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
    await flushTicks();
    expect(latestSearch).toBe("?view=board");
    expect(container.textContent).toContain("Fallback Sort Item");
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(0);

    const tableOptionBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Table" && !container.contains(btn),
    );
    expect(tableOptionBtn).toBeDefined();
    await act(async () => {
      tableOptionBtn!.click();
    });
    await flushTicks();
    expect(latestSearch).toBe("?view=table");
    expect(findTitleHeader()?.getAttribute("aria-sort")).toBe("ascending");
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(0);
  });

  it("applies URL ?filter= params to queryRecords, preserves them across view sync/switches, renders relation titles, and never mutates the saved view", async () => {
    const campaignId = "cbe28d5d-a122-41d3-b04d-1381c3cfee15";
    const assetsDb: RecordDatabaseDetailDto = {
      ...SAMPLE_DATABASE,
      id: "db-assets",
      path: "marketing/assets",
      name: "Assets",
      singularName: "Asset",
      columns: [
        ...SAMPLE_DATABASE.columns,
        {
          id: "col-asset-campaign",
          companyId: "company-1",
          databaseId: "db-assets",
          key: "campaign",
          name: "Campaign",
          description: null,
          kind: "relation",
          config: { cardinality: "one" },
          required: false,
          position: 1,
          relationTargetDatabaseId: "db-campaigns",
          relationTargetDatabasePath: "marketing/campaigns",
          relationTargetDatabaseName: "Campaigns",
          pairedColumnId: "col-camp-assets",
          pairedColumnKey: "assets",
          isCanonicalEdgeOwner: false,
          archivedAt: null,
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      ],
      views: [
        { ...TABLE_VIEW, id: "view-assets-all", databaseId: "db-assets" },
        { ...BOARD_VIEW, id: "view-assets-board", databaseId: "db-assets" },
      ],
    };

    mockRecordsApi.getDatabase.mockResolvedValue(assetsDb);
    mockRecordsApi.getRecord.mockResolvedValue({
      id: campaignId,
      companyId: "company-1",
      databaseId: "db-campaigns",
      title: "Slack Launch Campaign",
      properties: {},
      generation: 1,
    });
    mockRecordsApi.queryRecords.mockResolvedValue({
      records: [
        {
          ...makeSampleRecord("rec-asset-1", "Launch Card"),
          databaseId: "db-assets",
          relationsByColumnId: {
            "col-asset-campaign": [
              { id: campaignId, recordKey: "slack-launch", title: "Slack Launch Campaign" },
            ],
          },
        },
      ],
      nextCursor: null,
    });
    mockRecordsApi.queryRecords.mockClear();
    mockRecordsApi.updateView.mockClear();
    mockRecordsApi.getRecord.mockClear();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter
            initialEntries={[
              `/databases/marketing/assets?filter=${encodeURIComponent(`campaign:eq:${campaignId}`)}`,
            ]}
          >
            <LocationObserver />
            <Routes>
              <Route
                path="/databases/*"
                element={<RecordDatabaseDetail databasePath="marketing/assets" />}
              />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushTicks();

    // Query fired once with the URL relation filter and view synced without dropping ?filter=
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "marketing/assets",
      expect.objectContaining({
        filters: [{ field: "campaign", operator: "eq", value: campaignId }],
      }),
      { signal: expect.any(AbortSignal) },
    );
    const params = new URLSearchParams(latestSearch);
    expect(params.get("view")).toBe("view-assets-all");
    expect(params.getAll("filter")).toEqual([`campaign:eq:${campaignId}`]);
    expect(mockRecordsApi.updateView).not.toHaveBeenCalled();

    // Active filter chip displays the human-readable campaign title, never the raw UUID
    expect(container.textContent).toContain("Campaign");
    expect(container.textContent).toContain("Slack Launch Campaign");
    expect(container.textContent).not.toContain(campaignId);
    // Hydrated relation supplied the title without needing an extra getRecord fetch
    expect(mockRecordsApi.getRecord).not.toHaveBeenCalled();

    // Switching to the Board view keeps the URL filter active
    const byStatusTab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("By Status"),
    );
    expect(byStatusTab).toBeDefined();
    mockRecordsApi.queryRecords.mockClear();
    await act(async () => {
      byStatusTab!.click();
    });
    await flushTicks();
    const afterSwitchParams = new URLSearchParams(latestSearch);
    expect(afterSwitchParams.get("view")).toBe("view-assets-board");
    expect(afterSwitchParams.getAll("filter")).toEqual([`campaign:eq:${campaignId}`]);

    // Removing the filter badge clears ?filter= from the URL and never mutates the saved view
    const removeBtn = container.querySelector(
      'button[aria-label="Remove filter on Campaign"]',
    ) as HTMLButtonElement | null;
    expect(removeBtn).not.toBeNull();
    mockRecordsApi.queryRecords.mockClear();
    await act(async () => {
      removeBtn!.click();
    });
    await flushTicks();

    const afterClearParams = new URLSearchParams(latestSearch);
    expect(afterClearParams.getAll("filter")).toEqual([]);
    expect(mockRecordsApi.updateView).not.toHaveBeenCalled();
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "marketing/assets",
      expect.objectContaining({ filters: [] }),
      { signal: expect.any(AbortSignal) },
    );
  });

  it("fetches the target record title for a relation URL filter when 0 records match", async () => {
    const campaignId = "cbe28d5d-a122-41d3-b04d-1381c3cfee15";
    const assetsDb: RecordDatabaseDetailDto = {
      ...SAMPLE_DATABASE,
      id: "db-assets",
      path: "marketing/assets",
      name: "Assets",
      singularName: "Asset",
      columns: [
        {
          id: "col-asset-campaign",
          companyId: "company-1",
          databaseId: "db-assets",
          key: "campaign",
          name: "Campaign",
          description: null,
          kind: "relation",
          config: { cardinality: "one" },
          required: false,
          position: 0,
          relationTargetDatabaseId: "db-campaigns",
          relationTargetDatabasePath: "marketing/campaigns",
          relationTargetDatabaseName: "Campaigns",
          pairedColumnId: "col-camp-assets",
          pairedColumnKey: "assets",
          isCanonicalEdgeOwner: false,
          archivedAt: null,
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      ],
      views: [{ ...TABLE_VIEW, id: "view-assets-all", databaseId: "db-assets" }],
    };

    mockRecordsApi.getDatabase.mockResolvedValue(assetsDb);
    mockRecordsApi.queryRecords.mockResolvedValue({ records: [], nextCursor: null });
    mockRecordsApi.getRecord.mockResolvedValue({
      id: campaignId,
      companyId: "company-1",
      databaseId: "db-campaigns",
      title: "Empty Campaign",
      properties: {},
      generation: 1,
    });
    mockRecordsApi.getRecord.mockClear();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter
            initialEntries={[
              `/databases/marketing/assets?filter=${encodeURIComponent(`campaign:eq:${campaignId}`)}`,
            ]}
          >
            <Routes>
              <Route
                path="/databases/*"
                element={<RecordDatabaseDetail databasePath="marketing/assets" />}
              />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushTicks();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Empty Campaign");
    });
    expect(container.textContent).not.toContain(campaignId);
    expect(mockRecordsApi.getRecord).toHaveBeenCalledWith("company-1", campaignId, {
      signal: expect.any(AbortSignal),
    });
  });

  it("persists removal of a saved-view base filter in the URL via filterOverride so reloads keep the same rows", async () => {
    const campaignId = "cbe28d5d-a122-41d3-b04d-1381c3cfee15";
    const readyView: RecordView = {
      ...TABLE_VIEW,
      id: "view-assets-ready",
      databaseId: "db-assets",
      filters: [{ field: "status", operator: "eq", value: "ready" }],
    };
    const assetsDb: RecordDatabaseDetailDto = {
      ...SAMPLE_DATABASE,
      id: "db-assets",
      path: "marketing/assets",
      name: "Assets",
      singularName: "Asset",
      columns: [
        ...SAMPLE_DATABASE.columns,
        {
          id: "col-asset-campaign",
          companyId: "company-1",
          databaseId: "db-assets",
          key: "campaign",
          name: "Campaign",
          description: null,
          kind: "relation",
          config: { cardinality: "one" },
          required: false,
          position: 1,
          relationTargetDatabaseId: "db-campaigns",
          relationTargetDatabasePath: "marketing/campaigns",
          relationTargetDatabaseName: "Campaigns",
          pairedColumnId: "col-camp-assets",
          pairedColumnKey: "assets",
          isCanonicalEdgeOwner: false,
          archivedAt: null,
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      ],
      views: [readyView],
    };

    mockRecordsApi.getDatabase.mockResolvedValue(assetsDb);
    mockRecordsApi.queryRecords.mockResolvedValue({ records: [], nextCursor: null });
    mockRecordsApi.getRecord.mockResolvedValue({
      id: campaignId,
      companyId: "company-1",
      databaseId: "db-campaigns",
      title: "Slack Launch Campaign",
      properties: {},
      generation: 1,
    });
    mockRecordsApi.updateView.mockClear();

    const mountAt = async (entry: string) => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={[entry]}>
              <LocationObserver />
              <Routes>
                <Route
                  path="/databases/*"
                  element={<RecordDatabaseDetail databasePath="marketing/assets" />}
                />
              </Routes>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
      await flushTicks();
    };

    await mountAt(
      `/databases/marketing/assets?view=${readyView.id}&filter=${encodeURIComponent(`campaign:eq:${campaignId}`)}`,
    );

    // Remove the saved-view "Status" filter while the campaign URL filter is active
    const removeStatusBtn = container.querySelector(
      'button[aria-label="Remove filter on Status"]',
    ) as HTMLButtonElement | null;
    expect(removeStatusBtn).not.toBeNull();
    mockRecordsApi.queryRecords.mockClear();
    await act(async () => {
      removeStatusBtn!.click();
    });
    await flushTicks();

    const updatedParams = new URLSearchParams(latestSearch);
    expect(updatedParams.get("filterOverride")).toBe("1");
    expect(updatedParams.getAll("filter")).toEqual([`campaign:eq:${campaignId}`]);
    expect(mockRecordsApi.updateView).not.toHaveBeenCalled();

    // Remount (simulate reload/share of the updated URL): Status filter stays removed
    const sharedUrl = `/databases/marketing/assets${latestSearch}`;
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    mockRecordsApi.queryRecords.mockClear();
    await mountAt(sharedUrl);

    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "marketing/assets",
      expect.objectContaining({
        filters: [{ field: "campaign", operator: "eq", value: campaignId }],
      }),
      { signal: expect.any(AbortSignal) },
    );
  });

  it("preserves multiple ID filter clauses when removing an unrelated filter chip", async () => {
    const idA = "11111111-1111-4111-8111-111111111111";
    const idB = "22222222-2222-4222-8222-222222222222";
    const idC = "33333333-3333-4333-8333-333333333333";

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter
            initialEntries={[
              `/databases/marketing/assets?ids=${idA},${idB}&filter=${encodeURIComponent(`recordId:in:${idB},${idC}`)}&filter=${encodeURIComponent("title:contains:launch")}`,
            ]}
          >
            <LocationObserver />
            <Routes>
              <Route
                path="/databases/*"
                element={<RecordDatabaseDetail databasePath="marketing/assets" />}
              />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushTicks();

    const removeTitleBtn = container.querySelector(
      'button[aria-label="Remove filter on Title"]',
    ) as HTMLButtonElement | null;
    expect(removeTitleBtn).not.toBeNull();
    await act(async () => {
      removeTitleBtn!.click();
    });
    await flushTicks();

    const updatedParams = new URLSearchParams(latestSearch);
    expect(updatedParams.get("ids")).toBe(`${idA},${idB}`);
    expect(updatedParams.getAll("filter")).toEqual([
      `recordId:in:${JSON.stringify([idB, idC])}`,
    ]);
  });
});
