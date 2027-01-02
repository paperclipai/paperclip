import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockApi = vi.hoisted(() => ({
  get: vi.fn(),
}));

vi.mock("./client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client")>()),
  api: mockApi,
}));

import { ApiError } from "./client";
import { ISSUE_LIST_REQUEST_TIMEOUT_MS } from "./issue-list-queue";
import { issuesApi } from "./issues";

describe("issue list concurrency limiting", () => {
  let fakeNow = Date.UTC(2026, 11, 26, 12, 0, 0);

  beforeEach(() => {
    fakeNow += 120_000;
    vi.useFakeTimers();
    vi.setSystemTime(fakeNow);
    mockApi.get.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("caps concurrent issue-list GETs below the server inflight limit when 8 board columns query at once", async () => {
    let inflight = 0;
    let maxInflight = 0;
    const resolvers: Array<() => void> = [];

    mockApi.get.mockImplementation(
      () =>
        new Promise<unknown[]>((resolve) => {
          inflight += 1;
          maxInflight = Math.max(maxInflight, inflight);
          resolvers.push(() => {
            inflight -= 1;
            resolve([]);
          });
        }),
    );

    const statuses = [
      "backlog",
      "todo",
      "in_progress",
      "in_review",
      "done",
      "blocked",
      "cancelled",
      "monitoring",
    ];
    const pending = Promise.all(
      statuses.map((displayStatus) =>
        issuesApi.listCompact("company-1", {
          projectId: "project-1",
          displayStatus,
          limit: 200,
        }),
      ),
    );

    await Promise.resolve();
    expect(maxInflight).toBeLessThanOrEqual(4);
    expect(mockApi.get).toHaveBeenCalledTimes(4);

    while (resolvers.length > 0) {
      const next = resolvers.shift()!;
      next();
      await Promise.resolve();
      await Promise.resolve();
    }

    await pending;
    expect(mockApi.get).toHaveBeenCalledTimes(8);
    expect(maxInflight).toBeLessThanOrEqual(4);
  });

  it("drops aborted queued requests before calling the API", async () => {
    const resolvers: Array<() => void> = [];
    mockApi.get.mockImplementation(
      () =>
        new Promise<unknown[]>((resolve) => {
          resolvers.push(() => resolve([]));
        }),
    );

    const firstFour = [0, 1, 2, 3].map((i) =>
      issuesApi.list("company-1", { projectId: `project-${i}` }),
    );
    const controller = new AbortController();
    const queued = issuesApi.list(
      "company-1",
      { projectId: "project-aborted" },
      { signal: controller.signal },
    );

    await Promise.resolve();
    expect(mockApi.get).toHaveBeenCalledTimes(4);

    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });

    while (resolvers.length > 0) {
      resolvers.shift()!();
      await Promise.resolve();
    }
    await Promise.all(firstFour);
    expect(mockApi.get).toHaveBeenCalledTimes(4);
  });

  it("preserves Retry-After cooldowns longer than 30 seconds before launching queued requests", async () => {
    let callCount = 0;
    mockApi.get.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.reject(
          new ApiError("Rate limited", 429, { error: "Too many concurrent requests" }, { retryAfterMs: 60_000 }),
        );
      }
      return Promise.resolve([]);
    });

    const p1 = issuesApi.list("company-1", { projectId: "p1" }).catch((err) => err);
    const p2 = issuesApi.list("company-1", { projectId: "p2" });
    const p3 = issuesApi.list("company-1", { projectId: "p3" });
    const p4 = issuesApi.list("company-1", { projectId: "p4" });
    const p5 = issuesApi.list("company-1", { projectId: "p5" });

    const err = await p1;
    expect(err).toBeInstanceOf(ApiError);
    await Promise.all([p2, p3, p4]);
    expect(mockApi.get).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(mockApi.get).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(1);
    await p5;
    expect(mockApi.get).toHaveBeenCalledTimes(5);
  });

  it("aborts stalled active reads at the deadline and releases slots for waiting requests", async () => {
    const signals: AbortSignal[] = [];
    mockApi.get.mockImplementation((_path: string, options?: { signal?: AbortSignal }) => {
      if (options?.signal) signals.push(options.signal);
      if (signals.length <= 4) {
        return new Promise<unknown[]>(() => {});
      }
      return Promise.resolve([{ id: "recovered-task" }]);
    });

    const stalled = [0, 1, 2, 3].map((i) =>
      issuesApi.list("company-1", { projectId: `stalled-${i}` }).catch((err) => err),
    );
    const fifth = issuesApi.list("company-2", { projectId: "other-project" });

    await Promise.resolve();
    expect(mockApi.get).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(ISSUE_LIST_REQUEST_TIMEOUT_MS);
    const stalledErrors = await Promise.all(stalled);
    for (const err of stalledErrors) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(408);
    }
    expect(signals.slice(0, 4).every((signal) => signal.aborted)).toBe(true);

    await expect(fifth).resolves.toEqual([{ id: "recovered-task" }]);
    expect(mockApi.get).toHaveBeenCalledTimes(5);
  });
});
