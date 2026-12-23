// @vitest-environment jsdom
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ActivityEvent,
  BatchHydrateCompanyRecordsResponse,
  CompanyRecordDetail,
  RecordDatabaseDetail,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { recordsApi } from "@/api/records";
import { queryKeys } from "@/lib/queryKeys";
import type { TaskChatRecordActivityItem } from "@/components/task-chat/record-activity-items";
import { useRecordActivityItems } from "./useRecordActivityItems";

vi.mock("@/api/records", () => ({
  recordsApi: {
    getRecord: vi.fn(),
    getDatabase: vi.fn(),
    batchHydrate: vi.fn(),
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const DB_ID = "db-deliverables";

const DATABASE: RecordDatabaseDetail = {
  id: DB_ID,
  companyId: COMPANY_ID,
  path: "marketing/deliverables",
  name: "Deliverables",
  singularName: "Deliverable",
  description: null,
  instructions: null,
  icon: null,
  accessMode: "company_open",
  naturalKeyColumnIds: [],
  useTitleInNaturalKey: false,
  schemaVersion: 1,
  createdByUserId: null,
  createdByAgentId: null,
  archivedAt: null,
  createdAt: "2026-12-16T00:00:00.000Z",
  updatedAt: "2026-12-16T00:00:00.000Z",
  columns: [],
  views: [],
  defaultViewId: null,
  derivedJsonSchema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "paperclip://records/marketing/deliverables",
    title: "Deliverables",
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
  recordCount: 1,
};

function makeRecord(id: string, title: string): CompanyRecordDetail {
  return {
    id,
    companyId: COMPANY_ID,
    databaseId: DB_ID,
    databasePath: DATABASE.path,
    recordKey: id,
    naturalKeyHash: null,
    title,
    properties: {},
    rawValues: {},
    attachments: [],
    externalRef: null,
    generation: 1,
    position: 0,
    documentId: null,
    body: `Sensitive body for ${title}`,
    document: null,
    linkedIssues: [],
    archivedAt: null,
    createdByUserId: null,
    createdByAgentId: null,
    updatedByUserId: null,
    updatedByAgentId: null,
    createdAt: "2026-12-16T01:00:00.000Z",
    updatedAt: "2026-12-16T01:00:00.000Z",
  };
}

function makeEvent(id: string, recordId: string, msOffset = 0): ActivityEvent {
  return {
    id,
    companyId: COMPANY_ID,
    actorType: "agent",
    actorId: "agent-1",
    action: "record.created",
    entityType: "record",
    entityId: recordId,
    agentId: "agent-1",
    runId: "run-1",
    details: {
      sourceIssueId: "issue-1",
      databaseId: DB_ID,
      databasePath: DATABASE.path,
    },
    createdAt: new Date(Date.parse("2026-12-16T01:00:00.000Z") + msOffset),
  };
}

function makeBatchResponse(
  partial: Partial<BatchHydrateCompanyRecordsResponse>,
): BatchHydrateCompanyRecordsResponse {
  return {
    records: [],
    redactedRecordIds: [],
    missingRecordIds: [],
    databases: [],
    redactedDatabaseIds: [],
    missingDatabaseIds: [],
    ...partial,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(element: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(element);
  });
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

afterEach(() => {
  vi.clearAllMocks();
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe("useRecordActivityItems", () => {
  it("collapses 9 records across 2 databases into 1 batchHydrate call and seeds detail & database caches", async () => {
    const dbB: RecordDatabaseDetail = {
      ...DATABASE,
      id: "db-2",
      path: "marketing/assets",
      name: "Assets",
      singularName: "Asset",
    };

    const events: ActivityEvent[] = [
      ...Array.from({ length: 5 }, (_, i) => makeEvent(`evt-a-${i}`, `rec-a-${i}`, i * 100)),
      ...Array.from({ length: 4 }, (_, i) => ({
        ...makeEvent(`evt-b-${i}`, `rec-b-${i}`, (5 + i) * 100),
        details: {
          sourceIssueId: "issue-1",
          databaseId: dbB.id,
          databasePath: dbB.path,
        },
      })),
    ];

    vi.mocked(recordsApi.batchHydrate).mockImplementation(async (_companyId, body) =>
      makeBatchResponse({
        records: (body.recordIds ?? []).map((id) => ({
          ...makeRecord(id, `Title ${id}`),
          databaseId: id.startsWith("rec-b-") ? dbB.id : DATABASE.id,
          databasePath: id.startsWith("rec-b-") ? dbB.path : DATABASE.path,
        })),
        databases: [DATABASE, dbB],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestItems: TaskChatRecordActivityItem[] = [];
    function Harness() {
      latestItems = useRecordActivityItems(events, COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks(10);

    // 9 records + 2 databases collapsed into 1 single batch request!
    expect(vi.mocked(recordsApi.batchHydrate)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordsApi.getRecord)).not.toHaveBeenCalled();
    expect(vi.mocked(recordsApi.getDatabase)).not.toHaveBeenCalled();

    // Individual detail & database caches were seeded for downstream readers.
    expect(queryClient.getQueryData(queryKeys.records.detail(COMPANY_ID, "rec-a-0"))).toBeDefined();
    expect(queryClient.getQueryData(queryKeys.records.detail(COMPANY_ID, "rec-b-0"))).toBeDefined();
    expect(
      queryClient.getQueryData(queryKeys.records.database(COMPANY_ID, DATABASE.id, false)),
    ).toEqual(DATABASE);
    expect(
      queryClient.getQueryData(queryKeys.records.database(COMPANY_ID, dbB.id, false)),
    ).toEqual(dbB);

    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("bulk");
  });

  it.each([403, 404] as const)(
    "gives redaction precedence over previously loaded cached details when a refetch marks the record %i",
    async (status) => {
      const recordId = `rec-${status}`;
      const loadedRecord = makeRecord(recordId, `Secret Plan ${status}`);
      const events = [makeEvent(`evt-${status}`, recordId)];

      vi.mocked(recordsApi.batchHydrate)
        .mockResolvedValueOnce(
          makeBatchResponse({
            records: [loadedRecord],
            databases: [DATABASE],
          }),
        )
        .mockResolvedValueOnce(
          makeBatchResponse({
            records: [],
            redactedRecordIds: status === 403 ? [recordId] : [],
            missingRecordIds: status === 404 ? [recordId] : [],
            databases: [DATABASE],
          }),
        );

      const queryClient = new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
          },
        },
      });

      let latestItems: TaskChatRecordActivityItem[] = [];
      function Harness() {
        latestItems = useRecordActivityItems(events, COMPANY_ID);
        return null;
      }

      mount(
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>,
      );

      await flushMicrotasks();

      // Initial load hydrates and shows the record details.
      expect(latestItems).toHaveLength(1);
      expect(latestItems[0]?.presentation.variant).toBe("single");
      if (latestItems[0]?.presentation.variant === "single") {
        expect(latestItems[0].presentation.record.title).toBe(`Secret Plan ${status}`);
      }

      // Trigger background refetch via per-record invalidation while cached detail still exists.
      await act(async () => {
        await queryClient.invalidateQueries({
          queryKey: queryKeys.records.detail(COMPANY_ID, recordId),
        });
      });
      await flushMicrotasks();

      // Cached detail is still present in TanStack Query, yet redaction must hide it immediately.
      expect(queryClient.getQueryData(queryKeys.records.detail(COMPANY_ID, recordId))).toBeDefined();
      expect(latestItems).toHaveLength(1);
      expect(latestItems[0]?.presentation.variant).toBe("redacted");
      expect(JSON.stringify(latestItems)).not.toContain(`Secret Plan ${status}`);
      expect(JSON.stringify(latestItems)).not.toContain("Sensitive body");
    },
  );

  it("caps record fetches at 40 unique IDs in a single batch, preserves full unique receipt totals, and omits denied records", async () => {
    // 50 receipts touching 45 unique records (5 records have duplicate receipts).
    const events: ActivityEvent[] = [];
    for (let i = 1; i <= 45; i += 1) {
      events.push(makeEvent(`evt-${i}`, `rec-${i}`, i * 100));
    }
    for (let i = 1; i <= 5; i += 1) {
      events.push(makeEvent(`evt-dup-${i}`, `rec-${i}`, (45 + i) * 100));
    }

    // Two of the fetched latest records are denied (403 and 404).
    vi.mocked(recordsApi.batchHydrate).mockImplementation(async (_companyId, body) => {
      const requested = body.recordIds ?? [];
      const records: CompanyRecordDetail[] = [];
      const redactedRecordIds: string[] = [];
      const missingRecordIds: string[] = [];
      for (const id of requested) {
        if (id === "rec-45") redactedRecordIds.push(id);
        else if (id === "rec-44") missingRecordIds.push(id);
        else records.push(makeRecord(id, `Deliverable ${id}`));
      }
      return makeBatchResponse({
        records,
        redactedRecordIds,
        missingRecordIds,
        databases: [DATABASE],
      });
    });

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
    });

    let latestItems: TaskChatRecordActivityItem[] = [];
    function Harness() {
      latestItems = useRecordActivityItems(events, COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );

    await flushMicrotasks(10);

    // Fetch cap enforced at 40 unique record IDs in 1 batch request.
    expect(vi.mocked(recordsApi.batchHydrate)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordsApi.batchHydrate).mock.calls[0]?.[1].recordIds).toHaveLength(40);

    // Table shows only viewer-accessible hydrated records (38), while totalCount
    // counts all unique non-redacted record IDs across all receipts (45 - 2 denied = 43).
    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("table");
    if (latestItems[0]?.presentation.variant === "table") {
      expect(latestItems[0].presentation.totalCount).toBe(43);
      expect(latestItems[0].presentation.rows).toHaveLength(38);
      const renderedIds = latestItems[0].presentation.rows.map((r) => r.id);
      expect(renderedIds).not.toContain("rec-45");
      expect(renderedIds).not.toContain("rec-44");
    }
  });

  it("preserves full receipt totals for >40-record archive-only batches and multi-database batches with unhydrated groups", async () => {
    const dbB: RecordDatabaseDetail = {
      ...DATABASE,
      id: "db-2",
      path: "marketing/assets",
      name: "Assets",
      singularName: "Asset",
    };

    // 1) 45 archived records in one burst -> cleanup card with totalCount 45, 40 hydrated.
    const archiveEvents: ActivityEvent[] = [];
    for (let i = 1; i <= 45; i += 1) {
      archiveEvents.push({
        ...makeEvent(`evt-arch-${i}`, `arch-${i}`, i * 100),
        action: "record.updated",
        details: {
          sourceIssueId: "issue-1",
          databaseId: DATABASE.id,
          databasePath: DATABASE.path,
          archived: true,
        },
      });
    }

    vi.mocked(recordsApi.batchHydrate).mockImplementation(async (_companyId, body) =>
      makeBatchResponse({
        records: (body.recordIds ?? []).map((recordId) => ({
          ...makeRecord(recordId, `Record ${recordId}`),
          databaseId: recordId.startsWith("dbb-") ? dbB.id : DATABASE.id,
          databasePath: recordId.startsWith("dbb-") ? dbB.path : DATABASE.path,
        })),
        databases: (body.databaseIds ?? []).map((dbId) => (dbId === dbB.id ? dbB : DATABASE)),
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestArchiveItems: TaskChatRecordActivityItem[] = [];
    function ArchiveHarness() {
      latestArchiveItems = useRecordActivityItems(archiveEvents, COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <ArchiveHarness />
      </QueryClientProvider>,
    );
    await flushMicrotasks(10);

    expect(latestArchiveItems).toHaveLength(1);
    expect(latestArchiveItems[0]?.presentation.variant).toBe("cleanup");
    if (latestArchiveItems[0]?.presentation.variant === "cleanup") {
      expect(latestArchiveItems[0].presentation.totalCount).toBe(45);
      expect(latestArchiveItems[0].presentation.items).toHaveLength(40);
    }

    // 2) 45 records across 2 databases where DB B's 5 older records fall outside the 40-record fetch cap.
    const bulkEvents: ActivityEvent[] = [];
    for (let i = 1; i <= 5; i += 1) {
      bulkEvents.push({
        ...makeEvent(`evt-dbb-${i}`, `dbb-${i}`, i * 100),
        details: {
          sourceIssueId: "issue-1",
          databaseId: dbB.id,
          databasePath: dbB.path,
        },
      });
    }
    for (let i = 1; i <= 40; i += 1) {
      bulkEvents.push(makeEvent(`evt-dba-${i}`, `dba-${i}`, (5 + i) * 100));
    }

    let latestBulkItems: TaskChatRecordActivityItem[] = [];
    function BulkHarness() {
      latestBulkItems = useRecordActivityItems(bulkEvents, COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <BulkHarness />
      </QueryClientProvider>,
    );
    await flushMicrotasks(10);

    expect(latestBulkItems).toHaveLength(1);
    expect(latestBulkItems[0]?.presentation.variant).toBe("bulk");
    if (latestBulkItems[0]?.presentation.variant === "bulk") {
      expect(latestBulkItems[0].presentation.headline).toBe(
        "Created 45 records across 2 databases",
      );
      expect(latestBulkItems[0].presentation.groups).toHaveLength(2);
      const groupA = latestBulkItems[0].presentation.groups.find((g) => g.id === DATABASE.id);
      const groupB = latestBulkItems[0].presentation.groups.find((g) => g.id === dbB.id);
      expect(groupA?.totalCount).toBe(40);
      expect(groupA?.rows).toHaveLength(40);
      expect(groupB?.totalCount).toBe(5);
      expect(groupB?.rows).toHaveLength(0);
    }
  });

  it("keeps returned record activity items referentially stable across unrelated parent re-renders", async () => {
    const events: ActivityEvent[] = [makeEvent("evt-stable-1", "rec-stable-1", 100)];
    vi.mocked(recordsApi.batchHydrate).mockResolvedValue(
      makeBatchResponse({
        records: [makeRecord("rec-stable-1", "Stable Record")],
        databases: [DATABASE],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const snapshots: TaskChatRecordActivityItem[][] = [];
    let bumpParent: (() => void) | null = null;
    function Harness() {
      const [, setTick] = useState(0);
      bumpParent = () => setTick((t) => t + 1);
      const items = useRecordActivityItems(events, COMPANY_ID);
      snapshots.push(items);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks(10);

    const beforeRerender = snapshots[snapshots.length - 1]!;
    expect(beforeRerender).toHaveLength(1);

    await act(async () => {
      bumpParent?.();
    });
    const afterRerender = snapshots[snapshots.length - 1]!;
    expect(afterRerender).toBe(beforeRerender);
  });

  it("redacts cached record details when an older receipt omits databaseId and the record is redacted by the server", async () => {
    const legacyEvent: ActivityEvent = {
      ...makeEvent("evt-legacy-db-deny", "rec-legacy-deny", 100),
      details: { sourceIssueId: "issue-1" },
    };
    const restrictedRecord = makeRecord("rec-legacy-deny", "Secret Cached Title");
    restrictedRecord.databaseId = "db-restricted-legacy";

    vi.mocked(recordsApi.batchHydrate).mockResolvedValue(
      makeBatchResponse({
        records: [],
        redactedRecordIds: [restrictedRecord.id],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Pre-populate cached record detail before batch denial arrives.
    queryClient.setQueryData(
      queryKeys.records.detail(COMPANY_ID, restrictedRecord.id),
      restrictedRecord,
    );

    let latestItems: TaskChatRecordActivityItem[] = [];
    function Harness() {
      latestItems = useRecordActivityItems([legacyEvent], COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks(10);

    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("redacted");
    expect(JSON.stringify(latestItems)).not.toContain("Secret Cached Title");
  });

  it("emits an inline error card when batch hydration fails with a non-403/404 server error and recovers on per-record retry", async () => {
    const event = makeEvent("evt-server-err", "rec-server-err", 100);
    let failTemp = true;
    vi.mocked(recordsApi.batchHydrate).mockImplementation(async () => {
      if (failTemp) {
        throw new ApiError("Service Unavailable", 503, { error: "Service Unavailable" });
      }
      return makeBatchResponse({
        records: [makeRecord("rec-server-err", "Recovered Record")],
        databases: [DATABASE],
      });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestItems: TaskChatRecordActivityItem[] = [];
    function Harness() {
      latestItems = useRecordActivityItems([event], COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks(10);

    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("error");
    if (latestItems[0]?.presentation.variant === "error") {
      expect(latestItems[0].presentation.recordIds).toEqual(["rec-server-err"]);
      expect(latestItems[0].presentation.notice.kind).toBe("error");
      expect(latestItems[0].presentation.notice.message).toBe("Couldn’t load record");
    }

    failTemp = false;
    await act(async () => {
      await latestItems[0]?.onRetry?.();
    });
    await flushMicrotasks(10);

    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("single");
    if (latestItems[0]?.presentation.variant === "single") {
      expect(latestItems[0].presentation.record.title).toBe("Recovered Record");
    }
  });

  it("retries the batch immediately on the first click even when the detail cache was prefilled", async () => {
    const recordId = "rec-prefilled-err";
    const event = makeEvent("evt-prefilled-err", recordId, 100);
    let failTemp = true;
    vi.mocked(recordsApi.batchHydrate).mockImplementation(async () => {
      if (failTemp) {
        throw new ApiError("Service Unavailable", 503, { error: "Service Unavailable" });
      }
      return makeBatchResponse({
        records: [makeRecord(recordId, "Fresh After Retry")],
        databases: [DATABASE],
      });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Pre-populate the individual detail cache before the batch request fails.
    queryClient.setQueryData(
      queryKeys.records.detail(COMPANY_ID, recordId),
      makeRecord(recordId, "Stale Prefilled Record"),
    );

    let latestItems: TaskChatRecordActivityItem[] = [];
    function Harness() {
      latestItems = useRecordActivityItems([event], COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks(10);

    expect(vi.mocked(recordsApi.batchHydrate)).toHaveBeenCalledTimes(1);
    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("error");

    failTemp = false;
    await act(async () => {
      await latestItems[0]?.onRetry?.();
    });
    await flushMicrotasks(10);

    // Recovered on the very first Retry click with 1 additional batchHydrate call.
    expect(vi.mocked(recordsApi.batchHydrate)).toHaveBeenCalledTimes(2);
    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("single");
    if (latestItems[0]?.presentation.variant === "single") {
      expect(latestItems[0].presentation.record.title).toBe("Fresh After Retry");
    }
  });

  it("does not trigger extra automatic batch refetches from retry wrappers when QueryClient retries are enabled", async () => {
    const events = [
      makeEvent("evt-retry-1", "rec-retry-1", 0),
      makeEvent("evt-retry-2", "rec-retry-2", 100),
    ];
    let failTemp = true;
    vi.mocked(recordsApi.batchHydrate).mockImplementation(async () => {
      if (failTemp) {
        throw new ApiError("Service Unavailable", 503, { error: "Service Unavailable" });
      }
      return makeBatchResponse({
        records: [
          makeRecord("rec-retry-1", "Recovered 1"),
          makeRecord("rec-retry-2", "Recovered 2"),
        ],
        databases: [DATABASE],
      });
    });

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: 1,
          retryDelay: 1,
        },
      },
    });

    let latestItems: TaskChatRecordActivityItem[] = [];
    function Harness() {
      latestItems = useRecordActivityItems(events, COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks(20);

    // Only batchQuery itself retried once (1 initial + 1 retry = 2 total);
    // the synthetic per-record retry wrappers must NOT auto-refetch the batch.
    expect(vi.mocked(recordsApi.batchHydrate)).toHaveBeenCalledTimes(2);
    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("error");

    failTemp = false;
    await act(async () => {
      await latestItems[0]?.onRetry?.();
    });
    await flushMicrotasks(10);

    expect(vi.mocked(recordsApi.batchHydrate)).toHaveBeenCalledTimes(3);
    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("table");
  });

  it("retries immediately on the second Retry click after two consecutive 5xx batch failures", async () => {
    const recordId = "rec-double-fail";
    const event = makeEvent("evt-double-fail", recordId, 100);
    let attempts = 0;
    vi.mocked(recordsApi.batchHydrate).mockImplementation(async () => {
      attempts += 1;
      if (attempts <= 2) {
        throw new ApiError("Service Unavailable", 503, { error: "Service Unavailable" });
      }
      return makeBatchResponse({
        records: [makeRecord(recordId, "Recovered On Third Attempt")],
        databases: [DATABASE],
      });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestItems: TaskChatRecordActivityItem[] = [];
    function Harness() {
      latestItems = useRecordActivityItems([event], COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks(10);

    // Initial load failed (attempt 1).
    expect(attempts).toBe(1);
    expect(latestItems[0]?.presentation.variant).toBe("error");

    // First Retry click fails again (attempt 2, updating batchQuery.errorUpdatedAt).
    await act(async () => {
      await latestItems[0]?.onRetry?.();
    });
    await flushMicrotasks(10);
    expect(attempts).toBe(2);
    expect(latestItems[0]?.presentation.variant).toBe("error");

    // Second Retry click must immediately call batchHydrate (attempt 3) — never swallowed.
    await act(async () => {
      await latestItems[0]?.onRetry?.();
    });
    await flushMicrotasks(10);
    expect(attempts).toBe(3);
    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("single");
    if (latestItems[0]?.presentation.variant === "single") {
      expect(latestItems[0].presentation.record.title).toBe("Recovered On Third Attempt");
    }
  });

  it("keeps earlier run bursts visible as receipt summaries when later runs exceed the 40-record fetch cap", async () => {
    const earlierEvent: ActivityEvent = {
      ...makeEvent("evt-early-1", "rec-early-1", 0),
      runId: "run-early",
    };
    const laterEvents: ActivityEvent[] = Array.from({ length: 40 }, (_, idx) => ({
      ...makeEvent(`evt-late-${idx + 1}`, `rec-late-${idx + 1}`, 120_000 + idx * 100),
      runId: "run-late",
    }));

    vi.mocked(recordsApi.batchHydrate).mockImplementation(async (_companyId, body) =>
      makeBatchResponse({
        records: (body.recordIds ?? []).map((recordId) =>
          makeRecord(recordId, `Record ${recordId}`),
        ),
        databases: [DATABASE],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestItems: TaskChatRecordActivityItem[] = [];
    function Harness() {
      latestItems = useRecordActivityItems([earlierEvent, ...laterEvents], COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks(10);

    // Fetch cap is still enforced at 40 unique records (the latest run) in 1 batch call.
    expect(vi.mocked(recordsApi.batchHydrate)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordsApi.batchHydrate).mock.calls[0]?.[1].recordIds).toHaveLength(40);
    // Both the earlier capped burst and the later hydrated burst remain visible.
    expect(latestItems).toHaveLength(2);
    expect(latestItems[0]?.presentation.variant).toBe("bulk");
    if (latestItems[0]?.presentation.variant === "bulk") {
      expect(latestItems[0].presentation.groups).toHaveLength(1);
      expect(latestItems[0].presentation.groups[0]?.totalCount).toBe(1);
      expect(latestItems[0].presentation.groups[0]?.rows).toHaveLength(0);
    }
    expect(latestItems[1]?.presentation.variant).toBe("table");
  });

  it("keeps readable records visible alongside restricted notices in a mixed burst", async () => {
    const events = [
      makeEvent("evt-mix-ok", "rec-mix-ok", 0),
      makeEvent("evt-mix-403", "rec-mix-403", 200),
    ];

    vi.mocked(recordsApi.batchHydrate).mockResolvedValue(
      makeBatchResponse({
        records: [makeRecord("rec-mix-ok", "Loaded rec-mix-ok")],
        redactedRecordIds: ["rec-mix-403"],
        databases: [DATABASE],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestItems: TaskChatRecordActivityItem[] = [];
    function Harness() {
      latestItems = useRecordActivityItems(events, COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks(10);

    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("single");
    if (latestItems[0]?.presentation.variant === "single") {
      expect(latestItems[0].presentation.record.id).toBe("rec-mix-ok");
    }
    expect(latestItems[0]?.supplementaryNotices).toEqual([
      expect.objectContaining({
        variant: "redacted",
        notice: expect.objectContaining({
          kind: "redacted",
          databasePath: "Restricted database",
        }),
      }),
    ]);
  });

  it("keeps existing embedded record cards mounted without flashing while new records hydrate", async () => {
    const evt1 = makeEvent("evt-live-1", "rec-live-1", 0);
    const evt2 = makeEvent("evt-live-2", "rec-live-2", 500);
    const evt3 = { ...makeEvent("evt-live-3", "rec-live-3", 120_000), runId: "run-2" };

    let resolveSecondBatch!: (value: BatchHydrateCompanyRecordsResponse) => void;
    let resolveThirdBatch!: (value: BatchHydrateCompanyRecordsResponse) => void;

    vi.mocked(recordsApi.batchHydrate)
      .mockResolvedValueOnce(
        makeBatchResponse({
          records: [makeRecord("rec-live-1", "Record 1")],
          databases: [DATABASE],
        }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<BatchHydrateCompanyRecordsResponse>((resolve) => {
            resolveSecondBatch = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<BatchHydrateCompanyRecordsResponse>((resolve) => {
            resolveThirdBatch = resolve;
          }),
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestItems: TaskChatRecordActivityItem[] = [];
    let currentEvents: ActivityEvent[] = [evt1];
    let currentCompanyId = COMPANY_ID;
    let rerender!: () => void;

    function Harness() {
      const [, setTick] = useState(0);
      rerender = () => setTick((n) => n + 1);
      latestItems = useRecordActivityItems(currentEvents, currentCompanyId);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks();

    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("single");

    // A second record arrives in the same burst while the updated batch is still in flight.
    currentEvents = [evt1, evt2];
    act(() => {
      rerender();
    });
    await flushMicrotasks(2);

    // Must NOT flash out to [] or morph into a fake "Limited preview" 1-of-2 table.
    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("single");
    if (latestItems[0]?.presentation.variant === "single") {
      expect(latestItems[0].presentation.record.id).toBe("rec-live-1");
    }

    // Once the second batch settles, it transitions cleanly once into the 2-row table.
    await act(async () => {
      resolveSecondBatch(
        makeBatchResponse({
          records: [
            makeRecord("rec-live-1", "Record 1"),
            makeRecord("rec-live-2", "Record 2"),
          ],
          databases: [DATABASE],
        }),
      );
    });
    await flushMicrotasks();

    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("table");
    if (latestItems[0]?.presentation.variant === "table") {
      expect(latestItems[0].presentation.rows).toHaveLength(2);
      expect(latestItems[0].presentation.totalCount).toBe(2);
    }

    // A brand-new burst in a later run starts hydrating; the earlier burst must stay visible.
    currentEvents = [evt1, evt2, evt3];
    act(() => {
      rerender();
    });
    await flushMicrotasks(2);

    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("table");

    await act(async () => {
      resolveThirdBatch(
        makeBatchResponse({
          records: [
            makeRecord("rec-live-1", "Record 1"),
            makeRecord("rec-live-2", "Record 2"),
            makeRecord("rec-live-3", "Record 3"),
          ],
          databases: [DATABASE],
        }),
      );
    });
    await flushMicrotasks();

    expect(latestItems).toHaveLength(2);

    // Switching companies must never leak placeholder data from the previous company.
    vi.mocked(recordsApi.batchHydrate).mockImplementationOnce(() => new Promise(() => {}));
    currentCompanyId = "company-other";
    currentEvents = [
      {
        ...evt1,
        companyId: "company-other",
      },
    ];
    act(() => {
      rerender();
    });
    await flushMicrotasks(2);

    expect(latestItems).toEqual([]);
  });
});
