import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { issuesApi } from "@/api/issues";
import { activityApi } from "@/api/activity";
import { heartbeatsApi } from "@/api/heartbeats";
import { getIssueRecentCommentsQueryOptions } from "./issue-comment-window-query";
import {
  issueCommentInputFactsQueryKey,
  recentIssueActivityQueryKey,
  recentIssueRunWindowQueryKey,
} from "./issue-chat-history-queries";
import {
  fetchIssueDetail,
  getCachedIssueDetail,
  getIssueCoreQueryOptions,
  isColdIssueChat,
  prefetchIssueDetail,
  prefetchIssueDetailForNavigation,
  seedIssueDetailCache,
  seedIssueDetailProjections,
} from "./issueDetailCache";
import { queryKeys } from "./queryKeys";
import { resetIssueChatBootstrapsForTest } from "./issue-chat-bootstrap";

vi.mock("@/api/issues", () => ({
  issuesApi: {
    get: vi.fn(),
    getCore: vi.fn(),
    recentComments: vi.fn(),
    listComments: vi.fn(),
    listInteractions: vi.fn(),
    listAttachments: vi.fn(),
    chatBootstrap: vi.fn(),
  },
}));
vi.mock("@/api/activity", () => ({
  activityApi: { recentForIssue: vi.fn(), recentRunsForIssue: vi.fn(), runsForIssue: vi.fn(), runsByIdsForIssue: vi.fn(), inputFactsForIssue: vi.fn() },
}));
vi.mock("@/api/heartbeats", () => ({
  heartbeatsApi: { liveRunsForIssue: vi.fn(), activeRunForIssue: vi.fn() },
}));

function createIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    identifier: "PAP-1",
    companyId: "company-1",
    projectId: null,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    title: "Fast link target",
    description: null,
    status: "todo",
    priority: "medium",
    reviewPolicy: null,
    assigneeAgentId: null,
    assigneeUserId: null,
    responsibleUserId: null,
    createdByAgentId: null,
    createdByUserId: null,
    issueNumber: 1,
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: new Date("2026-04-11T00:00:00.000Z"),
    updatedAt: new Date("2026-04-11T00:00:00.000Z"),
    labels: [],
    labelIds: [],
    myLastTouchAt: null,
    lastExternalCommentAt: null,
    isUnreadForMe: false,
    ...overrides,
    workMode: overrides.workMode ?? "standard",
  };
}

describe("issueDetailCache", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
        },
      },
    });
    vi.clearAllMocks();
  });

  it("refreshes stale planDocument and workProducts projections when fresh core data arrives", () => {
    const issue = createIssue({
      planDocument: null,
      workProducts: [{ id: "wp-fresh", type: "artifact", title: "Fresh" } as never],
    });
    const planKey = [...queryKeys.issues.documents(issue.id), "plan"];
    const wpKey = queryKeys.issues.workProducts(issue.identifier!);
    queryClient.setQueryData(planKey, null, { updatedAt: 1 });
    queryClient.setQueryData(wpKey, [{ id: "wp-old" }], { updatedAt: 1 });

    seedIssueDetailProjections(queryClient, issue, issue.identifier);

    expect(queryClient.getQueryData(planKey)).toBeNull();
    expect(queryClient.getQueryState(planKey)?.dataUpdatedAt).toBeGreaterThan(1);
    expect(queryClient.getQueryData(wpKey)).toEqual([{ id: "wp-fresh", type: "artifact", title: "Fresh" }]);
    expect(queryClient.getQueryState(wpKey)?.dataUpdatedAt).toBeGreaterThan(1);
  });

  it("seeds and resolves issue detail by both identifier and id", () => {
    const issue = createIssue();

    seedIssueDetailCache(queryClient, issue, { issueRef: issue.identifier });

    expect(getCachedIssueDetail(queryClient, issue.identifier)).toEqual(issue);
    expect(getCachedIssueDetail(queryClient, issue.id)).toEqual(issue);
    expect(queryClient.getQueryData(queryKeys.issues.detail(issue.identifier!))).toEqual(issue);
    expect(queryClient.getQueryData(queryKeys.issues.detail(issue.id))).toEqual(issue);
  });

  it("prefetches with the provided issue snapshot without forcing a fresh fetch", async () => {
    const issue = createIssue();

    await prefetchIssueDetail(queryClient, issue.identifier!, { issue });

    expect(getCachedIssueDetail(queryClient, issue.identifier)).toEqual(issue);
    expect(getCachedIssueDetail(queryClient, issue.id)).toEqual(issue);
    expect(issuesApi.get).not.toHaveBeenCalled();
  });

  it("does not seed partial issue snapshots during prefetch", async () => {
    const issue = createIssue();
    const partialIssue = {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      status: issue.status,
      priority: issue.priority,
    } as Issue;
    vi.mocked(issuesApi.get).mockResolvedValue(issue);

    await prefetchIssueDetail(queryClient, issue.identifier!, { issue: partialIssue });

    expect(issuesApi.get).toHaveBeenCalledWith(issue.identifier);
    expect(getCachedIssueDetail(queryClient, issue.identifier)).toEqual(issue);
  });

  it("does not write partial issue snapshots into the detail cache", () => {
    const issue = createIssue();
    const partialIssue = {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      status: issue.status,
      priority: issue.priority,
    } as Issue;

    seedIssueDetailCache(queryClient, partialIssue, { issueRef: issue.identifier });

    expect(queryClient.getQueryData(queryKeys.issues.detail(issue.identifier!))).toBeUndefined();
    expect(getCachedIssueDetail(queryClient, issue.identifier)).toBeUndefined();
  });

  it("hydrates both cache aliases from a fetched issue detail response", async () => {
    const issue = createIssue();
    vi.mocked(issuesApi.get).mockResolvedValue(issue);

    const result = await fetchIssueDetail(queryClient, issue.identifier!);

    expect(result).toEqual(issue);
    expect(queryClient.getQueryData(queryKeys.issues.detail(issue.identifier!))).toEqual(issue);
    expect(queryClient.getQueryData(queryKeys.issues.detail(issue.id))).toEqual(issue);
  });
});


describe("task navigation prefetch", () => {
  it("warms the compact task and recent exchange used by the default surface", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const issue = createIssue();
    const recent = { comments: [], latestCommentId: null, oldestCommentId: null, hasMore: false };
    vi.mocked(issuesApi.getCore).mockResolvedValue(issue);
    vi.mocked(issuesApi.recentComments).mockResolvedValue(recent);
    vi.mocked(issuesApi.get).mockResolvedValue(issue);
    vi.mocked(issuesApi.listComments).mockResolvedValue([]);
    vi.clearAllMocks();
    try {
      await prefetchIssueDetailForNavigation(client, issue.identifier!);
      expect(client.getQueryData([...queryKeys.issues.detail(issue.identifier!), "core"])).toEqual(issue);
      expect(client.getQueryData([...queryKeys.issues.comments(issue.identifier!), "recent"])).toEqual(recent);
      expect(issuesApi.get).not.toHaveBeenCalled();
      expect(issuesApi.listComments).not.toHaveBeenCalled();
    } finally { client.clear(); }
  });

  it("retains full-history prefetch for an already expanded task", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const issue = createIssue();
    client.setQueryData(["issues", "history-expanded", issue.identifier!], true);
    vi.mocked(issuesApi.get).mockResolvedValue(issue);
    vi.mocked(issuesApi.listComments).mockResolvedValue([]);
    try {
      await prefetchIssueDetailForNavigation(client, issue.identifier!);
      expect(client.getQueryData(queryKeys.issues.detail(issue.identifier!))).toEqual(issue);
      expect(client.getQueryData(queryKeys.issues.comments(issue.identifier!))).toMatchObject({ pages: [[]] });
    } finally { client.clear(); }
  });

  describe("chat history for a likely open", () => {
    const run = (runId: string, status: string) => ({ runId, status, agentId: "agent-1", adapterType: "codex_local", createdAt: "2026-11-09T00:00:00Z" });
    function mockHistoryReads() {
      const issue = createIssue();
      vi.mocked(issuesApi.getCore).mockResolvedValue(issue);
      vi.mocked(issuesApi.recentComments).mockResolvedValue({ comments: [], latestCommentId: null, oldestCommentId: null, hasMore: false });
      vi.mocked(activityApi.recentForIssue).mockResolvedValue([{ id: "event-1" }] as never);
      vi.mocked(activityApi.recentRunsForIssue).mockResolvedValue([run("run-2", "failed"), run("run-1", "succeeded")] as never);
      vi.mocked(issuesApi.listInteractions).mockResolvedValue([]);
      vi.mocked(issuesApi.listAttachments).mockResolvedValue([]);
      vi.mocked(heartbeatsApi.liveRunsForIssue).mockResolvedValue([]);
      vi.mocked(heartbeatsApi.activeRunForIssue).mockResolvedValue(null);
      resetIssueChatBootstrapsForTest();
      return issue;
    }
    /** A task opened before has all five chat-history reads cached in-session; they refresh one by one. */
    const seenBefore = (client: QueryClient, ref: string) => {
      client.setQueryData(recentIssueActivityQueryKey(ref), [], { updatedAt: 1 });
      client.setQueryData(recentIssueRunWindowQueryKey(ref), { runs: [], hasEarlierRuns: false }, { updatedAt: 1 });
      client.setQueryData(queryKeys.issues.interactions(ref), [], { updatedAt: 1 });
      client.setQueryData(queryKeys.issues.attachments(ref), [], { updatedAt: 1 });
      client.setQueryData(queryKeys.issues.liveRuns(ref), [], { updatedAt: 1 });
    };

    it("warms a task with no chat history cached in one bootstrap request", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = mockHistoryReads();
      const ref = issue.identifier!;
      const recentComments = { comments: [], latestCommentId: null, oldestCommentId: null, hasMore: false };
      vi.mocked(issuesApi.chatBootstrap).mockResolvedValue({ items: [{
        ref, issue, recentComments, commentInputFacts: [], recentActivity: [{ id: "event-1" }] as never,
        recentRuns: [run("run-2", "failed"), run("run-1", "succeeded")] as never,
        interactions: [], attachments: [], liveRuns: [], activeRun: null,
      }] });
      try {
        await prefetchIssueDetailForNavigation(client, ref, { issue, history: true });
        expect(issuesApi.chatBootstrap).toHaveBeenCalledWith(issue.companyId, [ref]);
        expect(client.getQueryData(recentIssueActivityQueryKey(ref))).toEqual([{ id: "event-1" }]);
        expect(client.getQueryData(recentIssueRunWindowQueryKey(ref))).toEqual({
          runs: [run("run-2", "failed")],
          recentRuns: [run("run-2", "failed"), run("run-1", "succeeded")],
          omittedRecentRuns: [run("run-1", "succeeded")],
          hasEarlierRuns: true,
          earlierRun: { runId: "run-1", status: "succeeded" },
        });
        expect(client.getQueryData(queryKeys.issues.liveRuns(ref))).toEqual([]);
        expect(client.getQueryData([...queryKeys.issues.comments(ref), "recent"])).toEqual(recentComments);
        // Both the core header read and recent-comments share the in-flight bootstrap.
        expect(issuesApi.recentComments).not.toHaveBeenCalled();
        expect(issuesApi.getCore).not.toHaveBeenCalled();
        for (const read of [activityApi.recentForIssue, activityApi.recentRunsForIssue, issuesApi.listInteractions, heartbeatsApi.liveRunsForIssue]) {
          expect(read).not.toHaveBeenCalled();
        }
      } finally { client.clear(); }
    });

    it("falls back to the separate reads when the bootstrap fails", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = mockHistoryReads();
      vi.mocked(issuesApi.chatBootstrap).mockRejectedValue(new Error("busy"));
      try {
        await prefetchIssueDetailForNavigation(client, issue.identifier!, { issue, history: true });
        expect(issuesApi.recentComments).toHaveBeenCalledOnce();
        expect(client.getQueryData(recentIssueActivityQueryKey(issue.identifier!))).toBeUndefined();
      } finally { client.clear(); }
    });

    it("fills every key the compact chat waits on before its first reveal", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = mockHistoryReads();
      const ref = issue.identifier!;
      seenBefore(client, ref);
      try {
        await prefetchIssueDetailForNavigation(client, ref, { issue, history: true });
        expect(client.getQueryData(recentIssueActivityQueryKey(ref))).toEqual([{ id: "event-1" }]);
        // Same window shape the page builds: the latest run, plus evidence of earlier runs.
        expect(client.getQueryData(recentIssueRunWindowQueryKey(ref))).toEqual({
          runs: [run("run-2", "failed")],
          recentRuns: [run("run-2", "failed"), run("run-1", "succeeded")],
          omittedRecentRuns: [run("run-1", "succeeded")],
          hasEarlierRuns: true,
          earlierRun: { runId: "run-1", status: "succeeded" },
        });
        expect(client.getQueryData(queryKeys.issues.interactions(ref))).toEqual([]);
        expect(client.getQueryData(queryKeys.issues.attachments(ref))).toEqual([]);
        expect(client.getQueryData(queryKeys.issues.liveRuns(ref))).toEqual([]);
        // A task that is not running has no active run for the page to read.
        expect(heartbeatsApi.activeRunForIssue).not.toHaveBeenCalled();
      } finally { client.clear(); }
    });

    it("reads the active run only for running work", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = { ...mockHistoryReads(), status: "in_progress" as const };
      seenBefore(client, issue.identifier!);
      try {
        await prefetchIssueDetailForNavigation(client, issue.identifier!, { issue, history: true });
        expect(heartbeatsApi.activeRunForIssue).toHaveBeenCalledWith(issue.identifier, { signal: expect.any(AbortSignal) });
        expect(client.getQueryData(queryKeys.issues.activeRun(issue.identifier!))).toBeNull();
      } finally { client.clear(); }
    });

    it("warms the input facts of the recent comments under the chat's batch keys", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = mockHistoryReads();
      const ref = issue.identifier!;
      const comment = (id: string) => ({ id, body: id, createdAt: "2026-11-09T00:00:00Z" });
      vi.mocked(issuesApi.recentComments).mockResolvedValue({
        comments: [comment("comment-b"), comment("comment-a")],
        latestCommentId: "comment-b", oldestCommentId: "comment-a", hasMore: false,
      } as never);
      vi.mocked(activityApi.inputFactsForIssue).mockResolvedValue([{ id: "input-1" }] as never);
      seenBefore(client, ref);
      try {
        await prefetchIssueDetailForNavigation(client, ref, { issue, history: true });
        // The same ids, order and keys that the chat's useIssueIdBatches reads.
        expect(activityApi.inputFactsForIssue).toHaveBeenCalledWith(ref, ["comment-a", "comment-b"]);
        const key = issueCommentInputFactsQueryKey(ref);
        expect(client.getQueryData([...key, "batch-ids"])).toEqual([["comment-a", "comment-b"]]);
        expect(client.getQueryData([...key, "batch", ["comment-a", "comment-b"]])).toEqual([{ id: "input-1" }]);
      } finally { client.clear(); }
    });

    it("reconciles a watched agent conversation's runs by id, not by reading every run", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = { ...mockHistoryReads(), conversationAgentId: "agent-1" };
      const ref = issue.identifier!;
      // A task opened earlier has all five history keys cached, and a watched run left the recent window.
      seenBefore(client, ref);
      client.setQueryData(recentIssueRunWindowQueryKey(ref), { runs: [run("run-0", "running")], hasEarlierRuns: false });
      client.getQueryCache().find({ queryKey: recentIssueRunWindowQueryKey(ref) })!.invalidate();
      vi.mocked(activityApi.runsByIdsForIssue).mockResolvedValue([run("run-2", "failed"), run("run-0", "succeeded")] as never);
      try {
        await prefetchIssueDetailForNavigation(client, ref, { issue, history: true });
        expect(activityApi.runsByIdsForIssue).toHaveBeenCalledWith(ref, ["run-0", "run-2", "run-1"], { signal: expect.any(AbortSignal) });
        expect(activityApi.runsForIssue).not.toHaveBeenCalled();
      } finally { client.clear(); }
    });

    it("bootstraps a partially cached task in one request instead of fanning out per-key prefetch reads", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = mockHistoryReads();
      const ref = issue.identifier!;
      const recentComments = { comments: [], latestCommentId: null, oldestCommentId: null, hasMore: false };
      // Only 1 of 5 history keys is cached (e.g. after classic-history mode).
      client.setQueryData(recentIssueActivityQueryKey(ref), [{ id: "event-old" }], { updatedAt: 1 });
      vi.mocked(issuesApi.chatBootstrap).mockResolvedValue({ items: [{
        ref, issue, recentComments, commentInputFacts: [], recentActivity: [{ id: "event-1" }] as never,
        recentRuns: [run("run-2", "failed"), run("run-1", "succeeded")] as never,
        interactions: [], attachments: [], liveRuns: [], activeRun: null,
      }] });
      try {
        await prefetchIssueDetailForNavigation(client, ref, { issue, history: true });
        expect(issuesApi.chatBootstrap).toHaveBeenCalledWith(issue.companyId, [ref]);
        expect(activityApi.recentRunsForIssue).not.toHaveBeenCalled();
        expect(issuesApi.listInteractions).not.toHaveBeenCalled();
        expect(heartbeatsApi.liveRunsForIssue).not.toHaveBeenCalled();
      } finally { client.clear(); }
    });

    it("keeps a pointer passing over a row to the issue and recent comments", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = mockHistoryReads();
      try {
        await prefetchIssueDetailForNavigation(client, issue.identifier!, { issue });
        expect(activityApi.recentForIssue).not.toHaveBeenCalled();
        expect(activityApi.recentRunsForIssue).not.toHaveBeenCalled();
        expect(issuesApi.listInteractions).not.toHaveBeenCalled();
        expect(heartbeatsApi.liveRunsForIssue).not.toHaveBeenCalled();
      } finally { client.clear(); }
    });
  });

  describe("isColdIssueChat", () => {
    it("is true when chat history is absent or only partially cached, and false once all five history keys are verified in-session under any alias", () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = createIssue();
      try {
        expect(isColdIssueChat(client, [issue.id, issue.identifier])).toBe(true);
        // Light warm (core + recent comments only) still counts as cold for chat history.
        client.setQueryData([...queryKeys.issues.detail(issue.identifier!), "core"], issue);
        client.setQueryData([...queryKeys.issues.comments(issue.identifier!), "recent"], {
          comments: [], latestCommentId: null, oldestCommentId: null, hasMore: false,
        });
        expect(isColdIssueChat(client, [issue.id, issue.identifier])).toBe(true);

        // Partial in-session cache (only 2 of 5 history keys) remains cold so chat-bootstrap fills the rest in one request.
        client.setQueryData(recentIssueActivityQueryKey(issue.id), [], { updatedAt: 1 });
        client.setQueryData(queryKeys.issues.liveRuns(issue.id), [], { updatedAt: 1 });
        expect(isColdIssueChat(client, [issue.id, issue.identifier])).toBe(true);

        // Once all five verified in-session chat history keys exist under an alias, avoid redundant chat-bootstrap.
        client.setQueryData(recentIssueRunWindowQueryKey(issue.id), { runs: [], hasEarlierRuns: false }, { updatedAt: 1 });
        client.setQueryData(queryKeys.issues.interactions(issue.id), [], { updatedAt: 1 });
        client.setQueryData(queryKeys.issues.attachments(issue.id), [], { updatedAt: 1 });
        expect(isColdIssueChat(client, [issue.id, issue.identifier])).toBe(false);
        expect(isColdIssueChat(client, [issue.identifier, issue.id])).toBe(false);

        void client.invalidateQueries({ queryKey: recentIssueActivityQueryKey(issue.id), refetchType: "none" });
        expect(isColdIssueChat(client, [issue.id, issue.identifier])).toBe(false);
      } finally {
        client.clear();
      }
    });
  });

  describe("hover prefetch continuity and core/detail deduplication", () => {
    it("does not abort in-flight hover prefetches on observer churn and mirrors recent comments across identifier and UUID", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = createIssue({ id: "issue-hover-1", identifier: "TSK-42" });
      const recent = { comments: [], latestCommentId: null, oldestCommentId: null, hasMore: false };
      let coreSignal: AbortSignal | undefined;
      let commentsSignal: AbortSignal | undefined;
      let resolveCore!: (value: Issue) => void;
      let resolveComments!: (value: typeof recent) => void;

      vi.mocked(issuesApi.getCore).mockImplementation((_ref, options) => {
        coreSignal = options?.signal;
        return new Promise((resolve) => {
          resolveCore = resolve;
        });
      });
      vi.mocked(issuesApi.recentComments).mockImplementation((_ref, options) => {
        commentsSignal = options?.signal;
        return new Promise((resolve) => {
          resolveComments = resolve;
        });
      });

      try {
        const prefetchPromise = prefetchIssueDetailForNavigation(client, issue.identifier!, {
          issue: { ...issue, listProjection: "rows" } as Issue,
          history: false,
        });
        await Promise.resolve();

        const coreKey = [...queryKeys.issues.detail(issue.identifier!), "core"] as const;
        const commentsKey = [...queryKeys.issues.comments(issue.identifier!), "recent"] as const;
        const coreQuery = client.getQueryCache().find({ queryKey: coreKey });
        const commentsQuery = client.getQueryCache().find({ queryKey: commentsKey });
        expect(coreQuery?.state.fetchStatus).toBe("fetching");
        expect(commentsQuery?.state.fetchStatus).toBe("fetching");

        const coreObserver = new QueryObserver(client, getIssueCoreQueryOptions(client, issue.identifier!));
        const commentsObserver = new QueryObserver(client, getIssueRecentCommentsQueryOptions(client, issue.identifier!));
        const unsubscribeCore = coreObserver.subscribe(() => undefined);
        const unsubscribeComments = commentsObserver.subscribe(() => undefined);
        unsubscribeCore();
        unsubscribeComments();

        expect(coreSignal?.aborted).toBe(false);
        expect(commentsSignal?.aborted).toBe(false);

        const destinationCore = client.fetchQuery(getIssueCoreQueryOptions(client, issue.identifier!));
        const destinationComments = client.fetchQuery(getIssueRecentCommentsQueryOptions(client, issue.identifier!));

        resolveCore(issue);
        resolveComments(recent);
        const [resolvedCore, resolvedComments] = await Promise.all([
          destinationCore,
          destinationComments,
          prefetchPromise,
        ]);

        expect(resolvedCore).toEqual(issue);
        expect(resolvedComments).toEqual(recent);
        expect(issuesApi.getCore).toHaveBeenCalledTimes(1);
        expect(issuesApi.recentComments).toHaveBeenCalledTimes(1);
        expect(client.getQueryData([...queryKeys.issues.detail(issue.id), "core"])).toEqual(issue);
        expect(client.getQueryData([...queryKeys.issues.comments(issue.id), "recent"])).toEqual(recent);

        await prefetchIssueDetailForNavigation(client, issue.id, {
          issue: { ...issue, listProjection: "rows" } as Issue,
          history: false,
        });
        expect(issuesApi.getCore).toHaveBeenCalledTimes(1);
        expect(issuesApi.recentComments).toHaveBeenCalledTimes(1);
      } finally {
        client.clear();
      }
    });

    it("preserves an existing expanded recent-comments window when another alias holds a fresher smaller window", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = createIssue({ id: "issue-expanded-1", identifier: "TSK-55" });
      const comment = (id: string, createdAt: string) => ({ id, issueId: issue.id, body: id, createdAt });
      const expandedWindow = {
        comments: [
          comment("c-1", "2026-04-01T10:00:00.000Z"),
          comment("c-2", "2026-04-01T10:01:00.000Z"),
          comment("c-3", "2026-04-01T10:02:00.000Z"),
        ],
        oldestCommentId: "c-1",
        latestCommentId: "c-3",
        hasMore: true,
      };
      const smallerWindow = {
        comments: [comment("c-3", "2026-04-01T10:02:00.000Z")],
        oldestCommentId: "c-3",
        latestCommentId: "c-3",
        hasMore: true,
      };
      const identRecentKey = [...queryKeys.issues.comments(issue.identifier!), "recent"] as const;
      const idRecentKey = [...queryKeys.issues.comments(issue.id), "recent"] as const;
      client.setQueryData(identRecentKey, expandedWindow, { updatedAt: 1 });
      client.setQueryData(idRecentKey, smallerWindow, { updatedAt: Date.now() });
      vi.mocked(issuesApi.getCore).mockResolvedValue(issue);
      vi.mocked(issuesApi.recentComments).mockResolvedValue(smallerWindow as never);

      try {
        await prefetchIssueDetailForNavigation(client, issue.identifier!, {
          issue: { ...issue, listProjection: "rows" } as Issue,
          history: false,
        });

        expect(issuesApi.recentComments).toHaveBeenCalledTimes(1);
        const updated = client.getQueryData<typeof expandedWindow>(identRecentKey);
        expect(updated?.comments.map((item) => item.id)).toEqual(["c-1", "c-2", "c-3"]);
      } finally {
        client.clear();
      }
    });

    it("reuses fresh fetched full detail for core reads across UUID and identifier without calling getCore", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = createIssue({
        id: "issue-detail-dedupe-1",
        identifier: "TSK-101",
        description: "Full detail description",
      });
      vi.mocked(issuesApi.get).mockResolvedValue(issue);

      try {
        await fetchIssueDetail(client, issue.id);
        expect(issuesApi.get).toHaveBeenCalledTimes(1);

        const coreByUuid = await client.fetchQuery(getIssueCoreQueryOptions(client, issue.id));
        const coreByIdentifier = await client.fetchQuery(getIssueCoreQueryOptions(client, issue.identifier!));

        expect(coreByUuid).toEqual(issue);
        expect(coreByIdentifier).toEqual(issue);
        expect(issuesApi.getCore).not.toHaveBeenCalled();
      } finally {
        client.clear();
      }
    });

    it("joins an in-flight full detail fetch from getIssueCoreQueryOptions without firing a concurrent getCore", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = createIssue({
        id: "issue-inflight-1",
        identifier: "TSK-202",
        description: "In-flight detail",
      });
      let resolveDetail!: (value: Issue) => void;
      vi.mocked(issuesApi.get).mockImplementation(
        () => new Promise((resolve) => {
          resolveDetail = resolve;
        }),
      );

      try {
        const detailPromise = fetchIssueDetail(client, issue.id);
        const corePromise = client.fetchQuery(getIssueCoreQueryOptions(client, issue.id));

        resolveDetail(issue);
        const [detailResult, coreResult] = await Promise.all([detailPromise, corePromise]);

        expect(detailResult).toEqual(issue);
        expect(coreResult).toEqual(issue);
        expect(issuesApi.get).toHaveBeenCalledTimes(1);
        expect(issuesApi.getCore).not.toHaveBeenCalled();
      } finally {
        client.clear();
      }
    });

    it("refreshes stale core entries when fetchIssueDetail completes", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const stale = createIssue({ id: "issue-stale-1", identifier: "TSK-303", title: "Old title" });
      const fresh = createIssue({ id: "issue-stale-1", identifier: "TSK-303", title: "Fresh title" });
      const idCoreKey = [...queryKeys.issues.detail(stale.id), "core"] as const;
      const identCoreKey = [...queryKeys.issues.detail(stale.identifier!), "core"] as const;
      client.setQueryData(idCoreKey, stale, { updatedAt: 1 });
      client.setQueryData(identCoreKey, stale, { updatedAt: 1 });
      vi.mocked(issuesApi.get).mockResolvedValue(fresh);

      try {
        await fetchIssueDetail(client, stale.id);

        expect(client.getQueryData(idCoreKey)).toEqual(fresh);
        expect(client.getQueryData(identCoreKey)).toEqual(fresh);
        expect(client.getQueryState(idCoreKey)?.dataUpdatedAt).toBeGreaterThan(1);
      } finally {
        client.clear();
      }
    });

    it("does not write detached hover prefetch results after sign-out or account switch", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = createIssue({ id: "issue-signout-1", identifier: "TSK-601" });
      const recent = { comments: [], latestCommentId: null, oldestCommentId: null, hasMore: false };
      client.setQueryData(queryKeys.auth.session, { user: { id: "user-a" } });
      let resolveCore!: (value: Issue) => void;
      let resolveComments!: (value: typeof recent) => void;
      vi.mocked(issuesApi.getCore).mockImplementation(
        () => new Promise((resolve) => {
          resolveCore = resolve;
        }),
      );
      vi.mocked(issuesApi.recentComments).mockImplementation(
        () => new Promise((resolve) => {
          resolveComments = resolve;
        }),
      );

      try {
        const prefetchPromise = prefetchIssueDetailForNavigation(client, issue.identifier!, {
          issue: { ...issue, listProjection: "rows" } as Issue,
          history: false,
        });
        await Promise.resolve();

        client.setQueryData(queryKeys.auth.session, null);
        resolveCore(issue);
        resolveComments(recent);
        await prefetchPromise;

        expect(client.getQueryData([...queryKeys.issues.detail(issue.identifier!), "core"])).toBeUndefined();
        expect(client.getQueryData([...queryKeys.issues.detail(issue.id), "core"])).toBeUndefined();
        expect(client.getQueryData([...queryKeys.issues.comments(issue.identifier!), "recent"])).toBeUndefined();
        expect(client.getQueryData([...queryKeys.issues.comments(issue.id), "recent"])).toBeUndefined();
      } finally {
        client.clear();
      }
    });

    it("does not overwrite a newer optimistic core update with an older cached full detail snapshot", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const now = Date.now();
      const olderDetail = createIssue({ id: "issue-opt-1", identifier: "TSK-602", title: "Old title" });
      const optimisticCore = createIssue({ id: "issue-opt-1", identifier: "TSK-602", title: "Optimistic title" });
      const refreshedCore = createIssue({ id: "issue-opt-1", identifier: "TSK-602", title: "Server title" });
      const detailKey = queryKeys.issues.detail(olderDetail.id);
      const identDetailKey = queryKeys.issues.detail(olderDetail.identifier!);
      const coreKey = [...queryKeys.issues.detail(olderDetail.id), "core"] as const;
      vi.mocked(issuesApi.get).mockResolvedValueOnce(olderDetail);
      await fetchIssueDetail(client, olderDetail.id);
      const fetchedDetail = client.getQueryData<Issue>(detailKey)!;
      client.setQueryData(detailKey, fetchedDetail, { updatedAt: now - 40_000 });
      client.setQueryData(identDetailKey, fetchedDetail, { updatedAt: now - 40_000 });
      client.setQueryData(coreKey, optimisticCore, { updatedAt: now - 35_000 });
      vi.mocked(issuesApi.getCore).mockResolvedValue(refreshedCore);

      try {
        const result = await client.fetchQuery(getIssueCoreQueryOptions(client, olderDetail.id));
        expect(issuesApi.getCore).toHaveBeenCalledTimes(1);
        expect(result).toEqual(refreshedCore);
      } finally {
        client.clear();
      }
    });

    it("does not return a list-seeded snapshot from getIssueCoreQueryOptions even when it passes isCompleteIssueSnapshot", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const staleListRow = createIssue({
        id: "issue-list-seed-1",
        identifier: "TSK-604",
        title: "Stale inbox row",
        status: "todo",
      });
      const freshServerCore = createIssue({
        id: "issue-list-seed-1",
        identifier: "TSK-604",
        title: "Fresh server core",
        status: "in_progress",
      });
      const coreKey = [...queryKeys.issues.detail(staleListRow.identifier!), "core"] as const;
      client.setQueryData(coreKey, createIssue({ id: staleListRow.id, identifier: staleListRow.identifier, title: "Warm core" }), {
        updatedAt: 1,
      });
      vi.mocked(issuesApi.getCore).mockResolvedValue(freshServerCore);
      vi.mocked(issuesApi.recentComments).mockResolvedValue({
        comments: [],
        latestCommentId: null,
        oldestCommentId: null,
        hasMore: false,
      });

      try {
        await prefetchIssueDetailForNavigation(client, staleListRow.identifier!, {
          issue: staleListRow,
          history: false,
        });

        expect(issuesApi.getCore).toHaveBeenCalledTimes(1);
        expect(client.getQueryData(coreKey)).toEqual(freshServerCore);

        const readAgain = await client.fetchQuery(getIssueCoreQueryOptions(client, staleListRow.identifier!));
        expect(readAgain).toEqual(freshServerCore);
        expect(issuesApi.getCore).toHaveBeenCalledTimes(2);
      } finally {
        client.clear();
      }
    });

    it("propagates non-abort errors and recovers on peer abort when joining in-flight detail", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = createIssue({ id: "issue-err-1", identifier: "TSK-603" });
      let rejectDetail!: (reason: unknown) => void;
      vi.mocked(issuesApi.get).mockImplementationOnce(
        () => new Promise((_resolve, reject) => {
          rejectDetail = reject;
        }),
      );

      try {
        const detailPromise = fetchIssueDetail(client, issue.id);
        const corePromise = client.fetchQuery(getIssueCoreQueryOptions(client, issue.id));
        const forbidden = new Error("Forbidden");
        rejectDetail(forbidden);

        await expect(detailPromise).rejects.toThrow("Forbidden");
        await expect(corePromise).rejects.toThrow("Forbidden");
        expect(issuesApi.getCore).not.toHaveBeenCalled();

        const abortError = new DOMException("Aborted", "AbortError");
        let rejectPeer!: (reason: unknown) => void;
        vi.mocked(issuesApi.get).mockImplementationOnce(
          () => new Promise((_resolve, reject) => {
            rejectPeer = reject;
          }),
        );
        vi.mocked(issuesApi.getCore).mockResolvedValueOnce(issue);

        const peerController = new AbortController();
        const peerDetail = fetchIssueDetail(client, issue.id, { signal: peerController.signal });
        const joinedCore = client.fetchQuery(getIssueCoreQueryOptions(client, issue.id));
        peerController.abort();
        rejectPeer(abortError);

        await expect(peerDetail).rejects.toMatchObject({ name: "AbortError" });
        await expect(joinedCore).resolves.toEqual(issue);
        expect(issuesApi.getCore).toHaveBeenCalledTimes(1);
      } finally {
        client.clear();
      }
    });

    it("rejects joined detail and core reads without fallback fetches when the session owner changes mid-flight", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const issue = createIssue({ id: "issue-owner-join-1", identifier: "TSK-605" });
      client.setQueryData(queryKeys.auth.session, { user: { id: "user-a" } });
      let resolveDetail!: (value: Issue) => void;
      vi.mocked(issuesApi.get).mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveDetail = resolve;
        }),
      );

      try {
        const firstDetail = fetchIssueDetail(client, issue.id);
        const joinedDetail = fetchIssueDetail(client, issue.id);
        const joinedCore = client.fetchQuery(getIssueCoreQueryOptions(client, issue.id));

        client.setQueryData(queryKeys.auth.session, { user: { id: "user-b" } });
        resolveDetail(issue);

        await expect(firstDetail).rejects.toMatchObject({ name: "AbortError" });
        await expect(joinedDetail).rejects.toMatchObject({ name: "AbortError" });
        await expect(joinedCore).rejects.toMatchObject({ name: "AbortError" });
        expect(issuesApi.get).toHaveBeenCalledTimes(1);
        expect(issuesApi.getCore).not.toHaveBeenCalled();
      } finally {
        client.clear();
      }
    });

    it("falls through to fresh getCore when core is invalidated while a joined detail fetch is pending", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const olderDetail = createIssue({ id: "issue-inv-mid-1", identifier: "TSK-608", title: "Pre-invalidation detail" });
      const freshCore = createIssue({ id: "issue-inv-mid-1", identifier: "TSK-608", title: "Post-invalidation core" });
      const coreKey = [...queryKeys.issues.detail(olderDetail.id), "core"] as const;
      client.setQueryData(coreKey, createIssue({ id: olderDetail.id, identifier: olderDetail.identifier, title: "Old core" }), {
        updatedAt: 1,
      });
      let resolveDetail!: (value: Issue) => void;
      vi.mocked(issuesApi.get).mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveDetail = resolve;
        }),
      );
      vi.mocked(issuesApi.getCore).mockResolvedValueOnce(freshCore);

      try {
        const detailPromise = fetchIssueDetail(client, olderDetail.id);
        const corePromise = client.fetchQuery(getIssueCoreQueryOptions(client, olderDetail.id));

        await client.invalidateQueries({ queryKey: coreKey, refetchType: "none" });
        resolveDetail(olderDetail);

        await detailPromise;
        const result = await corePromise;
        expect(issuesApi.getCore).toHaveBeenCalledTimes(1);
        expect(result).toEqual(freshCore);
      } finally {
        client.clear();
      }
    });

    it("does not overwrite a mid-flight core update with the fallback alias branch after awaiting in-flight detail", async () => {
      vi.clearAllMocks();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const detail = createIssue({ id: "issue-alias-mid-1", identifier: "TSK-609", title: "Older detail" });
      const aliasCore = createIssue({ id: "issue-alias-mid-1", identifier: "TSK-609", title: "Alias core" });
      const liveCore = createIssue({ id: "issue-alias-mid-1", identifier: "TSK-609", title: "Live core update" });
      const freshCore = createIssue({ id: "issue-alias-mid-1", identifier: "TSK-609", title: "Fresh server core" });
      const idCoreKey = [...queryKeys.issues.detail(detail.id), "core"] as const;
      const identCoreKey = [...queryKeys.issues.detail(detail.identifier!), "core"] as const;
      client.setQueryData(identCoreKey, aliasCore, { updatedAt: Date.now() });
      let resolveDetail!: (value: Issue) => void;
      vi.mocked(issuesApi.get).mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveDetail = resolve;
        }),
      );
      vi.mocked(issuesApi.getCore).mockResolvedValueOnce(freshCore);

      try {
        const detailPromise = fetchIssueDetail(client, detail.id);
        const corePromise = client.fetchQuery(getIssueCoreQueryOptions(client, detail.id));

        client.setQueryData(idCoreKey, liveCore, { updatedAt: Date.now() + 5_000 });
        resolveDetail(detail);

        await detailPromise;
        const result = await corePromise;
        expect(issuesApi.getCore).toHaveBeenCalledTimes(1);
        expect(result).toEqual(freshCore);
      } finally {
        client.clear();
      }
    });
  });
});
