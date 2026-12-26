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
import { recordsApi } from "@/api/records";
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
    body: `Body for ${title}`,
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

describe("useRecordActivityItems live-update stability", () => {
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
