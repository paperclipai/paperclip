// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { recordRecentTask, removeRecentTask, resetRecentTasksForTests } from "@/lib/recent-tasks";
import { __liveUpdatesTestUtils } from "./LiveUpdatesProvider";

const recentTasksApiMock = vi.hoisted(() => ({
  list: vi.fn(),
  record: vi.fn(),
  importEntries: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("@/api/recentTasks", () => ({ recentTasksApi: recentTasksApiMock }));

describe("LiveUpdatesProvider recent_tasks self-echo suppression", () => {
  beforeEach(() => {
    resetRecentTasksForTests();
    recentTasksApiMock.record.mockReset();
    recentTasksApiMock.remove.mockReset();
    recentTasksApiMock.record.mockResolvedValue({
      entry: { issueId: "issue-1", recordedAt: new Date(1_000).toISOString() },
    });
    recentTasksApiMock.remove.mockResolvedValue(undefined);
  });

  it("suppresses only the exact matching clientMutationId while preserving cross-tab and remote-after-noop invalidations", () => {
    const client = new QueryClient();
    const recentsKey = queryKeys.recentTasks.list("company-1", "user-1");
    client.setQueryData(recentsKey, { entries: [] });

    recordRecentTask(
      {
        id: "issue-1",
        companyId: "company-1",
        title: "Investigate query churn",
        identifier: "TSK-1",
        status: "todo",
        updatedAt: new Date(1_000),
        conversationAgentId: null,
        archivedAt: null,
      },
      "user-1",
      1_000,
    );
    const ownMutationId = recentTasksApiMock.record.mock.calls[0]?.[2]?.clientMutationId as string;

    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      "company-1",
      {
        entityType: "company",
        entityId: "company-1",
        action: "recent_tasks.recorded",
        clientMutationId: "cross-tab-mutation-id",
      },
      { userId: "user-1", agentId: null },
    );
    expect(client.getQueryState(recentsKey)?.isInvalidated).toBe(true);

    client.setQueryData(recentsKey, { entries: [] });
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      "company-1",
      {
        entityType: "company",
        entityId: "company-1",
        action: "recent_tasks.recorded",
        clientMutationId: ownMutationId,
      },
      { userId: "user-1", agentId: null },
    );
    expect(client.getQueryState(recentsKey)?.isInvalidated).toBe(false);

    removeRecentTask("company-1", "issue-1", "user-1");
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      "company-1",
      {
        entityType: "company",
        entityId: "company-1",
        action: "recent_tasks.removed",
        clientMutationId: "remote-device-delete-id",
      },
      { userId: "user-1", agentId: null },
    );
    expect(client.getQueryState(recentsKey)?.isInvalidated).toBe(true);
    client.clear();
  });
});
