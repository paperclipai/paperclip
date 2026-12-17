import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityApi, type RunForIssue } from "@/api/activity";
import {
  buildRecentIssueRunWindow,
  fetchRecentIssueRunWindow,
  knownRecentIssueRuns,
  recentIssueRunWindowQueryKey,
} from "./issue-chat-history-queries";
import { resetIssueChatBootstrapsForTest } from "./issue-chat-bootstrap";

vi.mock("@/api/activity", () => ({
  activityApi: {
    recentForIssue: vi.fn(),
    recentRunsForIssue: vi.fn(),
    runsForIssue: vi.fn(),
    runsByIdsForIssue: vi.fn(),
    inputFactsForIssue: vi.fn(),
  },
}));

function makeRun(runId: string, status = "succeeded"): RunForIssue {
  return {
    runId,
    status,
    agentId: "agent-1",
    adapterType: "claude_local",
    startedAt: "2026-04-01T10:00:00.000Z",
    finishedAt: status === "running" ? null : "2026-04-01T10:01:00.000Z",
    createdAt: "2026-04-01T10:00:00.000Z",
    invocationSource: "assignment",
    usageJson: null,
    resultJson: null,
  };
}

describe("issue-chat-history-queries", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    resetIssueChatBootstrapsForTest();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.clearAllMocks();
  });

  afterEach(() => {
    queryClient.clear();
  });

  it("retains full recent runs in knownRecentIssueRuns while keeping display runs sliced to the latest run", () => {
    const latest = makeRun("run-2", "succeeded");
    const earlier = makeRun("run-1", "failed");

    const window = buildRecentIssueRunWindow([latest, earlier]);

    expect(window).toEqual({
      runs: [latest],
      hasEarlierRuns: true,
      earlierRun: { runId: earlier.runId, status: earlier.status, resultJson: null },
    });
    expect(knownRecentIssueRuns(window)).toEqual([latest, earlier]);
  });

  it("falls back to window.runs when a window was restored without WeakMap metadata", () => {
    const restored = { runs: [makeRun("run-9")], hasEarlierRuns: false };
    expect(knownRecentIssueRuns(restored)).toEqual(restored.runs);
    expect(knownRecentIssueRuns(undefined)).toEqual([]);
  });

  it("carries forward previously known recent runs across refreshes so observed runs are not re-fetched", async () => {
    const run1 = makeRun("run-1", "succeeded");
    const run2 = makeRun("run-2", "succeeded");
    const run3 = makeRun("run-3", "succeeded");
    const key = recentIssueRunWindowQueryKey("issue-1");

    const initial = buildRecentIssueRunWindow([run2, run1]);
    queryClient.setQueryData(key, initial);
    vi.mocked(activityApi.recentRunsForIssue).mockResolvedValue([run3, run2]);

    const refreshed = await fetchRecentIssueRunWindow(queryClient, "issue-1", { conversationMode: true });

    expect(refreshed.runs.map((run) => run.runId)).toEqual(["run-2", "run-3"]);
    expect(knownRecentIssueRuns(refreshed).map((run) => run.runId)).toEqual(["run-2", "run-1", "run-3"]);
  });
});
