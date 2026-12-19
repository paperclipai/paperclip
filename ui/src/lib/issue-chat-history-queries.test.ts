import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityApi, type RunForIssue } from "@/api/activity";
import {
  buildRecentIssueRunWindow,
  fetchRecentIssueActivity,
  fetchRecentIssueRunWindow,
  knownRecentIssueRuns,
  recentIssueActivityQueryKey,
  recentIssueRunWindowQueryKey,
} from "./issue-chat-history-queries";
import { getIssueThreadActivityQueryOptions } from "./issue-detail-activity-query";
import { ISSUE_CHAT_BOOTSTRAP_FRESH_MS } from "./issueChatBootstrapCache";
import { resetIssueChatBootstrapsForTest } from "./issue-chat-bootstrap";
import { queryKeys } from "./queryKeys";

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

  it("stores only omitted recent runs without duplicating window.runs", () => {
    const latest = makeRun("run-2", "succeeded");
    const earlier = makeRun("run-1", "failed");

    const window = buildRecentIssueRunWindow([latest, earlier]);

    expect(window).toEqual({
      runs: [latest],
      recentRuns: [latest, earlier],
      omittedRecentRuns: [earlier],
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

  it("preserves omittedRecentRuns through TanStack Query fetchQuery structural sharing across refreshes", async () => {
    const run1 = makeRun("run-1", "succeeded");
    const run2 = makeRun("run-2", "succeeded");
    const run3 = makeRun("run-3", "succeeded");
    const key = recentIssueRunWindowQueryKey("issue-1");

    // Initial cold fetch through queryClient.fetchQuery (populates runs=[run2], omittedRecentRuns=[run1]).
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

    // Third fetch with a newer run (carries forward run-1 in omittedRecentRuns without duplicating run-2/run-3).
    vi.mocked(activityApi.recentRunsForIssue).mockResolvedValueOnce([run3, run2]);
    await queryClient.fetchQuery({
      queryKey: key,
      queryFn: () => fetchRecentIssueRunWindow(queryClient, "issue-1", { conversationMode: true }),
      staleTime: 0,
    });
    const cached = queryClient.getQueryData<ReturnType<typeof buildRecentIssueRunWindow>>(key);
    expect(cached?.runs.map((run) => run.runId)).toEqual(["run-2", "run-3"]);
    expect(cached?.omittedRecentRuns?.map((run) => run.runId)).toEqual(["run-1"]);
    expect(knownRecentIssueRuns(cached).map((run) => run.runId)).toEqual(["run-2", "run-3", "run-1"]);
  });

  it("caps omittedRecentRuns across many refreshes and preserves omitted runs during conversation-mode reconnect reconciliation", async () => {
    const key = recentIssueRunWindowQueryKey("issue-2");

    // Seed with a running visible run (run-2) and an omitted run (run-1).
    vi.mocked(activityApi.recentRunsForIssue).mockResolvedValueOnce([makeRun("run-2", "running"), makeRun("run-1", "succeeded")]);
    await queryClient.fetchQuery({
      queryKey: key,
      queryFn: () => fetchRecentIssueRunWindow(queryClient, "issue-2", { conversationMode: true }),
    });

    // Reconnect: latest window jumped to [run-5, run-4] while run-2 was running -> reconciles [run-2, run-1, run-5, run-4].
    vi.mocked(activityApi.recentRunsForIssue).mockResolvedValueOnce([makeRun("run-5", "succeeded"), makeRun("run-4", "succeeded")]);
    vi.mocked(activityApi.runsByIdsForIssue).mockResolvedValueOnce([
      makeRun("run-5", "succeeded"),
      makeRun("run-4", "succeeded"),
      makeRun("run-2", "succeeded"),
      makeRun("run-1", "succeeded"),
    ]);
    await queryClient.fetchQuery({
      queryKey: key,
      queryFn: () => fetchRecentIssueRunWindow(queryClient, "issue-2", { conversationMode: true }),
      staleTime: 0,
    });
    expect(activityApi.runsByIdsForIssue).toHaveBeenCalledWith("issue-2", ["run-2", "run-1", "run-5", "run-4"]);
    const reconciled = queryClient.getQueryData<ReturnType<typeof buildRecentIssueRunWindow>>(key);
    expect(reconciled?.omittedRecentRuns?.map((run) => run.runId)).toEqual(["run-4", "run-1"]);

    // Subsequent refreshes with several new omitted runs stay capped at 4 entries and never duplicate `runs`.
    for (const [latestId, omittedId] of [
      ["run-7", "run-6"],
      ["run-9", "run-8"],
      ["run-11", "run-10"],
      ["run-13", "run-12"],
    ] as const) {
      vi.mocked(activityApi.recentRunsForIssue).mockResolvedValueOnce([makeRun(latestId), makeRun(omittedId)]);
      await queryClient.fetchQuery({
        queryKey: key,
        queryFn: () => fetchRecentIssueRunWindow(queryClient, "issue-2", { conversationMode: true }),
        staleTime: 0,
      });
    }
    const finalWindow = queryClient.getQueryData<ReturnType<typeof buildRecentIssueRunWindow>>(key);
    expect(finalWindow?.omittedRecentRuns).toHaveLength(4);
    expect(finalWindow?.omittedRecentRuns?.map((run) => run.runId)).toEqual(["run-12", "run-10", "run-8", "run-6"]);
    const visibleIds = new Set(finalWindow?.runs.map((run) => run.runId));
    expect(finalWindow?.omittedRecentRuns?.some((run) => visibleIds.has(run.runId))).toBe(false);
  });

  it("reconciles a hidden running omittedRecentRuns entry when it drops out of the recent window", async () => {
    const key = recentIssueRunWindowQueryKey("issue-3");

    // Visible latest run-2 is succeeded, while omitted run-1 is still running.
    vi.mocked(activityApi.recentRunsForIssue).mockResolvedValueOnce([
      makeRun("run-2", "succeeded"),
      makeRun("run-1", "running"),
    ]);
    await queryClient.fetchQuery({
      queryKey: key,
      queryFn: () => fetchRecentIssueRunWindow(queryClient, "issue-3", { conversationMode: true }),
    });
    expect(queryClient.getQueryData<ReturnType<typeof buildRecentIssueRunWindow>>(key)?.omittedRecentRuns?.[0]?.status).toBe("running");

    // Next refresh shifts the 2-run window past run-1 -> reconciliation must fetch run-1 and update it to succeeded.
    vi.mocked(activityApi.recentRunsForIssue).mockResolvedValueOnce([
      makeRun("run-4", "succeeded"),
      makeRun("run-3", "succeeded"),
    ]);
    vi.mocked(activityApi.runsByIdsForIssue).mockResolvedValueOnce([
      makeRun("run-4", "succeeded"),
      makeRun("run-3", "succeeded"),
      makeRun("run-2", "succeeded"),
      makeRun("run-1", "succeeded"),
    ]);
    await queryClient.fetchQuery({
      queryKey: key,
      queryFn: () => fetchRecentIssueRunWindow(queryClient, "issue-3", { conversationMode: true }),
      staleTime: 0,
    });

    expect(activityApi.runsByIdsForIssue).toHaveBeenCalledWith("issue-3", ["run-2", "run-1", "run-4", "run-3"]);
    const updated = queryClient.getQueryData<ReturnType<typeof buildRecentIssueRunWindow>>(key);
    expect(updated?.omittedRecentRuns?.find((run) => run.runId === "run-1")?.status).toBe("succeeded");
  });

  it("reuses a fresh recent-run window across UUID and identifier aliases without refetching", async () => {
    const issueId = "issue-alias-1";
    const identifier = "TSK-404";
    queryClient.setQueryData([...queryKeys.issues.detail(issueId), "core"], {
      id: issueId,
      identifier,
    });
    const run1 = makeRun("run-1", "succeeded");
    vi.mocked(activityApi.recentRunsForIssue).mockResolvedValueOnce([run1]);

    await queryClient.fetchQuery({
      queryKey: recentIssueRunWindowQueryKey(issueId),
      queryFn: () => fetchRecentIssueRunWindow(queryClient, issueId, { conversationMode: true }),
    });
    expect(activityApi.recentRunsForIssue).toHaveBeenCalledTimes(1);

    const aliasResult = await queryClient.fetchQuery({
      queryKey: recentIssueRunWindowQueryKey(identifier),
      queryFn: () => fetchRecentIssueRunWindow(queryClient, identifier, { conversationMode: true }),
    });
    expect(aliasResult.runs).toEqual([run1]);
    expect(activityApi.recentRunsForIssue).toHaveBeenCalledTimes(1);
    expect(activityApi.runsByIdsForIssue).not.toHaveBeenCalled();
  });

  it("coalesces concurrent raw recent-run reads across aliases while preserving each caller's watched-run reconciliation", async () => {
    const issueId = "issue-overlap-1";
    const identifier = "TSK-505";
    queryClient.setQueryData([...queryKeys.issues.detail(issueId), "core"], {
      id: issueId,
      identifier,
    });
    const watchedRunning = makeRun("run-1", "running");
    const newerRun = makeRun("run-4", "succeeded");
    const olderRecent = makeRun("run-3", "succeeded");
    queryClient.setQueryData(
      recentIssueRunWindowQueryKey(identifier),
      { runs: [watchedRunning], hasEarlierRuns: false },
      { updatedAt: 1 },
    );

    let resolveRecent!: (value: RunForIssue[]) => void;
    vi.mocked(activityApi.recentRunsForIssue).mockImplementation(
      () => new Promise((resolve) => {
        resolveRecent = resolve;
      }),
    );
    vi.mocked(activityApi.runsByIdsForIssue).mockResolvedValueOnce([
      newerRun,
      olderRecent,
      makeRun("run-1", "succeeded"),
    ]);

    const coldUuidPromise = fetchRecentIssueRunWindow(queryClient, issueId, { conversationMode: true });
    const identRefreshPromise = fetchRecentIssueRunWindow(queryClient, identifier, { conversationMode: true });

    resolveRecent([newerRun, olderRecent]);
    const [coldWindow, refreshedWindow] = await Promise.all([coldUuidPromise, identRefreshPromise]);

    expect(activityApi.recentRunsForIssue).toHaveBeenCalledTimes(1);
    expect(activityApi.runsByIdsForIssue).toHaveBeenCalledWith(identifier, ["run-1", "run-4", "run-3"]);
    expect(coldWindow.runs.map((run) => run.runId)).toEqual(["run-4"]);
    expect(refreshedWindow.runs.map((run) => run.runId)).toEqual(["run-1", "run-4"]);
    expect(refreshedWindow.runs.find((run) => run.runId === "run-1")?.status).toBe("succeeded");
  });

  it("reuses a fresh recent-activity list across UUID and identifier aliases without refetching", async () => {
    const issueId = "issue-activity-alias-1";
    const identifier = "TSK-606";
    queryClient.setQueryData([...queryKeys.issues.detail(issueId), "core"], {
      id: issueId,
      identifier,
    });
    const events = [{ id: "evt-1" }] as never;
    vi.mocked(activityApi.recentForIssue).mockResolvedValueOnce(events);

    await queryClient.fetchQuery({
      queryKey: recentIssueActivityQueryKey(issueId),
      queryFn: () => fetchRecentIssueActivity(queryClient, issueId),
    });
    expect(activityApi.recentForIssue).toHaveBeenCalledTimes(1);

    const aliasEvents = await queryClient.fetchQuery({
      queryKey: recentIssueActivityQueryKey(identifier),
      queryFn: () => fetchRecentIssueActivity(queryClient, identifier),
    });
    expect(aliasEvents).toEqual(events);
    expect(activityApi.recentForIssue).toHaveBeenCalledTimes(1);
  });

  it("rejects recent-run reconciliation when the session owner changes while runsByIdsForIssue is pending", async () => {
    const issueId = "issue-reconcile-owner-1";
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-a" } });
    queryClient.setQueryData(
      recentIssueRunWindowQueryKey(issueId),
      { runs: [makeRun("run-1", "running")], hasEarlierRuns: false },
      { updatedAt: 1 },
    );
    vi.mocked(activityApi.recentRunsForIssue).mockResolvedValueOnce([makeRun("run-3", "succeeded")]);
    let markReconcileStarted!: () => void;
    const reconcileStarted = new Promise<void>((resolve) => {
      markReconcileStarted = resolve;
    });
    let resolveReconcile!: (value: RunForIssue[]) => void;
    vi.mocked(activityApi.runsByIdsForIssue).mockImplementationOnce(
      () => {
        markReconcileStarted();
        return new Promise((resolve) => {
          resolveReconcile = resolve;
        });
      },
    );

    const pending = fetchRecentIssueRunWindow(queryClient, issueId, { conversationMode: true });
    await reconcileStarted;

    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-b" } });
    resolveReconcile([makeRun("run-3", "succeeded"), makeRun("run-1", "succeeded")]);

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("recovers on peer abort when joining an in-flight recent-runs read", async () => {
    const issueId = "issue-peer-abort-runs-1";
    const identifier = "TSK-607";
    queryClient.setQueryData([...queryKeys.issues.detail(issueId), "core"], {
      id: issueId,
      identifier,
    });
    const abortError = new DOMException("Aborted", "AbortError");
    let rejectFirst!: (reason: unknown) => void;
    vi.mocked(activityApi.recentRunsForIssue)
      .mockImplementationOnce(
        () => new Promise((_resolve, reject) => {
          rejectFirst = reject;
        }),
      )
      .mockResolvedValueOnce([makeRun("run-9", "succeeded")]);

    const firstController = new AbortController();
    const firstRead = fetchRecentIssueRunWindow(queryClient, issueId, {
      conversationMode: true,
      signal: firstController.signal,
    });
    const joinedRead = fetchRecentIssueRunWindow(queryClient, identifier, { conversationMode: true });

    firstController.abort();
    rejectFirst(abortError);

    await expect(firstRead).rejects.toMatchObject({ name: "AbortError" });
    const recovered = await joinedRead;
    expect(recovered.runs.map((run) => run.runId)).toEqual(["run-9"]);
    expect(activityApi.recentRunsForIssue).toHaveBeenCalledTimes(2);
  });

  it("sets ISSUE_CHAT_BOOTSTRAP_FRESH_MS staleTime on collapsed thread activity queries", () => {
    const options = getIssueThreadActivityQueryOptions(queryClient, "TSK-701", false, "issue-701");
    expect(options.queryKey).toEqual(recentIssueActivityQueryKey("TSK-701"));
    expect(options.staleTime).toBe(ISSUE_CHAT_BOOTSTRAP_FRESH_MS);
  });

  it("coalesces concurrent recent-activity reads across aliases and preserves true alias updatedAt", async () => {
    const issueId = "issue-activity-dedupe-1";
    const identifier = "TSK-702";
    queryClient.setQueryData([...queryKeys.issues.detail(issueId), "core"], {
      id: issueId,
      identifier,
    });
    const events = [{ id: "evt-10" }] as never;
    let resolveRecent!: (value: never) => void;
    vi.mocked(activityApi.recentForIssue).mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveRecent = resolve;
      }),
    );

    const first = queryClient.fetchQuery({
      queryKey: recentIssueActivityQueryKey(issueId),
      queryFn: () => fetchRecentIssueActivity(queryClient, issueId),
    });
    const second = queryClient.fetchQuery({
      queryKey: recentIssueActivityQueryKey(identifier),
      queryFn: () => fetchRecentIssueActivity(queryClient, identifier),
    });

    resolveRecent(events);
    const [firstEvents, secondEvents] = await Promise.all([first, second]);
    expect(activityApi.recentForIssue).toHaveBeenCalledTimes(1);
    expect(firstEvents).toEqual(events);
    expect(secondEvents).toEqual(events);

    const pastUpdatedAt = Date.now() - 5_000;
    const aliasIssueId = "issue-activity-fresh-2";
    const aliasIdentifier = "TSK-703";
    queryClient.setQueryData(recentIssueActivityQueryKey(aliasIssueId), events, { updatedAt: pastUpdatedAt });
    const reused = await queryClient.fetchQuery({
      queryKey: recentIssueActivityQueryKey(aliasIdentifier),
      queryFn: () => fetchRecentIssueActivity(queryClient, aliasIdentifier, { extraAliases: [aliasIssueId] }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reused).toEqual(events);
    expect(activityApi.recentForIssue).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryState(recentIssueActivityQueryKey(aliasIdentifier))?.dataUpdatedAt).toBe(pastUpdatedAt);
  });

  it("preserves isInvalidated when an inactive invalidation lands before alias updatedAt sync", async () => {
    const events = [{ id: "evt-11" }] as never;
    const pastUpdatedAt = Date.now() - 5_000;
    const issueId = "issue-activity-invalidated-1";
    const identifier = "TSK-704";
    queryClient.setQueryData(recentIssueActivityQueryKey(issueId), events, { updatedAt: pastUpdatedAt });

    await queryClient.fetchQuery({
      queryKey: recentIssueActivityQueryKey(identifier),
      queryFn: () => fetchRecentIssueActivity(queryClient, identifier, { extraAliases: [issueId] }),
    });
    await queryClient.invalidateQueries({
      queryKey: recentIssueActivityQueryKey(identifier),
      refetchType: "inactive",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const state = queryClient.getQueryState(recentIssueActivityQueryKey(identifier));
    expect(state?.isInvalidated).toBe(true);
    expect(state?.dataUpdatedAt).not.toBe(pastUpdatedAt);
  });
});

const run = (runId: string) => ({ runId, status: "succeeded", resultJson: null } as RunForIssue);
afterEach(() => vi.restoreAllMocks());

it("keeps the original bounded window separate from accumulated history", () => {
  const previous = [run("old")];
  const recent = [run("new"), run("prior")];
  const window = buildRecentIssueRunWindow(recent, previous);
  expect(window.runs.map(item => item.runId)).toEqual(["old", "new"]);
  expect(window.recentRuns?.map(item => item.runId)).toEqual(["new", "prior"]);
  expect(window.earlierRun?.runId).toBe("prior");
  expect(buildRecentIssueRunWindow([run("a"), run("b"), run("c")], previous, false, null, null).recentRuns).toBeUndefined();
  expect(buildRecentIssueRunWindow([run("a"), run("b"), run("c")], previous).recentRuns).toBeUndefined();
});

it.each(["11111111-1111-4111-8111-111111111111", "TEST-7"])("keeps the recent answer beside reconciled history for %s", async (ref) => {
  const client = new QueryClient();
  const old = { ...run("old"), status: "running" };
  client.setQueryData(recentIssueRunWindowQueryKey(ref), { runs: [old], recentRuns: [old], hasEarlierRuns: false });
  const recent = vi.spyOn(activityApi, "recentRunsForIssue").mockResolvedValueOnce([run("new"), run("prior")]).mockResolvedValueOnce([run("next"), run("new")]);
  const full = vi.spyOn(activityApi, "runsForIssue").mockResolvedValue([run("new"), run("prior"), run("old")]);
  const reconciled = await fetchRecentIssueRunWindow(client, ref);
  expect(reconciled.recentRuns).toEqual([run("new"), run("prior")]);
  expect(reconciled.runs.map(item => item.runId)).toEqual(["old", "new"]);
  expect(full).toHaveBeenCalledWith(ref);
  client.setQueryData(recentIssueRunWindowQueryKey(ref), reconciled);
  const next = await fetchRecentIssueRunWindow(client, ref);
  expect(next.recentRuns).toEqual([run("next"), run("new")]);
  expect(recent).toHaveBeenCalledTimes(2);
  client.clear();
});

it("keeps the recent answer after a conversation reconciles watched runs by id", async () => {
  const client = new QueryClient();
  const old = { ...run("old"), status: "running" };
  client.setQueryData(recentIssueRunWindowQueryKey("TEST-8"), { runs: [old], recentRuns: [old], hasEarlierRuns: false });
  vi.spyOn(activityApi, "recentRunsForIssue").mockResolvedValue([run("new")]);
  const byIds = vi.spyOn(activityApi, "runsByIdsForIssue").mockResolvedValue([run("old"), run("new")]);
  const window = await fetchRecentIssueRunWindow(client, "TEST-8", { conversationMode: true });
  expect(byIds).toHaveBeenCalledWith("TEST-8", ["old", "new"]);
  expect(window.recentRuns).toEqual([run("new")]);
  client.clear();
});
