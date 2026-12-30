// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { __liveUpdatesTestUtils } from "./LiveUpdatesProvider";
import { queryKeys } from "../lib/queryKeys";

const COMPANY = "company-1";
const PROJECT_A = "project-a";
const PROJECT_B = "project-b";
const ACTOR = { userId: "user-1", agentId: null };

function task(id: string, projectId: string): Issue {
  return { id, identifier: id.toUpperCase(), title: `Task ${id}`, status: "todo", projectId } as Issue;
}

function mountInfinite(
  client: QueryClient,
  queryKey: readonly unknown[],
  queryFn: () => Promise<{ pages: Array<{ items: Issue[]; hasNextPage: boolean }>; pageParams: number[] }>,
) {
  const observer = new QueryObserver(client, { queryKey, queryFn, staleTime: 60_000 });
  return observer.subscribe(() => {});
}

function emit(client: QueryClient, payload: Record<string, unknown>) {
  __liveUpdatesTestUtils.invalidateActivityQueries(
    client,
    COMPANY,
    { entityType: "issue", actorType: "agent", actorId: "agent-1", ...payload },
    ACTOR,
  );
}

describe("LiveUpdatesProvider project-scoped issue list invalidation", () => {
  let client: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    client = new QueryClient();
  });

  afterEach(() => {
    client.clear();
    vi.useRealTimers();
  });

  it("does not invalidate project A when an issue event explicitly targets project B", async () => {
    const projectAKey = [...queryKeys.issues.listByProject(COMPANY, PROJECT_A), "coordinator-table", "index"] as const;
    const projectBKey = [...queryKeys.issues.listByProject(COMPANY, PROJECT_B), "coordinator-table", "index"] as const;
    const fetchA = vi.fn(async () => ({ pages: [{ items: [task("t1", PROJECT_A)], hasNextPage: false }], pageParams: [0] }));
    const fetchB = vi.fn(async () => ({ pages: [{ items: [task("t2", PROJECT_B)], hasNextPage: false }], pageParams: [0] }));

    const unmountA = mountInfinite(client, projectAKey, fetchA);
    const unmountB = mountInfinite(client, projectBKey, fetchB);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchA).toHaveBeenCalledTimes(1);
    expect(fetchB).toHaveBeenCalledTimes(1);

    emit(client, {
      entityId: "t99",
      action: "issue.updated",
      details: { projectId: PROJECT_B, status: "in_progress" },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchA).toHaveBeenCalledTimes(1);
    expect(fetchB).toHaveBeenCalledTimes(2);
    unmountA();
    unmountB();
  });

  it("invalidates both previous and new projects when a task moves between projects", async () => {
    const projectAKey = [...queryKeys.issues.listByProject(COMPANY, PROJECT_A), "coordinator-table", "index"] as const;
    const projectBKey = [...queryKeys.issues.listByProject(COMPANY, PROJECT_B), "coordinator-table", "index"] as const;
    const fetchA = vi.fn(async () => ({ pages: [{ items: [task("t1", PROJECT_A)], hasNextPage: false }], pageParams: [0] }));
    const fetchB = vi.fn(async () => ({ pages: [{ items: [], hasNextPage: false }], pageParams: [0] }));

    const unmountA = mountInfinite(client, projectAKey, fetchA);
    const unmountB = mountInfinite(client, projectBKey, fetchB);
    await vi.advanceTimersByTimeAsync(0);

    emit(client, {
      entityId: "t-moved",
      action: "issue.updated",
      details: { projectId: PROJECT_B, _previous: { projectId: PROJECT_A } },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchA).toHaveBeenCalledTimes(2);
    expect(fetchB).toHaveBeenCalledTimes(2);
    unmountA();
    unmountB();
  });

  it("immediately invalidates a cached project list when entityId is already in its pages, even with stripped details", async () => {
    const projectAKey = [...queryKeys.issues.listByProject(COMPANY, PROJECT_A), "coordinator-table", "index"] as const;
    const projectBKey = [...queryKeys.issues.listByProject(COMPANY, PROJECT_B), "coordinator-table", "index"] as const;
    const fetchA = vi.fn(async () => ({ pages: [{ items: [task("t1", PROJECT_A)], hasNextPage: false }], pageParams: [0] }));
    const fetchB = vi.fn(async () => ({ pages: [{ items: [task("t2", PROJECT_B)], hasNextPage: false }], pageParams: [0] }));

    const unmountA = mountInfinite(client, projectAKey, fetchA);
    const unmountB = mountInfinite(client, projectBKey, fetchB);
    await vi.advanceTimersByTimeAsync(0);

    // Stripped authenticated event (no details) for a task already cached in project A.
    emit(client, {
      entityId: "t1",
      action: "issue.comment_added",
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchA).toHaveBeenCalledTimes(2);
    expect(fetchB).toHaveBeenCalledTimes(1);
    unmountA();
    unmountB();
  });

  it("does not refetch project A on stripped non-membership events for unrelated tasks, and calm-throttles stripped membership events", async () => {
    const projectAKey = [...queryKeys.issues.listByProject(COMPANY, PROJECT_A), "coordinator-table", "index"] as const;
    const fetchA = vi.fn(async () => ({ pages: [{ items: [task("t1", PROJECT_A)], hasNextPage: false }], pageParams: [0] }));

    const unmountA = mountInfinite(client, projectAKey, fetchA);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchA).toHaveBeenCalledTimes(1);

    // Unrelated comment_added with stripped details must not refetch project A at all.
    for (let i = 0; i < 10; i += 1) {
      emit(client, { entityId: `other-${i}`, action: "issue.comment_added" });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await vi.advanceTimersByTimeAsync(35_000);
    expect(fetchA).toHaveBeenCalledTimes(1);

    // Burst of stripped issue.updated/created from another actor coalesces under calm throttle (<= 1 refetch per 30s window).
    for (let i = 0; i < 10; i += 1) {
      emit(client, { entityId: `unknown-${i}`, action: "issue.created" });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    // At 10s into the burst after a fresh fetch, should have triggered at most 1 calm refresh, not 10.
    expect(fetchA.mock.calls.length).toBeLessThanOrEqual(2);

    // Own actor stripped issue.created invalidates immediately.
    const beforeOwn = fetchA.mock.calls.length;
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      COMPANY,
      { entityType: "issue", entityId: "my-new-task", action: "issue.created", actorType: "user", actorId: "user-1" },
      ACTOR,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchA).toHaveBeenCalledTimes(beforeOwn + 1);
    unmountA();
  });
});
