// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CompanyRecordDetail,
  RecordColumn,
  RecordDatabase,
} from "@paperclipai/shared";
import {
  readPageContentGates,
  resetPageContentGatesForTest,
} from "@/lib/browser-tracing/page-content-gates";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: null }),
}));

vi.mock("@/components/coordination/RecordRequirementsSection", () => ({
  RecordRequirementsSection: () => null,
}));

vi.mock("./RecordDocumentSection", () => ({
  RecordDocumentSection: () => <div data-testid="record-document-section" />,
}));

vi.mock("./RecordHistorySection", () => ({
  RecordHistorySection: () => <div data-testid="record-history-section" />,
}));

vi.mock("./RecordRelationTableSection", () => ({
  RecordRelationTableSection: () => null,
}));

import { RecordDetailContent } from "./RecordDetailContent";

const COLUMNS: RecordColumn[] = [
  {
    id: "col-status",
    companyId: "company-1",
    databaseId: "db-1",
    key: "status",
    name: "Status",
    description: null,
    kind: "text",
    position: 0,
    required: false,
    config: {},
    relationTargetDatabaseId: null,
    pairedColumnId: null,
    isCanonicalEdgeOwner: false,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
];

const DATABASE: Pick<RecordDatabase, "id" | "path" | "name" | "accessMode" | "effectivePermissions"> = {
  id: "db-1",
  path: "items",
  name: "Items",
  accessMode: "company_open",
  effectivePermissions: {
    read: true,
    create: true,
    update: true,
    delete: true,
    manage_schema: true,
  },
};

const RECORD: CompanyRecordDetail = {
  id: "rec-1",
  companyId: "company-1",
  databaseId: "db-1",
  databasePath: "items",
  title: "Primary Record",
  recordKey: null,
  naturalKeyHash: null,
  documentId: null,
  position: 0,
  generation: 1,
  properties: { status: "active" },
  rawValues: { "col-status": "active" },
  externalRef: null,
  createdByUserId: null,
  createdByAgentId: null,
  updatedByUserId: null,
  updatedByAgentId: null,
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  body: "See https://example.com/slow-link-preview",
  document: null,
  attachments: [],
  linkedIssues: [],
};

const noop = () => {};

describe("RecordDetailContent page content readiness", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;
  let rafQueue: FrameRequestCallback[];
  let origRaf: typeof window.requestAnimationFrame;
  let origCancelRaf: typeof window.cancelAnimationFrame;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetPageContentGatesForTest();
    rafQueue = [];
    origRaf = window.requestAnimationFrame;
    origCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => {
      if (id > 0 && id <= rafQueue.length) {
        rafQueue[id - 1] = () => {};
      }
    }) as typeof window.cancelAnimationFrame;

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
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCancelRaf;
    resetPageContentGatesForTest();
    queryClient.clear();
    container.remove();
  });

  function flushFrame() {
    const batch = rafQueue.splice(0);
    act(() => {
      for (const cb of batch) cb(performance.now());
    });
  }

  it("signals page content readiness in page mode as soon as record and database schema are available", () => {
    const renderWith = (database: typeof DATABASE | null, databaseLoading: boolean) => {
      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <RecordDetailContent
                mode="page"
                companyId="company-1"
                record={RECORD}
                database={database}
                databaseLoading={databaseLoading}
                columns={database ? COLUMNS : []}
                onUpdateTitle={noop}
                onUpdateProperty={noop}
                onLinkRelation={noop}
                onLinkTask={noop}
                onUnlinkTask={noop}
                onSaveDocumentBody={noop}
                onToggleArchive={noop}
              />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
    };

    renderWith(null, true);
    flushFrame();
    flushFrame();
    expect(readPageContentGates()).toEqual({
      blockingCount: 0,
      contentCount: 1,
      pendingContentCount: 1,
      lastContentReadyAt: null,
    });

    renderWith(DATABASE, false);
    flushFrame();
    flushFrame();

    const readySnapshot = readPageContentGates();
    expect(readySnapshot.contentCount).toBe(1);
    expect(readySnapshot.pendingContentCount).toBe(0);
    expect(typeof readySnapshot.lastContentReadyAt).toBe("number");
  });

  it("releases the page content gate when the database query settles with an error", () => {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <RecordDetailContent
              mode="page"
              companyId="company-1"
              record={RECORD}
              database={null}
              databaseLoading={false}
              columns={[]}
              onUpdateTitle={noop}
              onUpdateProperty={noop}
              onLinkRelation={noop}
              onLinkTask={noop}
              onUnlinkTask={noop}
              onSaveDocumentBody={noop}
              onToggleArchive={noop}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    flushFrame();
    flushFrame();

    const readySnapshot = readPageContentGates();
    expect(readySnapshot.contentCount).toBe(1);
    expect(readySnapshot.pendingContentCount).toBe(0);
    expect(typeof readySnapshot.lastContentReadyAt).toBe("number");
  });

  it("does not register a page content gate in drawer mode", () => {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <RecordDetailContent
              mode="drawer"
              companyId="company-1"
              record={RECORD}
              database={DATABASE}
              columns={COLUMNS}
              onUpdateTitle={noop}
              onUpdateProperty={noop}
              onLinkRelation={noop}
              onLinkTask={noop}
              onUnlinkTask={noop}
              onSaveDocumentBody={noop}
              onToggleArchive={noop}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(readPageContentGates()).toEqual({
      blockingCount: 0,
      contentCount: 0,
      pendingContentCount: 0,
      lastContentReadyAt: null,
    });
  });
});
