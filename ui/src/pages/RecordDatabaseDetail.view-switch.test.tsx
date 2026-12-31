// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CompanyRecord,
  RecordColumn,
  RecordDatabase,
  RecordView,
} from "@paperclipai/shared";

let currentSearchParams = new URLSearchParams();
let deferSearchParamsUpdates = false;
let pendingSearchParamsCommits: Array<() => void> = [];
let forceRouterRerender: (() => void) | null = null;

const mockSetSearchParams = vi.fn(
  (
    nextInit:
      | URLSearchParams
      | ((prev: URLSearchParams) => URLSearchParams),
  ) => {
    const commit = () => {
      const next =
        typeof nextInit === "function"
          ? nextInit(new URLSearchParams(currentSearchParams))
          : new URLSearchParams(nextInit);
      if (next.toString() !== currentSearchParams.toString()) {
        currentSearchParams = next;
        forceRouterRerender?.();
      }
    };
    if (deferSearchParamsUpdates) {
      pendingSearchParamsCommits.push(commit);
    } else {
      commit();
    }
  },
);

const mockNavigate = vi.fn();
const mockSetBreadcrumbs = vi.fn();

const mockRecordsApi = vi.hoisted(() => ({
  listDatabases: vi.fn(),
  getDatabase: vi.fn(),
  queryRecords: vi.fn(),
  getRecord: vi.fn(),
  updateDatabase: vi.fn(),
  createView: vi.fn(),
  updateView: vi.fn(),
  deleteView: vi.fn(),
  updateRecord: vi.fn(),
  uploadAttachment: vi.fn(),
  removeAttachment: vi.fn(),
  linkRelations: vi.fn(),
  unlinkRelations: vi.fn(),
}));

const mockAgentsApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockAccessApi = vi.hoisted(() => ({
  listCompanyUsers: vi.fn(),
}));

vi.mock("@/api/records", () => ({
  recordsApi: mockRecordsApi,
}));

vi.mock("@/api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

vi.mock("@/api/access", () => ({
  accessApi: mockAccessApi,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mockSetBreadcrumbs }),
}));

vi.mock("@/lib/router", async () => {
  const React = await import("react");
  return {
    useLocation: () => ({
      pathname: "/databases/items",
      search: currentSearchParams.toString()
        ? `?${currentSearchParams.toString()}`
        : "",
      state: null,
    }),
    useNavigate: () => mockNavigate,
    useSearchParams: () => {
      const [, setTick] = React.useState(0);
      forceRouterRerender = () => setTick((t) => t + 1);
      return [currentSearchParams, mockSetSearchParams] as const;
    },
    Link: ({
      children,
      to,
      ...rest
    }: {
      children: React.ReactNode;
      to: string;
    }) => (
      <a href={to} {...rest}>
        {children}
      </a>
    ),
  };
});

vi.mock("@/components/records/RecordDetailContent", () => ({
  RecordDetailDrawer: () => null,
}));

vi.mock("@/components/records/DatabaseShareDialog", () => ({
  DatabaseShareDialog: () => null,
}));

import { RecordDatabaseDetail } from "./RecordDatabaseDetail";

const STATUS_COLUMN: RecordColumn = {
  id: "col-status",
  companyId: "company-1",
  databaseId: "db-1",
  key: "status",
  name: "Status",
  description: null,
  kind: "status",
  position: 0,
  required: false,
  config: {
    options: [
      { id: "opt-draft", key: "draft", label: "Draft", tone: "neutral", group: "not_started" },
      { id: "opt-ready", key: "ready", label: "Ready", tone: "success", group: "done" },
    ],
  },
  relationTargetDatabaseId: null,
  pairedColumnId: null,
  isCanonicalEdgeOwner: false,
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const TABLE_VIEW: RecordView = {
  id: "view-table",
  companyId: "company-1",
  databaseId: "db-1",
  name: "Table",
  layout: "table",
  groupByColumnId: null,
  visibleColumnIds: null,
  filters: [],
  sorts: [{ field: "position", direction: "asc" }],
  settings: { cardPreview: "none" },
  isDefault: true,
  position: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const BY_STATUS_VIEW: RecordView = {
  id: "view-status",
  companyId: "company-1",
  databaseId: "db-1",
  name: "By Status",
  layout: "board",
  groupByColumnId: "col-status",
  visibleColumnIds: null,
  filters: [{ field: "status", operator: "eq", value: "ready" }],
  sorts: [{ field: "createdAt", direction: "desc" }],
  settings: { cardPreview: "document" },
  isDefault: false,
  position: 1,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const DATABASE: RecordDatabase = {
  id: "db-1",
  companyId: "company-1",
  path: "items",
  name: "Items",
  singularName: "Item",
  description: null,
  icon: null,
  instructions: null,
  useTitleInNaturalKey: false,
  naturalKeyColumnIds: [],
  accessMode: "company_open",
  schemaVersion: 1,
  createdByUserId: null,
  createdByAgentId: null,
  effectivePermissions: {
    read: true,
    create: true,
    update: true,
    delete: true,
    manage_schema: true,
  },
  columns: [STATUS_COLUMN],
  views: [TABLE_VIEW, BY_STATUS_VIEW],
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const SAMPLE_RECORD: CompanyRecord = {
  id: "rec-1",
  companyId: "company-1",
  databaseId: "db-1",
  databasePath: "items",
  title: "First Item",
  recordKey: null,
  naturalKeyHash: null,
  documentId: null,
  position: 0,
  generation: 1,
  properties: { status: "ready" },
  rawValues: { "col-status": "ready" },
  externalRef: null,
  createdByUserId: null,
  createdByAgentId: null,
  updatedByUserId: null,
  updatedByAgentId: null,
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

async function flushTicks() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("RecordDatabaseDetail view tab switching", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    currentSearchParams = new URLSearchParams();
    deferSearchParamsUpdates = false;
    pendingSearchParamsCommits = [];
    forceRouterRerender = null;
    vi.clearAllMocks();

    mockAgentsApi.list.mockResolvedValue([]);
    mockAccessApi.listCompanyUsers.mockResolvedValue({ users: [] });
    mockRecordsApi.getDatabase.mockResolvedValue(DATABASE);
    mockRecordsApi.queryRecords.mockResolvedValue({
      records: [SAMPLE_RECORD],
      nextCursor: null,
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    queryClient.clear();
    container.remove();
  });

  it("fires at most one queryRecords call when switching Table -> By Status even with deferred URL search-param commits and active filterOverride", async () => {
    currentSearchParams = new URLSearchParams("view=view-table&filterOverride=1");

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RecordDatabaseDetail databasePath="items" />
        </QueryClientProvider>,
      );
    });
    await flushTicks();

    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
    mockRecordsApi.queryRecords.mockClear();

    deferSearchParamsUpdates = true;
    const byStatusTab = Array.from(container.querySelectorAll('button[role="tab"]')).find(
      (btn) => btn.textContent?.includes("By Status"),
    );
    expect(byStatusTab).toBeDefined();

    await act(async () => {
      byStatusTab!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushTicks();

    const commits = pendingSearchParamsCommits.splice(0);
    expect(commits.length).toBeGreaterThan(0);
    await act(async () => {
      for (const commit of commits) commit();
    });
    await flushTicks();

    expect(currentSearchParams.get("view")).toBe("view-status");
    expect(currentSearchParams.has("filterOverride")).toBe(false);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledWith(
      "company-1",
      "items",
      expect.objectContaining({
        filters: [{ field: "status", operator: "eq", value: "ready" }],
        sorts: [{ field: "createdAt", direction: "desc" }],
        includeBody: true,
        limit: 100,
      }),
      { signal: expect.any(AbortSignal) },
    );
  });

  it("gives the board view a full-height flex column wrapper so kanban columns fill the viewport", async () => {
    currentSearchParams = new URLSearchParams("view=view-status");
    mockRecordsApi.queryRecords.mockResolvedValue({
      records: [],
      nextCursor: null,
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <RecordDatabaseDetail databasePath="items" />
        </QueryClientProvider>,
      );
    });
    await flushTicks();

    const pageRoot = container.firstElementChild as HTMLElement | null;
    expect(pageRoot).not.toBeNull();
    expect(pageRoot!.className).toContain("flex");
    expect(pageRoot!.className).toContain("flex-col");
    expect(pageRoot!.className).toContain("min-h-(--sz-calc-38)");
    expect(pageRoot!.className).toContain("md:min-h-full");

    // Switching back to table view restores the standard block wrapper
    const tableTab = Array.from(container.querySelectorAll('button[role="tab"]')).find(
      (btn) => btn.textContent?.includes("Table"),
    );
    expect(tableTab).toBeDefined();

    await act(async () => {
      tableTab!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushTicks();

    const tablePageRoot = container.firstElementChild as HTMLElement | null;
    expect(tablePageRoot!.className).toContain("space-y-2.5");
    expect(tablePageRoot!.className).not.toContain("min-h-full");
    expect(tablePageRoot!.className).not.toContain("min-h-(--sz-calc-38)");
  });
});
