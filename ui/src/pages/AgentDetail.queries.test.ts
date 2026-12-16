import { describe, expect, it, vi } from "vitest";
import { HEARTBEAT_RUN_LIST_DEFAULT_LIMIT } from "@paperclipai/shared";
import { queryKeys } from "../lib/queryKeys";
import {
  OVERVIEW_RECENT_TASKS_LIMIT,
  agentDetailHeartbeatsQueryOptions,
  agentOverviewRecentIssuesQueryOptions,
  selectAgentOverviewRecentIssues,
} from "./agent-detail/overview-queries";

describe("AgentDetail overview query bounds", () => {
  it("bounds participantAgentId recent-tasks query to updated desc with limit so the server uses the seed_top fast path", async () => {
    const listIssues = vi.fn().mockResolvedValue([]);
    const options = agentOverviewRecentIssuesQueryOptions({
      companyId: "company-1",
      agentId: "agent-1",
      enabled: true,
      listIssues,
    });

    expect(options.enabled).toBe(true);
    expect(options.queryKey.slice(0, queryKeys.issues.list("company-1").length)).toEqual(
      queryKeys.issues.list("company-1"),
    );
    expect(options.staleTime).toBeGreaterThan(0);
    expect(options.refetchOnWindowFocus).toBe(false);

    await options.queryFn();
    expect(listIssues).toHaveBeenCalledWith("company-1", {
      participantAgentId: "agent-1",
      sortField: "updated",
      sortDir: "desc",
      limit: OVERVIEW_RECENT_TASKS_LIMIT,
    });
    expect(OVERVIEW_RECENT_TASKS_LIMIT).toBe(5);
  });

  it("uses summary=true with overview freshness settings on overview, and preserves default freshness on run-detail", async () => {
    const listHeartbeats = vi.fn().mockResolvedValue([]);

    const overviewOptions = agentDetailHeartbeatsQueryOptions({
      companyId: "company-1",
      agentId: "agent-1",
      needsRunData: false,
      enabled: true,
      listHeartbeats,
    });
    expect(overviewOptions.queryKey).toEqual([
      ...queryKeys.heartbeats("company-1", "agent-1"),
      "summary",
    ]);
    expect(overviewOptions.staleTime).toBeGreaterThan(0);
    expect(overviewOptions.refetchOnWindowFocus).toBe(false);
    await overviewOptions.queryFn();
    expect(listHeartbeats).toHaveBeenCalledWith(
      "company-1",
      "agent-1",
      HEARTBEAT_RUN_LIST_DEFAULT_LIMIT,
      { summary: true },
    );

    listHeartbeats.mockClear();
    const runDetailOptions = agentDetailHeartbeatsQueryOptions({
      companyId: "company-1",
      agentId: "agent-1",
      needsRunData: true,
      enabled: true,
      listHeartbeats,
    });
    expect(runDetailOptions.queryKey).toEqual(queryKeys.heartbeats("company-1", "agent-1"));
    expect("staleTime" in runDetailOptions).toBe(false);
    expect("refetchOnWindowFocus" in runDetailOptions).toBe(false);
    await runDetailOptions.queryFn();
    expect(listHeartbeats).toHaveBeenCalledWith(
      "company-1",
      "agent-1",
      HEARTBEAT_RUN_LIST_DEFAULT_LIMIT,
      {},
    );
  });

  it("preserves server canonical activity ordering even when a newer-activity task has an older updatedAt", () => {
    const serverOrdered = [
      { id: "issue-commented-recently", updatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "issue-updated-later-no-comment", updatedAt: "2026-01-10T00:00:00.000Z" },
      { id: "issue-older", updatedAt: "2026-01-05T00:00:00.000Z" },
    ];

    expect(selectAgentOverviewRecentIssues(serverOrdered).map((issue) => issue.id)).toEqual([
      "issue-commented-recently",
      "issue-updated-later-no-comment",
      "issue-older",
    ]);
    expect(selectAgentOverviewRecentIssues(undefined)).toEqual([]);
  });
});
