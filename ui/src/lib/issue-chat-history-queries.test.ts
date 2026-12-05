import { afterEach, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { activityApi } from "@/api/activity";
import { buildRecentIssueRunWindow, fetchRecentIssueRunWindow, recentIssueRunWindowQueryKey } from "./issue-chat-history-queries";
import type { RunForIssue } from "@/api/activity";

const run = (runId: string) => ({ runId, status: "succeeded", resultJson: null } as RunForIssue);
afterEach(() => vi.restoreAllMocks());

it("keeps the original bounded window separate from accumulated history", () => {
  const previous = [run("old")];
  const recent = [run("new"), run("prior")];
  const window = buildRecentIssueRunWindow(recent, previous);
  expect(window.runs.map(item => item.runId)).toEqual(["old", "new"]);
  expect(window.recentRuns?.map(item => item.runId)).toEqual(["new", "prior"]);
  expect(window.earlierRun?.runId).toBe("prior");
  expect(buildRecentIssueRunWindow([run("a"), run("b"), run("c")], previous, false, null, false).recentRuns).toBeUndefined();
  expect(buildRecentIssueRunWindow([run("a"), run("b"), run("c")], previous).recentRuns).toBeUndefined();
});

it.each(["11111111-1111-4111-8111-111111111111", "TEST-7"])("drops the bounded window after reconciliation and restores it after the next recent read for %s", async (ref) => {
  const client = new QueryClient();
  const old = { ...run("old"), status: "running" };
  client.setQueryData(recentIssueRunWindowQueryKey(ref), { runs: [old], recentRuns: [old], hasEarlierRuns: false });
  const recent = vi.spyOn(activityApi, "recentRunsForIssue").mockResolvedValueOnce([run("new"), run("prior")]).mockResolvedValueOnce([run("next"), run("new")]);
  const full = vi.spyOn(activityApi, "runsForIssue").mockResolvedValue([run("new"), run("prior"), run("old")]);
  const reconciled = await fetchRecentIssueRunWindow(client, ref);
  expect(reconciled.recentRuns).toBeUndefined();
  expect(full).toHaveBeenCalledWith(ref);
  client.setQueryData(recentIssueRunWindowQueryKey(ref), reconciled);
  const next = await fetchRecentIssueRunWindow(client, ref);
  expect(next.recentRuns).toEqual([run("next"), run("new")]);
  expect(recent).toHaveBeenCalledTimes(2);
  client.clear();
});
