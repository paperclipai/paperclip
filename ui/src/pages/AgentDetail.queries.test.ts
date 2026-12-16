import { describe, expect, it, vi } from "vitest";
import { HEARTBEAT_RUN_LIST_DEFAULT_LIMIT } from "@paperclipai/shared";
import { queryKeys } from "../lib/queryKeys";
import {
  OVERVIEW_RECENT_TASKS_LIMIT,
  agentDetailHeartbeatsQueryOptions,
  agentOverviewCompanySkillsCacheQueryOptions,
  agentOverviewRecentIssuesQueryOptions,
  agentOverviewSkillsSnapshotQueryOptions,
  selectAgentOverviewRecentIssues,
  selectAgentOverviewSkillNames,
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

  it("keeps company skills cache-only on AgentDetail overview so it never triggers GET /companies/:id/skills", () => {
    const listCompanySkills = vi.fn().mockResolvedValue([]);
    const options = agentOverviewCompanySkillsCacheQueryOptions({
      companyId: "company-1",
      listCompanySkills,
    });

    expect(options.enabled).toBe(false);
    expect(options.queryKey).toEqual(queryKeys.companySkills.list("company-1"));
    expect(options.staleTime).toBeGreaterThanOrEqual(60_000);
    expect(options.refetchOnWindowFocus).toBe(false);
    expect(listCompanySkills).not.toHaveBeenCalled();
  });

  it("applies overview freshness settings to the agent skills snapshot query", async () => {
    const getAgentSkills = vi.fn().mockResolvedValue({
      adapterType: "codex_local",
      supported: true,
      mode: "ephemeral",
      desiredSkills: [],
      entries: [],
      warnings: [],
    });
    const options = agentOverviewSkillsSnapshotQueryOptions({
      companyId: "company-1",
      agentId: "agent-1",
      enabled: true,
      getAgentSkills,
    });

    expect(options.enabled).toBe(true);
    expect(options.queryKey).toEqual(queryKeys.agents.skills("agent-1"));
    expect(options.staleTime).toBeGreaterThan(0);
    expect(options.refetchOnWindowFocus).toBe(false);
    await options.queryFn();
    expect(getAgentSkills).toHaveBeenCalledWith("agent-1", "company-1");
  });

  it("resolves overview skill names from cached company skills, falling back to snapshot runtimeName and key", () => {
    const snapshot = {
      desiredSkills: [
        "paperclipai/paperclip/paperclip",
        "company/c1/triage-helper",
        "custom/orphan-skill",
      ],
      entries: [
        { key: "paperclipai/paperclip/paperclip", runtimeName: "paperclip" },
        { key: "company/c1/triage-helper", runtimeName: "triage-helper" },
      ],
    };

    // Uncached: resolves human-readable runtimeName without fetching company skills.
    expect(selectAgentOverviewSkillNames(snapshot, undefined)).toEqual([
      "paperclip",
      "triage-helper",
      "custom/orphan-skill",
    ]);

    // Cached: prefers canonical company skill display name when already in React Query cache.
    expect(
      selectAgentOverviewSkillNames(snapshot, [
        { key: "company/c1/triage-helper", name: "Triage Helper" },
      ]),
    ).toEqual([
      "paperclip",
      "Triage Helper",
      "custom/orphan-skill",
    ]);

    expect(selectAgentOverviewSkillNames(undefined, undefined)).toEqual([]);
  });
});
