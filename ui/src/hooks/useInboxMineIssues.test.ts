import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { approvalsApi } from "@/api/approvals";
import { ApiError } from "@/api/client";
import { inboxDismissalsApi } from "@/api/inboxDismissals";
import { issuesApi } from "@/api/issues";
import { EARLY_MINE_BOOTSTRAP_GLOBAL } from "@/lib/issue-detail-preload-events";
import { queryKeys } from "@/lib/queryKeys";
import { inboxMineContextKey, prefetchInboxMineIssues } from "./useInboxMineIssues";

describe("prefetchInboxMineIssues", () => {
  afterEach(() => {
    if (typeof window !== "undefined") {
      delete (window as unknown as Record<string, unknown>)[EARLY_MINE_BOOTSTRAP_GLOBAL];
    }
    vi.restoreAllMocks();
  });

  it("warms both the Mine issue list cache and paired mine-context snapshot", async () => {
    const client = new QueryClient();
    const snapshot = {
      companyId: "company-1",
      userId: "user-1",
      issues: [{ id: "issue-1", title: "Mine task" }],
      contextIssues: [{ id: "parent-1", title: "Parent task" }],
      failureRuns: [],
      failureIssueIds: [],
    };
    const spy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue(snapshot as never);

    await prefetchInboxMineIssues(client, "company-1", "user-1");

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("company-1", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(client.getQueryData(queryKeys.issues.listMineByMeIndex("company-1", "user-1"))).toEqual(snapshot.issues);
    expect(client.getQueryData(inboxMineContextKey("company-1", "user-1"))).toEqual(snapshot);

    // Within staleTime, a second hover/intent does not duplicate the network request.
    await prefetchInboxMineIssues(client, "company-1", "user-1");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("falls back to the cached auth session userId and no-ops when company or user is missing", async () => {
    const client = new QueryClient();
    const spy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue({
      companyId: "company-1",
      userId: "session-user",
      issues: [],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    } as never);

    await prefetchInboxMineIssues(client, null, "session-user");
    await prefetchInboxMineIssues(client, "company-1");
    expect(spy).not.toHaveBeenCalled();

    client.setQueryData(queryKeys.auth.session, { user: { id: "session-user" } });
    await prefetchInboxMineIssues(client, "company-1");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(queryKeys.issues.listMineByMeIndex("company-1", "session-user"))).toEqual([]);
  });

  it("adopts a fresh matching early Mine bootstrap without issuing a duplicate API request", async () => {
    const client = new QueryClient();
    const earlySnapshot = {
      companyId: "company-1",
      userId: "user-1",
      issues: [{ id: "issue-early", title: "Preloaded task" }],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    };
    vi.stubGlobal("window", {
      [EARLY_MINE_BOOTSTRAP_GLOBAL]: {
        prefix: "PAP",
        startedAt: Date.now(),
        promise: Promise.resolve(earlySnapshot),
      },
    });
    const spy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue({
      companyId: "company-1",
      userId: "user-1",
      issues: [],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    } as never);

    try {
      await prefetchInboxMineIssues(client, "company-1", "user-1");
      expect(spy).not.toHaveBeenCalled();
      expect(client.getQueryData(queryKeys.issues.listMineByMeIndex("company-1", "user-1"))).toEqual(earlySnapshot.issues);
      expect(client.getQueryData(inboxMineContextKey("company-1", "user-1"))).toEqual(earlySnapshot);
      expect((window as unknown as Record<string, unknown>)[EARLY_MINE_BOOTSTRAP_GLOBAL]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores stale or mismatched early Mine bootstrap entries and falls back to issuesApi.inboxMine", async () => {
    const client = new QueryClient();
    const fallbackSnapshot = {
      companyId: "company-1",
      userId: "user-1",
      issues: [{ id: "issue-live", title: "Live task" }],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    };
    const spy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue(fallbackSnapshot as never);

    vi.stubGlobal("window", {
      [EARLY_MINE_BOOTSTRAP_GLOBAL]: {
        prefix: "OTHER",
        startedAt: Date.now(),
        promise: Promise.resolve({ ...fallbackSnapshot, companyId: "company-other" }),
      },
    });
    try {
      await prefetchInboxMineIssues(client, "company-1", "user-1");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(client.getQueryData(queryKeys.issues.listMineByMeIndex("company-1", "user-1"))).toEqual(fallbackSnapshot.issues);

      const client2 = new QueryClient();
      (window as unknown as Record<string, unknown>)[EARLY_MINE_BOOTSTRAP_GLOBAL] = {
        prefix: "PAP",
        startedAt: Date.now() - 30_000,
        promise: Promise.resolve({ ...fallbackSnapshot, issues: [{ id: "stale" }] }),
      };
      await prefetchInboxMineIssues(client2, "company-1", "user-1");
      expect(spy).toHaveBeenCalledTimes(2);
      expect(client2.getQueryData(queryKeys.issues.listMineByMeIndex("company-1", "user-1"))).toEqual(fallbackSnapshot.issues);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("discards an in-flight early Mine bootstrap that crosses the freshness limit before resolving", async () => {
    const client = new QueryClient();
    const fallbackSnapshot = {
      companyId: "company-1",
      userId: "user-1",
      issues: [{ id: "issue-fresh-fallback", title: "Fresh fallback task" }],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    };
    const spy = vi.spyOn(issuesApi, "inboxMine").mockResolvedValue(fallbackSnapshot as never);
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    let resolveEarly!: (value: unknown) => void;
    const earlyPromise = new Promise((resolve) => {
      resolveEarly = resolve;
    });
    vi.stubGlobal("window", {
      [EARLY_MINE_BOOTSTRAP_GLOBAL]: {
        prefix: "PAP",
        startedAt: now,
        promise: earlyPromise,
      },
    });

    try {
      const pending = prefetchInboxMineIssues(client, "company-1", "user-1");
      // The entry was consumed while fresh, but crosses the 15s limit before settling.
      now += 15_000;
      resolveEarly({
        ...fallbackSnapshot,
        issues: [{ id: "issue-stale-in-flight", title: "Expired in-flight task" }],
      });
      await pending;

      expect(spy).toHaveBeenCalledTimes(1);
      expect(client.getQueryData(queryKeys.issues.listMineByMeIndex("company-1", "user-1"))).toEqual(fallbackSnapshot.issues);
      expect(client.getQueryData(inboxMineContextKey("company-1", "user-1"))).toEqual(fallbackSnapshot);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("warms Mine auxiliary reveal sources in parallel when includeAuxiliary is enabled", async () => {
    const client = new QueryClient();
    vi.spyOn(issuesApi, "inboxMine").mockResolvedValue({
      companyId: "company-1",
      userId: "user-1",
      issues: [],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    } as never);
    const agentsSpy = vi.spyOn(agentsApi, "list").mockResolvedValue([{ id: "agent-1" }] as never);
    const approvalsSpy = vi.spyOn(approvalsApi, "list").mockResolvedValue([{ id: "approval-1" }] as never);
    const joinSpy = vi.spyOn(accessApi, "listJoinRequests").mockRejectedValue(new ApiError("Forbidden", 403, {}));
    const dismissalsSpy = vi.spyOn(inboxDismissalsApi, "list").mockResolvedValue([{ id: "dismiss-1" }] as never);

    await prefetchInboxMineIssues(client, "company-1", "user-1", { includeAuxiliary: true });
    await vi.waitFor(() => {
      expect(client.getQueryData(queryKeys.agents.list("company-1"))).toEqual([{ id: "agent-1" }]);
      expect(client.getQueryData(queryKeys.approvals.list("company-1"))).toEqual([{ id: "approval-1" }]);
      expect(client.getQueryData(queryKeys.access.joinRequests("company-1"))).toEqual([]);
      expect(client.getQueryData(queryKeys.inboxDismissals("company-1"))).toEqual([{ id: "dismiss-1" }]);
    });
    expect(agentsSpy).toHaveBeenCalledWith("company-1");
    expect(approvalsSpy).toHaveBeenCalledTimes(1);
    expect(joinSpy).toHaveBeenCalledTimes(1);
    expect(dismissalsSpy).toHaveBeenCalledWith("company-1");
  });
});
