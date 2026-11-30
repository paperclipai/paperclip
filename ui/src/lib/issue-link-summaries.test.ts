import { expect, it, vi } from "vitest";
import { ISSUE_SUMMARIES_MAX_IDS } from "@paperclipai/shared";
import { loadIssueLinkSummary } from "./issue-link-summaries";

const mockIssuesApi = vi.hoisted(() => ({ summaries: vi.fn() }));
vi.mock("../api/issues", () => ({ issuesApi: mockIssuesApi }));

it("cancels an abandoned batch and skips the chunks after it", async () => {
  let release!: () => void;
  mockIssuesApi.summaries.mockImplementation((_companyId: string, _refs: string[], { signal }: { signal: AbortSignal }) =>
    new Promise((_resolve, reject) => { release = () => reject(signal.reason); }));
  const controller = new AbortController();
  const loads = Array.from({ length: ISSUE_SUMMARIES_MAX_IDS + 1 }, (_, index) =>
    loadIssueLinkSummary("company-1", `PAP-${index + 1}`, controller.signal).catch(() => "aborted"));
  await vi.waitFor(() => expect(mockIssuesApi.summaries).toHaveBeenCalledTimes(1));

  controller.abort();
  release();

  expect(await Promise.all(loads)).toEqual(Array(ISSUE_SUMMARIES_MAX_IDS + 1).fill("aborted"));
  expect(mockIssuesApi.summaries.mock.calls[0]![2].signal.aborted).toBe(true);
  expect(mockIssuesApi.summaries).toHaveBeenCalledTimes(1);
});

it("answers a ref the endpoint cannot parse without sending it", async () => {
  mockIssuesApi.summaries.mockReset();
  expect(await loadIssueLinkSummary("company-1", "not a task")).toBeNull();
  expect(mockIssuesApi.summaries).not.toHaveBeenCalled();
});
