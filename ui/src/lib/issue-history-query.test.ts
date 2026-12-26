import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockApi = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/api/client", () => ({ api: mockApi }));

import { ISSUE_HISTORY_PAGE_MAX } from "@/api/activity";
import { getIssueActivityQueryOptions } from "./issue-detail-activity-query";
import { fetchIssueRuns, issueHistoryLoadState } from "./issue-history-query";
import { queryKeys } from "./queryKeys";

const rows = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${index}`, runId: `${prefix}-${index}` }));

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

const histories = [
  {
    name: "activity",
    key: queryKeys.issues.activity("PAP-1"),
    options: (queryClient: QueryClient) => getIssueActivityQueryOptions(queryClient, "PAP-1"),
  },
  {
    name: "runs",
    key: queryKeys.issues.runs("PAP-1"),
    options: (queryClient: QueryClient) => ({
      queryKey: queryKeys.issues.runs("PAP-1"),
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchIssueRuns(queryClient, "PAP-1", { signal }),
    }),
  },
];

describe.each(histories)("issue $name history", ({ key, options }) => {
  beforeEach(() => {
    mockApi.get.mockReset();
  });

  it("shows the first page while older pages load", async () => {
    const queryClient = client();
    const first = rows("a", ISSUE_HISTORY_PAGE_MAX);
    const last = rows("b", 2);
    let resolveLast!: (page: unknown) => void;
    mockApi.get.mockResolvedValueOnce(first).mockReturnValueOnce(new Promise((resolve) => { resolveLast = resolve; }));

    const unsubscribe = new QueryObserver(queryClient, options(queryClient) as never).subscribe(() => {});
    await vi.waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(2));

    expect(queryClient.getQueryState(key)).toMatchObject({ data: first, fetchStatus: "fetching", dataUpdatedAt: 0 });
    resolveLast(last);
    await vi.waitFor(() => expect(queryClient.getQueryState(key)?.fetchStatus).toBe("idle"));
    expect(queryClient.getQueryData(key)).toEqual([...first, ...last]);
    expect(queryClient.getQueryState(key)?.dataUpdatedAt).toBeGreaterThan(0);
    unsubscribe();
  });

  it("stays partial and failed through a retry until the full history loads", async () => {
    const queryClient = client();
    const first = rows("a", ISSUE_HISTORY_PAGE_MAX);
    let resolveLast!: (page: unknown) => void;
    mockApi.get
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error("503"))
      .mockResolvedValueOnce(first)
      .mockReturnValueOnce(new Promise((resolve) => { resolveLast = resolve; }));
    const observer = new QueryObserver<unknown[]>(queryClient, options(queryClient) as never);
    const unsubscribe = observer.subscribe(() => {});
    const state = () => issueHistoryLoadState(observer.getCurrentResult());

    await vi.waitFor(() => expect(state()).toEqual({ partial: true, failed: true }));
    void observer.refetch();
    await vi.waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(4));
    expect(state()).toEqual({ partial: true, failed: true });
    resolveLast(rows("b", 1));
    await vi.waitFor(() => expect(state()).toEqual({ partial: false, failed: false }));
    unsubscribe();
  });

  it("keeps the loaded history while a refetch walks its pages", async () => {
    const queryClient = client();
    const loaded = rows("old", ISSUE_HISTORY_PAGE_MAX + 5);
    queryClient.setQueryData(key, loaded);
    let resolveLast!: (page: unknown) => void;
    mockApi.get
      .mockResolvedValueOnce(rows("a", ISSUE_HISTORY_PAGE_MAX))
      .mockReturnValueOnce(new Promise((resolve) => { resolveLast = resolve; }));
    void queryClient.invalidateQueries({ queryKey: key });

    const done = queryClient.fetchQuery(options(queryClient) as never);
    await vi.waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(2));
    expect(queryClient.getQueryData(key)).toBe(loaded);
    resolveLast([]);
    await done;
  });

  it("reports an error and stays stale when an older page fails", async () => {
    const queryClient = client();
    const first = rows("a", ISSUE_HISTORY_PAGE_MAX);
    mockApi.get.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("503"));

    await expect(queryClient.fetchQuery(options(queryClient) as never)).rejects.toThrow("503");
    expect(queryClient.getQueryState(key)).toMatchObject({ data: first, status: "error", dataUpdatedAt: 0 });
  });

  it("stops reading older pages after the last observer leaves", async () => {
    const queryClient = client();
    let leave!: () => void;
    mockApi.get.mockImplementation((_path: string, request?: { signal?: AbortSignal }) => {
      if (mockApi.get.mock.calls.length === 2) leave();
      return request?.signal?.aborted
        ? Promise.reject(request.signal.reason)
        : Promise.resolve(rows(`page-${mockApi.get.mock.calls.length}`, mockApi.get.mock.calls.length < 4 ? ISSUE_HISTORY_PAGE_MAX : 1));
    });

    leave = new QueryObserver(queryClient, options(queryClient) as never).subscribe(() => {});
    await vi.waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(mockApi.get).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryState(key)).toMatchObject({ dataUpdatedAt: 0, fetchStatus: "idle" });
  });
});
