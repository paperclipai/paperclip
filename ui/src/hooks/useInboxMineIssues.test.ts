import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
import { inboxMineContextKey, prefetchInboxMineIssues } from "./useInboxMineIssues";

describe("prefetchInboxMineIssues", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("warms both the Mine issue list cache and paired mine-context snapshot", async () => {
    const client = new QueryClient();
    const snapshot = {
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
});
