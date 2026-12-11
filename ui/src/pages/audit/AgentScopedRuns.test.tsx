// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CompactIssue, HeartbeatRun } from "@paperclipai/shared";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { issuesApi } from "@/api/issues";
import { AgentScopedRuns } from "./AgentScopedRuns";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("@/api/issues", () => ({ issuesApi: { listCompact: vi.fn() } }));

beforeEach(() => vi.mocked(issuesApi.listCompact).mockReset());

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

async function renderRuns(runs: HeartbeatRun[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  cleanup = async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    vi.unstubAllGlobals();
  };
  const render = () => act(async () => {
    root.render(<QueryClientProvider client={queryClient}><AgentScopedRuns companyId={companyId} runs={runs} /></QueryClientProvider>);
  });
  await render();
  return { container, render };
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
