// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CompactIssue, HeartbeatRun, Issue, IssueSummary } from "@paperclipai/shared";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
import { AgentScopedRuns } from "./AgentScopedRuns";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("@/api/issues", () => ({ issuesApi: { listCompact: vi.fn() } }));

beforeEach(() => {
  vi.mocked(issuesApi.listCompact).mockReset();
});

const companyId = "company";
const startedAt = new Date("2026-12-10T10:00:00Z");

function run(id: string, fields: Partial<HeartbeatRun>) {
  return {
    id, companyId, agentId: "agent", invocationSource: "assignment",
    status: "succeeded", createdAt: new Date("2026-12-10T09:55:00Z"),
    startedAt, finishedAt: new Date("2026-12-10T10:04:12Z"), ...fields,
  } as HeartbeatRun;
}

function task(index: number) {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    companyId,
    identifier: `PAP-${index + 1}`,
    title: `History task ${index + 1}`,
  } as CompactIssue;
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function renderRuns(runs: HeartbeatRun[], seedCache?: (queryClient: QueryClient) => void) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  seedCache?.(queryClient);
  const container = document.createElement("div");
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    await act(async () => {
      root.unmount();
    });
  };
  cleanup = async () => {
    await unmount();
    queryClient.clear();
    vi.unstubAllGlobals();
  };
  const render = () => act(async () => {
    root.render(<QueryClientProvider client={queryClient}><AgentScopedRuns companyId={companyId} runs={runs} /></QueryClientProvider>);
  });
  await render();
  return { container, render, unmount, queryClient };
}

async function waitForRow(container: HTMLElement, index: number, title: string) {
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(container.querySelectorAll("li")[index]?.querySelector("p")?.textContent).toBe(title);
  });
}

it("links task, run, and routine destinations independently and hides private task context", async () => {
  const ordinaryId = "d88397cf-b196-41bc-8bf1-4fdba310e230";
  const routineTaskId = "fa340c7e-fb91-4fa6-a9e7-508510904950";
  const privateId = "c5a3949d-ba60-4039-ad35-75f41ed3e6cf";
  const runs = [
    run("dce9239b-assignment", { issueId: ordinaryId, contextSnapshot: { issueId: privateId } }),
    run("ece9239b-routine", { contextSnapshot: { issueId: routineTaskId, taskId: privateId }, triggeredByRoutine: true }),
    run("fce9239b-reassignment", { contextSnapshot: { taskId: routineTaskId } }),
    run("bce9239b-private", { issueId: privateId, redacted: true }),
    run("ace9239b-on-demand", { invocationSource: "on_demand", contextSnapshot: { taskId: [ordinaryId] } }),
  ];
  vi.mocked(issuesApi.listCompact).mockResolvedValue([
    { id: ordinaryId, companyId, title: "Update the checklist", identifier: "PAP-1" },
    { id: routineTaskId, companyId, title: "Review nightly work", identifier: "PAP-2", originKind: "routine_execution", originId: "routine" },
  ] as CompactIssue[]);

  const { container } = await renderRuns(runs);
  await waitForRow(container, 0, "Update the checklist");

  const [assignment, automation, reassignment, privateRun, onDemand] = [...container.querySelectorAll("li")];
  const links = (row: HTMLElement) => [...row.querySelectorAll("a")].map(link => [link.textContent, link.getAttribute("href")]);
  expect(assignment.textContent).toContain("4m 12s");
  expect(assignment.querySelector("time")?.dateTime).toBe(startedAt.toISOString());
  expect(links(assignment)).toEqual([
    ["PAP-1", "/issues/PAP-1"],
    ["Run dce9239b", "/agents/agent/runs/dce9239b-assignment"],
    ["Assignment", "/issues/PAP-1"],
  ]);
  expect(links(automation)).toContainEqual(["Automation", "/routines/routine"]);
  expect(links(reassignment)).toContainEqual(["Assignment", "/issues/PAP-2"]);
  expect(links(privateRun)).toEqual([]);
  expect(onDemand.textContent).toContain("On-demand");
  expect(links(onDemand)).toEqual([
    ["Run ace9239b", "/agents/agent/runs/ace9239b-on-demand"],
  ]);
  expect(issuesApi.listCompact).toHaveBeenCalledTimes(1);
  expect(issuesApi.listCompact).toHaveBeenCalledWith(companyId, expect.objectContaining({ ids: [ordinaryId, routineTaskId] }), expect.anything());
});

it("matches 200 runs to readable tasks across two batches with bounded lookup work", async () => {
  const taskCount = 151;
  const runCount = 200;
  const readableTasks = Array.from({ length: taskCount }, (_, index) => task(index));
  const ids = readableTasks.map(({ id }) => id);
  let taskIdReads = 0;
  let runTaskIdReads = 0;
  const tasksById = new Map(readableTasks.map((entry) => {
    const id = entry.id;
    const responseTask = {
      ...entry,
      get id() {
        // Allow indexing on each batch arrival and query structural sharing.
        if (++taskIdReads > taskCount * 8) throw new Error("Run history exceeded its task lookup work limit");
        return id;
      },
    };
    return [id, responseTask] as const;
  }));
  const runs = Array.from({ length: runCount }, (_, index) => {
    const taskIndex = (runCount - 1 - index) % taskCount;
    return {
      ...run(`run-${index}`, {}),
      get issueId() {
        if (++runTaskIdReads > runCount * 2) throw new Error("Run history exceeded its task ID normalization work limit");
        return ids[taskIndex];
      },
    };
  });
  const fetchTasks = vi.mocked(issuesApi.listCompact);
  fetchTasks.mockImplementation(async (_companyId, filters) => (
    (filters?.ids ?? []).flatMap(id => tasksById.get(id) ?? [])
  ));

  const { container, render } = await renderRuns(runs);
  await waitForRow(container, 49, "History task 151");
  await waitForRow(container, 199, "History task 1");
  expect(fetchTasks).toHaveBeenCalledTimes(2);
  for (const batch of [ids.slice(0, 100), ids.slice(100)]) {
    expect(fetchTasks).toHaveBeenCalledWith(companyId, {
      ids: batch, projection: "index", limit: batch.length, includeRoutineExecutions: true,
    }, expect.anything());
  }

  const rows = [...container.querySelectorAll("li")];
  expect(rows).toHaveLength(runCount);
  for (const [index, row] of rows.entries()) {
    const { title, identifier } = readableTasks[(runCount - 1 - index) % taskCount];
    expect(row.querySelector("p")?.textContent).toBe(title);
    expect(row.querySelector("a")?.getAttribute("href")).toBe(`/issues/${identifier}`);
  }

  const reads = [runTaskIdReads, taskIdReads];
  await render();
  expect([runTaskIdReads, taskIdReads]).toEqual(reads);
});

it("keeps tasks from the successful batch visible and retries the failed batch", async () => {
  const readableTasks = Array.from({ length: 101 }, (_, index) => task(index));
  const runs = readableTasks.map(({ id }, index) => run(`run-${index}`, { issueId: id }));
  const fetchTasks = vi.mocked(issuesApi.listCompact);
  fetchTasks.mockResolvedValueOnce(readableTasks.slice(0, 100));
  fetchTasks.mockRejectedValueOnce(new Error("Task lookup failed"));
  fetchTasks.mockResolvedValueOnce(readableTasks.slice(100));

  const { container } = await renderRuns(runs);
  await waitForRow(container, 0, "History task 1");
  await waitForRow(container, 100, "Task unavailable");
  const retry = container.querySelector<HTMLButtonElement>('[role="alert"] button');
  expect(retry?.textContent).toBe("Retry");
  await act(async () => retry?.click());
  await waitForRow(container, 100, "History task 101");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(fetchTasks).toHaveBeenCalledTimes(3);
  expect(fetchTasks).toHaveBeenLastCalledWith(companyId, expect.objectContaining({
    ids: [readableTasks[100].id],
  }), expect.anything());
});

it("seeds task titles and routine links immediately from cached company queries without flashing Loading task and aborts in-flight listCompact on unmount", async () => {
  const listCachedId = "11111111-1111-4111-8111-111111111111";
  const detailCachedId = "22222222-2222-4222-8222-222222222222";
  const coreUuidCachedId = "25252525-2525-4252-8252-252525252525";
  const coreIdentifierCachedId = "26262626-2626-4262-8262-262626262626";
  const summaryCachedId = "33333333-3333-4333-8333-333333333333";
  const foreignCachedId = "44444444-4444-4444-8444-444444444444";

  let capturedSignal: AbortSignal | undefined;
  vi.mocked(issuesApi.listCompact).mockImplementation((_companyId, _filters, options) => {
    capturedSignal = options?.signal;
    return new Promise<CompactIssue[]>((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => {
        reject(new DOMException("The operation was aborted.", "AbortError"));
      }, { once: true });
    });
  });

  const runs = [
    run("11111111-run", { issueId: listCachedId }),
    run("22222222-run", { issueId: detailCachedId, triggeredByRoutine: true }),
    run("25252525-run", { issueId: coreUuidCachedId, triggeredByRoutine: true }),
    run("26262626-run", { issueId: coreIdentifierCachedId }),
    run("33333333-run", { issueId: summaryCachedId }),
    run("44444444-run", { issueId: foreignCachedId }),
  ];

  const { container, unmount } = await renderRuns(runs, (queryClient) => {
    queryClient.setQueryData(
      [...queryKeys.issues.list(companyId), "participant-agent", "agent"],
      [{
        id: listCachedId,
        companyId,
        identifier: "TASK-10",
        title: "Cached participant task",
        status: "in_progress",
      }] as Partial<Issue>[],
    );
    queryClient.setQueryData(
      queryKeys.issues.detail(detailCachedId),
      {
        id: detailCachedId,
        companyId,
        identifier: "TASK-20",
        title: "Cached routine execution",
        status: "done",
        originKind: "routine_execution",
        originId: "routine-nightly",
      } as Partial<Issue>,
    );
    queryClient.setQueryData(
      [...queryKeys.issues.detail(coreUuidCachedId), "core"],
      {
        id: coreUuidCachedId,
        companyId,
        identifier: "TASK-25",
        title: "Cached core routine task",
        status: "in_progress",
        originKind: "routine_execution",
        originId: "routine-core",
      } as Partial<Issue>,
    );
    queryClient.setQueryData(
      [...queryKeys.issues.detail("TASK-26"), "core"],
      {
        id: coreIdentifierCachedId,
        companyId,
        identifier: "TASK-26",
        title: "Cached identifier core task",
        status: "todo",
      } as Partial<Issue>,
    );
    queryClient.setQueryData(
      queryKeys.issues.summaryBatch(companyId, null, [summaryCachedId]),
      [{
        id: summaryCachedId,
        companyId,
        identifier: "TASK-30",
        title: "Cached summary task",
        status: "todo",
      }] as Partial<IssueSummary>[],
    );
    // Cross-company detail and core cache entries must never leak into this company's run rows.
    queryClient.setQueryData(
      queryKeys.issues.detail(foreignCachedId),
      {
        id: foreignCachedId,
        companyId: "other-company",
        identifier: "OTHER-99",
        title: "Foreign company task",
        status: "todo",
      } as Partial<Issue>,
    );
    queryClient.setQueryData(
      [...queryKeys.issues.detail(foreignCachedId), "core"],
      {
        id: foreignCachedId,
        companyId: "other-company",
        identifier: "OTHER-99",
        title: "Foreign company core task",
        status: "todo",
      } as Partial<Issue>,
    );
  });

  // Before listCompact resolves, cached company tasks (including core projections) render immediately without "Loading task…".
  const initialRows = [...container.querySelectorAll("li")];
  expect(initialRows[0]?.querySelector("p")?.textContent).toBe("Cached participant task");
  expect(initialRows[0]?.querySelector("a")?.getAttribute("href")).toBe("/issues/TASK-10");
  expect(initialRows[1]?.querySelector("p")?.textContent).toBe("Cached routine execution");
  expect([...initialRows[1]!.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toContainEqual([
    "Automation",
    "/routines/routine-nightly",
  ]);
  expect(initialRows[2]?.querySelector("p")?.textContent).toBe("Cached core routine task");
  expect([...initialRows[2]!.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toContainEqual([
    "Automation",
    "/routines/routine-core",
  ]);
  expect(initialRows[3]?.querySelector("p")?.textContent).toBe("Cached identifier core task");
  expect(initialRows[3]?.querySelector("a")?.getAttribute("href")).toBe("/issues/TASK-26");
  expect(initialRows[4]?.querySelector("p")?.textContent).toBe("Cached summary task");
  // Uncached (or foreign-company) task still shows "Loading task…" while in-flight.
  expect(initialRows[5]?.querySelector("p")?.textContent).toBe("Loading task…");
  expect(capturedSignal).toBeInstanceOf(AbortSignal);
  expect(capturedSignal?.aborted).toBe(false);

  // Unmounting (e.g. switching away from the Runs tab) aborts the in-flight listCompact signal.
  await unmount();
  expect(capturedSignal?.aborted).toBe(true);
});

it("seeds 200 pending run rows across 600 cached tasks in multiple queries with bounded linear reads and zero extra work on rerender", async () => {
  const totalCachedRows = 600;
  const runCount = 200;
  let cachedTaskIdReads = 0;
  let runTaskIdReads = 0;

  const makeCountedCachedTask = (index: number, withOrigin: boolean) => {
    const base = task(index);
    const id = base.id;
    return {
      companyId,
      identifier: base.identifier,
      title: base.title,
      status: "in_progress",
      ...(withOrigin ? { originKind: "manual", originId: null } : {}),
      get id() {
        if (++cachedTaskIdReads > totalCachedRows * 2) {
          throw new Error("Cached run task scan exceeded linear work bound");
        }
        return id;
      },
    };
  };

  const listQueryA = Array.from({ length: 250 }, (_, i) => makeCountedCachedTask(i, i >= 100));
  const listQueryB = Array.from({ length: 250 }, (_, i) => makeCountedCachedTask(i + 200, true));
  const summaryQueryC = Array.from({ length: 100 }, (_, i) => makeCountedCachedTask(i + 450, false));

  const targetIds = Array.from({ length: 150 }, (_, i) => task(i * 3).id);
  const runs = Array.from({ length: runCount }, (_, index) => {
    const targetId = targetIds[index % targetIds.length]!;
    return {
      ...run(`seeded-run-${index}`, {}),
      get issueId() {
        if (++runTaskIdReads > runCount * 2) {
          throw new Error("Run task ID normalization exceeded linear work bound");
        }
        return targetId;
      },
    };
  });

  const batchResolvers: Array<(rows: CompactIssue[]) => void> = [];
  vi.mocked(issuesApi.listCompact).mockImplementation((_companyId, _filters, options) => (
    new Promise<CompactIssue[]>((resolve, reject) => {
      batchResolvers.push(resolve);
      options?.signal?.addEventListener("abort", () => {
        reject(new DOMException("The operation was aborted.", "AbortError"));
      }, { once: true });
    })
  ));

  const { container, render } = await renderRuns(runs, (queryClient) => {
    queryClient.setQueryData([...queryKeys.issues.list(companyId), "list-index"], listQueryA);
    queryClient.setQueryData(
      [...queryKeys.issues.list(companyId), "participant-agent", "agent"],
      { pages: [listQueryB.slice(0, 125), { issues: listQueryB.slice(125) }] },
    );
    queryClient.setQueryData(queryKeys.issues.summaryBatch(companyId, null, ["batch"]), summaryQueryC);
  });

  // First render while listCompact batches are still pending: all 200 rows show seeded titles with linear scan cost.
  const rows = [...container.querySelectorAll("li")];
  expect(rows).toHaveLength(runCount);
  for (const [index, row] of rows.entries()) {
    const expected = task((index % targetIds.length) * 3);
    expect(row.querySelector("p")?.textContent).toBe(expected.title);
  }
  expect(runTaskIdReads).toBe(runCount);
  expect(cachedTaskIdReads).toBeLessThanOrEqual(totalCachedRows);

  // Unchanged rerender while listCompact is STILL pending must hit memos with 0 extra reads.
  const readsWhilePending = [runTaskIdReads, cachedTaskIdReads];
  await render();
  expect([runTaskIdReads, cachedTaskIdReads]).toEqual(readsWhilePending);

  // Resolving listCompact settles pendingTaskIds to empty and performs 0 additional cached-list reads.
  await act(async () => {
    for (const resolve of batchResolvers) resolve([]);
  });
  await render();
  expect(cachedTaskIdReads).toBe(readsWhilePending[1]);
});
