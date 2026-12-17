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

  it("retains full recent runs in knownRuns while keeping display runs sliced to the latest run", () => {
    const latest = makeRun("run-2", "succeeded");
    const earlier = makeRun("run-1", "failed");

    const window = buildRecentIssueRunWindow([latest, earlier]);

    expect(window).toEqual({
      runs: [latest],
      knownRuns: [latest, earlier],
      hasEarlierRuns: true,
      earlierRun: { runId: earlier.runId, status: earlier.status, resultJson: null },
    });
    expect(knownRecentIssueRuns(window)).toEqual([latest, earlier]);
  });

  it("falls back to window.runs when a window has no extra omitted runs", () => {
    const restored = { runs: [makeRun("run-9")], hasEarlierRuns: false };
    expect(knownRecentIssueRuns(restored)).toEqual(restored.runs);
    expect(knownRecentIssueRuns(undefined)).toEqual([]);
  });

  it("preserves knownRuns through TanStack Query fetchQuery structural sharing across refreshes", async () => {
    const run1 = makeRun("run-1", "succeeded");
    const run2 = makeRun("run-2", "succeeded");
    const run3 = makeRun("run-3", "succeeded");
    const key = recentIssueRunWindowQueryKey("issue-1");

    // Initial cold fetch through queryClient.fetchQuery (populates runs=[run2], knownRuns=[run2, run1]).
    vi.mocked(activityApi.recentRunsForIssue).mockResolvedValueOnce([run2, run1]);
    await queryClient.fetchQuery({
      queryKey: key,
      queryFn: () => fetchRecentIssueRunWindow(queryClient, "issue-1", { conversationMode: true }),
    });
    expect(knownRecentIssueRuns(queryClient.getQueryData(key)).map((run) => run.runId)).toEqual(["run-2", "run-1"]);

    // Second fetch with identical recent runs (exercises TanStack Query structural sharing).
    vi.mocked(activityApi.recentRunsForIssue).mockResolvedValueOnce([run2, run1]);
    await queryClient.fetchQuery({
      queryKey: key,
      queryFn: () => fetchRecentIssueRunWindow(queryClient, "issue-1", { conversationMode: true }),
      staleTime: 0,
    });
    expect(knownRecentIssueRuns(queryClient.getQueryData(key)).map((run) => run.runId)).toEqual(["run-2", "run-1"]);

    // Third fetch with a newer run (carries forward run-1 alongside run-2 and run-3 in cache).
    vi.mocked(activityApi.recentRunsForIssue).mockResolvedValueOnce([run3, run2]);
    await queryClient.fetchQuery({
      queryKey: key,
      queryFn: () => fetchRecentIssueRunWindow(queryClient, "issue-1", { conversationMode: true }),
      staleTime: 0,
    });
    const cached = queryClient.getQueryData<ReturnType<typeof buildRecentIssueRunWindow>>(key);
    expect(cached?.runs.map((run) => run.runId)).toEqual(["run-2", "run-3"]);
    expect(knownRecentIssueRuns(cached).map((run) => run.runId)).toEqual(["run-2", "run-1", "run-3"]);
  });
});
