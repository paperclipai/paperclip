// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { TaskListPagination } from "@/components/TaskListPagination";
import { getRecentTouchedIssues } from "@/lib/inbox";
import { queryKeys } from "@/lib/queryKeys";
import { removeIssueFromInboxCaches, restoreIssueToInboxCaches, snapshotInboxIssueCaches } from "@/lib/inboxArchiveCache";
import { useInboxTouchedIssues } from "./useInboxTouchedIssues";
import { useInboxMineIssues } from "./useInboxMineIssues";

const api = vi.hoisted(() => ({ listCompact: vi.fn(), inboxMine: vi.fn(), publish: vi.fn() }));
vi.mock("@/api/issues", () => ({ issuesApi: api }));
vi.mock("./useSharedPolling", () => ({
  useSharedPollingQuery: () => ({}),
  usePublishSharedQueryData: (_shared: unknown, data: unknown) => api.publish(data),
}));

const intersections = new Set<IntersectionObserverCallback>();
let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let current: ReturnType<typeof useInboxTouchedIssues>;
let options: Parameters<typeof useInboxTouchedIssues>[0];
let autoLoad: boolean;
let mineMode: boolean;

const issue = (index: number) => ({
  id: `task-${index}`, title: `Task ${index}`, companyId: "company-1",
  lastActivityAt: new Date(Date.UTC(2026, 10, 1) - index * 60_000),
} as Issue);

function Harness() {
  const touched = useInboxTouchedIssues({ ...options, enabled: options.enabled && !mineMode });
  const mine = useInboxMineIssues({ ...options, enabled: options.enabled && mineMode });
  current = mineMode ? mine : touched;
  const visible = getRecentTouchedIssues(current.issues);
  return <>
    <div data-testid="tasks">{visible.map(task => <span key={task.id}>{task.title}</span>)}</div>
    <TaskListPagination hasMore={current.hasMore} isLoadingMore={current.isLoadingMore}
      error={current.loadMoreError} loadMore={current.loadMore} autoLoad={autoLoad} />
  </>;
}

const render = () => act(async () => root.render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>));
const intersect = () => act(async () => {
  for (const callback of [...intersections]) callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
});
const clickMore = () => act(async () => container.querySelector<HTMLButtonElement>("button")?.click());
const visibleIds = () => [...container.querySelectorAll('[data-testid="tasks"] span')].map(node => node.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  intersections.clear();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe() { intersections.add(this.callback); }
    disconnect() { intersections.delete(this.callback); }
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  root = createRoot(container);
  options = { companyId: "company-1", userId: "user-1", hideArchived: false, unreadOnly: false, enabled: true };
  autoLoad = true;
  mineMode = false;
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  vi.unstubAllGlobals();
});

it("loads past 100 on scroll and by button, dedupes overlapping pages, and stops at the last page", async () => {
  api.listCompact.mockImplementation(async (_company, filters) => {
    const start = filters.offset === 0 ? 0 : filters.offset - 1;
    return Array.from({ length: Math.min(100, 215 - start) }, (_, index) => issue(start + index));
  });
  await render();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(100));
  expect(api.listCompact).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("Load more tasks");

  await act(async () => {
    const callbacks = [...intersections];
    for (let index = 0; index < 2; index++) {
      for (const callback of callbacks) callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    }
  });
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(199));
  expect(api.listCompact).toHaveBeenCalledTimes(2);
  await clickMore();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(215));
  expect(visibleIds()).toContain("Task 214");
  expect(current.hasMore).toBe(false);
  expect(container.querySelector("button")).toBeNull();
  expect(api.listCompact.mock.calls.map(([, filters]) => filters.offset)).toEqual([0, 100, 200]);
  expect(api.listCompact.mock.calls.every(([, filters, request]) => filters.limit === 100 && request.signal instanceof AbortSignal)).toBe(true);
  expect(api.publish.mock.lastCall?.[0]).toHaveLength(100);
});

it("bounds merge work across five pages and skips collection work on unchanged rerenders", async () => {
  const { createIssue } = await vi.importActual<typeof import("../../storybook/fixtures/paperclipData")>("../../storybook/fixtures/paperclipData");
  let reads = 0;
  let readLimit = 0;
  const tasks = Array.from({ length: 500 }, (_, index) => {
    const id = `task-${index}`;
    return Object.defineProperty(createIssue({ id, companyId: "company-1" }), "id", {
      enumerable: true,
      get() {
        if (++reads > readLimit) throw new Error("Touched task pages exceeded their collection work limit");
        return id;
      },
    });
  });
  api.listCompact.mockImplementation(async (_company, filters) => tasks.slice(filters.offset, filters.offset + filters.limit));
  function Probe({ tick }: { tick: number }) {
    current = useInboxTouchedIssues(options);
    return <output data-tick={tick}>{current.issues.length}</output>;
  }
  const renderProbe = (tick: number) => act(async () => root.render(<QueryClientProvider client={client}><Probe tick={tick} /></QueryClientProvider>));

  for (let page = 1; page <= 5; page++) {
    const size = page * 100;
    reads = 0;
    readLimit = size * 6;
    if (page === 1) await renderProbe(0);
    else await act(async () => current.loadMore());
    await vi.waitFor(() => expect(current.issues).toHaveLength(size));
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(size * 6);

    const merged = current.issues;
    const readsAfterMerge = reads;
    readLimit = readsAfterMerge;
    for (let tick = 1; tick <= 10; tick++) await renderProbe(tick);
    expect(current.issues).toBe(merged);
    expect(reads).toBe(readsAfterMerge);
    expect(container.querySelector("output")?.textContent).toBe(String(size));
  }
  expect(api.listCompact.mock.calls.map(([, filters]) => filters.offset)).toEqual([0, 100, 200, 300, 400]);
});

it("keeps loaded rows visible after a page failure and retries that page without an automatic loop", async () => {
  let finishPage!: (rows: Issue[]) => void;
  api.listCompact.mockResolvedValueOnce(Array.from({ length: 100 }, (_, index) => issue(index)))
    .mockRejectedValueOnce(new Error("page failed"))
    .mockImplementationOnce(() => new Promise<Issue[]>(resolve => { finishPage = resolve; }));
  await render();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(100));
  await intersect();
  await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t load more tasks"));
  expect(visibleIds()).toHaveLength(100);
  expect(intersections.size).toBe(0);
  expect(api.listCompact).toHaveBeenCalledTimes(2);
  await clickMore();
  await vi.waitFor(() => expect(container.querySelector("button")?.disabled).toBe(true));
  expect(visibleIds()).toHaveLength(100);
  await act(async () => finishPage([issue(100)]));
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(101));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(api.listCompact.mock.calls.map(([, filters]) => filters.offset)).toEqual([0, 100, 100]);
});

it("keeps each page compatible with archive rollback and live invalidation", async () => {
  api.listCompact.mockImplementation(async (_company, filters) =>
    Array.from({ length: filters.offset ? 5 : 100 }, (_, index) => issue(filters.offset + index)));
  await render();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(100));
  await clickMore();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(105));
  const snapshot = snapshotInboxIssueCaches(client, "company-1").filter(([, data]) => data !== undefined);
  expect(snapshot).toHaveLength(2);
  expect(snapshot.every(([, data]) => Array.isArray(data))).toBe(true);
  await act(async () => removeIssueFromInboxCaches(client, "company-1", "task-103"));
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(104));
  await act(async () => restoreIssueToInboxCaches(client, snapshot, "task-103"));
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(105));
  await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.issues.listTouchedByMe("company-1") }); });
  expect(api.listCompact.mock.calls.map(([, filters]) => filters.offset)).toEqual([0, 100, 0, 100]);
  expect(visibleIds()).toHaveLength(105);
});

it("lets filtered views and browsers without IntersectionObserver load older tasks by button", async () => {
  autoLoad = false;
  api.listCompact.mockImplementation(async (_company, filters) =>
    Array.from({ length: filters.offset ? 1 : 100 }, (_, index) => issue(filters.offset + index)));
  await render();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(100));
  expect(intersections.size).toBe(0);
  vi.stubGlobal("IntersectionObserver", undefined);
  autoLoad = true;
  await render();
  expect(container.textContent).toContain("Load more tasks");
  await clickMore();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(101));
});

it("resets history for another account, company, or unread view", async () => {
  api.listCompact.mockImplementation(async (companyId, filters) =>
    Array.from({ length: 100 }, (_, index) => ({ ...issue(filters.offset + index), title: `${companyId} task ${filters.offset + index}` })));
  await render();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(100));
  await clickMore();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(200));
  options = { ...options, userId: "user-2" };
  await render();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(100));
  options = { ...options, companyId: "company-2" };
  await render();
  await vi.waitFor(() => expect(visibleIds()[0]).toBe("company-2 task 0"));
  expect(visibleIds()).toHaveLength(100);
  expect(api.listCompact.mock.calls.slice(-2).map(([, filters]) => filters.offset)).toEqual([0, 0]);
  options = { ...options, unreadOnly: true, hideArchived: true };
  await render();
  await vi.waitFor(() => expect(current.issues).toHaveLength(100));
  expect(current.hasMore).toBe(true);
  expect(api.listCompact.mock.lastCall?.[1]).toMatchObject({ unreadForUserId: "me", inboxArchivedByUserId: "me", offset: 0 });
});

it.each(["Recent", "Unread"])("paginates %s past 100 tasks", async view => {
  options = { ...options, unreadOnly: view === "Unread", hideArchived: view === "Unread" };
  api.listCompact.mockImplementation(async (_company, filters) =>
    Array.from({ length: filters.offset ? 15 : 100 }, (_, index) => issue(filters.offset + index)));
  await render();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(100));
  await clickMore();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(115));
  expect(current.hasMore).toBe(false);
  expect(api.listCompact.mock.lastCall?.[1]).toMatchObject({ offset: 100, limit: 100,
    unreadForUserId: view === "Unread" ? "me" : undefined });
});

it("paginates Mine while preserving its coherent first-page snapshot", async () => {
  mineMode = true;
  const snapshot = { userId: "user-1", issues: Array.from({ length: 100 }, (_, index) => issue(index)),
    contextIssues: [issue(500)], failureRuns: [], failureIssueIds: [] };
  api.inboxMine.mockResolvedValue(snapshot);
  api.listCompact.mockResolvedValue(Array.from({ length: 15 }, (_, index) => issue(100 + index)));
  await render();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(100));
  expect(api.listCompact).not.toHaveBeenCalled();
  await clickMore();
  await vi.waitFor(() => expect(visibleIds()).toHaveLength(115));
  expect(api.inboxMine).toHaveBeenCalledTimes(1);
  expect(api.listCompact.mock.lastCall?.[1]).toMatchObject({ offset: 100, limit: 100,
    touchedByUserId: "me", inboxArchivedByUserId: "me", projection: "index" });
  expect(client.getQueryData([...queryKeys.issues.list("company-1"), "mine-context", "user-1"])).toEqual(snapshot);
  expect(current.hasMore).toBe(false);
});
