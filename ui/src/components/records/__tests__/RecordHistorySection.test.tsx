// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ListRecordDocumentRevisionsResponse,
  ListRecordHistoryResponse,
  RecordColumn,
  RecordDocumentSummary,
} from "@paperclipai/shared";
import { RecordDocumentSection } from "@/components/records/RecordDocumentSection";
import { RecordHistorySection } from "@/components/records/RecordHistorySection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const mockListDocumentRevisions = vi.hoisted(() => vi.fn());
const mockListHistory = vi.hoisted(() => vi.fn());

vi.mock("@/api/records", () => ({
  recordsApi: {
    listDocumentRevisions: mockListDocumentRevisions,
    listHistory: mockListHistory,
  },
}));

vi.mock("@/components/document-editor/LazyDocumentEditor", () => ({
  LazyDocumentEditor: ({ chrome }: { chrome: { status: import("react").ReactNode } }) => chrome.status,
}));

vi.mock("@/components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: string }) => <div>{children}</div>,
}));

vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: ({ value }: { value: string }) => <div>{value}</div>,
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

const SAMPLE_COLUMNS: RecordColumn[] = [
  {
    id: "col-status",
    companyId: "company-1",
    databaseId: "db-1",
    key: "status",
    name: "Status",
    description: null,
    kind: "status",
    config: {
      options: [
        { id: "opt-draft", key: "draft", label: "Draft", tone: "neutral", group: "not_started" },
        { id: "opt-review", key: "in_review", label: "In Review", tone: "info", group: "active" },
      ],
    },
    required: false,
    position: 0,
    relationTargetDatabaseId: null,
    pairedColumnId: null,
    isCanonicalEdgeOwner: false,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "col-rel",
    companyId: "company-1",
    databaseId: "db-1",
    key: "owner_record",
    name: "Owner Record",
    description: null,
    kind: "relation",
    config: {},
    required: false,
    position: 1,
    relationTargetDatabaseId: "db-2",
    pairedColumnId: null,
    isCanonicalEdgeOwner: true,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
];

const SAMPLE_DOC: RecordDocumentSummary = {
  documentId: "doc-1",
  format: "markdown",
  body: "Version 2 body",
  latestRevisionId: "rev-2",
  latestRevisionNumber: 2,
  updatedAt: "2026-01-02T00:00:00.000Z",
  updatedByUserId: "user-1",
  updatedByAgentId: null,
};

const SAMPLE_HISTORY: ListRecordHistoryResponse = {
  entries: [
    {
      id: "chg-2",
      companyId: "company-1",
      databaseId: "db-1",
      recordId: "rec-1",
      generation: 3,
      eventKind: "document_updated",
      actorType: "agent",
      actorUserId: null,
      actorAgentId: "agent-1",
      actorRunId: "run-1",
      actorLabel: "Mayer",
      changes: [
        {
          field: "document",
          fromRevisionNumber: 1,
          toRevisionNumber: 2,
          changeSummary: "Added rollout notes",
        },
      ],
      documentRevisionId: "rev-2",
      documentRevisionNumber: 2,
      createdAt: "2026-01-02T01:00:00.000Z",
    },
    {
      id: "chg-1",
      companyId: "company-1",
      databaseId: "db-1",
      recordId: "rec-1",
      generation: 2,
      eventKind: "updated",
      actorType: "user",
      actorUserId: "user-1",
      actorAgentId: null,
      actorRunId: null,
      actorLabel: "Alice",
      changes: [
        {
          colId: "col-status",
          colKey: "status",
          colName: "Status",
          kind: "status",
          from: "draft",
          to: "in_review",
        },
        {
          colId: "col-rel",
          colKey: "owner_record",
          colName: "Owner Record",
          kind: "relation",
          added: ["rec-secret"],
          removed: [],
        },
      ],
      documentRevisionId: null,
      documentRevisionNumber: null,
      createdAt: "2026-01-02T00:30:00.000Z",
      relatedRecordTitles: {
        "rec-secret": { title: "Private record", redacted: true },
      },
    },
  ],
  nextCursor: null,
};

function renderWithProviders(container: HTMLElement, ui: ReactNode): Root {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRoot(container);
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>{ui}</MemoryRouter>
      </QueryClientProvider>,
    );
  });
  return root;
}

describe("RecordHistorySection & RecordDocumentSection history", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    mockListHistory.mockReset();
    mockListDocumentRevisions.mockReset();
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container.remove();
  });

  it("lazy-loads history on expand, renders property diffs and redacted relations, and opens document diff", async () => {
    mockListHistory.mockResolvedValue(SAMPLE_HISTORY);
    const onOpenDocumentDiff = vi.fn();

    root = renderWithProviders(
      container,
      <RecordHistorySection
        companyId="company-1"
        recordId="rec-1"
        columns={SAMPLE_COLUMNS}
        onOpenDocumentDiff={onOpenDocumentDiff}
      />,
    );

    // Collapsed by default: should not fetch until expanded.
    expect(mockListHistory).not.toHaveBeenCalled();

    const toggleButton = container.querySelector('button[aria-expanded="false"]') as HTMLButtonElement;
    expect(toggleButton).not.toBeNull();

    await act(async () => {
      toggleButton.click();
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Mayer");
    });

    expect(mockListHistory).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Alice");
    expect(container.textContent).toContain("Draft");
    expect(container.textContent).toContain("In Review");
    expect(container.textContent).toContain("Private record");
    expect(container.textContent).toContain("v1 → v2");

    const viewDiffBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("View diff"),
    );
    expect(viewDiffBtn).toBeDefined();
    await act(async () => {
      viewDiffBtn!.click();
    });
    expect(onOpenDocumentDiff).toHaveBeenCalledWith(1, 2);
  });

  it("shows vN document history trigger on RecordDocumentSection", async () => {
    const revListResponse: ListRecordDocumentRevisionsResponse = {
      documentId: "doc-1",
      latestRevisionId: "rev-2",
      latestRevisionNumber: 2,
      revisions: [
        {
          id: "rev-2",
          documentId: "doc-1",
          revisionNumber: 2,
          title: "Spec",
          format: "markdown",
          bodyLength: 14,
          changeSummary: "Second edit",
          createdByAgentId: null,
          createdByUserId: "user-1",
          createdByRunId: null,
          createdAt: "2026-01-02T00:00:00.000Z",
          isLatest: true,
        },
        {
          id: "rev-1",
          documentId: "doc-1",
          revisionNumber: 1,
          title: "Spec",
          format: "markdown",
          bodyLength: 14,
          changeSummary: null,
          createdByAgentId: null,
          createdByUserId: "user-1",
          createdByRunId: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          isLatest: false,
        },
      ],
      nextCursor: null,
    };
    mockListDocumentRevisions.mockResolvedValue(revListResponse);

    root = renderWithProviders(
      container,
      <RecordDocumentSection
        companyId="company-1"
        recordTitle="Record"
        recordId="rec-1"
        body={SAMPLE_DOC.body}
        document={SAMPLE_DOC}
        onRestoreRevision={vi.fn()}
      />,
    );

    const historyTrigger = container.querySelector(
      'button[aria-label="Document history"]',
    ) as HTMLButtonElement;
    expect(historyTrigger).not.toBeNull();
    expect(historyTrigger.textContent).toContain("v2");
  });

  it("paginates 300 document revisions with linear author-lookup work and keeps history mounted when notes are cleared", async () => {
    const TOTAL_REVISIONS = 300;
    const PAGE_SIZE = 30;
    const PAGES = TOTAL_REVISIONS / PAGE_SIZE;

    mockListDocumentRevisions.mockImplementation(
      async (_companyId: string, _recordId: string, params?: { cursor?: string; limit?: number }) => {
        const pageIndex = params?.cursor ? Number(params.cursor) : 0;
        const startRev = TOTAL_REVISIONS - pageIndex * PAGE_SIZE;
        const endRev = Math.max(1, startRev - PAGE_SIZE + 1);
        const revisions = [];
        for (let revNum = startRev; revNum >= endRev; revNum -= 1) {
          revisions.push({
            id: `rev-${revNum}`,
            documentId: "doc-1",
            revisionNumber: revNum,
            title: "Spec",
            format: "markdown",
            bodyLength: 100 + revNum,
            changeSummary: `Edit #${revNum}`,
            createdByAgentId: null,
            createdByUserId: `user-${revNum % 5}`,
            createdByRunId: null,
            createdAt: "2026-01-02T00:00:00.000Z",
            isLatest: revNum === TOTAL_REVISIONS,
          });
        }
        return {
          documentId: "doc-1",
          latestRevisionId: `rev-${TOTAL_REVISIONS}`,
          latestRevisionNumber: TOTAL_REVISIONS,
          revisions,
          nextCursor: pageIndex + 1 < PAGES ? String(pageIndex + 1) : null,
        } satisfies ListRecordDocumentRevisionsResponse;
      },
    );

    // Deterministic work-bound counter for O(N) author lookups across all rendered pages
    const MAX_LOOKUPS = 6000;
    let lookupCount = 0;
    const baseUserMap = new Map<string, string>([
      ["user-0", "Alice"],
      ["user-1", "Bob"],
      ["user-2", "Carol"],
      ["user-3", "Dave"],
      ["user-4", "Eve"],
    ]);
    const trackedUserLabels: ReadonlyMap<string, string> = {
      ...baseUserMap,
      size: baseUserMap.size,
      entries: () => baseUserMap.entries(),
      keys: () => baseUserMap.keys(),
      values: () => baseUserMap.values(),
      forEach: (cb) => baseUserMap.forEach(cb),
      has: (k) => baseUserMap.has(k),
      [Symbol.iterator]: () => baseUserMap[Symbol.iterator](),
      get: (key: string) => {
        lookupCount += 1;
        if (lookupCount > MAX_LOOKUPS) {
          throw new Error(`Author lookup work exceeded linear bound (${MAX_LOOKUPS})`);
        }
        return baseUserMap.get(key);
      },
    };

    const clearedDoc: RecordDocumentSummary = {
      ...SAMPLE_DOC,
      body: "",
      latestRevisionId: `rev-${TOTAL_REVISIONS}`,
      latestRevisionNumber: TOTAL_REVISIONS,
    };

    root = renderWithProviders(
      container,
      <RecordDocumentSection
        companyId="company-1"
        recordTitle="Record"
        recordId="rec-1"
        body=""
        document={clearedDoc}
        userLabels={trackedUserLabels}
        onRestoreRevision={vi.fn()}
      />,
    );

    // History trigger stays mounted even when notes body is cleared
    const historyTrigger = container.querySelector(
      'button[aria-label="Document history"]',
    ) as HTMLButtonElement;
    expect(historyTrigger).not.toBeNull();
    expect(historyTrigger.textContent).toContain(`v${TOTAL_REVISIONS}`);

    // Open dropdown menu via keyboard Enter (supported cleanly by Radix DropdownMenu in jsdom)
    await act(async () => {
      historyTrigger.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain(`v${TOTAL_REVISIONS}`);
      expect(document.body.textContent).toContain("Load older revisions");
    });

    // Page through all 10 pages (300 revisions total)
    for (let page = 1; page < PAGES; page += 1) {
      const loadMoreBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Load older revisions"),
      );
      expect(loadMoreBtn).toBeDefined();
      await act(async () => {
        loadMoreBtn!.click();
      });
      const expectedMinRev = TOTAL_REVISIONS - (page + 1) * PAGE_SIZE + 1;
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain(`v${expectedMinRev}`);
      });
    }

    expect(mockListDocumentRevisions).toHaveBeenCalledTimes(PAGES);
    expect(document.body.textContent).toContain("v1");
    expect(lookupCount).toBeGreaterThanOrEqual(TOTAL_REVISIONS);
    expect(lookupCount).toBeLessThanOrEqual(MAX_LOOKUPS);
  });
});
