// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TaskPanelPeekContext, type TaskPanelPeek } from "@/context/TaskPanelPeekContext";
import { TaskPanelIndex, type TaskPanelIndexProps } from "./TaskPanelIndex";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const work = vi.hoisted(() => ({
  tasksIndexed: 0,
  tasksClassified: 0,
  indexLimit: Number.POSITIVE_INFINITY,
  classifyLimit: Number.POSITIVE_INFINITY,
}));
vi.mock("@/lib/task-panel-browse", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/task-panel-browse")>();
  return {
    ...actual,
    buildPanelTaskSearchIndex: ((tasks, assigneeName) => {
      work.tasksIndexed += tasks.length;
      if (work.tasksIndexed > work.indexLimit) {
        throw new Error(`Indexed ${work.tasksIndexed} tasks; the limit is ${work.indexLimit}`);
      }
      return actual.buildPanelTaskSearchIndex(tasks, assigneeName);
    }) as typeof actual.buildPanelTaskSearchIndex,
    classifyRelatedTaskGroup: ((task, viewerUserId) => {
      work.tasksClassified += 1;
      if (work.tasksClassified > work.classifyLimit) {
        throw new Error(`Classified ${work.tasksClassified} tasks; the limit is ${work.classifyLimit}`);
      }
      return actual.classifyRelatedTaskGroup(task, viewerUserId);
    }) as typeof actual.classifyRelatedTaskGroup,
  };
});
vi.mock("@/lib/router", () => ({
  Link: ({ to, children, disableIssueQuicklook: _quicklook, issuePrefetch: _prefetch, state: _state, ...props }: ComponentProps<"a"> & {
    to: string; children?: ReactNode; disableIssueQuicklook?: boolean; issuePrefetch?: unknown; state?: unknown;
  }) => <a href={to} {...props} onClick={(event) => { props.onClick?.(event); event.preventDefault(); }}>{children}</a>,
}));

const now = Date.now();
function task(id: string, overrides: Partial<Issue> = {}): Issue {
  return {
    id,
    companyId: "company",
    identifier: id.toUpperCase(),
    title: `Task ${id}`,
    status: "todo",
    priority: "medium",
    parentId: null,
    assigneeAgentId: null,
    assigneeUserId: null,
    updatedAt: new Date(now - 60_000),
    createdAt: new Date(now - 120_000),
    ...overrides,
  } as Issue;
}

const runningRun = {
  id: "run-1",
  status: "running",
  agentId: "ada",
  invocationSource: "assignment",
  triggerDetail: null,
  startedAt: new Date(now - 30_000).toISOString(),
  finishedAt: null,
  createdAt: new Date(now - 30_000).toISOString(),
};

const parent = task("acm-1", { title: "Launch the store" });
const subtasks = [
  task("acm-2", { parentId: parent.id, status: "done", title: "Write the copy", updatedAt: new Date(now - 180_000) }),
  task("acm-3", {
    parentId: parent.id,
    status: "in_progress",
    activeRun: runningRun,
    title: "Build the page",
    assigneeAgentId: "ada",
    updatedAt: new Date(now - 30_000),
  }),
  task("acm-4", { parentId: parent.id, status: "todo", title: "Price the hats", updatedAt: new Date(now - 90_000) }),
];
const createdTasks = [
  task("acm-5", { status: "blocked", title: "Approve pricing", updatedAt: new Date(now - 15_000) }),
];

let root: Root, container: HTMLDivElement, client: QueryClient;
let apiGetSpy: ReturnType<typeof vi.spyOn>;
const peek: TaskPanelPeek = { open: vi.fn(), isOpen: (ref) => ref === "ACM-3", currentTaskRefs: [parent.id, "ACM-1"] };

async function render(props: Partial<TaskPanelIndexProps> = {}, peekOverride: TaskPanelPeek = peek) {
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <TaskPanelPeekContext.Provider value={peekOverride}>
          <TaskPanelIndex
            task={parent}
            subtasks={subtasks}
            createdTasks={createdTasks}
            {...props}
          />
        </TaskPanelPeekContext.Provider>
      </TooltipProvider>
    </QueryClientProvider>,
  ));
  for (let pass = 0; pass < 3; pass += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}

function button(match: (element: HTMLButtonElement) => boolean) {
  const element = [...container.querySelectorAll("button")].find(match);
  if (!element) throw new Error("Missing button");
  return element;
}

function rowTitles(label: string) {
  return [...container.querySelectorAll(`ul[aria-label="${label}"] li a`)].map((link) => link.textContent);
}

beforeEach(() => {
  work.tasksIndexed = 0;
  work.tasksClassified = 0;
  work.indexLimit = Number.POSITIVE_INFINITY;
  work.classifyLimit = Number.POSITIVE_INFINITY;
  vi.mocked(peek.open).mockClear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  apiGetSpy = vi.spyOn(api, "get").mockImplementation(async (path: string) => {
    if (path.includes("/user-directory")) return { users: [] };
    if (path.includes("/agents")) return [{ id: "ada", name: "Ada" }];
    return [];
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.restoreAllMocks();
});

it("groups subtasks and created tasks into Coordinator Chat status buckets without All tasks", async () => {
  await render();

  expect(container.textContent).not.toContain("All tasks");
  expect(apiGetSpy.mock.calls.some((call: unknown[]) => String(call[0]).includes("/issues?"))).toBe(false);

  const groups = [...container.querySelectorAll('[data-testid^="task-panel-group-"]')].map((el) => el.getAttribute("data-testid"));
  expect(groups).toEqual([
    "task-panel-group-waiting_on_you",
    "task-panel-group-working",
    "task-panel-group-not_started",
    "task-panel-group-resolved",
  ]);

  expect(rowTitles("Waiting on you tasks")).toEqual(["Blocked: Approve pricing"]);
  expect(rowTitles("Working tasks")).toEqual(["In Progress: Build the page"]);
  // Not started and Resolved are collapsed by default.
  expect(rowTitles("Not started tasks")).toEqual([]);
  expect(rowTitles("Resolved tasks")).toEqual([]);

  await act(async () => button((el) => el.textContent?.includes("Not started") === true).click());
  expect(rowTitles("Not started tasks")).toEqual(["Todo: Price the hats"]);

  await act(async () => button((el) => el.textContent?.includes("Resolved") === true).click());
  expect(rowTitles("Resolved tasks")).toEqual(["Done: Write the copy"]);
});

it("keeps Created from and Ancestors at the top and deduplicates them from status groups", async () => {
  const sourceIssue = { id: "chat-1", identifier: "CHAT-1", title: "Chat with Mayer", status: "in_progress" };
  const ancestorIssue = { id: "anc-1", identifier: "ACM-0", title: "Parent epic", status: "in_progress" };
  await render({
    createdFrom: { issue: sourceIssue, agent: { id: "ada", name: "Ada" } } as Issue["createdFrom"],
    ancestors: [ancestorIssue, sourceIssue] as NonNullable<Issue["ancestors"]>,
    createdTasks: [task("anc-1", { title: "Parent epic", status: "in_progress", activeRun: runningRun }), ...createdTasks],
  });

  expect(container.querySelector('section[aria-label="Created from"]')).not.toBeNull();
  expect(container.querySelector('section[aria-label="Ancestors"]')?.textContent).toContain("Parent epic");
  expect(rowTitles("Working tasks")).toEqual(["In Progress: Build the page"]);
});

it("filters related tasks with expandable search and auto-expands collapsed matching groups", async () => {
  await render();

  await act(async () => button((el) => el.getAttribute("aria-label") === "Search related tasks").click());
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Search related tasks"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "hats");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  expect(rowTitles("Not started tasks")).toEqual(["Todo: Price the hats"]);
  expect(container.querySelector('[data-testid="task-panel-group-working"]')).toBeNull();

  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "no-such-task");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(container.textContent).toContain("No related tasks match this search.");
});

it("shows a clean empty state when no related tasks exist", async () => {
  await render({ subtasks: [], createdTasks: [], ancestors: [], createdFrom: null });
  expect(container.textContent).toContain("No related tasks yet.");
  expect(container.textContent).not.toContain("All tasks");
});

it("indexes and classifies a 200-task related list once across searches and repeated renders", async () => {
  const statuses = ["todo", "in_progress", "in_review", "blocked", "backlog", "done", "cancelled"] as const;
  const largeSubtasks = Array.from({ length: 120 }, (_, i) =>
    task(`acm-${1000 + i}`, {
      parentId: parent.id,
      title: `Subtask ${i} ${i % 2 === 0 ? "even" : "odd"}`,
      status: statuses[i % statuses.length],
      activeRun: statuses[i % statuses.length] === "in_progress" ? runningRun : null,
      assigneeAgentId: i % 3 === 0 ? "ada" : null,
      updatedAt: new Date(now - i * 60_000),
    }),
  );
  const largeCreated = Array.from({ length: 80 }, (_, i) =>
    task(`acm-${2000 + i}`, {
      title: `Created ${i} ${i % 2 === 0 ? "even" : "odd"}`,
      status: statuses[i % statuses.length],
      activeRun: statuses[i % statuses.length] === "in_progress" ? runningRun : null,
      assigneeAgentId: i % 3 === 0 ? "ada" : null,
      updatedAt: new Date(now - (120 + i) * 60_000),
    }),
  );

  work.indexLimit = 200 * 3;
  work.classifyLimit = 200 * 2;
  await render({ subtasks: largeSubtasks, createdTasks: largeCreated });

  const indexedAfterLoad = work.tasksIndexed;
  const classifiedAfterLoad = work.tasksClassified;
  expect(indexedAfterLoad).toBeGreaterThanOrEqual(200);
  expect(classifiedAfterLoad).toBe(200);

  // Lock work limits so search typing, group toggles, and repeated renders do zero extra indexing/classification.
  work.indexLimit = indexedAfterLoad;
  work.classifyLimit = classifiedAfterLoad;

  await act(async () => button((el) => el.getAttribute("aria-label") === "Search related tasks").click());
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Search related tasks"]')!;
  for (const query of ["e", "ev", "even", "even ada", ""]) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  await act(async () => button((el) => el.textContent?.includes("Not started") === true).click());
  await render({ subtasks: largeSubtasks, createdTasks: largeCreated });

  expect(work.tasksIndexed).toBe(indexedAfterLoad);
  expect(work.tasksClassified).toBe(classifiedAfterLoad);
});

it("opens rows directly in the side panel when opensOnClick is true", async () => {
  await render({}, { ...peek, opensOnClick: true });

  expect(container.querySelector("button[data-task-peek]")).toBeNull();
  const title = [...container.querySelectorAll<HTMLAnchorElement>('ul[aria-label="Working tasks"] li a')][0]!;
  await act(async () => title.click());
  expect(peek.open).toHaveBeenCalledWith({ taskRef: "ACM-3", title: "Build the page" });

  vi.mocked(peek.open).mockClear();
  const metaClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, metaKey: true });
  await act(async () => { title.dispatchEvent(metaClick); });
  expect(peek.open).not.toHaveBeenCalled();
});
