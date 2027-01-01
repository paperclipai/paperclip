// @vitest-environment jsdom
import { act, forwardRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CompanyRecord,
  CompanyRecordDetail,
  ListRecordDatabasesResponse,
  RecordColumn,
  RecordDatabase,
  RecordDatabaseFolderPermissionsResponse,
  RecordDatabasePermissionsResponse,
  RecordHydratedAttachment,
} from "@paperclipai/shared";
import { DatabaseShareDialog } from "@/components/records/DatabaseShareDialog";
import { NamespaceShareDialog } from "@/components/records/NamespaceShareDialog";
import { RecordBoardView } from "@/components/records/RecordBoardView";
import {
  AddViewDialog,
  EditDatabaseDialog,
} from "@/components/records/RecordDatabaseDialogs";
import { RecordDetailContent } from "@/components/records/RecordDetailContent";
import { RecordDocumentSection } from "@/components/records/RecordDocumentSection";
import { RecordPropertyCell } from "@/components/records/RecordPropertyCell";
import { RecordFilesCell, RecordTableView } from "@/components/records/RecordTableView";
import {
  RecordDatabases,
  RecordDetail,
  RecordPathRoute,
} from "@/pages/RecordDatabases";
import { queryKeys } from "@/lib/queryKeys";
import { currentBoardAccessQueryOptions } from "@/lib/issuePrivacy";
import { teamsListQueryOptions } from "@/lib/teams-query";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const mockRecordsApi = vi.hoisted(() => ({
  putDocumentBody: vi.fn(),
  listDatabases: vi.fn(),
  getDatabase: vi.fn(),
  getRecord: vi.fn(),
  createDatabase: vi.fn(),
  renameFolder: vi.fn(),
  getFolderPermissions: vi.fn(),
  putFolderPermissions: vi.fn(),
  updateDatabase: vi.fn(),
  listRecords: vi.fn(),
  getPermissions: vi.fn(),
  putPermissions: vi.fn(),
}));

const mockAccessApi = vi.hoisted(() => ({
  listUserDirectory: vi.fn(),
}));

const mockAgentsApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockInstanceSettingsApi = vi.hoisted(() => ({
  getExperimental: vi.fn(),
}));

vi.mock("@/hooks/useDocumentLinks", () => ({
  useDocumentLinks: () => ({ openHref: vi.fn(), resolveHref: (href: string) => href }),
}));

vi.mock("@/api/records", () => ({
  recordsApi: mockRecordsApi,
  useRecordDetailMutations: () => ({
    pending: false,
    uploadingFiles: false,
    error: null,
    conflictError: false,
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
    toggleArchive: vi.fn(),
  }),
}));

vi.mock("@/api/access", () => ({
  accessApi: mockAccessApi,
}));

vi.mock("@/api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: mockInstanceSettingsApi,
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

vi.mock("@/components/CompanyHomeRedirect", () => ({
  CompanyHomeRedirect: () => <div data-testid="company-home-redirect">Home Redirect</div>,
}));

vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: string }) => (
    <div data-testid="markdown-body">{children}</div>
  ),
}));

vi.mock("@/components/document-editor/LazyDocumentEditor", async () => {
  const { LazyMarkdownEditor } = await import("@/components/LazyMarkdownEditor");
  return { LazyDocumentEditor: LazyMarkdownEditor };
});

vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: forwardRef(function MockMarkdownEditor(
    {
      value,
      onChange,
      ariaLabel,
      placeholder,
    }: {
      value: string;
      onChange: (next: string) => void;
      ariaLabel?: string;
      placeholder?: string;
    },
    _ref,
  ) {
    return (
      <textarea
        data-testid="shared-markdown-editor"
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }),
}));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    useActiveCompanyPrefix: () => "PAP",
    ...actual,
    Link: ({
      to,
      children,
      disableIssueQuicklook: _disableIssueQuicklook,
      issuePrefetch: _issuePrefetch,
      issueQuicklookSide: _side,
      issueQuicklookAlign: _align,
      ...props
    }: {
      to: string;
      children: ReactNode;
      disableIssueQuicklook?: boolean;
      issuePrefetch?: unknown;
      issueQuicklookSide?: string;
      issueQuicklookAlign?: string;
    } & React.ComponentProps<"a">) => (
      <a href={to} {...props}>
        {children}
      </a>
    ),
  };
});

function makeDatabase(overrides: Partial<RecordDatabase> & Pick<RecordDatabase, "id" | "path" | "name">): RecordDatabase {
  return {
    companyId: "company-1",
    singularName: "record",
    description: null,
    icon: null,
    instructions: null,
    useTitleInNaturalKey: false,
    naturalKeyColumnIds: [],
    accessMode: "company_open",
    schemaVersion: 1,
    createdByUserId: "user-1",
    createdByAgentId: null,
    archivedAt: null,
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-10T10:00:00Z",
    recordCount: 4,
    columnCount: 3,
    ...overrides,
  };
}

const statusColumn: RecordColumn = {
  id: "col-status",
  companyId: "company-1",
  databaseId: "db-competitors",
  key: "status",
  name: "Status",
  description: null,
  kind: "status",
  config: {
    options: [
      { id: "opt-ns", key: "not_started", label: "Not started", group: "not_started", tone: "neutral" },
      { id: "opt-active", key: "active", label: "Active", group: "active", tone: "info" },
      { id: "opt-done", key: "done", label: "Done", group: "done", tone: "success" },
      { id: "opt-cancelled", key: "cancelled", label: "Cancelled", group: "cancelled", tone: "muted" },
    ],
    defaultOptionId: "opt-ns",
  },
  required: false,
  position: 0,
  relationTargetDatabaseId: null,
  pairedColumnId: null,
  isCanonicalEdgeOwner: false,
  archivedAt: null,
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
};

const positioningColumn: RecordColumn = {
  id: "col-positioning",
  companyId: "company-1",
  databaseId: "db-competitors",
  key: "positioning",
  name: "Positioning",
  description: null,
  kind: "text",
  config: {},
  required: false,
  position: 1,
  relationTargetDatabaseId: null,
  pairedColumnId: null,
  isCanonicalEdgeOwner: false,
  archivedAt: null,
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
};

const volumeColumn: RecordColumn = {
  id: "col-volume",
  companyId: "company-1",
  databaseId: "db-competitors",
  key: "monthly_volume",
  name: "Monthly Volume",
  description: null,
  kind: "number",
  config: { format: "integer" },
  required: false,
  position: 2,
  relationTargetDatabaseId: null,
  pairedColumnId: null,
  isCanonicalEdgeOwner: false,
  archivedAt: null,
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
};

const trackedColumn: RecordColumn = {
  id: "col-tracked",
  companyId: "company-1",
  databaseId: "db-competitors",
  key: "tracked",
  name: "Tracked",
  description: null,
  kind: "boolean",
  config: {},
  required: false,
  position: 3,
  relationTargetDatabaseId: null,
  pairedColumnId: null,
  isCanonicalEdgeOwner: false,
  archivedAt: null,
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
};

const queriesRelationColumn: RecordColumn = {
  id: "col-queries",
  companyId: "company-1",
  databaseId: "db-competitors",
  key: "target_queries",
  name: "Target Queries",
  description: null,
  kind: "relation",
  config: { cardinality: "many" },
  required: false,
  position: 4,
  relationTargetDatabaseId: "db-queries",
  relationTargetDatabasePath: "aeo/search-queries",
  pairedColumnId: "col-competitors-rev",
  isCanonicalEdgeOwner: true,
  archivedAt: null,
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
};

const sampleColumns: RecordColumn[] = [
  statusColumn,
  positioningColumn,
  volumeColumn,
  trackedColumn,
  queriesRelationColumn,
];

function makeRecord(overrides: Partial<CompanyRecord> & Pick<CompanyRecord, "id" | "title">): CompanyRecord {
  return {
    companyId: "company-1",
    databaseId: "db-competitors",
    databasePath: "aeo/competitors",
    properties: {},
    rawValues: {},
    relationsByColumnId: {},
    recordKey: null,
    naturalKeyHash: null,
    documentId: null,
    hasBody: false,
    externalRef: null,
    generation: 1,
    position: 0,
    linkedIssueCount: 0,
    createdByUserId: "user-1",
    createdByAgentId: null,
    updatedByUserId: "user-1",
    updatedByAgentId: null,
    archivedAt: null,
    createdAt: "2026-12-05T10:00:00Z",
    updatedAt: "2026-12-10T10:00:00Z",
    ...overrides,
  };
}

function setNativeInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("Record Databases Web UI", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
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

  const flushAsync = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  const renderWithProviders = async (node: ReactNode, initialEntry = "/databases") => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialEntry]}>{node}</MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushAsync();
  };

  it("sorts databases in Records by Name (default, independent of path), Recently updated, and Recently created", async () => {
    const response: ListRecordDatabasesResponse = {
      databases: [
        makeDatabase({
          id: "db-alpha",
          path: "z-alpha",
          name: "Alpha",
          createdAt: "2026-12-01T10:00:00Z",
          updatedAt: "2026-12-02T10:00:00Z",
        }),
        makeDatabase({
          id: "db-beta",
          path: "m-beta",
          name: "Beta",
          createdAt: "2026-12-05T10:00:00Z",
          updatedAt: "2026-12-06T10:00:00Z",
        }),
        makeDatabase({
          id: "db-gamma",
          path: "a-gamma",
          name: "Gamma",
          createdAt: "2026-12-03T10:00:00Z",
          updatedAt: "2026-12-10T10:00:00Z",
        }),
      ],
      folders: [],
    };
    mockRecordsApi.listDatabases.mockResolvedValue(response);

    await renderWithProviders(<RecordDatabases />, "/databases");

    const rowNames = () =>
      Array.from(container.querySelectorAll("tbody tr td:first-child a")).map((a) =>
        a.textContent?.trim(),
      );

    expect(rowNames()).toEqual(["Alpha", "Beta", "Gamma"]);

    const openSortMenu = async () => {
      const sortBtn = container.querySelector('button[aria-label="Sort databases"]') as HTMLButtonElement | null;
      expect(sortBtn).not.toBeNull();
      await act(async () => {
        sortBtn!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
        sortBtn!.click();
      });
    };

    await openSortMenu();
    const recentlyUpdatedItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
      (el) => el.textContent?.includes("Recently updated"),
    ) as HTMLElement | undefined;
    expect(recentlyUpdatedItem).toBeDefined();
    await act(async () => {
      recentlyUpdatedItem!.click();
    });
    expect(rowNames()).toEqual(["Gamma", "Beta", "Alpha"]);

    await openSortMenu();
    const recentlyCreatedItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
      (el) => el.textContent?.includes("Recently created"),
    ) as HTMLElement | undefined;
    expect(recentlyCreatedItem).toBeDefined();
    await act(async () => {
      recentlyCreatedItem!.click();
    });
    expect(rowNames()).toEqual(["Beta", "Gamma", "Alpha"]);
  });

  it("sorts 250 databases across all sort modes with bounded O(n) timestamp parsing and O(n log n) comparisons", async () => {
    const count = 250;
    const baseMs = Date.parse("2026-01-01T00:00:00Z");
    const databases: RecordDatabase[] = Array.from({ length: count }, (_, idx) => {
      const padded = String(count - 1 - idx).padStart(3, "0");
      return makeDatabase({
        id: `db-${idx}`,
        path: `path-${String(idx).padStart(3, "0")}`,
        name: `Database ${padded}`,
        createdAt: new Date(baseMs + idx * 60_000).toISOString(),
        updatedAt: new Date(baseMs + ((idx * 37) % count) * 60_000).toISOString(),
      });
    });

    mockRecordsApi.listDatabases.mockResolvedValue({
      databases,
      folders: [],
    } satisfies ListRecordDatabasesResponse);

    const localeCompareSpy = vi.spyOn(String.prototype, "localeCompare");
    const dateParseSpy = vi.spyOn(Date, "parse");

    try {
      await renderWithProviders(<RecordDatabases />, "/databases");

      const rowNames = () =>
        Array.from(container.querySelectorAll("tbody tr td:first-child a")).map((a) =>
          a.textContent?.trim(),
        );

      const maxComparisons = count * Math.ceil(Math.log2(count)) * 3;
      const initialNames = rowNames();
      expect(initialNames).toHaveLength(count);
      expect(initialNames[0]).toBe("Database 000");
      expect(initialNames[count - 1]).toBe(`Database ${String(count - 1).padStart(3, "0")}`);
      expect(localeCompareSpy.mock.calls.length).toBeGreaterThan(0);
      expect(localeCompareSpy.mock.calls.length).toBeLessThanOrEqual(maxComparisons);

      const openSortMenu = async () => {
        const sortBtn = container.querySelector('button[aria-label="Sort databases"]') as HTMLButtonElement;
        await act(async () => {
          sortBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
          sortBtn.click();
        });
      };

      dateParseSpy.mockClear();
      localeCompareSpy.mockClear();
      await openSortMenu();
      const updatedItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((el) =>
        el.textContent?.includes("Recently updated"),
      ) as HTMLElement;
      await act(async () => {
        updatedItem.click();
      });
      const dateParseCountForUpdated = dateParseSpy.mock.calls.length;
      expect(dateParseCountForUpdated).toBeGreaterThanOrEqual(count);
      expect(dateParseCountForUpdated).toBeLessThanOrEqual(count * 2);
      const updatedNames = rowNames();
      const expectedMostRecentlyUpdated = databases
        .slice()
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]!.name;
      expect(updatedNames[0]).toBe(expectedMostRecentlyUpdated);

      dateParseSpy.mockClear();
      await openSortMenu();
      const createdItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((el) =>
        el.textContent?.includes("Recently created"),
      ) as HTMLElement;
      await act(async () => {
        createdItem.click();
      });
      expect(dateParseSpy.mock.calls.length).toBeLessThanOrEqual(count * 2);
      const createdNames = rowNames();
      expect(createdNames[0]).toBe("Database 000");
      expect(createdNames[count - 1]).toBe(`Database ${String(count - 1).padStart(3, "0")}`);
    } finally {
      localeCompareSpy.mockRestore();
      dateParseSpy.mockRestore();
    }
  });

  it("derives lazy folder navigation, filters by folder subtree and search, and renames folders", async () => {
    const response: ListRecordDatabasesResponse = {
      databases: [
        makeDatabase({
          id: "db-competitors",
          path: "aeo/competitors",
          name: "Competitors",
          description: "AI orchestration competitors",
          recordCount: 12,
          columnCount: 5,
        }),
        makeDatabase({
          id: "db-queries",
          path: "aeo/search-queries",
          name: "Search Queries",
          description: "Target search intent terms",
          recordCount: 48,
          columnCount: 4,
        }),
        makeDatabase({
          id: "db-candidates",
          path: "hiring/candidates",
          name: "Candidates",
          description: "Systems engineering pipeline",
          recordCount: 7,
          columnCount: 6,
        }),
      ],
      folders: [],
    };
    mockRecordsApi.listDatabases.mockResolvedValue(response);
    mockRecordsApi.renameFolder.mockResolvedValue({
      fromPrefix: "aeo",
      toPrefix: "growth",
      movedCount: 2,
      databases: [],
    });

    await renderWithProviders(
      <Routes>
        <Route path="/databases" element={<RecordDatabases />} />
        <Route path="/databases/aeo" element={<RecordDatabases folderPrefix="aeo" />} />
        <Route path="/databases/growth" element={<RecordDatabases folderPrefix="growth" />} />
      </Routes>,
      "/databases/aeo",
    );

    // Folder rail shows All databases plus derived folders aeo and hiring without a "Folders" heading or counts
    const rail = container.querySelector('aside[aria-label="Database folders"]');
    expect(rail?.textContent).toContain("All databases");
    expect(rail?.textContent).toContain("aeo");
    expect(rail?.textContent).toContain("hiring");
    expect(rail?.textContent).not.toContain("Folders");
    expect(rail?.textContent).not.toMatch(/\d/);

    // Scoped to folderPrefix="aeo": shows aeo/* databases without a Path column or database count label
    const tableHeadText = container.querySelector("thead")?.textContent ?? "";
    expect(tableHeadText).not.toContain("Path");
    expect(container.textContent).not.toContain("2 databases");
    expect(container.textContent).not.toContain("Rename folder");

    const tableText = container.querySelector("table")?.textContent ?? "";
    expect(tableText).toContain("Competitors");
    expect(tableText).not.toContain("aeo/competitors");
    expect(tableText).toContain("Search Queries");
    expect(tableText).not.toContain("Candidates");

    // Search input filters within active folder
    const searchInput = container.querySelector('input[aria-label="Search databases"]') as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(searchInput, "competitor");
    });
    expect(container.querySelector("table")?.textContent).toContain("Competitors");
    expect(container.querySelector("table")?.textContent).not.toContain("Search Queries");

    // Open folder kebab menu in folder rail and click Rename
    const folderMenuBtn = container.querySelector(
      'button[aria-label="Actions for folder aeo"]',
    ) as HTMLButtonElement;
    expect(folderMenuBtn).not.toBeNull();
    await act(async () => {
      folderMenuBtn.focus();
      folderMenuBtn.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    await flushAsync();

    const renameMenuItem = Array.from(
      document.body.querySelectorAll('[role="menuitem"]'),
    ).find((el) => el.textContent?.trim() === "Rename") as HTMLElement | undefined;
    expect(renameMenuItem).toBeDefined();
    await act(async () => {
      renameMenuItem!.click();
    });

    const prefixInput = document.body.querySelector(
      'input[id="rename-record-folder-input"]',
    ) as HTMLInputElement;
    expect(prefixInput).not.toBeNull();
    await act(async () => {
      setNativeInputValue(prefixInput, "growth");
    });

    const dialogForm = prefixInput.closest("form")!;
    await act(async () => {
      dialogForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(mockRecordsApi.renameFolder).toHaveBeenCalledWith("company-1", {
      fromPrefix: "aeo",
      toPrefix: "growth",
    });
  });

  it("groups databases by folder with indented rows, lock indicators, collapse/expand, search auto-expand, and sorting", async () => {
    const response: ListRecordDatabasesResponse = {
      databases: [
        makeDatabase({
          id: "db-queries",
          path: "aeo/search-queries",
          name: "Search Queries",
          description: "Target search intent terms",
          recordCount: 48,
          createdAt: "2026-12-01T10:00:00Z",
          updatedAt: "2026-12-08T10:00:00Z",
        }),
        makeDatabase({
          id: "db-competitors",
          path: "aeo/competitors",
          name: "Competitors",
          description: "AI orchestration competitors",
          recordCount: 12,
          createdAt: "2026-12-02T10:00:00Z",
          updatedAt: "2026-12-09T10:00:00Z",
        }),
        makeDatabase({
          id: "db-backlinks",
          path: "aeo/research/backlinks",
          name: "Backlink Targets",
          recordCount: 9,
          createdAt: "2026-12-03T10:00:00Z",
          updatedAt: "2026-12-07T10:00:00Z",
        }),
        makeDatabase({
          id: "db-f500",
          path: "f500/accounts",
          name: "Enterprise Accounts",
          accessMode: "restricted",
          recordCount: 25,
          createdAt: "2026-12-06T10:00:00Z",
          updatedAt: "2026-12-10T12:00:00Z",
        }),
        makeDatabase({
          id: "db-glossary",
          path: "company-glossary",
          name: "Company Glossary",
          recordCount: 15,
          createdAt: "2026-12-04T10:00:00Z",
          updatedAt: "2026-12-05T10:00:00Z",
        }),
      ],
      folders: [
        {
          path: "aeo",
          name: "aeo",
          parentPath: null,
          depth: 1,
          directDatabaseCount: 2,
          databaseCount: 3,
          recordCount: 69,
          accessMode: "company_open",
          children: [
            {
              path: "aeo/research",
              name: "research",
              parentPath: "aeo",
              depth: 2,
              directDatabaseCount: 1,
              databaseCount: 1,
              recordCount: 9,
              accessMode: "company_open",
              children: [],
            },
          ],
        },
        {
          path: "f500",
          name: "f500",
          parentPath: null,
          depth: 1,
          directDatabaseCount: 1,
          databaseCount: 1,
          recordCount: 25,
          accessMode: "restricted",
          children: [],
        },
      ],
    };
    mockRecordsApi.listDatabases.mockResolvedValue(response);

    await renderWithProviders(<RecordDatabases />, "/databases");

    const groupRows = () =>
      Array.from(container.querySelectorAll('tbody tr[data-row-kind="folder-group"]'));
    const dbRows = () =>
      Array.from(container.querySelectorAll('tbody tr[data-row-kind="database"]'));
    const dbNames = () =>
      dbRows().map((row) => row.querySelector("td:first-child a")?.textContent?.trim());

    // Alphabetical group order: aeo, aeo/research, f500, then Ungrouped at the end
    expect(groupRows().map((row) => row.textContent?.trim())).toEqual([
      "aeo",
      "aeo/research",
      "f500",
      "Ungrouped",
    ]);
    // Databases are sorted alphabetically within each group and indented under their header
    expect(dbNames()).toEqual([
      "Competitors",
      "Search Queries",
      "Backlink Targets",
      "Enterprise Accounts",
      "Company Glossary",
    ]);
    for (const row of dbRows()) {
      expect(row.querySelector("td:first-child")?.className).toContain("pl-10");
    }

    // Restricted folder group shows Private namespace lock indicator
    const f500GroupRow = container.querySelector('tr[data-folder-path="f500"]');
    expect(
      f500GroupRow?.querySelector('[role="img"][aria-label="Private namespace"]'),
    ).not.toBeNull();

    // Collapsing a group hides only its databases
    const collapseAeoBtn = container.querySelector(
      'button[aria-label="Collapse aeo group"]',
    ) as HTMLButtonElement | null;
    expect(collapseAeoBtn).not.toBeNull();
    expect(collapseAeoBtn?.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      collapseAeoBtn!.click();
    });
    expect(dbNames()).toEqual([
      "Backlink Targets",
      "Enterprise Accounts",
      "Company Glossary",
    ]);

    // Searching auto-expands collapsed groups, hides non-matching groups, and disables collapse controls
    const searchInput = container.querySelector(
      'input[aria-label="Search databases"]',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(searchInput, "competitor");
    });
    expect(groupRows().map((row) => row.textContent?.trim())).toEqual(["aeo"]);
    expect(dbNames()).toEqual(["Competitors"]);

    const searchCollapseBtn = container.querySelector(
      'button[aria-label="Collapse aeo group"]',
    ) as HTMLButtonElement | null;
    expect(searchCollapseBtn?.disabled).toBe(true);
    const searchAeoGroupRow = container.querySelector(
      'tr[data-folder-path="aeo"]',
    ) as HTMLTableRowElement | null;
    await act(async () => {
      searchCollapseBtn?.click();
      searchAeoGroupRow?.click();
    });
    expect(dbNames()).toEqual(["Competitors"]);

    // Clearing search restores pre-search collapsed state for aeo (not mutated by clicks during search)
    await act(async () => {
      setNativeInputValue(searchInput, "");
    });
    expect(dbNames()).toEqual([
      "Backlink Targets",
      "Enterprise Accounts",
      "Company Glossary",
    ]);

    // Re-expand aeo and switch sort to Recently updated -> f500 moves to top
    const expandAeoBtn = container.querySelector(
      'button[aria-label="Expand aeo group"]',
    ) as HTMLButtonElement;
    await act(async () => {
      expandAeoBtn.click();
    });

    const sortBtn = container.querySelector(
      'button[aria-label="Sort databases"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sortBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      sortBtn.click();
    });
    const updatedItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
      (el) => el.textContent?.includes("Recently updated"),
    ) as HTMLElement;
    await act(async () => {
      updatedItem.click();
    });

    expect(groupRows().map((row) => row.textContent?.trim())).toEqual([
      "f500",
      "aeo",
      "aeo/research",
      "Ungrouped",
    ]);
    expect(dbNames()).toEqual([
      "Enterprise Accounts",
      "Competitors",
      "Search Queries",
      "Backlink Targets",
      "Company Glossary",
    ]);
  });

  it("groups and sorts 250 databases across many folders for all sort modes with fail-fast bounded work", async () => {
    const folderCount = 25;
    const perFolder = 10;
    const count = folderCount * perFolder;
    const baseMs = Date.parse("2026-01-01T00:00:00Z");
    const databases: RecordDatabase[] = Array.from({ length: count }, (_, idx) => {
      const folderIdx = idx % folderCount;
      const itemIdx = Math.floor(idx / folderCount);
      const folderPath =
        folderIdx % 5 === 0
          ? `group-${String(folderIdx).padStart(2, "0")}/nested`
          : `group-${String(folderIdx).padStart(2, "0")}`;
      const revName = String(perFolder - 1 - itemIdx).padStart(2, "0");
      return makeDatabase({
        id: `grouped-db-${idx}`,
        path: `${folderPath}/db-${String(idx).padStart(3, "0")}`,
        name: `Table ${revName}-${String(folderIdx).padStart(2, "0")}`,
        createdAt: new Date(baseMs + idx * 60_000).toISOString(),
        updatedAt: new Date(baseMs + ((idx * 37) % count) * 60_000).toISOString(),
      });
    });

    mockRecordsApi.listDatabases.mockResolvedValue({
      databases,
      folders: [],
    } satisfies ListRecordDatabasesResponse);

    const maxComparisonsPerPhase = count * Math.ceil(Math.log2(count)) * 4;
    const maxDateParsesPerPhase = count * 2;
    let compareCalls = 0;
    let dateParseCalls = 0;

    const origLocaleCompare = String.prototype.localeCompare;
    const origDateParse = Date.parse;

    const localeCompareSpy = vi
      .spyOn(String.prototype, "localeCompare")
      .mockImplementation(function (this: string, ...args) {
        compareCalls += 1;
        if (compareCalls > maxComparisonsPerPhase) {
          throw new Error(
            `localeCompare exceeded budget (${compareCalls} > ${maxComparisonsPerPhase})`,
          );
        }
        return origLocaleCompare.apply(this, args);
      });
    const dateParseSpy = vi.spyOn(Date, "parse").mockImplementation((value) => {
      dateParseCalls += 1;
      if (dateParseCalls > maxDateParsesPerPhase) {
        throw new Error(
          `Date.parse exceeded budget (${dateParseCalls} > ${maxDateParsesPerPhase})`,
        );
      }
      return origDateParse(value);
    });

    try {
      await renderWithProviders(<RecordDatabases />, "/databases");

      const groupPaths = () =>
        Array.from(
          container.querySelectorAll('tbody tr[data-row-kind="folder-group"]'),
        ).map((row) => row.getAttribute("data-folder-path"));
      const dbRows = () =>
        Array.from(container.querySelectorAll('tbody tr[data-row-kind="database"]'));

      // 1. Name (A-Z)
      expect(groupPaths()).toHaveLength(folderCount);
      expect(groupPaths()[0]).toBe("group-00/nested");
      expect(groupPaths()[folderCount - 1]).toBe(
        `group-${String(folderCount - 1).padStart(2, "0")}`,
      );
      expect(dbRows()).toHaveLength(count);
      expect(compareCalls).toBeGreaterThan(0);

      const selectSortMode = async (label: string) => {
        compareCalls = 0;
        dateParseCalls = 0;
        const sortBtn = container.querySelector(
          'button[aria-label="Sort databases"]',
        ) as HTMLButtonElement;
        await act(async () => {
          sortBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
          sortBtn.click();
        });
        const item = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((el) =>
          el.textContent?.includes(label),
        ) as HTMLElement;
        await act(async () => {
          item.click();
        });
      };

      // 2. Recently updated
      await selectSortMode("Recently updated");
      expect(dateParseCalls).toBeGreaterThanOrEqual(count);
      expect(dateParseCalls).toBeLessThanOrEqual(maxDateParsesPerPhase);
      const newestUpdatedDb = databases
        .slice()
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]!;
      const newestUpdatedFolder = newestUpdatedDb.path.slice(
        0,
        newestUpdatedDb.path.lastIndexOf("/"),
      );
      expect(groupPaths()[0]).toBe(newestUpdatedFolder);
      expect(dbRows()).toHaveLength(count);

      // 3. Recently created
      await selectSortMode("Recently created");
      expect(dateParseCalls).toBeGreaterThanOrEqual(count);
      expect(dateParseCalls).toBeLessThanOrEqual(maxDateParsesPerPhase);
      const newestCreatedDb = databases[count - 1]!;
      const newestCreatedFolder = newestCreatedDb.path.slice(
        0,
        newestCreatedDb.path.lastIndexOf("/"),
      );
      expect(groupPaths()[0]).toBe(newestCreatedFolder);
      expect(
        dbRows()[0]?.querySelector("td:first-child a")?.textContent?.trim(),
      ).toBe(newestCreatedDb.name);
      expect(dbRows()).toHaveLength(count);
    } finally {
      localeCompareSpy.mockRestore();
      dateParseSpy.mockRestore();
    }
  });

  it("shows direct databases unindented and subfolders as collapsible groups in a scoped folder view", async () => {
    mockRecordsApi.listDatabases.mockResolvedValue({
      databases: [
        makeDatabase({
          id: "db-competitors",
          path: "aeo/competitors",
          name: "Competitors",
        }),
        makeDatabase({
          id: "db-backlinks",
          path: "aeo/research/backlinks",
          name: "Backlink Targets",
        }),
      ],
      folders: [],
    } satisfies ListRecordDatabasesResponse);

    await renderWithProviders(<RecordDatabases folderPrefix="aeo" />, "/databases/aeo");

    const groupRows = Array.from(
      container.querySelectorAll('tbody tr[data-row-kind="folder-group"]'),
    );
    expect(groupRows.map((row) => row.textContent?.trim())).toEqual(["research"]);

    const dbRows = Array.from(
      container.querySelectorAll('tbody tr[data-row-kind="database"]'),
    );
    expect(dbRows).toHaveLength(2);
    // Direct child is unindented; subfolder child is indented
    expect(dbRows[0]?.querySelector("td:first-child")?.className).toContain("pl-3.5");
    expect(dbRows[1]?.querySelector("td:first-child")?.className).toContain("pl-10");
  });

  it("renders Table view typed cells and invokes open and inline edit callbacks", async () => {
    const onOpenRecord = vi.fn();
    const onUpdateProperty = vi.fn();

    const record = makeRecord({
      id: "rec-langgraph",
      title: "LangGraph",
      recordKey: "langgraph",
      hasBody: true,
      linkedIssueCount: 2,
      rawValues: {
        "col-status": "opt-active",
        "col-positioning": "Graph state machine",
        "col-volume": 2400,
        "col-tracked": false,
      },
      relationsByColumnId: {
        "col-queries": [
          { id: "rec-q1", recordKey: "agent-orchestration", title: "AI agent orchestration" },
        ],
      },
    });

    await renderWithProviders(
      <RecordTableView
        records={[record]}
        columns={sampleColumns}
        onOpenRecord={onOpenRecord}
        onUpdateProperty={onUpdateProperty}
      />,
    );

    expect(container.textContent).toContain("LangGraph");
    // First column stays uncluttered (no recordKey or linked-task badge spam)
    expect(container.textContent).not.toContain("2 tasks");
    // Column headers omit datatype text labels
    expect(container.querySelector("thead")?.textContent).not.toContain("Checkbox");
    expect(container.querySelector("thead")?.textContent).not.toContain("Relation");
    expect(container.textContent).toContain("Active");
    expect(container.textContent).toContain("2,400");
    expect(container.textContent).toContain("AI agent orchestration");

    // Toggle boolean checkbox inline
    const checkbox = container.querySelector(
      'button[aria-label="Tracked for LangGraph"]',
    ) as HTMLButtonElement;
    expect(checkbox).not.toBeNull();
    await act(async () => {
      checkbox.click();
    });
    expect(onUpdateProperty).toHaveBeenCalledWith(record, "tracked", true);

    // Inline text cell edit
    const textCellBtn = container.querySelector(
      'button[aria-label="Edit Positioning for LangGraph"]',
    ) as HTMLButtonElement;
    await act(async () => {
      textCellBtn.click();
    });

    const inlineInput = container.querySelector(
      'input[aria-label="Edit Positioning for LangGraph"]',
    ) as HTMLInputElement;
    expect(inlineInput).not.toBeNull();
    await act(async () => {
      inlineInput.focus();
      setNativeInputValue(inlineInput, "Stateful graph runtime");
    });
    await act(async () => {
      inlineInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(onUpdateProperty).toHaveBeenCalledWith(
      record,
      "positioning",
      "Stateful graph runtime",
    );

    // Clicking record title opens drawer
    const titleButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("LangGraph"),
    )!;
    await act(async () => {
      titleButton.click();
    });
    expect(onOpenRecord).toHaveBeenCalledWith("rec-langgraph");
  });

  it("groups records into clean Board view lanes without group counts, v1 badges, or per-column new buttons and supports drag-and-drop move and colored columns", async () => {
    const onOpenRecord = vi.fn();
    const onMoveRecord = vi.fn();

    const activeRec = makeRecord({
      id: "rec-1",
      title: "LangGraph",
      recordKey: "langgraph",
      linkedIssueCount: 1,
      rawValues: { "col-status": "opt-active", "col-volume": 2400 },
    });
    const unsetRec = makeRecord({
      id: "rec-2",
      title: "CrewAI",
      rawValues: {},
    });

    await renderWithProviders(
      <RecordBoardView
        records={[activeRec, unsetRec]}
        columns={[volumeColumn]}
        groupByColumn={statusColumn}
        viewSettings={{ colorColumns: true, cardLayout: "list" }}
        onOpenRecord={onOpenRecord}
        onMoveRecord={onMoveRecord}
      />,
    );

    const unsetLane = container.querySelector('section[aria-label="No Status column"]') as HTMLElement;
    const activeLane = container.querySelector('section[aria-label="Active column"]') as HTMLElement;
    const doneLane = container.querySelector('section[aria-label="Done column"]') as HTMLElement;
    expect(unsetLane?.textContent).toContain("CrewAI");
    expect(activeLane?.textContent).toContain("LangGraph");
    expect(activeLane?.textContent).toContain("2,400");

    // No generation "v1" badge, no move <select>, no per-column New button, and no count in lane header
    expect(activeLane.querySelector("header")?.textContent).toBe("Active");
    expect(container.querySelector("select")).toBeNull();
    expect(container.textContent).not.toContain("v1");
    expect(container.textContent).not.toContain("New record");

    // Colored columns set token-backed background style
    expect(activeLane.getAttribute("style")).toContain("--status-task-");

    // Drag LangGraph card onto Done lane
    const cardEl = Array.from(activeLane.querySelectorAll('[draggable="true"]')).find((el) =>
      el.textContent?.includes("LangGraph"),
    ) as HTMLElement;
    expect(cardEl).not.toBeUndefined();

    const store = new Map<string, string>();
    const fakeTransfer = {
      setData: (k: string, v: string) => store.set(k, v),
      getData: (k: string) => store.get(k) ?? "",
      effectAllowed: "move",
      dropEffect: "move",
    };

    await act(async () => {
      const startEvt = new Event("dragstart", { bubbles: true, cancelable: true });
      Object.defineProperty(startEvt, "dataTransfer", { value: fakeTransfer });
      cardEl.dispatchEvent(startEvt);

      const dropEvt = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvt, "dataTransfer", { value: fakeTransfer });
      doneLane.dispatchEvent(dropEvt);
    });

    expect(onMoveRecord).toHaveBeenCalledWith(activeRec, "done");
  });

  it("stretches the board scroll area and kanban columns vertically so sparse boards fill available height for horizontal scrolling", async () => {
    await renderWithProviders(
      <RecordBoardView
        records={[]}
        columns={[volumeColumn]}
        groupByColumn={statusColumn}
        viewSettings={{ colorColumns: true }}
        onOpenRecord={vi.fn()}
        onMoveRecord={vi.fn()}
      />,
    );

    const scrollArea = container.querySelector(".overflow-x-auto") as HTMLElement | null;
    expect(scrollArea).not.toBeNull();
    const boardRoot = scrollArea!.parentElement as HTMLElement | null;
    expect(boardRoot).not.toBeNull();

    // Board root and horizontal scroll container grow to fill vertical space in flex layouts
    expect(boardRoot!.className).toContain("flex");
    expect(boardRoot!.className).toContain("flex-col");
    expect(boardRoot!.className).toContain("flex-auto");

    // Columns stretch to fill the scroll area rather than collapsing to header height
    expect(scrollArea!.className).toContain("flex-auto");
    expect(scrollArea!.className).toContain("items-stretch");
    expect(scrollArea!.className).not.toContain("items-start");

    const lanes = container.querySelectorAll('section[aria-label$=" column"]');
    expect(lanes.length).toBeGreaterThan(0);
  });

  it("edits RecordDetailContent properties, relations, linked tasks, and Markdown document body", async () => {
    const onUpdateTitle = vi.fn();
    const onUpdateProperty = vi.fn();
    const onLinkRelation = vi.fn();
    const onUnlinkRelation = vi.fn();
    const onLinkTask = vi.fn();
    const onUnlinkTask = vi.fn();
    const onToggleArchive = vi.fn();

    mockRecordsApi.listRecords.mockResolvedValue({
      records: [
        makeRecord({ id: "rec-q2", title: "Autonomous agent framework", recordKey: "auto-framework" }),
      ],
      nextCursor: null,
    });

    const detailRecord: CompanyRecordDetail = {
      ...makeRecord({
        id: "rec-langgraph",
        title: "LangGraph",
        recordKey: "langgraph",
        generation: 3,
        rawValues: {
          "col-status": "opt-active",
          "col-positioning": "Graph runtime",
          "col-tracked": true,
        },
        relationsByColumnId: {
          "col-queries": [
            { id: "rec-q1", recordKey: "agent-orchestration", title: "AI agent orchestration" },
          ],
        },
      }),
      body: "## Positioning\n\nExisting summary.",
      document: {
        documentId: "doc-1",
        format: "markdown",
        body: "## Positioning\n\nExisting summary.",
        latestRevisionId: "rev-2",
        latestRevisionNumber: 2,
        updatedAt: "2026-12-10T10:00:00Z",
        updatedByUserId: "user-1",
        updatedByAgentId: null,
      },
      linkedIssues: [
        {
          linkId: "link-1",
          issueId: "issue-uuid-142",
          identifier: "PAP-142",
          title: "Refresh Q4 feature comparison",
          status: "in_progress",
          assigneeAgentId: null,
          assigneeUserId: null,
          relationship: "work",
          note: null,
          createdAt: "2026-12-09T10:00:00Z",
        },
      ],
    };

    await renderWithProviders(
      <RecordDetailContent
        mode="drawer"
        companyId="company-1"
        record={detailRecord}
        database={{ id: "db-competitors", path: "aeo/competitors", name: "Competitors" }}
        columns={sampleColumns}
        onUpdateTitle={onUpdateTitle}
        onUpdateProperty={onUpdateProperty}
        onLinkRelation={onLinkRelation}
        onUnlinkRelation={onUnlinkRelation}
        onLinkTask={onLinkTask}
        onUnlinkTask={onUnlinkTask}
        onToggleArchive={onToggleArchive}
      />,
    );

    // Clean drawer header + properties + linked task rendered without internal slop badges
    expect(container.textContent).toContain("Competitors");
    expect(container.textContent).toContain("Open full page");
    expect(container.textContent).toContain("PAP-142");
    expect(container.textContent).toContain("Refresh Q4 feature comparison");
    expect(container.textContent).not.toContain("v3");
    expect(container.textContent).not.toContain("Rev 2");
    expect(container.textContent).not.toContain("key:langgraph");
    expect(container.textContent).not.toContain("(agent-orchestration)");

    // Linked relation renders in its own table section above the document (without row-level unlink X buttons)
    const relatedSection = container.querySelector('section[aria-label="Related records"]');
    expect(relatedSection).not.toBeNull();
    expect(relatedSection?.textContent).toContain("Target Queries");
    expect(relatedSection?.textContent).toContain("AI agent orchestration");
    expect(
      container.querySelector(
        'button[aria-label="Unlink AI agent orchestration from Target Queries"]',
      ),
    ).toBeNull();

    // Open inline task link disclosure and link PAP-145
    const openLinkTaskBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Link task"),
    )!;
    await act(async () => {
      openLinkTaskBtn.click();
    });

    const taskInput = container.querySelector(
      'input[aria-label="Task identifier to link"]',
    ) as HTMLInputElement;
    expect(taskInput).not.toBeNull();
    await act(async () => {
      setNativeInputValue(taskInput, "PAP-145");
    });
    const linkTaskForm = taskInput.closest("form")!;
    await act(async () => {
      linkTaskForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onLinkTask).toHaveBeenCalledWith("PAP-145", "related");

    // Unlink PAP-142
    const unlinkTaskBtn = container.querySelector(
      'button[aria-label="Unlink task PAP-142"]',
    ) as HTMLButtonElement;
    await act(async () => {
      unlinkTaskBtn.click();
    });
    expect(onUnlinkTask).toHaveBeenCalledWith("issue-uuid-142");

    const notes = container.querySelector('textarea[aria-label="Record notes"]') as HTMLTextAreaElement;
    expect(notes.value).toBe(detailRecord.document!.body);
    await act(async () => {
      setNativeInputValue(notes, "## Updated Analysis\n\nNew competitive notes.");
    });
    await vi.waitFor(() => expect(mockRecordsApi.putDocumentBody).toHaveBeenCalledWith("company-1", detailRecord.id, {
      body: "## Updated Analysis\n\nNew competitive notes.",
      baseRevisionId: detailRecord.document!.latestRevisionId,
    }), 5_000);
  });

  it("keeps option indexing O(options) and memoized row renders proportional on a 100-row collection", async () => {
    const records100: CompanyRecord[] = Array.from({ length: 100 }, (_, i) => {
      const idx = i + 1;
      const statusId = i % 3 === 0 ? "opt-active" : i % 3 === 1 ? "opt-done" : "opt-ns";
      return makeRecord({
        id: `rec-${String(idx).padStart(3, "0")}`,
        title: `Competitor ${idx}`,
        recordKey: `comp-${idx}`,
        position: i,
        rawValues: {
          "col-status": statusId,
          "col-positioning": `Category segment ${idx}`,
          "col-volume": idx * 150,
          "col-tracked": i % 2 === 0,
        },
      });
    });

    const stableOpenRecord = vi.fn();
    const stableUpdateProperty = vi.fn();

    let optionIndexEntries = 0;
    let rowRenders = 0;

    const handleOptionIndexEntry = () => {
      optionIndexEntries += 1;
      // Guard against hidden O(rows * options) scans (statusColumn has 4 options).
      if (optionIndexEntries > 20) {
        throw new Error(`Runaway option indexing detected: ${optionIndexEntries}`);
      }
    };

    const handleRowRender = () => {
      rowRenders += 1;
      if (rowRenders > 110) {
        throw new Error(`Runaway row renders detected: ${rowRenders}`);
      }
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <RecordTableView
              records={records100}
              columns={sampleColumns}
              selectedRecordId={null}
              onOpenRecord={stableOpenRecord}
              onUpdateProperty={stableUpdateProperty}
              onOptionIndexEntry={handleOptionIndexEntry}
              onRowRender={handleRowRender}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(optionIndexEntries).toBe(4);
    expect(rowRenders).toBe(100);

    // Re-render selecting a single row: option index memo hits (0 rebuilds)
    // and only the newly selected row re-renders instead of all 100 rows.
    optionIndexEntries = 0;
    rowRenders = 0;

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <RecordTableView
              records={records100}
              columns={sampleColumns}
              selectedRecordId="rec-042"
              onOpenRecord={stableOpenRecord}
              onUpdateProperty={stableUpdateProperty}
              onOptionIndexEntry={handleOptionIndexEntry}
              onRowRender={handleRowRender}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(optionIndexEntries).toBe(0);
    expect(rowRenders).toBe(1);
  });

  it("omits human database/record/property creation controls while supporting saved view creation and database metadata edits", async () => {
    mockRecordsApi.listDatabases.mockResolvedValue({
      databases: [],
      folders: [],
    } satisfies ListRecordDatabasesResponse);

    await renderWithProviders(<RecordDatabases />);

    expect(container.textContent).toContain("No databases yet");
    expect(container.textContent).toContain("Databases appear here when agents create them.");
    expect(container.textContent).not.toContain("New database");

    // Table view omits human Add property and New record controls
    await renderWithProviders(
      <RecordTableView
        records={[makeRecord({ id: "rec-1", title: "LangGraph" })]}
        columns={sampleColumns}
        onOpenRecord={vi.fn()}
        onUpdateProperty={vi.fn()}
      />,
    );
    expect(container.querySelector('button[aria-label="Add property"]')).toBeNull();
    expect(container.textContent).not.toContain("New record");

    // Saved view creation remains available for customizing Table/Board browsing
    const onCreateView = vi.fn();
    await renderWithProviders(
      <AddViewDialog
        open
        onOpenChange={vi.fn()}
        groupableColumns={[statusColumn]}
        onSubmit={onCreateView}
      />,
    );

    const viewNameInput = document.body.querySelector(
      'input[id="new-record-view-name"]',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(viewNameInput, "By status");
    });
    const boardBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Board",
    )!;
    await act(async () => {
      boardBtn.click();
    });
    const viewForm = viewNameInput.closest("form")!;
    await act(async () => {
      viewForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onCreateView).toHaveBeenCalledWith({
      name: "By status",
      layout: "board",
      groupByColumnId: "col-status",
      isDefault: false,
    });

    // Editing an existing agent-created database updates name/folder/description without exposing raw slug fields
    const onEditDb = vi.fn();
    const competitorsDb = makeDatabase({
      id: "db-competitors",
      path: "aeo/competitors",
      name: "Competitors",
    });
    await renderWithProviders(
      <EditDatabaseDialog
        database={competitorsDb}
        open
        onOpenChange={vi.fn()}
        existingPaths={["aeo/competitors"]}
        flatFolders={[]}
        onSubmit={onEditDb}
      />,
    );

    expect(document.body.textContent).not.toContain("Database slug");
    const editFolderInput = document.body.querySelector(
      'input[id="edit-record-db-folder"]',
    ) as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(editFolderInput, "growth");
    });
    const editForm = editFolderInput.closest("form")!;
    await act(async () => {
      editForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(onEditDb).toHaveBeenCalledWith(
      competitorsDb,
      expect.objectContaining({
        name: "Competitors",
        path: "growth/competitors",
      }),
    );
  });

  it("reuses fresh listDatabases cache across RecordDatabases -> RecordPathRoute navigation and refreshes on mutation invalidation", async () => {
    const response: ListRecordDatabasesResponse = {
      databases: [
        makeDatabase({
          id: "db-competitors",
          path: "aeo/competitors",
          name: "Competitors",
          recordCount: 12,
          columnCount: 5,
        }),
      ],
      folders: [],
    };
    mockRecordsApi.listDatabases.mockResolvedValue(response);

    let navigateTo: ((to: string) => void) | null = null;
    function NavHarness() {
      const navigate = useNavigate();
      navigateTo = navigate;
      return null;
    }

    await renderWithProviders(
      <>
        <NavHarness />
        <Routes>
          <Route path="/databases" element={<RecordDatabases />} />
          <Route path="/databases/*" element={<RecordPathRoute />} />
        </Routes>
      </>,
      "/databases",
    );

    expect(container.textContent).toContain("Competitors");
    expect(mockRecordsApi.listDatabases).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.listDatabases.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    // Navigate from /databases -> /databases/aeo so RecordPathRoute mounts.
    await act(async () => {
      navigateTo!("/databases/aeo");
    });
    await flushAsync();

    // RecordPathRoute + nested RecordDatabases reuse the fresh cache with 0 extra fetches.
    expect(container.querySelector("h1")?.textContent).toBe("aeo");
    expect(mockRecordsApi.listDatabases).toHaveBeenCalledTimes(1);

    // Mutation invalidation on queryKeys.records.all immediately triggers a fresh refetch.
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.records.all("company-1") });
    });
    await flushAsync();
    expect(mockRecordsApi.listDatabases).toHaveBeenCalledTimes(2);
  });

  it("forwards AbortSignal and aborts in-flight RecordDatabases and RecordDetail queries on unmount", async () => {
    let listSignal: AbortSignal | undefined;
    mockRecordsApi.listDatabases.mockImplementation(
      (_companyId: string, params?: { signal?: AbortSignal }) => {
        listSignal = params?.signal;
        return new Promise(() => {});
      },
    );

    await renderWithProviders(<RecordDatabases />, "/databases");
    expect(listSignal).toBeInstanceOf(AbortSignal);
    expect(listSignal?.aborted).toBe(false);

    act(() => {
      root.unmount();
    });
    expect(listSignal?.aborted).toBe(true);

    // Now mount RecordDetail with pending read queries and verify unmount aborts them.
    root = createRoot(container);
    let recordSignal: AbortSignal | undefined;
    let agentsSignal: AbortSignal | undefined;
    let membersSignal: AbortSignal | undefined;
    mockRecordsApi.getRecord.mockImplementation(
      (_companyId: string, _recordId: string, opts?: { signal?: AbortSignal }) => {
        recordSignal = opts?.signal;
        return new Promise(() => {});
      },
    );
    mockAgentsApi.list.mockImplementation(
      (_companyId: string, options?: { signal?: AbortSignal }) => {
        agentsSignal = options?.signal;
        return new Promise(() => {});
      },
    );
    mockAccessApi.listUserDirectory.mockImplementation(
      (_companyId: string, options?: { signal?: AbortSignal }) => {
        membersSignal = options?.signal;
        return new Promise(() => {});
      },
    );

    await renderWithProviders(
      <Routes>
        <Route path="/databases/item/:recordId" element={<RecordDetail />} />
      </Routes>,
      "/databases/item/rec-1",
    );

    expect(recordSignal).toBeInstanceOf(AbortSignal);
    expect(agentsSignal).toBeInstanceOf(AbortSignal);
    expect(membersSignal).toBeInstanceOf(AbortSignal);
    expect(recordSignal?.aborted).toBe(false);
    expect(agentsSignal?.aborted).toBe(false);
    expect(membersSignal?.aborted).toBe(false);

    act(() => {
      root.unmount();
    });
    expect(recordSignal?.aborted).toBe(true);
    expect(agentsSignal?.aborted).toBe(true);
    expect(membersSignal?.aborted).toBe(true);
  });
});

describe("DatabaseShareDialog & database permission UI states", () => {
  let container: HTMLDivElement;
  let root: Root;

  const sampleDatabase: RecordDatabase = {
    id: "db-candidates",
    companyId: "company-1",
    path: "hiring/candidates",
    name: "Candidates",
    singularName: "candidate",
    description: "Recruiting pipeline",
    icon: null,
    instructions: null,
    useTitleInNaturalKey: false,
    naturalKeyColumnIds: [],
    accessMode: "restricted",
    schemaVersion: 1,
    createdByUserId: "user-owner",
    createdByAgentId: null,
    archivedAt: null,
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    effectivePermissions: {
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: true,
    },
  };

  async function flushAsync() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function renderShareUi(ui: ReactNode) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/databases/hiring/candidates"]}>
            {ui}
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushAsync();
  }

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();

    mockAccessApi.listUserDirectory.mockResolvedValue({
      users: [
        {
          principalId: "user-owner",
          status: "active",
          user: {
            id: "user-owner",
            name: "Riley Board",
            email: "riley@paperclip.local",
            image: null,
          },
        },
        {
          principalId: "user-morgan",
          status: "active",
          user: {
            id: "user-morgan",
            name: "Morgan Patel",
            email: "morgan@paperclip.local",
            image: null,
          },
        },
      ],
    });

    mockAgentsApi.list.mockResolvedValue([
      {
        id: "agent-codex",
        companyId: "company-1",
        name: "CodexCoder",
        permissions: {},
      },
    ]);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders private database members, updates access level, and revokes access", async () => {
    const permissionsPayload: RecordDatabasePermissionsResponse = {
      databaseId: "db-candidates",
      accessMode: "restricted",
      permissions: [
        {
          id: "perm-1",
          companyId: "company-1",
          databaseId: "db-candidates",
          principalType: "user",
          principalId: "user-morgan",
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: true,
          canManageSchema: false,
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      ],
      effectivePermissions: {
        read: true,
        create: true,
        update: true,
        delete: true,
        manage_schema: true,
      },
    };
    mockRecordsApi.getPermissions.mockResolvedValue(permissionsPayload);
    mockRecordsApi.putPermissions.mockResolvedValue({
      ...permissionsPayload,
      permissions: [],
    });

    await renderShareUi(
      <DatabaseShareDialog
        companyId="company-1"
        database={sampleDatabase}
        open
        onOpenChange={() => {}}
      />,
    );

    expect(document.body.textContent).toContain("Share Candidates");
    expect(document.body.textContent).toContain("Riley Board");
    expect(document.body.textContent).toContain("Owner");
    expect(document.body.textContent).toContain("Morgan Patel");

    const levelSelect = document.body.querySelector(
      'select[aria-label="Access level for Morgan Patel"]',
    ) as HTMLSelectElement;
    expect(levelSelect).not.toBeNull();
    expect(levelSelect.value).toBe("edit");

    await act(async () => {
      levelSelect.value = "view";
      levelSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flushAsync();

    expect(mockRecordsApi.putPermissions).toHaveBeenCalledWith(
      "company-1",
      "db-candidates",
      {
        accessMode: "restricted",
        permissions: [
          {
            principalType: "user",
            principalId: "user-morgan",
            canRead: true,
            canCreate: false,
            canUpdate: false,
            canDelete: false,
            canManageSchema: false,
          },
        ],
      },
    );

    const removeBtn = document.body.querySelector(
      'button[aria-label="Remove Morgan Patel"]',
    ) as HTMLButtonElement;
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn.click();
    });
    await flushAsync();

    expect(mockRecordsApi.putPermissions).toHaveBeenLastCalledWith(
      "company-1",
      "db-candidates",
      {
        accessMode: "restricted",
        permissions: [],
      },
    );
  });

  it("omits misleading Workspace owner row when createdByUserId is null and shows read-only notice when canManage is false", async () => {
    const permissionsPayload: RecordDatabasePermissionsResponse = {
      databaseId: "db-candidates",
      accessMode: "restricted",
      permissions: [
        {
          id: "perm-agent",
          companyId: "company-1",
          databaseId: "db-candidates",
          principalType: "agent",
          principalId: "agent-codex",
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: true,
          canManageSchema: false,
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
        {
          id: "perm-role",
          companyId: "company-1",
          databaseId: "db-candidates",
          principalType: "role",
          principalId: "user",
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: true,
          canManageSchema: false,
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      ],
      effectivePermissions: {
        read: true,
        create: true,
        update: true,
        delete: true,
        manage_schema: false,
      },
    };
    mockRecordsApi.getPermissions.mockResolvedValue(permissionsPayload);

    await renderShareUi(
      <DatabaseShareDialog
        companyId="company-1"
        database={{
          ...sampleDatabase,
          createdByUserId: null,
          createdByAgentId: "agent-codex",
          effectivePermissions: permissionsPayload.effectivePermissions,
        }}
        open
        onOpenChange={() => {}}
      />,
    );

    expect(document.body.textContent).not.toContain("Workspace owner");
    expect(document.body.querySelector('[data-testid="db-share-no-human-owner"]')?.textContent).toBe(
      "Created by CodexCoder · No human owner",
    );
    expect(document.body.querySelector('[data-testid="db-share-readonly-notice"]')?.textContent).toBe(
      "You have edit access. Ask an owner or manager of this database to change permissions.",
    );
    expect(document.body.querySelector('select[aria-label="Invite access level"]')).toBeNull();
  });

  it("shows view-only read-only notice and generic no-human-owner label when createdByAgentId is null", async () => {
    const permissionsPayload: RecordDatabasePermissionsResponse = {
      databaseId: "db-candidates",
      accessMode: "restricted",
      permissions: [],
      effectivePermissions: {
        read: true,
        create: false,
        update: false,
        delete: false,
        manage_schema: false,
      },
    };
    mockRecordsApi.getPermissions.mockResolvedValue(permissionsPayload);

    await renderShareUi(
      <DatabaseShareDialog
        companyId="company-1"
        database={{
          ...sampleDatabase,
          createdByUserId: null,
          createdByAgentId: null,
          effectivePermissions: permissionsPayload.effectivePermissions,
        }}
        open
        onOpenChange={() => {}}
      />,
    );

    expect(document.body.textContent).not.toContain("Workspace owner");
    expect(document.body.querySelector('[data-testid="db-share-no-human-owner"]')?.textContent).toBe(
      "No human owner",
    );
    expect(document.body.querySelector('[data-testid="db-share-readonly-notice"]')?.textContent).toBe(
      "You have view-only access. Ask an owner or manager of this database to change permissions.",
    );
  });

  it("enforces view-only cells and renders redacted cross-database private relation chips", async () => {
    const columns: RecordColumn[] = [
      {
        id: "col-stage",
        companyId: "company-1",
        databaseId: "db-candidates",
        key: "stage",
        name: "Stage",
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
        id: "col-secret-contract",
        companyId: "company-1",
        databaseId: "db-candidates",
        key: "contract",
        name: "Contract",
        description: null,
        kind: "relation",
        config: { cardinality: "one" },
        required: false,
        position: 1,
        relationTargetDatabaseId: "db-contracts",
        pairedColumnId: "col-rev",
        isCanonicalEdgeOwner: true,
        archivedAt: null,
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
    ];

    const record: CompanyRecordDetail = {
      id: "rec-1",
      companyId: "company-1",
      databaseId: "db-candidates",
      databasePath: "hiring/candidates",
      title: "Elena Vasquez",
      properties: {
        stage: "Onsite",
        contract: {
          id: "rec-secret-1",
          recordKey: null,
          title: "Private record",
          databaseId: "db-contracts",
          redacted: true,
        },
      },
      rawValues: { "col-stage": "Onsite" },
      relationsByColumnId: {
        "col-secret-contract": [
          {
            id: "rec-secret-1",
            recordKey: null,
            title: "Private record",
            databaseId: "db-contracts",
            redacted: true,
          },
        ],
      },
      recordKey: "elena-vasquez",
      naturalKeyHash: null,
      documentId: null,
      hasBody: false,
      body: "# Candidate notes\n\nStrong distributed systems depth.",
      document: null,
      linkedIssues: [],
      externalRef: null,
      generation: 1,
      position: 0,
      createdByUserId: "user-owner",
      createdByAgentId: null,
      updatedByUserId: "user-owner",
      updatedByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
      databaseAccessMode: "restricted",
      effectivePermissions: {
        read: true,
        create: false,
        update: false,
        delete: false,
        manage_schema: false,
      },
    };

    await renderShareUi(
      <div>
        <RecordTableView
          records={[record]}
          columns={columns}
          readOnly
          onOpenRecord={() => {}}
          onUpdateProperty={() => {}}
        />
        <RecordDetailContent
          mode="page"
          companyId="company-1"
          record={record}
          columns={columns}
          onUpdateTitle={() => {}}
          onUpdateProperty={() => {}}
          onLinkRelation={() => {}}
          onUnlinkRelation={() => {}}
          onLinkTask={() => {}}
          onUnlinkTask={() => {}}
          onToggleArchive={() => {}}
        />
      </div>,
    );

    const cellBtn = container.querySelector(
      'button[aria-label="Edit Stage for Elena Vasquez"]',
    ) as HTMLButtonElement;
    expect(cellBtn).not.toBeNull();
    expect(cellBtn.disabled).toBe(true);

    expect(container.textContent).toContain("Private record");
    expect(container.querySelector('a[href*="/databases/item/rec-secret-1"]')).toBeNull();

    expect(container.textContent).toContain("Private database");
    expect(container.querySelector('button[aria-label="Record actions"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Edit notes"]')).toBeNull();
  });
});

const FILES_COLUMN: RecordColumn = {
  id: "col-media",
  companyId: "comp-1",
  databaseId: "db-1",
  key: "media",
  name: "Media",
  description: null,
  kind: "files",
  config: { multiple: true },
  required: false,
  position: 0,
  relationTargetDatabaseId: null,
  pairedColumnId: null,
  isCanonicalEdgeOwner: false,
  archivedAt: null,
  createdAt: "2026-12-10T00:00:00.000Z",
  updatedAt: "2026-12-10T00:00:00.000Z",
};

const SAMPLE_ATTACHMENTS: RecordHydratedAttachment[] = [
  {
    id: "att-1",
    assetId: "11111111-1111-4111-8111-111111111101",
    columnId: "col-media",
    filename: "hero-diagram.png",
    contentType: "image/png",
    byteSize: 128 * 1024,
    mediaKind: "image",
    contentPath: "/api/assets/11111111-1111-4111-8111-111111111101/content",
    createdAt: "2026-12-10T00:00:00.000Z",
  },
  {
    id: "att-2",
    assetId: "11111111-1111-4111-8111-111111111102",
    columnId: "col-media",
    filename: "walkthrough.mp4",
    contentType: "video/mp4",
    byteSize: 1536 * 1024,
    mediaKind: "video",
    contentPath: "/api/assets/11111111-1111-4111-8111-111111111102/content",
    createdAt: "2026-12-10T00:00:00.000Z",
  },
];

function buildSampleFilesRecord(attachments: RecordHydratedAttachment[]): CompanyRecord {
  return {
    id: "rec-1",
    companyId: "comp-1",
    databaseId: "db-1",
    databasePath: "aeo/blog-posts",
    title: "Autonomous Control Plane",
    properties: { media: attachments },
    rawValues: { "col-media": attachments.map((a) => a.assetId) },
    relationsByColumnId: {},
    attachmentsByColumnId: { "col-media": attachments },
    recordKey: "autonomous-control-plane",
    naturalKeyHash: null,
    documentId: null,
    hasBody: false,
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
}

describe("RecordFilesCell", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
  });

  it("renders image and video chips, opens the preview dialog, and triggers upload and removal callbacks", async () => {
    const onUpload = vi.fn();
    const onRemove = vi.fn();
    const record = buildSampleFilesRecord(SAMPLE_ATTACHMENTS);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <RecordFilesCell
          record={record}
          column={FILES_COLUMN}
          variant="detail"
          onUploadFiles={onUpload}
          onRemoveAttachment={onRemove}
        />,
      );
    });

    expect(container.textContent).toContain("hero-diagram.png");
    expect(container.textContent).toContain("128 KB");
    expect(container.textContent).toContain("walkthrough.mp4");
    expect(container.textContent).toContain("1.5 MB");

    const previewBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Preview walkthrough.mp4"]',
    );
    expect(previewBtn).not.toBeNull();
    await act(async () => {
      previewBtn!.click();
    });

    const videoPlayer = document.body.querySelector<HTMLVideoElement>(
      'video[aria-label="Video player for walkthrough.mp4"]',
    );
    expect(videoPlayer).not.toBeNull();

    const removeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove hero-diagram.png"]',
    );
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn!.click();
    });
    expect(onRemove).toHaveBeenCalledWith(
      record,
      "media",
      "11111111-1111-4111-8111-111111111101",
    );

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Upload files to Media for Autonomous Control Plane"]',
    );
    expect(input).not.toBeNull();
    const file = new File(["pdf-bytes"], "spec.pdf", { type: "application/pdf" });
    Object.defineProperty(input!, "files", {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      input!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onUpload).toHaveBeenCalledWith(record, "media", [file]);
  });
});

describe("Record UI safeguards (share loading guard, document draft preservation, date input formatting)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
    mockAccessApi.listUserDirectory.mockResolvedValue({ users: [] });
    mockAgentsApi.list.mockResolvedValue([]);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("disables DatabaseShareDialog permission mutations until permissionsQuery resolves", async () => {
    // Keep getPermissions pending forever so permissionsQuery.isSuccess is false
    mockRecordsApi.getPermissions.mockReturnValue(new Promise(() => {}));

    const openDb: RecordDatabase = {
      id: "db-open",
      companyId: "company-1",
      path: "aeo/open-db",
      name: "Open DB",
      singularName: null,
      description: null,
      icon: null,
      instructions: null,
      useTitleInNaturalKey: false,
      naturalKeyColumnIds: [],
      accessMode: "company_open",
      schemaVersion: 1,
      createdByUserId: "user-owner",
      createdByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
      effectivePermissions: {
        read: true,
        create: true,
        update: true,
        delete: true,
        manage_schema: true,
      },
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <DatabaseShareDialog
              companyId="company-1"
              database={openDb}
              open
              onOpenChange={() => {}}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const makePrivateBtn = Array.from(
      document.body.querySelectorAll("button"),
    ).find((b) => b.textContent?.includes("Make private")) as HTMLButtonElement;
    expect(makePrivateBtn).toBeDefined();
    expect(makePrivateBtn.disabled).toBe(true);
    expect(mockRecordsApi.putPermissions).not.toHaveBeenCalled();
  });

  it("shows low-trust write-lock warning before opening database to company or adding a standard-trust agent", async () => {
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = () => {};
    try {
    const privateDb: RecordDatabase = {
      id: "db-candidates",
      companyId: "company-1",
      path: "hiring/candidates",
      name: "Candidates",
      singularName: "candidate",
      description: null,
      icon: null,
      instructions: null,
      useTitleInNaturalKey: false,
      naturalKeyColumnIds: [],
      accessMode: "restricted",
      schemaVersion: 1,
      createdByUserId: "user-owner",
      createdByAgentId: null,
      archivedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
      effectivePermissions: {
        read: true,
        create: true,
        update: true,
        delete: true,
        manage_schema: true,
      },
    };
    const permissionsPayload: RecordDatabasePermissionsResponse = {
      databaseId: "db-candidates",
      accessMode: "restricted",
      permissions: [],
      effectivePermissions: {
        read: true,
        create: true,
        update: true,
        delete: true,
        manage_schema: true,
      },
      lowTrustWriteLockWarning: {
        affectedLowTrustAgentIds: ["agent-triage"],
        affectedLowTrustAgentNames: ["TriageBot"],
        blockedByStandardTrustReaders: false,
      },
    };
    mockRecordsApi.getPermissions.mockResolvedValue(permissionsPayload);
    mockAccessApi.listUserDirectory.mockResolvedValue({ users: [] });
    mockAgentsApi.list.mockResolvedValue([
      {
        id: "agent-codex",
        companyId: "company-1",
        name: "CodexCoder",
        permissions: {},
      },
      {
        id: "agent-low",
        companyId: "company-1",
        name: "ReviewBot",
        permissions: { trustPreset: "low_trust_review" },
      },
    ]);

    const flushAsync = async () => {
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      }
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/databases/hiring/candidates"]}>
            <DatabaseShareDialog
              companyId="company-1"
              database={privateDb}
              open
              onOpenChange={() => {}}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    // Not shown before selecting a standard-trust agent or opening to company
    expect(
      document.body.querySelector('[data-testid="db-low-trust-write-lock-warning"]'),
    ).toBeNull();

    // Open the picker and select a standard-trust agent
    const pickerTrigger = document.body.querySelector(
      'button[aria-label="Add a person or agent"]',
    ) as HTMLButtonElement;
    expect(pickerTrigger).not.toBeNull();
    await act(async () => {
      pickerTrigger.focus();
    });
    await flushAsync();

    const codexOption = Array.from(
      document.body.querySelectorAll('[role="option"], [cmdk-item], button'),
    ).find((el) => el.textContent?.includes("CodexCoder")) as HTMLElement;
    expect(codexOption).toBeDefined();
    await act(async () => {
      codexOption.click();
    });
    await flushAsync();

    const addWarning = document.body.querySelector(
      '[data-testid="db-low-trust-write-lock-warning"]',
    );
    expect(addWarning).not.toBeNull();
    expect(addWarning?.textContent).toContain(
      "Granting a standard-trust agent read access will block TriageBot from writing to this database.",
    );

    // Selecting a low-trust agent clears the standard-trust warning
    await act(async () => {
      pickerTrigger.blur();
      pickerTrigger.focus();
    });
    await flushAsync();
    const lowTrustOption = Array.from(
      document.body.querySelectorAll('[role="option"], [cmdk-item], button'),
    ).find((el) => el.textContent?.includes("ReviewBot")) as HTMLElement;
    expect(lowTrustOption).toBeDefined();
    await act(async () => {
      lowTrustOption.click();
    });
    await flushAsync();
    expect(
      document.body.querySelector('[data-testid="db-low-trust-write-lock-warning"]'),
    ).toBeNull();

    // Clicking "Open to company…" shows the warning in the confirmation dialog before save
    const openCompanyBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Open to company"),
    ) as HTMLButtonElement;
    expect(openCompanyBtn).toBeDefined();
    await act(async () => {
      openCompanyBtn.click();
    });
    await flushAsync();

    const dialogWarning = document.body.querySelector(
      '[role="alertdialog"] [data-testid="db-low-trust-write-lock-warning"]',
    );
    expect(dialogWarning).not.toBeNull();
    expect(dialogWarning?.textContent).toContain(
      "Granting a standard-trust agent read access will block TriageBot from writing to this database.",
    );
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("starts notes, keeps the draft when a save fails and merges another person's change", async () => {
    const toDocument = (body: string, revision: number) => ({
      documentId: "doc-1", format: "markdown", body, latestRevisionId: `rev-${revision}`, latestRevisionNumber: revision,
      updatedAt: "2026-12-10T00:00:00.000Z", updatedByUserId: "user-1", updatedByAgentId: null,
    });
    mockRecordsApi.putDocumentBody
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(async (_companyId: string, _recordId: string, { body }: { body: string }) => ({
        record: { id: "rec-doc-1", generation: 2, document: toDocument(body, 2) },
        document: toDocument(body, 2),
      }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderDoc = (document: ReturnType<typeof toDocument> | null) => act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <RecordDocumentSection companyId="company-1" recordId="rec-doc-1" recordTitle="Venues" body={document?.body ?? null} document={document} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    const editor = () => container.querySelector('textarea[aria-label="Record notes"]') as HTMLTextAreaElement;

    await renderDoc(null);
    expect(editor()).toBeNull();
    await act(async () => {
      Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Add notes…")!.click();
    });
    await act(async () => setNativeInputValue(editor(), "My important draft"));
    await vi.waitFor(() => expect(container.querySelector('[data-testid="document-edit-error-banner"]')).not.toBeNull(), 5_000);
    expect(editor().value).toBe("My important draft");

    await act(async () => {
      Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Retry")!.click();
    });
    expect(mockRecordsApi.putDocumentBody).toHaveBeenLastCalledWith("company-1", "rec-doc-1", { body: "My important draft", baseRevisionId: null });
    expect(container.querySelector('[data-testid="document-edit-error-banner"]')).toBeNull();

    await renderDoc(toDocument("My important draft", 2));
    await act(async () => setNativeInputValue(editor(), "My important draft\n\nMore from me"));
    await renderDoc(toDocument("Their title\n\nMy important draft", 3));
    expect(editor().value).toBe("Their title\n\nMy important draft\n\nMore from me");
  });

  it("formats stored ISO date timestamps for input[type=date] and input[type=datetime-local]", async () => {
    const onCommit = vi.fn();
    const dateCol: RecordColumn = {
      id: "col-due",
      companyId: "comp-1",
      databaseId: "db-1",
      key: "due_at",
      name: "Due At",
      description: null,
      kind: "date",
      config: { includeTime: true },
      required: false,
      position: 0,
      relationTargetDatabaseId: null,
      pairedColumnId: null,
      isCanonicalEdgeOwner: false,
      archivedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    };
    const rec: CompanyRecord = {
      ...buildSampleFilesRecord([]),
      properties: { due_at: "2026-12-15T14:30:00.000Z" },
      rawValues: { "col-due": "2026-12-15T14:30:00.000Z" },
    };

    await act(async () => {
      root.render(
        <RecordPropertyCell
          record={rec}
          column={dateCol}
          onCommit={onCommit}
        />,
      );
    });

    const editBtn = container.querySelector(
      'button[aria-label="Edit Due At for Autonomous Control Plane"]',
    ) as HTMLButtonElement;
    await act(async () => {
      editBtn.click();
    });

    const input = container.querySelector(
      'input[type="datetime-local"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(input, "2026-12-20T09:15");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(onCommit).toHaveBeenCalledTimes(1);
    const committedIso = onCommit.mock.calls[0]?.[2] as string;
    expect(committedIso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
  });

  it("keeps identical box geometry between resting and editing states on RecordPropertyCell (no outline pixel shifts)", async () => {
    const onCommit = vi.fn();
    const textCol: RecordColumn = {
      id: "col-dim",
      companyId: "c1",
      databaseId: "db-1",
      key: "dimensions",
      name: "Dimensions",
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
    };
    const rec: CompanyRecord = {
      ...buildSampleFilesRecord([]),
      properties: { dimensions: "1920x1080 (16:9) · 30s" },
      rawValues: { "col-dim": "1920x1080 (16:9) · 30s" },
    };

    await act(async () => {
      root.render(
        <RecordPropertyCell
          record={rec}
          column={textCol}
          showEmptyPlaceholder
          onCommit={onCommit}
        />,
      );
    });

    const restingBtn = container.querySelector(
      'button[aria-label="Edit Dimensions for Autonomous Control Plane"]',
    ) as HTMLButtonElement;
    expect(restingBtn).not.toBeNull();
    const restingClasses = restingBtn.className.split(/\s+/);
    expect(restingClasses).toContain("min-h-7");
    expect(restingClasses).toContain("border");
    expect(restingClasses).toContain("border-transparent");
    expect(restingClasses).toContain("px-1.5");
    expect(restingClasses).toContain("py-0.5");

    await act(async () => {
      restingBtn.click();
    });

    const editInput = container.querySelector(
      'input[aria-label="Edit Dimensions for Autonomous Control Plane"]',
    ) as HTMLInputElement;
    expect(editInput).not.toBeNull();
    const editClasses = editInput.className.split(/\s+/);
    expect(editClasses).toContain("h-7");
    expect(editClasses).toContain("border");
    expect(editClasses).toContain("px-1.5");
    expect(editClasses).toContain("py-0.5");
  });

  it("keeps identical box geometry for right-aligned number and URL cells when entering edit mode", async () => {
    const onCommit = vi.fn();
    const numCol: RecordColumn = {
      id: "col-dur",
      companyId: "c1",
      databaseId: "db-1",
      key: "duration",
      name: "Duration (s)",
      description: null,
      kind: "number",
      config: {},
      required: false,
      position: 1,
      relationTargetDatabaseId: null,
      pairedColumnId: null,
      isCanonicalEdgeOwner: false,
      archivedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    };
    const urlCol: RecordColumn = {
      id: "col-url",
      companyId: "c1",
      databaseId: "db-1",
      key: "source_url",
      name: "Source URL",
      description: null,
      kind: "url",
      config: {},
      required: false,
      position: 2,
      relationTargetDatabaseId: null,
      pairedColumnId: null,
      isCanonicalEdgeOwner: false,
      archivedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    };
    const rec: CompanyRecord = {
      ...buildSampleFilesRecord([]),
      properties: { duration: 30, source_url: "https://example.com" },
      rawValues: { "col-dur": 30, "col-url": "https://example.com" },
    };

    await act(async () => {
      root.render(
        <div>
          <RecordPropertyCell record={rec} column={numCol} onCommit={onCommit} />
          <RecordPropertyCell record={rec} column={urlCol} onCommit={onCommit} />
        </div>,
      );
    });

    const numBtn = container.querySelector(
      'button[aria-label="Edit Duration (s) for Autonomous Control Plane"]',
    ) as HTMLButtonElement;
    expect(numBtn.className.split(/\s+/)).toContain("text-right");
    await act(async () => {
      numBtn.click();
    });
    const numInput = container.querySelector(
      'input[aria-label="Edit Duration (s) for Autonomous Control Plane"]',
    ) as HTMLInputElement;
    expect(numInput.className.split(/\s+/)).toContain("text-right");
    expect(numInput.className.split(/\s+/)).toContain("h-7");
    expect(numInput.className.split(/\s+/)).toContain("px-1.5");

    const urlLink = container.querySelector('a[href^="https://example.com"]') as HTMLAnchorElement;
    expect(urlLink).not.toBeNull();
    const urlRow = urlLink.parentElement as HTMLDivElement;
    const urlRowClasses = urlRow.className.split(/\s+/);
    expect(urlRowClasses).toContain("h-7");
    expect(urlRowClasses).toContain("border");
    expect(urlRowClasses).toContain("border-transparent");
    expect(urlRowClasses).toContain("px-1.5");
    expect(urlRowClasses).toContain("py-0.5");

    const urlEditBtn = container.querySelector(
      'button[aria-label="Edit Source URL for Autonomous Control Plane"]',
    ) as HTMLButtonElement;
    expect(urlEditBtn).not.toBeNull();
    expect(urlEditBtn.className.split(/\s+/)).toContain("size-5");

    await act(async () => {
      urlEditBtn.click();
    });

    const urlInput = container.querySelector(
      'input[aria-label="Edit Source URL for Autonomous Control Plane"]',
    ) as HTMLInputElement;
    expect(urlInput).not.toBeNull();
    const urlInputClasses = urlInput.className.split(/\s+/);
    expect(urlInputClasses).toContain("h-7");
    expect(urlInputClasses).toContain("border");
    expect(urlInputClasses).toContain("px-1.5");
    expect(urlInputClasses).toContain("py-0.5");
  });
});

describe("NamespaceShareDialog & folder privacy UI", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockAccessApi.listUserDirectory.mockResolvedValue({ users: [] });
    mockAgentsApi.list.mockResolvedValue([]);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders namespace share controls, custom-access notice, and toggles privacy", async () => {
    const folderPayload: RecordDatabaseFolderPermissionsResponse = {
      prefix: "f500",
      namespaceId: null,
      accessMode: "company_open",
      permissions: [],
      canManage: true,
      managedDatabaseCount: 3,
      customDatabaseCount: 1,
    };
    mockRecordsApi.getFolderPermissions.mockResolvedValue(folderPayload);
    mockRecordsApi.putFolderPermissions.mockResolvedValue({
      ...folderPayload,
      namespaceId: "ns-1",
      accessMode: "restricted",
      customDatabaseCount: 0,
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <NamespaceShareDialog
              companyId="company-1"
              folderPrefix="f500"
              open
              onOpenChange={() => {}}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(mockRecordsApi.getFolderPermissions).toHaveBeenCalledWith("company-1", "f500");
    expect(document.body.textContent).toContain(
      "Applies to all 3 databases in f500 and any new databases created here.",
    );
    expect(document.body.textContent).toContain("1 database in f500 has custom access");

    const makePrivateBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Make private"),
    ) as HTMLButtonElement | undefined;
    expect(makePrivateBtn).toBeDefined();

    await act(async () => {
      makePrivateBtn!.click();
    });

    expect(mockRecordsApi.putFolderPermissions).toHaveBeenCalledWith("company-1", {
      prefix: "f500",
      accessMode: "restricted",
      permissions: [],
    });
  });

  it("renders a populated roster of users, agents, and teams with O(n) option derivation work", async () => {
    const USER_COUNT = 120;
    const AGENT_COUNT = 80;
    const TEAM_COUNT = 40;
    const TOTAL_ROSTER = USER_COUNT + AGENT_COUNT + TEAM_COUNT;

    let rosterReadOps = 0;
    const users = Array.from({ length: USER_COUNT }, (_, idx) => {
      const id = `user-${idx}`;
      const record = {
        user: {
          id,
          name: `User ${idx}`,
          email: `user${idx}@example.com`,
          image: null,
        },
      };
      return new Proxy(record, {
        get(target, prop, receiver) {
          if (prop === "user") rosterReadOps += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    const agents = Array.from({ length: AGENT_COUNT }, (_, idx) => {
      const record = {
        id: `agent-${idx}`,
        name: `Agent ${idx}`,
        role: "engineer",
        status: "idle",
        icon: null,
        permissions: {},
        runtimeConfig: {},
      };
      return new Proxy(record, {
        get(target, prop, receiver) {
          if (prop === "id") rosterReadOps += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    const teams = Array.from({ length: TEAM_COUNT }, (_, idx) => {
      const record = {
        id: `team-${idx}`,
        companyId: "company-1",
        name: `Team ${idx}`,
        slug: `team-${idx}`,
        archivedAt: null,
      };
      return new Proxy(record, {
        get(target, prop, receiver) {
          if (prop === "id") rosterReadOps += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    const permissions = [
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `perm-u-${idx}`,
        companyId: "company-1",
        namespaceId: "ns-populated",
        principalType: "user" as const,
        principalId: `user-${idx}`,
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: false,
        createdAt: "2026-12-28T00:00:00.000Z",
        updatedAt: "2026-12-28T00:00:00.000Z",
      })),
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `perm-a-${idx}`,
        companyId: "company-1",
        namespaceId: "ns-populated",
        principalType: "agent" as const,
        principalId: `agent-${idx}`,
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: false,
        canManageSchema: false,
        createdAt: "2026-12-28T00:00:00.000Z",
        updatedAt: "2026-12-28T00:00:00.000Z",
      })),
      ...Array.from({ length: 5 }, (_, idx) => ({
        id: `perm-t-${idx}`,
        companyId: "company-1",
        namespaceId: "ns-populated",
        principalType: "team" as const,
        principalId: `team-${idx}`,
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: false,
        createdAt: "2026-12-28T00:00:00.000Z",
        updatedAt: "2026-12-28T00:00:00.000Z",
      })),
    ];

    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableTeams: true });
    mockAccessApi.listUserDirectory.mockResolvedValue({ users });
    mockAgentsApi.list.mockResolvedValue(agents);
    mockRecordsApi.getFolderPermissions.mockResolvedValue({
      prefix: "f500",
      namespaceId: "ns-populated",
      accessMode: "restricted",
      permissions,
      canManage: true,
      managedDatabaseCount: 6,
      customDatabaseCount: 0,
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.instance.experimentalSettings, { enableTeams: true });
    queryClient.setQueryData(teamsListQueryOptions("company-1").queryKey, { teams } as never);
    queryClient.setQueryData(
      currentBoardAccessQueryOptions({ enabled: true }).queryKey,
      {
        isInstanceAdmin: true,
        companyMemberships: [{ companyId: "company-1", membershipRole: "owner" }],
      } as never,
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <NamespaceShareDialog
              companyId="company-1"
              folderPrefix="f500"
              initialAccessMode="restricted"
              open
              onOpenChange={() => {}}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(document.body.textContent).toContain("User 0");
    expect(document.body.textContent).toContain("Agent 0");
    expect(document.body.textContent).toContain("Team 0");
    // Ensure option and lookup derivation stays proportional to roster size (no O(n^2) scans).
    expect(rosterReadOps).toBeGreaterThan(0);
    expect(rosterReadOps).toBeLessThan(TOTAL_ROSTER * 15);
  });
});
