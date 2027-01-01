// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CompanyRecord,
  CompanyRecordDetail,
  RecordColumn,
  RecordDatabaseDetail,
} from "@paperclipai/shared";
import { RecordDetailContent } from "@/components/records/RecordDetailContent";
import { RecordRelationTableSection } from "@/components/records/RecordRelationTableSection";
import { detailTitleClassName } from "@/lib/detailTypography";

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
  queryRecords: vi.fn(),
  listRecords: vi.fn(),
  updateRecord: vi.fn(),
  linkRelations: vi.fn(),
  unlinkRelations: vi.fn(),
  uploadAttachment: vi.fn(),
  removeAttachment: vi.fn(),
}));

vi.mock("@/api/records", () => ({
  recordsApi: mockRecordsApi,
  useRecordDetailMutations: vi.fn(),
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

function makeColumn(
  databaseId: string,
  partial: Pick<RecordColumn, "id" | "key" | "name" | "kind" | "position"> &
    Partial<RecordColumn>,
): RecordColumn {
  return {
    companyId: "company-1",
    databaseId,
    description: null,
    config: {},
    required: false,
    relationTargetDatabaseId: null,
    relationTargetDatabasePath: null,
    relationTargetDatabaseName: null,
    pairedColumnId: null,
    pairedColumnKey: null,
    isCanonicalEdgeOwner: false,
    archivedAt: null,
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    ...partial,
  };
}

const CAMPAIGN_COLUMNS: RecordColumn[] = [
  makeColumn("db-campaigns", {
    id: "col-camp-slug",
    key: "slug",
    name: "Slug",
    kind: "text",
    position: 0,
  }),
  makeColumn("db-campaigns", {
    id: "col-camp-waves",
    key: "waves",
    name: "Waves",
    kind: "relation",
    position: 1,
    config: { cardinality: "many" },
    relationTargetDatabaseId: "db-waves",
    relationTargetDatabasePath: "marketing/waves",
    relationTargetDatabaseName: "Waves",
    pairedColumnId: "col-wave-campaign",
    pairedColumnKey: "campaign",
    isCanonicalEdgeOwner: true,
  }),
  makeColumn("db-campaigns", {
    id: "col-camp-private",
    key: "private_notes",
    name: "Private Notes",
    kind: "relation",
    position: 2,
    config: { cardinality: "many" },
    relationTargetDatabaseId: "db-private",
    relationTargetDatabasePath: "internal/private",
    relationTargetDatabaseName: "Private Notes",
    pairedColumnId: "col-priv-campaign",
    pairedColumnKey: "campaign",
    isCanonicalEdgeOwner: true,
  }),
];

const WAVES_DATABASE: RecordDatabaseDetail = {
  id: "db-waves",
  companyId: "company-1",
  path: "marketing/waves",
  name: "Waves",
  singularName: "Wave",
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
  derivedJsonSchema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "marketing/waves",
    title: "Waves",
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
  recordCount: 1,
  columns: [
    makeColumn("db-waves", {
      id: "col-wave-window",
      key: "window",
      name: "Window",
      kind: "text",
      position: 0,
    }),
    makeColumn("db-waves", {
      id: "col-wave-campaign",
      key: "campaign",
      name: "Campaign",
      kind: "relation",
      position: 1,
      relationTargetDatabaseId: "db-campaigns",
      relationTargetDatabasePath: "marketing/campaigns",
      relationTargetDatabaseName: "Campaigns",
      pairedColumnId: "col-camp-waves",
      pairedColumnKey: "waves",
      isCanonicalEdgeOwner: false,
    }),
  ],
  views: [
    {
      id: "view-waves-default",
      companyId: "company-1",
      databaseId: "db-waves",
      name: "All waves",
      layout: "table",
      groupByColumnId: null,
      filters: [],
      sorts: [{ field: "position", direction: "asc" }],
      visibleColumnIds: null,
      position: 0,
      isDefault: true,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    },
  ],
};

const WAVE_RECORDS: CompanyRecord[] = [
  {
    id: "rec-wave-1",
    companyId: "company-1",
    databaseId: "db-waves",
    recordKey: "wave-1",
    naturalKeyHash: null,
    documentId: null,
    title: "Wave 1: Launch Day",
    properties: { window: "D+0" },
    rawValues: { "col-wave-window": "D+0" },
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
  },
];

const CAMPAIGN_RECORD: CompanyRecordDetail = {
  id: "rec-camp-1",
  companyId: "company-1",
  databaseId: "db-campaigns",
  recordKey: "google-antigravity",
  naturalKeyHash: null,
  documentId: "doc-1",
  title: "Google Antigravity in Paperclip",
  properties: { slug: "google-antigravity" },
  rawValues: { "col-camp-slug": "google-antigravity" },
  relationsByColumnId: {
    "col-camp-waves": [
      { id: "rec-wave-1", recordKey: "wave-1", title: "Wave 1: Launch Day" },
    ],
    "col-camp-private": [
      { id: "rec-priv-1", recordKey: null, title: "Private record", redacted: true },
    ],
  },
  attachments: [],
  body: "## Metadata\n\nCampaign brief.",
  document: {
    documentId: "doc-1",
    format: "markdown",
    body: "## Metadata\n\nCampaign brief.",
    latestRevisionId: "rev-1",
    latestRevisionNumber: 1,
    updatedAt: "2026-12-10T00:00:00.000Z",
    updatedByUserId: "user-1",
    updatedByAgentId: null,
  },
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

describe("RecordRelationTableSection in RecordDetailContent", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
    mockRecordsApi.getDatabase.mockResolvedValue(WAVES_DATABASE);
    mockRecordsApi.queryRecords.mockResolvedValue({
      records: WAVE_RECORDS,
      nextCursor: null,
    });
    mockRecordsApi.listRecords.mockResolvedValue({
      records: [],
      nextCursor: null,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  async function render(node: ReactNode) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>{node}</MemoryRouter>
        </QueryClientProvider>,
      );
    });
    // Flush microtasks for React Query resolution
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("renders relation columns as replicated target tables above the document, omits back-link column, and handles redacted relations", async () => {
    await render(
      <RecordDetailContent
        mode="drawer"
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        database={{ id: "db-campaigns", path: "marketing/campaigns", name: "Campaigns" }}
        columns={CAMPAIGN_COLUMNS}
        onUpdateTitle={vi.fn()}
        onUpdateProperty={vi.fn()}
        onLinkRelation={vi.fn()}
        onUnlinkRelation={vi.fn()}
        onLinkTask={vi.fn()}
        onUnlinkTask={vi.fn()}
        onSaveDocumentBody={vi.fn()}
        onToggleArchive={vi.fn()}
      />,
    );

    // Wait for both dependent queries (getDatabase -> queryRecords) to settle
    await vi.waitFor(() => {
      const relatedSection = container.querySelector('section[aria-label="Related records"]');
      expect(relatedSection?.textContent).toContain("D+0");
    });

    const propertiesSection = container.querySelector('section[aria-label="Record properties"]')!;
    const relatedSection = container.querySelector('section[aria-label="Related records"]')!;

    // Scalar column stays in properties; relation columns move out to Related records
    expect(propertiesSection.textContent).toContain("Slug");
    expect(propertiesSection.textContent).not.toContain("Waves");

    // Related records renders Waves as a table with target columns (Window) and omits redundant Campaign back-link
    expect(relatedSection.textContent).toContain("Waves");
    expect(relatedSection.textContent).toContain("Wave 1: Launch Day");
    expect(relatedSection.textContent).toContain("D+0");
    const tableHeaders = Array.from(relatedSection.querySelectorAll("th")).map((th) =>
      th.textContent?.trim(),
    );
    expect(tableHeaders).toContain("Wave");
    expect(tableHeaders).toContain("Window");
    expect(tableHeaders).not.toContain("Campaign");

    // No row-level unlink X button
    expect(
      relatedSection.querySelector('button[aria-label*="Unlink"]'),
    ).toBeNull();

    // Redacted relation renders private notice without fetching private database
    expect(relatedSection.textContent).toContain("Private Notes");
    expect(relatedSection.textContent).toContain("Private database · 1 linked record");

    // Related records appears before the document body
    const fullText = container.textContent ?? "";
    expect(fullText.indexOf("Wave 1: Launch Day")).toBeLessThan(
      fullText.indexOf("Campaign brief."),
    );
  });

  it("supports Load more pagination when linked records span multiple pages", async () => {
    mockRecordsApi.queryRecords
      .mockResolvedValueOnce({
        records: WAVE_RECORDS,
        nextCursor: "cursor-page-2",
      })
      .mockResolvedValueOnce({
        records: [
          {
            ...WAVE_RECORDS[0]!,
            id: "rec-wave-2",
            recordKey: "wave-2",
            title: "Wave 2: Workflows",
            properties: { window: "D+3" },
            rawValues: { "col-wave-window": "D+3" },
            position: 1,
          },
        ],
        nextCursor: null,
      });

    await render(
      <RecordDetailContent
        mode="drawer"
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        database={{ id: "db-campaigns", path: "marketing/campaigns", name: "Campaigns" }}
        columns={CAMPAIGN_COLUMNS}
        onUpdateTitle={vi.fn()}
        onUpdateProperty={vi.fn()}
        onLinkRelation={vi.fn()}
        onUnlinkRelation={vi.fn()}
        onLinkTask={vi.fn()}
        onUnlinkTask={vi.fn()}
        onSaveDocumentBody={vi.fn()}
        onToggleArchive={vi.fn()}
      />,
    );

    await vi.waitFor(() => {
      const loadMoreBtn = Array.from(container.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Load more",
      );
      expect(loadMoreBtn).toBeTruthy();
    });

    const loadMoreBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Load more",
    )!;
    await act(async () => {
      loadMoreBtn.click();
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Wave 2: Workflows");
      expect(container.textContent).toContain("D+3");
    });
  });

  it("surfaces read errors with retry and keeps placeholder rows read-only when queryRecords fails", async () => {
    mockRecordsApi.queryRecords.mockRejectedValue(new Error("Relation query failed"));

    await render(
      <RecordDetailContent
        mode="drawer"
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        database={{ id: "db-campaigns", path: "marketing/campaigns", name: "Campaigns" }}
        columns={CAMPAIGN_COLUMNS}
        onUpdateTitle={vi.fn()}
        onUpdateProperty={vi.fn()}
        onLinkRelation={vi.fn()}
        onUnlinkRelation={vi.fn()}
        onLinkTask={vi.fn()}
        onUnlinkTask={vi.fn()}
        onSaveDocumentBody={vi.fn()}
        onToggleArchive={vi.fn()}
      />,
    );

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Relation query failed");
    });

    // Placeholder title remains visible, and its property cells are disabled (read-only)
    const relatedSection = container.querySelector('section[aria-label="Related records"]')!;
    expect(relatedSection.textContent).toContain("Wave 1: Launch Day");
    const editWindowBtn = relatedSection.querySelector(
      'button[aria-label*="Edit Window"]',
    ) as HTMLButtonElement | null;
    expect(editWindowBtn?.disabled).toBe(true);
  });

  it("flattens 250 linked records across 3 pages with linear O(N) row renders", async () => {
    const makeWavePage = (start: number, count: number): CompanyRecord[] =>
      Array.from({ length: count }, (_, idx) => {
        const n = start + idx;
        return {
          ...WAVE_RECORDS[0]!,
          id: `rec-wave-${n}`,
          recordKey: `wave-${n}`,
          title: `Wave ${n}`,
          properties: { window: `D+${n}` },
          rawValues: { "col-wave-window": `D+${n}` },
          position: n,
        };
      });

    const page1 = makeWavePage(0, 100);
    const page2 = makeWavePage(100, 100);
    const page3 = makeWavePage(200, 50);

    // Include one duplicate across page boundary to verify dedupe
    mockRecordsApi.queryRecords
      .mockResolvedValueOnce({ records: page1, nextCursor: "cursor-2" })
      .mockResolvedValueOnce({
        records: [page1[99]!, ...page2],
        nextCursor: "cursor-3",
      })
      .mockResolvedValueOnce({ records: page3, nextCursor: null });

    const allHydratedItems = Array.from({ length: 250 }, (_, idx) => ({
      id: `rec-wave-${idx}`,
      recordKey: `wave-${idx}`,
      title: `Wave ${idx}`,
    }));

    const renderedRowIds: string[] = [];
    let optionIndexEntries = 0;

    await render(
      <RecordRelationTableSection
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        column={CAMPAIGN_COLUMNS[1]!}
        items={allHydratedItems}
        onLink={vi.fn()}
        onOptionIndexEntry={() => {
          optionIndexEntries += 1;
        }}
        onRowRender={(recordId) => {
          renderedRowIds.push(recordId);
        }}
      />,
    );

    await vi.waitFor(() => {
      expect(container.querySelectorAll("tbody tr").length).toBe(100);
    });

    // Clear initial placeholder/page-1 counts so we can measure incremental append cost
    const countAfterPage1 = renderedRowIds.length;
    const optionBuildsAfterPage1 = optionIndexEntries;

    // Load page 2 (+100 unique rows, 1 overlapping row deduped)
    const loadMore1 = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Load more",
    )!;
    await act(async () => {
      loadMore1.click();
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll("tbody tr").length).toBe(200);
    });
    const page2Delta = renderedRowIds.length - countAfterPage1;
    // Existing 100 rows from page 1 must NOT re-render when page 2 appends
    expect(page2Delta).toBe(100);

    // Load page 3 (+50 rows)
    const countAfterPage2 = renderedRowIds.length;
    const loadMore2 = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Load more",
    )!;
    await act(async () => {
      loadMore2.click();
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll("tbody tr").length).toBe(250);
    });
    const page3Delta = renderedRowIds.length - countAfterPage2;
    expect(page3Delta).toBe(50);

    // Option index should not rebuild on pagination
    expect(optionIndexEntries).toBe(optionBuildsAfterPage1);
  });

  it("renders full-bleed horizontal scroll containers for relation tables in page mode, but not in drawer mode", async () => {
    await render(
      <RecordDetailContent
        mode="page"
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        database={{ id: "db-campaigns", path: "marketing/campaigns", name: "Campaigns" }}
        columns={CAMPAIGN_COLUMNS}
        onUpdateTitle={vi.fn()}
        onUpdateProperty={vi.fn()}
        onLinkRelation={vi.fn()}
        onUnlinkRelation={vi.fn()}
        onLinkTask={vi.fn()}
        onUnlinkTask={vi.fn()}
        onSaveDocumentBody={vi.fn()}
        onToggleArchive={vi.fn()}
      />,
    );

    await vi.waitFor(() => {
      const relatedSection = container.querySelector('section[aria-label="Related records"]');
      expect(relatedSection?.textContent).toContain("D+0");
    });

    expect(container.querySelector(".record-page-layout")).not.toBeNull();

    const relatedSection = container.querySelector('section[aria-label="Related records"]')!;
    const pageTable = relatedSection.querySelector("table")!;
    const pageScroller = pageTable.closest(".overflow-x-auto");
    expect(pageScroller).not.toBeNull();
    expect(pageScroller?.className).toContain("record-page-bleed");
    expect(pageScroller?.querySelectorAll(".overflow-x-auto").length).toBe(0);
    expect(pageTable.closest(".record-page-column")).toBeNull();

    await render(
      <RecordDetailContent
        mode="drawer"
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        database={{ id: "db-campaigns", path: "marketing/campaigns", name: "Campaigns" }}
        columns={CAMPAIGN_COLUMNS}
        onUpdateTitle={vi.fn()}
        onUpdateProperty={vi.fn()}
        onLinkRelation={vi.fn()}
        onUnlinkRelation={vi.fn()}
        onLinkTask={vi.fn()}
        onUnlinkTask={vi.fn()}
        onSaveDocumentBody={vi.fn()}
        onToggleArchive={vi.fn()}
      />,
    );

    await vi.waitFor(() => {
      const drawerRelated = container.querySelector('section[aria-label="Related records"]');
      expect(drawerRelated?.textContent).toContain("D+0");
    });

    expect(container.querySelector(".record-page-layout")).toBeNull();
    const drawerRelated = container.querySelector('section[aria-label="Related records"]')!;
    const drawerTable = drawerRelated.querySelector("table")!;
    const drawerScroller = drawerTable.closest(".overflow-x-auto");
    expect(drawerScroller).not.toBeNull();
    expect(drawerRelated.querySelector(".record-page-bleed")).toBeNull();
    expect(drawerRelated.querySelector(".record-page-bleed-track")).toBeNull();
  });

  it("aligns record header typography and flush-edge geometry across editable, edit-input, read-only, and drawer modes", async () => {
    await render(
      <RecordDetailContent
        mode="page"
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        database={{ id: "db-campaigns", path: "marketing/campaigns", name: "Campaigns" }}
        columns={CAMPAIGN_COLUMNS}
        onUpdateTitle={vi.fn()}
        onUpdateProperty={vi.fn()}
        onLinkRelation={vi.fn()}
        onUnlinkRelation={vi.fn()}
        onLinkTask={vi.fn()}
        onUnlinkTask={vi.fn()}
        onSaveDocumentBody={vi.fn()}
        onToggleArchive={vi.fn()}
      />,
    );

    const editableTitle = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === CAMPAIGN_RECORD.title,
    );
    expect(editableTitle).toBeDefined();
    expect(editableTitle?.closest(".record-page-column")).not.toBeNull();
    expect(editableTitle?.parentElement?.className).toContain("-mx-1.5");
    expect(editableTitle?.className).toContain("block");
    expect(editableTitle?.className).toContain("w-full");
    expect(editableTitle?.className).toContain("px-1.5");
    expect(editableTitle?.className).not.toContain("-mx-1.5");
    for (const token of detailTitleClassName("page").split(" ")) {
      expect(editableTitle?.className).toContain(token);
    }

    await act(async () => {
      editableTitle?.click();
    });

    const editInput = container.querySelector('input[aria-label="Edit record title"]');
    expect(editInput).not.toBeNull();
    expect(editInput?.parentElement?.className).toContain("-mx-1.5");
    expect(editInput?.className).toContain("px-1.5");
    expect(editInput?.className).not.toContain("px-3");
    expect(editInput?.className).not.toContain("md:text-sm");
    for (const token of detailTitleClassName("page", { input: true }).split(" ")) {
      expect(editInput?.className).toContain(token);
    }

    const readOnlyDatabase = {
      id: "db-campaigns",
      path: "marketing/campaigns",
      name: "Campaigns",
      effectivePermissions: {
        read: true,
        create: false,
        update: false,
        delete: false,
        manage_schema: false,
      },
    };

    await render(
      <RecordDetailContent
        mode="page"
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        database={readOnlyDatabase}
        columns={CAMPAIGN_COLUMNS}
        onUpdateTitle={vi.fn()}
        onUpdateProperty={vi.fn()}
        onLinkRelation={vi.fn()}
        onUnlinkRelation={vi.fn()}
        onLinkTask={vi.fn()}
        onUnlinkTask={vi.fn()}
        onSaveDocumentBody={vi.fn()}
        onToggleArchive={vi.fn()}
      />,
    );

    const heading = container.querySelector("h1");
    expect(heading?.textContent).toBe(CAMPAIGN_RECORD.title);
    expect(heading?.closest(".record-page-column")).not.toBeNull();
    for (const token of detailTitleClassName("page").split(" ")) {
      expect(heading?.className).toContain(token);
    }

    await render(
      <RecordDetailContent
        mode="drawer"
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        database={readOnlyDatabase}
        columns={CAMPAIGN_COLUMNS}
        onUpdateTitle={vi.fn()}
        onUpdateProperty={vi.fn()}
        onLinkRelation={vi.fn()}
        onUnlinkRelation={vi.fn()}
        onLinkTask={vi.fn()}
        onUnlinkTask={vi.fn()}
        onSaveDocumentBody={vi.fn()}
        onToggleArchive={vi.fn()}
      />,
    );

    const drawerHeading = container.querySelector("h2");
    expect(drawerHeading?.textContent).toBe(CAMPAIGN_RECORD.title);
    for (const token of detailTitleClassName("drawer").split(" ")) {
      expect(drawerHeading?.className).toContain(token);
    }
  });

  it("skips target database and record queries for empty relation sections and reuses cache across drawer reopens", async () => {
    const sharedQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // 1. Empty relation column (0 linked items) should not fetch targetDb or linked records.
    await act(async () => {
      root.render(
        <QueryClientProvider client={sharedQueryClient}>
          <MemoryRouter>
            <RecordRelationTableSection
              companyId="company-1"
              record={CAMPAIGN_RECORD}
              column={CAMPAIGN_COLUMNS[1]!}
              items={[]}
              onLink={vi.fn()}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockRecordsApi.getDatabase).not.toHaveBeenCalled();
    expect(mockRecordsApi.queryRecords).not.toHaveBeenCalled();

    // 2. Populated relation section fetches targetDb + linkedRecords once.
    const populatedNode = (
      <QueryClientProvider client={sharedQueryClient}>
        <MemoryRouter>
          <RecordRelationTableSection
            companyId="company-1"
            record={CAMPAIGN_RECORD}
            column={CAMPAIGN_COLUMNS[1]!}
            items={CAMPAIGN_RECORD.relationsByColumnId?.["col-camp-waves"] ?? []}
            onLink={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(populatedNode);
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("D+0");
    });
    expect(mockRecordsApi.getDatabase).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);

    // 3. Unmount and remount (drawer close + reopen) reuses staleTime caches with 0 extra requests.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(populatedNode);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("D+0");
    expect(mockRecordsApi.getDatabase).toHaveBeenCalledTimes(1);
    expect(mockRecordsApi.queryRecords).toHaveBeenCalledTimes(1);
  });

  it("forwards AbortSignal to getDatabase and queryRecords and aborts in-flight requests on unmount", async () => {
    let dbSignal: AbortSignal | undefined;
    let querySignal: AbortSignal | undefined;

    mockRecordsApi.getDatabase.mockImplementation(
      (_companyId: string, _dbRef: string, params?: { signal?: AbortSignal }) => {
        dbSignal = params?.signal;
        return Promise.resolve(WAVES_DATABASE);
      },
    );
    mockRecordsApi.queryRecords.mockImplementation(
      (_companyId: string, _dbRef: string, _body: unknown, options?: { signal?: AbortSignal }) => {
        querySignal = options?.signal;
        return new Promise(() => {});
      },
    );

    const freshClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={freshClient}>
          <MemoryRouter>
            <RecordRelationTableSection
              companyId="company-1"
              record={CAMPAIGN_RECORD}
              column={CAMPAIGN_COLUMNS[1]!}
              items={CAMPAIGN_RECORD.relationsByColumnId?.["col-camp-waves"] ?? []}
              onLink={vi.fn()}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(querySignal).toBeInstanceOf(AbortSignal);
    });

    expect(dbSignal).toBeInstanceOf(AbortSignal);
    expect(querySignal?.aborted).toBe(false);

    await act(async () => {
      root.unmount();
    });
    expect(querySignal?.aborted).toBe(true);
  });

  it("links the relation section header to the target database filtered by the parent record", async () => {
    await render(
      <RecordRelationTableSection
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        column={CAMPAIGN_COLUMNS[1]!}
        items={CAMPAIGN_RECORD.relationsByColumnId?.["col-camp-waves"] ?? []}
        onLink={vi.fn()}
      />,
    );

    const headerLink = container.querySelector("h3 a") as HTMLAnchorElement | null;
    expect(headerLink).not.toBeNull();
    const href = headerLink!.getAttribute("href") ?? "";
    const parsed = new URL(href, "https://example.test");
    expect(parsed.pathname).toBe("/PAP/databases/marketing/waves");
    expect(parsed.searchParams.getAll("filter")).toEqual([
      `campaign:eq:${CAMPAIGN_RECORD.id}`,
    ]);
  });

  it("falls back to pairedColumnId when pairedColumnKey is absent on the relation header link", async () => {
    const columnWithoutPairedKey: RecordColumn = {
      ...CAMPAIGN_COLUMNS[1]!,
      pairedColumnKey: null,
    };
    await render(
      <RecordRelationTableSection
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        column={columnWithoutPairedKey}
        items={[]}
        onLink={vi.fn()}
      />,
    );

    const headerLink = container.querySelector("h3 a") as HTMLAnchorElement | null;
    expect(headerLink).not.toBeNull();
    const parsed = new URL(headerLink!.getAttribute("href") ?? "", "https://example.test");
    expect(parsed.pathname).toBe("/PAP/databases/marketing/waves");
    expect(parsed.searchParams.getAll("filter")).toEqual([
      `col-wave-campaign:eq:${CAMPAIGN_RECORD.id}`,
    ]);
  });

  it("keeps existing relation rows visible without flashing skeletons when a new relation is added", async () => {
    let resolveUpdatedQuery!: (value: { records: CompanyRecord[]; nextCursor: string | null }) => void;
    mockRecordsApi.queryRecords
      .mockResolvedValueOnce({ records: WAVE_RECORDS, nextCursor: null })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveUpdatedQuery = resolve;
          }),
      );

    const initialItems = CAMPAIGN_RECORD.relationsByColumnId?.["col-camp-waves"] ?? [];
    await render(
      <RecordRelationTableSection
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        column={CAMPAIGN_COLUMNS[1]!}
        items={initialItems}
        onLink={vi.fn()}
      />,
    );

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Wave 1: Launch Day");
      expect(container.textContent).toContain("D+0");
    });

    // A second linked record arrives, changing visibleIdSignature while the new query is in flight.
    const nextItems = [
      ...initialItems,
      { id: "rec-wave-2", recordKey: "wave-2", title: "Wave 2: Follow-up" },
    ];
    await render(
      <RecordRelationTableSection
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        column={CAMPAIGN_COLUMNS[1]!}
        items={nextItems}
        onLink={vi.fn()}
      />,
    );

    // Must keep Wave 1's hydrated property cells rendered rather than flashing back to empty fallback rows.
    expect(container.textContent).toContain("Wave 1: Launch Day");
    expect(container.textContent).toContain("D+0");

    await act(async () => {
      resolveUpdatedQuery({
        records: [
          ...WAVE_RECORDS,
          {
            ...WAVE_RECORDS[0]!,
            id: "rec-wave-2",
            recordKey: "wave-2",
            title: "Wave 2: Follow-up",
            properties: { window: "D+7" },
            rawValues: { "col-wave-window": "D+7" },
          },
        ],
        nextCursor: null,
      });
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Wave 2: Follow-up");
    });

    // Privatizing all relations must immediately drop retained rows and image candidates.
    const onImages = vi.fn();
    await render(
      <RecordRelationTableSection
        companyId="company-1"
        record={CAMPAIGN_RECORD}
        column={CAMPAIGN_COLUMNS[1]!}
        items={[
          { id: "rec-wave-1", recordKey: null, title: "Private record", redacted: true },
        ]}
        onLink={vi.fn()}
        onRelatedImageCandidatesChange={onImages}
      />,
    );

    expect(container.textContent).not.toContain("Wave 1: Launch Day");
    expect(container.textContent).not.toContain("D+0");
    expect(onImages).toHaveBeenCalledWith("col-camp-waves", []);
  });
});
