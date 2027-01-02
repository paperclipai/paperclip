// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import type { RunForIssue } from "@/api/activity";
import { grokBotApi } from "@/api/grokBot";
import { heartbeatsApi, type LiveRunForIssue } from "@/api/heartbeats";
import { queryKeys } from "@/lib/queryKeys";
import {
  readIssueRunStateFromCache,
  resolveInterruptibleIssueRun,
  scheduledRetryStopTarget,
  STARTING_RUN_NOT_FOUND_MESSAGE,
  useStopStartingRun,
} from "./useStopStartingRun";

function makeLiveRun(overrides: Partial<LiveRunForIssue> = {}): LiveRunForIssue {
  return {
    id: "run-1",
    status: "queued",
    invocationSource: "on_demand",
    triggerDetail: "manual",
    startedAt: null,
    finishedAt: null,
    createdAt: new Date().toISOString(),
    agentId: "agent-1",
    agentName: "Codie",
    adapterType: "paperclip_runner",
    issueId: "real-issue-uuid",
    ...overrides,
  };
}

describe("useStopStartingRun", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("requires the current retry owner and respects cancellation or promotion in either history", () => {
    const retry = { runId: "retry", agentId: "agent", status: "scheduled_retry", startedAt: null,
      execution: { phase: "retry_scheduled", canStop: true } } as RunForIssue;
    const target = (id: string | null, scheduled: Issue["scheduledRetry"] = null) =>
      scheduledRetryStopTarget(id, retry.agentId, scheduled, [retry], undefined);
    const scheduled: NonNullable<Issue["scheduledRetry"]> = {
      runId: retry.runId, agentId: retry.agentId, status: "scheduled_retry", agentName: "Agent",
      retryOfRunId: "old", scheduledRetryAt: null, scheduledRetryAttempt: 1, scheduledRetryReason: "transient_failure",
    };
    expect(target(retry.runId)).toEqual({ id: retry.runId, agentId: retry.agentId });
    expect(target(retry.runId, scheduled)).toEqual({ id: retry.runId, agentId: retry.agentId });
    expect(target(retry.runId, { ...scheduled, runId: "old" })).toBeNull();
    expect(target(retry.runId, { ...scheduled, agentId: "other" })).toBeNull();
    expect(target(retry.runId, { ...scheduled, status: "queued" })).toBeNull();
    expect(target(null)).toBeNull();
    expect(target("old")).toBeNull();
    expect(scheduledRetryStopTarget(retry.runId, "other", null, [retry], undefined)).toBeNull();
    expect(scheduledRetryStopTarget(retry.runId, retry.agentId, null, [{ ...retry, execution: null }], undefined)).toBeNull();
    for (const status of ["queued", "running", "cancelled", "failed"]) {
      const changed = { ...retry, status };
      expect(scheduledRetryStopTarget(retry.runId, retry.agentId, null, [retry], [changed])).toBeNull();
      expect(scheduledRetryStopTarget(retry.runId, retry.agentId, null, [retry], {
        runs: [], omittedRecentRuns: [changed], hasEarlierRuns: true,
      })).toBeNull();
      expect(scheduledRetryStopTarget(retry.runId, retry.agentId, null, [changed], [retry])).toBeNull();
    }
  });

  it("keeps a running turn ahead of queued work during a partial live refresh", () => {
    const running = makeLiveRun({ status: "running" });
    const queued = makeLiveRun({ id: "run-2" });
    expect(resolveInterruptibleIssueRun(running, [queued])).toBe(running);
    expect(resolveInterruptibleIssueRun(queued, [queued, running])).toBe(running);
  });

  it("uses the execution lock for cache actions until expanded history confirms cancellation", () => {
    const client = new QueryClient();
    const first = makeLiveRun();
    const second = makeLiveRun({ id: "run-2" });
    const issueId = "real-issue-uuid";
    const selected = () => readIssueRunStateFromCache(client, issueId, { executionRunId: first.id }).interruptibleIssueRun;
    client.setQueryData(queryKeys.issues.liveRuns(issueId), [second, first]);
    expect(selected()?.id).toBe(first.id);
    client.setQueryData(queryKeys.issues.runs(issueId), [{ runId: first.id, status: "cancelled" }]);
    expect(selected()?.id).toBe(second.id);
    client.clear();
  });

  it("targets the active turn for a cached follow-up during a partial refresh with no lock", () => {
    const client = new QueryClient();
    const issueId = "real-issue-uuid";
    client.setQueryData(queryKeys.issues.activeRun(issueId), makeLiveRun({ status: "running" }));
    client.setQueryData(queryKeys.issues.liveRuns(issueId), [makeLiveRun({ id: "run-2" })]);
    expect(readIssueRunStateFromCache(client, issueId, { executionRunId: null }).interruptibleIssueRun?.id).toBe("run-1");
    client.clear();
  });

  it("ignores draft chat:<agentId> issue ids and cancels the real persisted issue id returned by resolveWritableIssueId", async () => {
    const queryClient = new QueryClient();
    const stopRun = vi.fn(async () => undefined);
    const invalidateIssueRunState = vi.fn();
    const liveRunsSpy = vi
      .spyOn(heartbeatsApi, "liveRunsForIssue")
      .mockResolvedValue([makeLiveRun({ id: "run-draft-1", issueId: "real-issue-uuid" })]);
    const activeRunSpy = vi
      .spyOn(heartbeatsApi, "activeRunForIssue")
      .mockResolvedValue(null);

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    let stopStarting!: () => Promise<void>;
    let pendingSubRef!: React.MutableRefObject<Promise<unknown> | null>;
    let pendingIssueIdRef!: React.MutableRefObject<string | null>;

    function Harness() {
      pendingSubRef = useRef<Promise<unknown> | null>(null);
      pendingIssueIdRef = useRef<string | null>(null);
      stopStarting = useStopStartingRun({
        queryClient,
        issue: { id: "chat:agent-1", executionRunId: null } as Pick<Issue, "id" | "executionRunId">,
        issueId: "chat:agent-1",
        issueCacheRefs: ["chat:agent-1"],
        agentMap: new Map(),
        pendingCommentSubmissionRef: pendingSubRef,
        pendingCommentIssueIdRef: pendingIssueIdRef,
        stopRun,
        invalidateIssueRunState,
        pollIntervalMs: 10,
        timeoutMs: 100,
      });
      return null;
    }

    try {
      await act(async () => root.render(<Harness />));
      let finishEnsure!: () => void;
      pendingSubRef.current = new Promise<void>((resolve) => {
        finishEnsure = () => {
          pendingIssueIdRef.current = "real-issue-uuid";
          resolve();
        };
      });
      const stopPromise = stopStarting();
      finishEnsure();
      await stopPromise;

      expect(liveRunsSpy).toHaveBeenCalledWith("real-issue-uuid");
      expect(liveRunsSpy).not.toHaveBeenCalledWith("chat:agent-1");
      expect(activeRunSpy).not.toHaveBeenCalledWith("chat:agent-1");
      expect(stopRun).toHaveBeenCalledWith("run-draft-1");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("throws instead of resolving silently when no starting run appears before the deadline", async () => {
    const queryClient = new QueryClient();
    const stopRun = vi.fn(async () => undefined);
    const invalidateIssueRunState = vi.fn();
    vi.spyOn(heartbeatsApi, "liveRunsForIssue").mockResolvedValue([]);
    vi.spyOn(heartbeatsApi, "activeRunForIssue").mockResolvedValue(null);

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    let stopStarting!: () => Promise<void>;

    function Harness() {
      const pendingSubRef = useRef<Promise<unknown> | null>(null);
      const pendingIssueIdRef = useRef<string | null>("real-issue-uuid");
      stopStarting = useStopStartingRun({
        queryClient,
        issue: { id: "real-issue-uuid", executionRunId: null },
        issueId: "real-issue-uuid",
        issueCacheRefs: ["real-issue-uuid"],
        agentMap: new Map(),
        pendingCommentSubmissionRef: pendingSubRef,
        pendingCommentIssueIdRef: pendingIssueIdRef,
        stopRun,
        invalidateIssueRunState,
        pollIntervalMs: 10,
        timeoutMs: 35,
      });
      return null;
    }

    try {
      await act(async () => root.render(<Harness />));
      await expect(stopStarting()).rejects.toThrow(STARTING_RUN_NOT_FOUND_MESSAGE);
      expect(stopRun).not.toHaveBeenCalled();
      expect(invalidateIssueRunState).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("routes Grok Bot runs discovered during startup to grokBotApi.stop", async () => {
    const queryClient = new QueryClient();
    const stopRun = vi.fn(async () => undefined);
    const invalidateIssueRunState = vi.fn();
    const grokStopSpy = vi.spyOn(grokBotApi, "stop").mockResolvedValue(undefined as never);
    vi.spyOn(heartbeatsApi, "liveRunsForIssue").mockResolvedValue([
      makeLiveRun({ id: "run-grok-1", agentId: "grok-agent" }),
    ]);

    const grokAgent = {
      id: "grok-agent",
      companyId: "company-1",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "grok_bot" },
    } as unknown as Agent;

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    let stopStarting!: () => Promise<void>;

    function Harness() {
      const pendingSubRef = useRef<Promise<unknown> | null>(null);
      const pendingIssueIdRef = useRef<string | null>(null);
      stopStarting = useStopStartingRun({
        queryClient,
        issue: { id: "real-issue-uuid", executionRunId: null },
        issueId: "real-issue-uuid",
        issueCacheRefs: ["real-issue-uuid"],
        agentMap: new Map([["grok-agent", grokAgent]]),
        pendingCommentSubmissionRef: pendingSubRef,
        pendingCommentIssueIdRef: pendingIssueIdRef,
        stopRun,
        invalidateIssueRunState,
        pollIntervalMs: 10,
        timeoutMs: 100,
      });
      return null;
    }

    try {
      await act(async () => root.render(<Harness />));
      await stopStarting();
      expect(grokStopSpy).toHaveBeenCalledWith("company-1", "grok-agent", "run-grok-1");
      expect(stopRun).not.toHaveBeenCalled();
      expect(invalidateIssueRunState).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
