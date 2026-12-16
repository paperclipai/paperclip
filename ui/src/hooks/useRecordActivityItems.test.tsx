// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ActivityEvent,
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
  it.each([403, 404] as const)(
    "gives redaction precedence over previously loaded cached details when a refetch returns HTTP %i",
    async (status) => {
      const recordId = `rec-${status}`;
      const loadedRecord = makeRecord(recordId, `Secret Plan ${status}`);
      const events = [makeEvent(`evt-${status}`, recordId)];

      vi.mocked(recordsApi.getDatabase).mockResolvedValue(DATABASE);
      vi.mocked(recordsApi.getRecord)
        .mockResolvedValueOnce(loadedRecord)
        .mockRejectedValueOnce(new ApiError("Denied", status, null));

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

      // Trigger background refetch that fails with 403/404 while cached data still exists.
      await act(async () => {
        await queryClient.invalidateQueries({
          queryKey: queryKeys.records.detail(COMPANY_ID, recordId),
        });
      });
      await flushMicrotasks();

      // Cached data is still present in TanStack Query, yet redaction must hide it immediately.
      expect(queryClient.getQueryData(queryKeys.records.detail(COMPANY_ID, recordId))).toBeDefined();
      expect(latestItems).toHaveLength(1);
      expect(latestItems[0]?.presentation.variant).toBe("redacted");
      expect(JSON.stringify(latestItems)).not.toContain(`Secret Plan ${status}`);
      expect(JSON.stringify(latestItems)).not.toContain("Sensitive body");
    },
  );

  it("caps record fetches at 40 unique IDs, preserves full unique receipt totals, and omits denied records", async () => {
    // 50 receipts touching 45 unique records (5 records have duplicate receipts).
    const events: ActivityEvent[] = [];
    for (let i = 1; i <= 45; i += 1) {
      events.push(makeEvent(`evt-${i}`, `rec-${i}`, i * 100));
    }
    for (let i = 1; i <= 5; i += 1) {
      events.push(makeEvent(`evt-dup-${i}`, `rec-${i}`, (45 + i) * 100));
    }

    // Two of the fetched latest records are denied (403 and 404).
    vi.mocked(recordsApi.getDatabase).mockResolvedValue(DATABASE);
    vi.mocked(recordsApi.getRecord).mockImplementation(async (_companyId, recordId) => {
      if (recordId === "rec-45") {
        throw new ApiError("Forbidden", 403, null);
      }
      if (recordId === "rec-44") {
        throw new ApiError("Not Found", 404, null);
      }
      return makeRecord(recordId, `Deliverable ${recordId}`);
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

    // Fetch cap enforced at 40 unique record IDs.
    expect(vi.mocked(recordsApi.getRecord)).toHaveBeenCalledTimes(40);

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
});
