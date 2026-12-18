import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { HeartbeatRun } from "@paperclipai/shared";
import { queryKeys } from "../lib/queryKeys";
import { readSourceResolvedWatchdogFold } from "../lib/source-resolved-watchdog-fold";
import { agentDetailHeaderAiAccountsQueryOptions, runMetrics } from "./AgentDetail";
import { formatWindowCount } from "./agent-detail/overview-counts";
import {
  AGENT_DETAIL_HEARTBEATS_LIMIT,
  OVERVIEW_ACTIVITY_LIMIT,
  OVERVIEW_RECENT_TASKS_LIMIT,
  agentDetailHeartbeatsQueryOptions,
  agentOverviewActivitySinceIso,
  agentOverviewActivitySummaryQueryOptions,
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

  it("always uses summary=true with shared freshness settings so Overview -> Run Detail reuses cache with zero non-summary fetches", async () => {
    const summaryRow = {
      id: "run-1",
      companyId: "company-1",
      agentId: "agent-1",
      status: "succeeded",
      usageJson: null,
      resultJson: null,
      inputTokens: "1200",
      outputTokens: "350",
      cachedInputTokens: "400",
      totalTokens: null,
      costUsd: "0.0125",
    } as unknown as HeartbeatRun;
    const listHeartbeats = vi.fn().mockResolvedValue([summaryRow]);
    const getRunDetail = vi.fn().mockResolvedValue({
      ...summaryRow,
      usageJson: { inputTokens: 1200, outputTokens: 350, cachedInputTokens: 400, provider: "anthropic", model: "claude-sonnet-4-6" },
      resultJson: { summary: "Done", costUsd: 0.0125 },
      sessionIdBefore: "sess-1",
      sessionIdAfter: "sess-1",
      logRef: "log-1",
    });

    const overviewOptions = agentDetailHeartbeatsQueryOptions({
      companyId: "company-1",
      agentId: "agent-1",
      enabled: true,
      listHeartbeats,
    });
    const runDetailOptions = agentDetailHeartbeatsQueryOptions({
      companyId: "company-1",
      agentId: "agent-1",
      enabled: true,
      listHeartbeats,
    });

    expect(overviewOptions.queryKey).toEqual([
      ...queryKeys.heartbeats("company-1", "agent-1"),
      "summary",
    ]);
    expect(runDetailOptions.queryKey).toEqual(overviewOptions.queryKey);
    expect(overviewOptions.staleTime).toBeGreaterThan(0);
    expect(overviewOptions.refetchOnWindowFocus).toBe(false);
    expect(runDetailOptions.staleTime).toBe(overviewOptions.staleTime);
    expect(runDetailOptions.refetchOnWindowFocus).toBe(false);

    // Simulate Overview warming the list cache, then navigating to Run Detail
    const queryClient = new QueryClient();
    const overviewRuns = await queryClient.ensureQueryData(overviewOptions);
    const runDetailRuns = await queryClient.ensureQueryData(runDetailOptions);
    const hydratedRun = await queryClient.ensureQueryData({
      queryKey: queryKeys.runDetail("run-1"),
      queryFn: () => getRunDetail("run-1"),
    });

    expect(overviewRuns).toEqual([summaryRow]);
    expect(runDetailRuns).toEqual([summaryRow]);
    expect(listHeartbeats).toHaveBeenCalledTimes(1);
    expect(listHeartbeats).toHaveBeenCalledWith(
      "company-1",
      "agent-1",
      AGENT_DETAIL_HEARTBEATS_LIMIT,
      { summary: true },
    );
    expect(AGENT_DETAIL_HEARTBEATS_LIMIT).toBe(50);
    expect(getRunDetail).toHaveBeenCalledTimes(1);
    expect(getRunDetail).toHaveBeenCalledWith("run-1");
    expect(hydratedRun.logRef).toBe("log-1");
    expect(hydratedRun.sessionIdAfter).toBe("sess-1");
  });

  it("keeps runMetrics, summary excerpt, and fold badge identical between summary=true and hydrated run payloads", () => {
    const summaryAnthropicRun = {
      id: "run-anthropic-1",
      usageJson: {
        inputTokens: 1200,
        outputTokens: 350,
        cachedInputTokens: 400,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        accountingReceiptId: "rcpt-123",
        cacheAdjustedCostUsd: 0.0412,
        costUsdExact: "0.04125",
        costUsd: 0.05,
      },
      resultJson: {
        summary: "Resolved task and opened PR",
        costUsd: 0.09,
        sourceResolvedWatchdogFold: {
          sourceIssueId: "issue-1",
          sourceIssueIdentifier: "ISS-1",
          sourceIssueStatus: "done",
          sameRunEvidenceKind: "issue_comment",
          sameRunEvidenceId: "comment-1",
          sameRunEvidenceAt: "2026-01-01T00:05:00Z",
          silenceStartedAt: "2026-01-01T00:00:00Z",
          silenceAgeMs: 300_000,
          evaluationIssueId: "eval-issue-1",
          evaluationIssueIdentifier: "ISS-2",
          cleanup: {
            attempted: true,
            outcome: "terminated",
            adapterType: "claude_local",
            pid: 4242,
            processGroupId: 4240,
          },
        },
      },
      costUsd: 0.09,
    } as unknown as HeartbeatRun;

    const hydratedAnthropicRun = {
      ...summaryAnthropicRun,
      usageJson: {
        ...(summaryAnthropicRun.usageJson as Record<string, unknown>),
        rawProviderBlob: "extra-hydrated-detail",
      },
      resultJson: {
        ...(summaryAnthropicRun.resultJson as Record<string, unknown>),
        stdout: "full-stdout-detail",
      },
      sessionIdBefore: "sess-1",
      sessionIdAfter: "sess-1",
      logRef: "log-1",
    } as unknown as HeartbeatRun;

    // Exact parity before and after hydration: cached tokens included, usageJson cacheAdjustedCostUsd wins over resultJson.costUsd
    const summaryMetrics = runMetrics(summaryAnthropicRun);
    const hydratedMetrics = runMetrics(hydratedAnthropicRun);
    expect(summaryMetrics).toEqual(hydratedMetrics);
    expect(summaryMetrics).toEqual({
      usageUnavailable: false,
      input: 1200,
      output: 350,
      cached: 400,
      cost: 0.0412,
      totalTokens: 1950,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
    const summaryFold = readSourceResolvedWatchdogFold(summaryAnthropicRun.resultJson);
    const hydratedFold = readSourceResolvedWatchdogFold(hydratedAnthropicRun.resultJson);
    expect(summaryFold).toEqual(hydratedFold);
    expect(summaryFold).toEqual({
      sourceIssueId: "issue-1",
      sourceIssueIdentifier: "ISS-1",
      sourceIssueStatus: "done",
      sameRunEvidenceKind: "issue_comment",
      sameRunEvidenceId: "comment-1",
      sameRunEvidenceAt: "2026-01-01T00:05:00Z",
      silenceStartedAt: "2026-01-01T00:00:00Z",
      silenceAgeMs: 300_000,
      evaluationIssueId: "eval-issue-1",
      evaluationIssueIdentifier: "ISS-2",
      cleanup: {
        attempted: true,
        outcome: "terminated",
        adapterType: "claude_local",
        pid: 4242,
        processGroupId: 4240,
        error: null,
      },
    });

    // Subscription-included summary row preserves $0 cost (does not leak nominal resultJson.costUsd)
    const subscriptionRun = {
      id: "run-sub",
      usageJson: {
        inputTokens: 800,
        outputTokens: 200,
        cachedInputTokens: 100,
        billingType: "subscription_included",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
      },
      resultJson: { costUsd: 0.09 },
      costUsd: 0.09,
    } as unknown as HeartbeatRun;

    expect(runMetrics(subscriptionRun)).toEqual({
      usageUnavailable: false,
      input: 800,
      output: 200,
      cached: 100,
      cost: 0,
      totalTokens: 1100,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });

    // Externally billed summary row preserves unavailable accounting state
    const unavailableRun = {
      id: "run-unavail",
      usageJson: null,
      resultJson: {
        providerAccounting: {
          externallyBilled: true,
          usage: null,
          cost: null,
        },
      },
      inputTokens: 999,
      costUsd: 0.5,
    } as unknown as HeartbeatRun;

    expect(runMetrics(unavailableRun)).toEqual({
      usageUnavailable: true,
      input: null,
      output: null,
      cached: null,
      cost: null,
      totalTokens: null,
      provider: null,
      model: null,
    });

    // Empty/unpopulated rows without usageJson or resultJson return zero metrics without guessing from untyped scalars
    const emptyRun = {
      id: "run-empty",
      usageJson: null,
      resultJson: null,
    } as unknown as HeartbeatRun;

    expect(runMetrics(emptyRun)).toEqual({
      usageUnavailable: false,
      input: 0,
      output: 0,
      cached: 0,
      cost: 0,
      totalTokens: 0,
      provider: null,
      model: null,
    });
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
    const controller = new AbortController();
    await options.queryFn({ signal: controller.signal });
    expect(getAgentSkills).toHaveBeenCalledWith("agent-1", "company-1", {
      signal: controller.signal,
    });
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

    expect(selectAgentOverviewSkillNames(snapshot, undefined)).toEqual([
      "paperclip",
      "triage-helper",
      "custom/orphan-skill",
    ]);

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

  it("resolves large cached and uncached skill catalogs in linear deterministic work", () => {
    const catalogSize = 400;
    const desiredCount = 200;
    let cachedKeyReads = 0;
    let cachedNameReads = 0;
    let entryKeyReads = 0;
    let entryRuntimeNameReads = 0;

    const cachedCompanySkills = Array.from({ length: catalogSize }, (_, index) => ({
      get key() {
        cachedKeyReads += 1;
        return `company/c1/skill-${index}`;
      },
      get name() {
        cachedNameReads += 1;
        return `Skill ${index}`;
      },
    }));

    const entries = Array.from({ length: catalogSize }, (_, index) => ({
      get key() {
        entryKeyReads += 1;
        return `company/c1/skill-${index}`;
      },
      get runtimeName() {
        entryRuntimeNameReads += 1;
        return `skill-${index}`;
      },
    }));

    const desiredSkills = Array.from({ length: desiredCount }, (_, index) => `company/c1/skill-${index * 2}`);

    const uncachedNames = selectAgentOverviewSkillNames({ desiredSkills, entries }, undefined);
    expect(uncachedNames).toHaveLength(desiredCount);
    expect(uncachedNames[0]).toBe("skill-0");
    expect(uncachedNames[desiredCount - 1]).toBe(`skill-${(desiredCount - 1) * 2}`);
    expect(entryKeyReads).toBeLessThanOrEqual(catalogSize * 2);
    expect(entryRuntimeNameReads).toBeLessThanOrEqual(catalogSize * 2);

    entryKeyReads = 0;
    entryRuntimeNameReads = 0;

    const cachedNames = selectAgentOverviewSkillNames({ desiredSkills, entries }, cachedCompanySkills);
    expect(cachedNames).toHaveLength(desiredCount);
    expect(cachedNames[0]).toBe("Skill 0");
    expect(cachedNames[desiredCount - 1]).toBe(`Skill ${(desiredCount - 1) * 2}`);
    expect(cachedKeyReads).toBeLessThanOrEqual(catalogSize);
    expect(cachedNameReads).toBeLessThanOrEqual(catalogSize);
    expect(entryKeyReads).toBeLessThanOrEqual(catalogSize * 2);
    expect(entryRuntimeNameReads).toBeLessThanOrEqual(catalogSize * 2);
  });

  it("uses the lightweight activity-summary endpoint under queryKeys.activity with bucketed since and stable queryKey", async () => {
    const getActivitySummary = vi.fn().mockResolvedValue({ count: 17, capped: false });
    const nowA = Date.parse("2026-04-10T12:02:11.123Z");
    const nowB = Date.parse("2026-04-10T12:04:59.999Z");

    expect(agentOverviewActivitySinceIso(nowA)).toBe("2026-04-03T12:00:00.000Z");
    expect(agentOverviewActivitySinceIso(nowB)).toBe("2026-04-03T12:00:00.000Z");

    const optionsA = agentOverviewActivitySummaryQueryOptions({
      companyId: "company-1",
      agentId: "agent-1",
      enabled: true,
      nowMs: nowA,
      getActivitySummary,
    });
    const optionsB = agentOverviewActivitySummaryQueryOptions({
      companyId: "company-1",
      agentId: "agent-1",
      enabled: true,
      nowMs: nowB,
      getActivitySummary,
    });

    expect(optionsA.queryKey).toEqual(optionsB.queryKey);
    expect(optionsA.queryKey.slice(0, queryKeys.activity("company-1").length)).toEqual(
      queryKeys.activity("company-1"),
    );
    expect(optionsA.staleTime).toBe(30_000);
    expect(optionsA.refetchOnWindowFocus).toBe(false);

    const result = await optionsA.queryFn();
    expect(result).toEqual({ count: 17, capped: false });
    expect(getActivitySummary).toHaveBeenCalledWith(
      "agent-1",
      { since: "2026-04-03T12:00:00.000Z", cap: OVERVIEW_ACTIVITY_LIMIT },
      "company-1",
    );
    expect(formatWindowCount({ count: 0, atLeast: false })).toBe("0");
    expect(formatWindowCount({ count: 17, atLeast: false })).toBe("17");
    expect(formatWindowCount({ count: 200, atLeast: false })).toBe("200");
    expect(formatWindowCount({ count: 200, atLeast: true })).toBe("200+");
  });

  it("shares the company-wide ai-connections cache key for AgentDetail header and skips fetches during redirect or for non-plugin bindings", async () => {
    const listAiConnections = vi.fn().mockResolvedValue({
      currentUserId: "user-1",
      canManageConnections: true,
      connections: [],
      pools: [],
      pluginProviders: [],
    });

    const sharedApiKeyBinding = {
      mode: "shared" as const,
      provider: "openai" as const,
      method: "api_key" as const,
      connectionId: "00000000-0000-4000-8000-000000000001",
      grantId: "00000000-0000-4000-8000-000000000002",
    };

    // Skipped while redirecting to default tab or before canonical agent UUID resolves
    expect(
      agentDetailHeaderAiAccountsQueryOptions({
        companyId: "company-1",
        agentId: "agent-1",
        adapterType: "opencode_local",
        aiBinding: sharedApiKeyBinding,
        isRedirectingToDefaultTab: true,
        listAiConnections,
      }).enabled,
    ).toBe(false);
    expect(
      agentDetailHeaderAiAccountsQueryOptions({
        companyId: "company-1",
        agentId: null,
        adapterType: "opencode_local",
        aiBinding: sharedApiKeyBinding,
        isRedirectingToDefaultTab: false,
        listAiConnections,
      }).enabled,
    ).toBe(false);

    // Skipped for subscription bindings, responsible_user bindings, and non-plugin harnesses
    expect(
      agentDetailHeaderAiAccountsQueryOptions({
        companyId: "company-1",
        agentId: "agent-1",
        adapterType: "claude_local",
        aiBinding: { ...sharedApiKeyBinding, provider: "anthropic", method: "subscription" },
        isRedirectingToDefaultTab: false,
        listAiConnections,
      }).enabled,
    ).toBe(false);
    expect(
      agentDetailHeaderAiAccountsQueryOptions({
        companyId: "company-1",
        agentId: "agent-1",
        adapterType: "gemini_local",
        aiBinding: sharedApiKeyBinding,
        isRedirectingToDefaultTab: false,
        listAiConnections,
      }).enabled,
    ).toBe(false);
    expect(
      agentDetailHeaderAiAccountsQueryOptions({
        companyId: "company-1",
        agentId: "agent-1",
        adapterType: "opencode_local",
        aiBinding: { mode: "responsible_user", provider: "openai", method: "api_key" },
        isRedirectingToDefaultTab: false,
        listAiConnections,
      }).enabled,
    ).toBe(false);

    // Enabled for shared/delegated api_key bindings on supported plugin harnesses and shares company-wide key across agents
    const agentAOptions = agentDetailHeaderAiAccountsQueryOptions({
      companyId: "company-1",
      agentId: "agent-1",
      adapterType: "opencode_local",
      aiBinding: sharedApiKeyBinding,
      isRedirectingToDefaultTab: false,
      listAiConnections,
    });
    const agentBOptions = agentDetailHeaderAiAccountsQueryOptions({
      companyId: "company-1",
      agentId: "agent-2",
      adapterType: "claude_local",
      aiBinding: { ...sharedApiKeyBinding, mode: "delegated", provider: "anthropic" },
      isRedirectingToDefaultTab: false,
      listAiConnections,
    });

    expect(agentAOptions.enabled).toBe(true);
    expect(agentBOptions.enabled).toBe(true);
    expect(agentAOptions.queryKey).toEqual(["ai-connections", "company-1"]);
    expect(agentBOptions.queryKey).toEqual(["ai-connections", "company-1"]);

    const queryClient = new QueryClient();
    await queryClient.ensureQueryData(agentAOptions);
    await queryClient.ensureQueryData(agentBOptions);
    expect(listAiConnections).toHaveBeenCalledTimes(1);
    expect(listAiConnections).toHaveBeenCalledWith("company-1", undefined, { signal: expect.any(AbortSignal) });
  });
});
