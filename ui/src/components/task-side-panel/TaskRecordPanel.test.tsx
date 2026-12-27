// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskRecordPanel } from "./TaskRecordPanel";

const mockRecordsApi = vi.hoisted(() => ({
  getRecord: vi.fn(),
  getDatabase: vi.fn(),
}));

const mockAgentsApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockAccessApi = vi.hoisted(() => ({
  listUserDirectory: vi.fn(),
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
    restoreDocumentRevision: vi.fn(),
    toggleArchive: vi.fn(),
  }),
}));

vi.mock("@/api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

vi.mock("@/api/access", () => ({
  accessApi: mockAccessApi,
}));

vi.mock("@/components/records/RecordDetailContent", () => ({
  RecordDetailContent: ({ record }: { record: { title: string } }) => (
    <div data-testid="record-detail-content">{record.title}</div>
  ),
}));

async function flushTicks() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("TaskRecordPanel", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockAgentsApi.list.mockResolvedValue([]);
    mockAccessApi.listUserDirectory.mockResolvedValue({ users: [] });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  it("shows a visible database error and retry action when the record loads but database schema fails", async () => {
    mockRecordsApi.getRecord.mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      databaseId: "db-1",
      databasePath: "support/plain-requests",
      title: "Billing bug",
      properties: {},
      generation: 1,
    });
    mockRecordsApi.getDatabase
      .mockRejectedValueOnce(new Error("Database schema unavailable"))
      .mockResolvedValueOnce({
        id: "db-1",
        companyId: "company-1",
        path: "support/plain-requests",
        name: "Plain Requests",
        columns: [],
        views: [],
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TaskRecordPanel
            companyId="company-1"
            recordId="11111111-1111-4111-8111-111111111111"
          />
        </QueryClientProvider>,
      );
    });
    await flushTicks();

    expect(container.textContent).toContain("Billing bug");
    expect(container.textContent).toContain("Database schema unavailable");
    const retryBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry"),
    );
    expect(retryBtn).toBeDefined();

    await act(async () => {
      retryBtn!.click();
    });
    await flushTicks();

    expect(mockRecordsApi.getDatabase).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("Database schema unavailable");
  });

  it("shows visible inline errors and retry actions when agents or members directory requests fail", async () => {
    mockRecordsApi.getRecord.mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      databaseId: "db-1",
      databasePath: "support/plain-requests",
      title: "Billing bug",
      properties: {},
      generation: 1,
    });
    mockRecordsApi.getDatabase.mockResolvedValue({
      id: "db-1",
      companyId: "company-1",
      path: "support/plain-requests",
      name: "Plain Requests",
      columns: [],
      views: [],
    });
    mockAgentsApi.list
      .mockRejectedValueOnce(new Error("Agents directory unavailable"))
      .mockResolvedValueOnce([]);
    mockAccessApi.listUserDirectory
      .mockRejectedValueOnce(new Error("Members directory unavailable"))
      .mockResolvedValueOnce({ users: [] });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TaskRecordPanel
            companyId="company-1"
            recordId="11111111-1111-4111-8111-111111111111"
          />
        </QueryClientProvider>,
      );
    });
    await flushTicks();

    expect(container.textContent).toContain("Billing bug");
    expect(container.textContent).toContain("Agents directory unavailable");
    expect(container.textContent).toContain("Members directory unavailable");

    const retryButtons = Array.from(container.querySelectorAll("button")).filter((btn) =>
      btn.textContent?.includes("Retry"),
    );
    expect(retryButtons).toHaveLength(2);

    await act(async () => {
      for (const btn of retryButtons) {
        btn.click();
      }
    });
    await flushTicks();

    expect(mockAgentsApi.list).toHaveBeenCalledTimes(2);
    expect(mockAccessApi.listUserDirectory).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("Agents directory unavailable");
    expect(container.textContent).not.toContain("Members directory unavailable");
  });

  it("renders record details cleanly while database schema is still loading and does not show a schema error", async () => {
    let resolveDatabase!: (value: unknown) => void;
    const pendingDatabase = new Promise((resolve) => {
      resolveDatabase = resolve;
    });

    mockRecordsApi.getRecord.mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      databaseId: "db-1",
      databasePath: "support/plain-requests",
      title: "Billing bug",
      properties: {},
      generation: 1,
    });
    mockRecordsApi.getDatabase.mockReturnValue(pendingDatabase);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TaskRecordPanel
            companyId="company-1"
            recordId="11111111-1111-4111-8111-111111111111"
          />
        </QueryClientProvider>,
      );
    });
    await flushTicks();

    expect(container.textContent).toContain("Billing bug");
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(async () => {
      resolveDatabase({
        id: "db-1",
        companyId: "company-1",
        path: "support/plain-requests",
        name: "Plain Requests",
        columns: [],
        views: [],
      });
    });
    await flushTicks();

    expect(container.textContent).toContain("Billing bug");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
