// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TASK_COLLECTION_PAINTED_EVENT } from "@/lib/issue-detail-preload-events";
import type { Issue } from "@paperclipai/shared";
import { seedIssueChatBootstrap, type IssueChatBootstrapEntry } from "@/lib/issueChatBootstrapCache";
import { queryKeys } from "@/lib/queryKeys";
import { CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS, resetIssueChatBootstrapsForTest } from "@/lib/issue-chat-bootstrap";
import { usePreloadTaskChats } from "./usePreloadTaskChats";
import {
  markAgentChatPainted,
  resetAgentChatPaintedForTest,
} from "./useChatInitialLoadSettled";
import {
  isTaskFocusedWarmupRoute,
  useRecentTaskOpenWarmup,
  type RecentTaskOpenWarmupTask,
} from "./useRecentTaskOpenWarmup";

const chatBootstrap = vi.hoisted(() => vi.fn());
vi.mock("@/api/issues", () => ({ issuesApi: { chatBootstrap } }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const tasks = (count: number): RecentTaskOpenWarmupTask[] =>
  Array.from({ length: count }, (_, index) => ({ id: `id-${index}`, identifier: `PAP-${index}` }));

function bootstrapItem(index: number, companyId = "company-1"): IssueChatBootstrapEntry {
  return {
    ref: `id-${index}`,
    issue: {
      id: `id-${index}`, identifier: `PAP-${index}`, companyId, title: `Task ${index}`, status: "todo", priority: "medium",
      workMode: "standard", projectId: null, parentId: null, description: null, assigneeAgentId: null, assigneeUserId: null,
      executionRunId: null, issueNumber: index, requestDepth: 0, createdAt: new Date(0), updatedAt: new Date(0),
    } as Issue,
    recentComments: { comments: [], hasMore: false, oldestCommentId: null, latestCommentId: null },
    commentInputFacts: [], recentActivity: [], recentRuns: [], interactions: [], attachments: [], liveRuns: [], activeRun: null,
  };
}

/** Long enough for two frames and the idle fallback timer. */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(400); });

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let visibility: DocumentVisibilityState;

function Probe(props: { companyId: string | null; userId: string | null; tasks: RecentTaskOpenWarmupTask[]; navigationKey?: string; enabled?: boolean }) {
  useRecentTaskOpenWarmup(props);
  return null;
}

function render(props: { companyId?: string | null; userId?: string | null; tasks: RecentTaskOpenWarmupTask[]; navigationKey?: string; enabled?: boolean }) {
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Probe companyId={props.companyId === undefined ? "company-1" : props.companyId} userId={props.userId ?? "user-1"} tasks={props.tasks} navigationKey={props.navigationKey} enabled={props.enabled} />
      </QueryClientProvider>,
    );
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  resetIssueChatBootstrapsForTest();
  chatBootstrap.mockReset();
  chatBootstrap.mockImplementation(async (_companyId: string, ids: string[]) => ({
    items: ids.map((id) => bootstrapItem(Number(id.slice(3)))),
  }));
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
});

describe("useRecentTaskOpenWarmup", () => {
  it("warms tasks added to Recents after the initial preload", async () => {
    render({ tasks: tasks(2) });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    render({ tasks: [tasks(3)[2]!, ...tasks(2)] });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(chatBootstrap.mock.calls[1]![1]).toEqual(["id-2"]);
    expect(queryClient.getQueryData([...queryKeys.issues.detail("PAP-2"), "core"])).toMatchObject({ id: "id-2" });
  });

  it("reads the ten most recent tasks in one request once the page settles, and seeds them", async () => {
    render({ tasks: tasks(12) });
    expect(chatBootstrap).not.toHaveBeenCalled();
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    expect(chatBootstrap.mock.calls[0]![0]).toBe("company-1");
    expect(chatBootstrap.mock.calls[0]![1]).toEqual(tasks(10).map((task) => task.id));
    expect(queryClient.getQueryData([...queryKeys.issues.detail("PAP-3"), "core"])).toMatchObject({ id: "id-3" });
    render({ tasks: [...tasks(10)].reverse() });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
  });

  it("warms only tasks that move into the ten top rows", async () => {
    render({ tasks: tasks(12) });
    await settle();
    render({ tasks: [...tasks(12)].reverse() });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(chatBootstrap.mock.calls[1]![1]).toEqual(["id-11", "id-10"]);
  });

  it("does not consume a preload when rows change before the page settles", async () => {
    let finish!: (value: string) => void;
    void queryClient.fetchQuery({ queryKey: ["page-read"], queryFn: () => new Promise<string>((resolve) => { finish = resolve; }) });
    render({ tasks: tasks(2) });
    render({ tasks: [tasks(3)[2]!, ...tasks(2)] });
    await settle();
    expect(chatBootstrap).not.toHaveBeenCalled();
    await act(async () => { finish("done"); });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    expect(chatBootstrap.mock.calls[0]![1]).toEqual(["id-2", "id-0", "id-1"]);
  });

  it("allows a failed preload to retry on the next visit", async () => {
    chatBootstrap.mockRejectedValueOnce(new Error("offline"));
    render({ tasks: tasks(1) });
    await settle();
    act(() => root.unmount());
    root = createRoot(container);
    render({ tasks: tasks(1) });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData([...queryKeys.issues.detail("PAP-0"), "core"])).toMatchObject({ id: "id-0" });
  });

  it("warms the task-detail code only when Recents has a task", async () => {
    const painted = vi.fn();
    window.addEventListener(TASK_COLLECTION_PAINTED_EVENT, painted);
    render({ tasks: [] });
    await settle();
    expect(painted).not.toHaveBeenCalled();
    expect(chatBootstrap).not.toHaveBeenCalled();
    render({ tasks: tasks(1) });
    await settle();
    expect(painted).toHaveBeenCalledTimes(1);
    window.removeEventListener(TASK_COLLECTION_PAINTED_EVENT, painted);
  });

  it("waits for the page's own reads to finish", async () => {
    let finish!: (value: string) => void;
    void queryClient.fetchQuery({ queryKey: ["page-read"], queryFn: () => new Promise<string>((resolve) => { finish = resolve; }) });
    render({ tasks: tasks(2) });
    await settle();
    expect(chatBootstrap).not.toHaveBeenCalled();
    await act(async () => { finish("done"); });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
  });

  it("makes no request while the tab is hidden", async () => {
    visibility = "hidden";
    render({ tasks: tasks(2) });
    await settle();
    expect(chatBootstrap).not.toHaveBeenCalled();
    visibility = "visible";
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
  });

  it("skips tasks whose first frame is cached and fresh, and makes no request when none is left", async () => {
    // A full first frame for two tasks (as an earlier open or preload leaves it)...
    seedIssueChatBootstrap(queryClient, bootstrapItem(0), { companyId: "company-1", requestedAt: Date.now() });
    seedIssueChatBootstrap(queryClient, bootstrapItem(1), { companyId: "company-1", requestedAt: Date.now() });
    // ...and a light warm (a brief hover) for the third, which is not a first frame.
    queryClient.setQueryData([...queryKeys.issues.detail("PAP-2"), "core"], bootstrapItem(2).issue);
    queryClient.setQueryData([...queryKeys.issues.comments("PAP-2"), "recent"], bootstrapItem(2).recentComments);
    render({ tasks: tasks(3) });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    expect(chatBootstrap.mock.calls[0]![1]).toEqual(["id-2"]);

    // Now all three are cached in full: no request at all, even past the repeat window.
    resetIssueChatBootstrapsForTest();
    chatBootstrap.mockClear();
    act(() => root.unmount());
    root = createRoot(container);
    render({ tasks: tasks(3) });
    await settle();
    expect(chatBootstrap).not.toHaveBeenCalled();
  });

  it("sends nothing new on navigations within five minutes of a warm", async () => {
    render({ tasks: tasks(2), navigationKey: "/PAP/inbox" });
    await settle();
    render({ tasks: tasks(2), navigationKey: "/PAP/issues/PAP-9" });
    await settle();
    act(() => root.unmount());
    root = createRoot(container);
    render({ tasks: tasks(2), navigationKey: "/ACME/tasks" });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
  });

  it("warms Recents again on a navigation once the earlier warm may have been dropped", async () => {
    // The sidebar stays mounted for hours; unread cache entries are dropped after five minutes.
    render({ tasks: tasks(2), navigationKey: "/PAP/inbox" });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    queryClient.clear();
    vi.setSystemTime(Date.now() + CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS + 1);
    render({ tasks: tasks(2), navigationKey: "/ACME/tasks" });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(chatBootstrap.mock.calls[1]![1]).toEqual(["id-0", "id-1"]);
    expect(queryClient.getQueryData([...queryKeys.issues.detail("PAP-1"), "core"])).toMatchObject({ id: "id-1" });
  });

  it("preloads the same task again for another account signed in within five minutes", async () => {
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    render({ tasks: tasks(1) });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    // A sign-out clears the cached tasks; the next account opens the same task.
    queryClient.clear();
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-2" } });
    act(() => root.unmount());
    root = createRoot(container);
    render({ userId: "user-2", tasks: tasks(1) });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData([...queryKeys.issues.detail("PAP-0"), "core"])).toMatchObject({ id: "id-0" });
  });

  it("never seeds another company's tasks", async () => {
    render({ tasks: tasks(1) });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    // Another person in the same browser is their own scope.
    chatBootstrap.mockImplementationOnce(async () => ({ items: [bootstrapItem(5, "company-2")] }));
    render({ userId: "user-2", tasks: tasks(6).slice(5) });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData([...queryKeys.issues.detail("PAP-5"), "core"])).toBeUndefined();
  });

  it("keeps an answer in flight when the sidebar unmounts, so a task opened meanwhile can use it", async () => {
    let answer!: (value: unknown) => void;
    chatBootstrap.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    render({ tasks: tasks(1) });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    await act(async () => { answer({ items: [bootstrapItem(0)] }); });
    expect(queryClient.getQueryData([...queryKeys.issues.detail("PAP-0"), "core"])).toMatchObject({ id: "id-0" });
    root = createRoot(container);
  });

  it("drops the answer when the account changes before it arrives", async () => {
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    let answer!: (value: unknown) => void;
    chatBootstrap.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    render({ tasks: tasks(1) });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    act(() => { queryClient.setQueryData(queryKeys.auth.session, { user: { id: "user-2" } }); });
    await act(async () => { answer({ items: [bootstrapItem(0)] }); });
    expect(queryClient.getQueryData([...queryKeys.issues.detail("PAP-0"), "core"])).toBeUndefined();
    expect(queryClient.getQueryData([...queryKeys.issues.detail("id-0"), "core"])).toBeUndefined();
  });

  it("coalesces simultaneous page task-list and sidebar Recents warmups into one <=10-task request", async () => {
    let finishPageRead!: (value: string) => void;
    void queryClient.fetchQuery({
      queryKey: ["inbox-mine"],
      queryFn: () => new Promise<string>((resolve) => { finishPageRead = resolve; }),
    });
    const recentTasks = tasks(10); // id-0..id-9
    const pageTasks = tasks(15).slice(5); // id-5..id-14 (5 overlap with Recents, 5 distinct)

    function DualPage({ pageReady }: { pageReady: boolean }) {
      useRecentTaskOpenWarmup({ companyId: "company-1", userId: "user-1", tasks: recentTasks, navigationKey: "/issues?view=mine" });
      usePreloadTaskChats("company-1", pageTasks, pageReady);
      return null;
    }

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DualPage pageReady={false} />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).not.toHaveBeenCalled();

    // The page's primary read finishes; Inbox commits ready=true on the next frame
    // while Recents is already waiting for the page to settle.
    await act(async () => { finishPageRead("loaded"); });
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DualPage pageReady={true} />
        </QueryClientProvider>,
      );
    });
    await settle();

    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    const requestedIds = chatBootstrap.mock.calls[0]![1] as string[];
    expect(requestedIds.length).toBeLessThanOrEqual(10);
    // Contains top rows from both the visible task list and sidebar Recents, deduplicated.
    expect(new Set(requestedIds).size).toBe(requestedIds.length);
    expect(requestedIds).toContain("id-5");
    expect(requestedIds).toContain("id-0");
  });

  it("never overlaps a later task-list preload with an in-flight Recents warmup", async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    let releaseFirst!: () => void;
    chatBootstrap
      .mockImplementationOnce(async (_companyId: string, ids: string[]) => {
        maxConcurrent = Math.max(maxConcurrent, ++concurrent);
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
        concurrent--;
        return { items: ids.map((id) => bootstrapItem(Number(id.slice(3)))) };
      })
      .mockImplementation(async (_companyId: string, ids: string[]) => {
        maxConcurrent = Math.max(maxConcurrent, ++concurrent);
        await Promise.resolve();
        concurrent--;
        return { items: ids.map((id) => bootstrapItem(Number(id.slice(3)))) };
      });

    function DualPage({ pageTasks }: { pageTasks: RecentTaskOpenWarmupTask[] }) {
      useRecentTaskOpenWarmup({ companyId: "company-1", userId: "user-1", tasks: tasks(3) });
      usePreloadTaskChats("company-1", pageTasks, pageTasks.length > 0);
      return null;
    }

    // Recents starts warming [id-0, id-1, id-2] first.
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DualPage pageTasks={[]} />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    // While Recents' request is still in flight, the task list mounts with overlapping + new rows.
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DualPage pageTasks={[tasks(5)[1]!, tasks(5)[2]!, tasks(5)[3]!, tasks(5)[4]!]} />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    await act(async () => { releaseFirst(); });
    await settle();
    expect(maxConcurrent).toBe(1);
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(chatBootstrap.mock.calls[1]![1]).toEqual(["id-3", "id-4"]);
  });

  it("latches usePreloadTaskChats per company within a mounted list so in-place view/expansion reshuffles do not re-fire chat-bootstrap", async () => {
    function ListProbe({ companyId, listTasks, ready }: { companyId: string; listTasks: RecentTaskOpenWarmupTask[]; ready: boolean }) {
      usePreloadTaskChats(companyId, listTasks, ready);
      return null;
    }

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ListProbe companyId="company-1" listTasks={tasks(10)} ready />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    const reshuffled = [tasks(15)[0]!, tasks(15)[10]!, tasks(15)[11]!, tasks(15)[12]!, ...tasks(10).slice(1, 7)];
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ListProbe companyId="company-1" listTasks={reshuffled} ready />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ListProbe companyId="company-2" listTasks={[tasks(15)[13]!, tasks(15)[14]!]} ready />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(chatBootstrap.mock.calls[1]![0]).toBe("company-2");
    expect(chatBootstrap.mock.calls[1]![1]).toEqual(["id-13", "id-14"]);
  });

  it("suppresses unsolicited chat-bootstrap when usePreloadTaskChats unmounts and remounts across All <-> Mine view switches within cooldown", async () => {
    function AllTasksList({ listTasks }: { listTasks: RecentTaskOpenWarmupTask[] }) {
      usePreloadTaskChats("company-1", listTasks, true);
      return null;
    }
    function MineTasksList({ listTasks }: { listTasks: RecentTaskOpenWarmupTask[] }) {
      usePreloadTaskChats("company-1", listTasks, true);
      return null;
    }

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AllTasksList listTasks={tasks(10)} />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MineTasksList listTasks={tasks(20).slice(10)} />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AllTasksList listTasks={tasks(10)} />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 61_000);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MineTasksList listTasks={[tasks(20)[0]!, tasks(20)[10]!, tasks(20)[11]!]} />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(chatBootstrap.mock.calls[1]![1]).toEqual(["id-10", "id-11"]);
  });

  it("does not latch unrequested page tasks dropped by the shared 10-task budget after cooldown", async () => {
    const recentTasks = tasks(10);
    const pageTasks = tasks(20).slice(10);

    function DualMount() {
      useRecentTaskOpenWarmup({ companyId: "company-1", userId: "user-1", tasks: recentTasks, navigationKey: "/issues" });
      usePreloadTaskChats("company-1", pageTasks, true);
      return null;
    }
    function PageOnly() {
      usePreloadTaskChats("company-1", pageTasks, true);
      return null;
    }

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DualMount />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    const firstBatch = chatBootstrap.mock.calls[0]![1] as string[];
    const unrequestedPageIds = pageTasks.map((t) => t.id).filter((id) => !firstBatch.includes(id));
    expect(unrequestedPageIds.length).toBeGreaterThan(0);

    vi.setSystemTime(Date.now() + 61_000);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PageOnly />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(chatBootstrap.mock.calls[1]![1]).toEqual(unrequestedPageIds);
  });

  it("isolates usePreloadTaskChats cooldown by cooldownScope so agent conversations still warm within 60s of Tasks", async () => {
    function TasksList() {
      usePreloadTaskChats("company-1", tasks(10), true);
      return null;
    }
    function ConversationsSidebar() {
      usePreloadTaskChats("company-1", tasks(20).slice(10), true, { cooldownScope: "agent-conversations" });
      return null;
    }

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TasksList />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ConversationsSidebar />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(chatBootstrap.mock.calls[1]![1]).toEqual(tasks(20).slice(10).map((t) => t.id));
  });

  it("does not record a fresh cooldown when remounting after 60s with tasks still covered by the 5-minute background warm latch", async () => {
    function AllTasksList({ listTasks }: { listTasks: RecentTaskOpenWarmupTask[] }) {
      usePreloadTaskChats("company-1", listTasks, true);
      return null;
    }
    function MineTasksList({ listTasks }: { listTasks: RecentTaskOpenWarmupTask[] }) {
      usePreloadTaskChats("company-1", listTasks, true);
      return null;
    }

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AllTasksList key="initial" listTasks={tasks(10)} />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 61_000);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AllTasksList key="remount" listTasks={tasks(10)} />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MineTasksList listTasks={tasks(20).slice(10)} />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(chatBootstrap.mock.calls[1]![1]).toEqual(tasks(20).slice(10).map((t) => t.id));
  });

  it("does not re-fire sidebar Recents chat-bootstrap on route/tab hops when companyId, userId, and topTasksKey are unchanged", async () => {
    const recentTasks = tasks(10);
    const pageTasks = tasks(20).slice(10);

    function PageList() {
      usePreloadTaskChats("company-1", pageTasks, true);
      return null;
    }

    function AppShell({ navigationKey, showList }: { navigationKey: string; showList: boolean }) {
      useRecentTaskOpenWarmup({ companyId: "company-1", userId: "user-1", tasks: recentTasks, navigationKey });
      return showList ? <PageList /> : null;
    }

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AppShell navigationKey="/ACME/issues" showList />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AppShell navigationKey="/ACME/projects/proj-1/overview" showList={false} />
        </QueryClientProvider>,
      );
    });
    await settle();
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AppShell navigationKey="/ACME/projects/proj-1/budget" showList={false} />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 45_000);
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AppShell navigationKey="/ACME/projects/proj-1/tasks" showList={false} />
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
  });

  it("retries a failed sidebar Recents warmup on the next navigation within five minutes", async () => {
    chatBootstrap.mockRejectedValueOnce(new Error("offline"));
    render({ tasks: tasks(2), navigationKey: "/ACME/inbox" });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    render({ tasks: tasks(2), navigationKey: "/ACME/tasks" });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData([...queryKeys.issues.detail("PAP-0"), "core"])).toMatchObject({ id: "id-0" });
  });

  it("suppresses background chat-bootstrap and task-detail code warming when enabled is false, and warms once enabled", async () => {
    const painted = vi.fn();
    window.addEventListener(TASK_COLLECTION_PAINTED_EVENT, painted);
    try {
      render({ tasks: tasks(4), navigationKey: "/ACME/agents/agent-1/permissions", enabled: false });
      await settle();
      expect(chatBootstrap).not.toHaveBeenCalled();
      expect(painted).not.toHaveBeenCalled();

      render({ tasks: tasks(4), navigationKey: "/ACME/records/marketing/campaigns", enabled: false });
      await settle();
      expect(chatBootstrap).not.toHaveBeenCalled();
      expect(painted).not.toHaveBeenCalled();

      render({ tasks: tasks(4), navigationKey: "/ACME/issues", enabled: true });
      await settle();
      expect(chatBootstrap).toHaveBeenCalledTimes(1);
      expect(painted).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(TASK_COLLECTION_PAINTED_EVENT, painted);
    }
  });

  it("automatically gates non-task navigationKey routes even when enabled is omitted (default sidebar path)", async () => {
    render({ tasks: tasks(4), navigationKey: "/ACME/agents/agent-1/permissions" });
    await settle();
    expect(chatBootstrap).not.toHaveBeenCalled();

    render({ tasks: tasks(4), navigationKey: "/ACME/records/marketing/campaigns" });
    await settle();
    expect(chatBootstrap).not.toHaveBeenCalled();

    render({ tasks: tasks(4), navigationKey: "/ACME/decisions" });
    await settle();
    expect(chatBootstrap).not.toHaveBeenCalled();

    render({ tasks: tasks(4), navigationKey: "/ACME/dashboard" });
    await settle();
    expect(chatBootstrap).not.toHaveBeenCalled();

    render({ tasks: tasks(4), navigationKey: "/ACME/dashboard/live" });
    await settle();
    expect(chatBootstrap).not.toHaveBeenCalled();

    render({ tasks: tasks(4), navigationKey: "/ACME/issues?view=mine" });
    await settle();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
  });

  it("gates automatic sidebar warmup strictly to task-focused routes", () => {
    for (const path of [
      "/issues",
      "/issues/ACME-1",
      "/ACME/issues",
      "/ACME/issues/ACME-1",
      "/tasks",
      "/ACME/tasks",
      "/inbox",
      "/ACME/inbox/mine",
      "/chats",
      "/ACME/chats/agent-1",
    ]) {
      expect(isTaskFocusedWarmupRoute(path), path).toBe(true);
    }

    for (const path of [
      "/",
      "/ACME",
      "/dashboard",
      "/ACME/dashboard",
      "/ACME/dashboard/live",
      "/decisions",
      "/ACME/decisions/queues/approvals",
      "/agents/agent-1/permissions",
      "/ACME/agents/agent-1/permissions",
      "/skills/skill-1",
      "/ACME/skills/skill-1",
      "/company/settings",
      "/ACME/company/settings/connections",
      "/settings",
      "/databases/marketing/campaigns",
      "/ACME/databases/marketing/deliverables",
      "/records/marketing/campaigns",
      "/ACME/records/marketing/deliverables",
      "/activity/runs",
      "/ACME/activity",
      "/ACME/audit",
      "/costs",
      "/ACME/costs",
      "/artifacts",
      "/ACME/artifacts",
      "/apps",
      "/ACME/apps/app-1",
      "/routines",
      "/ACME/routines/routine-1",
      "/org",
      "/ACME/org",
    ]) {
      expect(isTaskFocusedWarmupRoute(path), path).toBe(false);
    }
  });

  it("defers background chat-bootstrap on /chats routes past the initial 2s load window and excludes the active chat", async () => {
    render({
      tasks: [
        { id: "id-0", identifier: "DEMO-0" },
        { id: "id-1", identifier: "DEMO-1" },
      ],
      navigationKey: "/DEMO/chats/agent-1",
    });

    // Must not compete with initial chat load within 2 seconds.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(chatBootstrap).not.toHaveBeenCalled();

    // Once the post-settle defer window completes, background warmup runs once.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    expect(chatBootstrap).toHaveBeenCalledWith("company-1", ["id-0", "id-1"]);
  });

  it("blocks both useRecentTaskOpenWarmup and usePreloadTaskChats on /chats/:agentRef until markAgentChatPainted fires", async () => {
    resetAgentChatPaintedForTest();
    try {
      const recentTargets = [{ id: "recent-1", identifier: "DEMO-10" }];
      const convoTargets = [{ id: "convo-1", identifier: "DEMO-11" }];

      function BothWarmups() {
        useRecentTaskOpenWarmup({
          companyId: "company-1",
          userId: "user-1",
          tasks: recentTargets,
          navigationKey: "/DEMO/chats",
        });
        usePreloadTaskChats("company-1", convoTargets, true, {
          cooldownScope: "agent-conversations",
        });
        return null;
      }

      act(() => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={["/DEMO/chats/builder"]}>
              <BothWarmups />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });

      // Even after 3.5 seconds (past the 2.5s defer), ZERO chat-bootstrap may fire before paint!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500);
      });
      expect(chatBootstrap).not.toHaveBeenCalled();

      // Once conversation messages pass the two-frame paint boundary, warmup schedules and completes cleanly after settle + defer.
      await act(async () => {
        markAgentChatPainted();
        await vi.advanceTimersByTimeAsync(40);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500);
      });
      expect(chatBootstrap).toHaveBeenCalledTimes(1);
      expect(chatBootstrap).toHaveBeenCalledWith("company-1", ["convo-1", "recent-1"]);
    } finally {
      resetAgentChatPaintedForTest();
    }
  });
});
