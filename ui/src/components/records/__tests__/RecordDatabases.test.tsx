// @vitest-environment jsdom
import { act, forwardRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CompanyRecord,
  CompanyRecordDetail,
  ListRecordDatabasesResponse,
  RecordColumn,
  RecordDatabase,
} from "@paperclipai/shared";
import { RecordBoardView } from "@/components/records/RecordBoardView";
import {
  AddViewDialog,
  EditDatabaseDialog,
} from "@/components/records/RecordDatabaseDialogs";
import { RecordDetailContent } from "@/components/records/RecordDetailContent";
import { RecordTableView } from "@/components/records/RecordTableView";
import { RecordDatabases } from "@/pages/RecordDatabases";
import { RecordsExperimentalGate } from "@/pages/RecordPathRoute";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const mockRecordsApi = vi.hoisted(() => ({
  listDatabases: vi.fn(),
  createDatabase: vi.fn(),
  renameFolder: vi.fn(),
  updateDatabase: vi.fn(),
  listRecords: vi.fn(),
}));

const mockInstanceSettingsApi = vi.hoisted(() => ({
  getExperimental: vi.fn(),
}));

vi.mock("@/api/records", () => ({
  recordsApi: mockRecordsApi,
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
}));

vi.mock("@/components/CompanyHomeRedirect", () => ({
  CompanyHomeRedirect: () => <div data-testid="company-home-redirect">Home Redirect</div>,
}));

vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: string }) => (
    <div data-testid="markdown-body">{children}</div>
  ),
}));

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

  const renderWithProviders = async (node: ReactNode, initialEntry = "/records") => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialEntry]}>{node}</MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushAsync();
  };

  it("gates routes behind enableRecords experimental flag", async () => {
    mockInstanceSettingsApi.getExperimental.mockResolvedValueOnce({ enableRecords: false });

    await renderWithProviders(
      <RecordsExperimentalGate>
        <div data-testid="records-protected">Records Surface</div>
      </RecordsExperimentalGate>,
    );

    expect(container.querySelector('[data-testid="company-home-redirect"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="records-protected"]')).toBeNull();

    queryClient.clear();
    mockInstanceSettingsApi.getExperimental.mockResolvedValueOnce({ enableRecords: true });

    await renderWithProviders(
      <RecordsExperimentalGate>
        <div data-testid="records-protected">Records Surface</div>
      </RecordsExperimentalGate>,
    );

    expect(container.querySelector('[data-testid="records-protected"]')).not.toBeNull();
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
        <Route path="/records" element={<RecordDatabases />} />
        <Route path="/records/aeo" element={<RecordDatabases folderPrefix="aeo" />} />
        <Route path="/records/growth" element={<RecordDatabases folderPrefix="growth" />} />
      </Routes>,
      "/records/aeo",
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

  it("edits RecordDetailContent properties, relations, linked tasks, and Markdown document body", async () => {
    const onUpdateTitle = vi.fn();
    const onUpdateProperty = vi.fn();
    const onLinkRelation = vi.fn();
    const onUnlinkRelation = vi.fn();
    const onLinkTask = vi.fn();
    const onUnlinkTask = vi.fn();
    const onSaveDocumentBody = vi.fn();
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
        onSaveDocumentBody={onSaveDocumentBody}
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

    // Unlink existing relation chip
    const unlinkRelationBtn = container.querySelector(
      'button[aria-label="Unlink AI agent orchestration from Target Queries"]',
    ) as HTMLButtonElement;
    await act(async () => {
      unlinkRelationBtn.click();
    });
    expect(onUnlinkRelation).toHaveBeenCalledWith("target_queries", "rec-q1");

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

    // Edit and save Markdown document body
    const editDocBtn = container.querySelector(
      'button[aria-label="Edit notes"]',
    ) as HTMLButtonElement;
    expect(editDocBtn).not.toBeNull();
    await act(async () => {
      editDocBtn.click();
    });

    const docTextarea = container.querySelector(
      'textarea[aria-label="Record document Markdown body"]',
    ) as HTMLTextAreaElement;
    expect(docTextarea).not.toBeNull();
    expect(container.querySelector('input[aria-label="Document revision summary"]')).toBeNull();

    await act(async () => {
      setNativeInputValue(docTextarea, "## Updated Analysis\n\nNew competitive notes.");
    });

    const saveDocBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Save",
    )!;
    await act(async () => {
      saveDocBtn.click();
    });

    expect(onSaveDocumentBody).toHaveBeenCalledWith(
      "## Updated Analysis\n\nNew competitive notes.",
      null,
    );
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
});
