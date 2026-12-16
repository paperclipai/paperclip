import { describe, expect, it, vi } from "vitest";
import { HEARTBEAT_RUN_LIST_DEFAULT_LIMIT } from "@paperclipai/shared";
import { queryKeys } from "../lib/queryKeys";
import {
  OVERVIEW_RECENT_TASKS_LIMIT,
  agentDetailHeartbeatsQueryOptions,
  agentOverviewRecentIssuesQueryOptions,
} from "./AgentDetail";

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

  it("uses summary=true and a summary-scoped query key for overview heartbeats, and full list for run-detail", async () => {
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
    await runDetailOptions.queryFn();
    expect(listHeartbeats).toHaveBeenCalledWith(
      "company-1",
      "agent-1",
      HEARTBEAT_RUN_LIST_DEFAULT_LIMIT,
      {},
    );
  });
});
