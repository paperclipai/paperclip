// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TaskPanelPeekContext, type TaskPanelPeek } from "@/context/TaskPanelPeekContext";
import { resetTaskPanelBrowseForTests } from "@/lib/task-panel-browse";
import { TaskPanelIndex } from "./TaskPanelIndex";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const indexWork = vi.hoisted(() => ({ tasksIndexed: 0, limit: Number.POSITIVE_INFINITY }));
vi.mock("@/lib/task-panel-browse", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/task-panel-browse")>();
  return {
    ...actual,
    buildPanelTaskSearchIndex: ((tasks, assigneeName) => {
      indexWork.tasksIndexed += tasks.length;
      if (indexWork.tasksIndexed > indexWork.limit) throw new Error(`Indexed ${indexWork.tasksIndexed} tasks; the limit is ${indexWork.limit}`);
      return actual.buildPanelTaskSearchIndex(tasks, assigneeName);
    }) as typeof actual.buildPanelTaskSearchIndex,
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
    id, companyId: "company", identifier: id.toUpperCase(), title: `Task ${id}`, status: "todo", priority: "medium",
    parentId: null, assigneeAgentId: null, assigneeUserId: null, updatedAt: new Date(now - 60_000), createdAt: new Date(now - 120_000),
    ...overrides,
  } as Issue;
}
const parent = task("acm-1", { title: "Launch the store" });
const subtasks = [
  task("acm-2", { parentId: parent.id, status: "done", title: "Write the copy" }),
  task("acm-3", { parentId: parent.id, status: "in_progress", title: "Build the page", assigneeAgentId: "ada" }),
  task("acm-4", { parentId: parent.id, status: "todo", title: "Price the hats" }),
];
const allTasks = [
  task("acm-9", { title: "Fix the checkout", status: "blocked", updatedAt: new Date(now - 30_000) }),
  ...subtasks,
  parent,
  task("acm-7", { title: "Old cleanup", status: "done", updatedAt: new Date(now - 10 * 86_400_000) }),
];

let root: Root, container: HTMLDivElement, client: QueryClient;
let listedTasks: Issue[] = allTasks;
const peek: TaskPanelPeek = { open: vi.fn(), isOpen: (ref) => ref === "ACM-4", currentTaskRefs: [parent.id, "ACM-1"] };

async function render(peekOverride: TaskPanelPeek = peek) {
  await act(async () => root.render(
    <QueryClientProvider client={client}><TooltipProvider><TaskPanelPeekContext.Provider value={peekOverride}>
      <TaskPanelIndex task={parent} subtasks={subtasks} createdTasks={[]} projects={[]} />
    </TaskPanelPeekContext.Provider></TooltipProvider></QueryClientProvider>,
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
async function type(value: string) {
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Filter tasks"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  resetTaskPanelBrowseForTests();
  listedTasks = allTasks;
  indexWork.tasksIndexed = 0;
  indexWork.limit = Number.POSITIVE_INFINITY;
  vi.mocked(peek.open).mockClear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  vi.spyOn(api, "get").mockImplementation(async (path: string) => {
    if (path.includes("/issues?")) return listedTasks;
    if (path.includes("/user-directory")) return { users: [] };
    if (path.includes("/agents")) return [{ id: "ada", name: "Ada" }];
    return [];
  });
});
afterEach(async () => {
  await act(async () => root.unmount()); client.clear(); container.remove(); vi.restoreAllMocks();
});

it("leads with the subtasks, the next one first, and says how far along they are", async () => {
  await render();
  expect(rowTitles("Subtasks")).toEqual(["In Progress: Build the page", "Todo: Price the hats", "Done: Write the copy"]);
  const meter = container.querySelector('[role="progressbar"]')!;
  expect(meter.getAttribute("aria-valuetext")).toBe("1 of 3 complete. 1 in progress, 1 to do.");
  expect([...meter.children].map((segment) => segment.getAttribute("data-state"))).toEqual(["active", "idle", "done"]);
  expect(container.querySelector('ul[aria-label="Subtasks"] li')?.textContent).toContain("ACM-3");
  expect(container.querySelector('ul[aria-label="Subtasks"] li')?.textContent).toContain("Ada");
  expect(container.querySelector('ul[aria-label="Subtasks"] li')?.textContent).toContain("Next");
});

it("keeps every task behind one header that reads the same collapsed and expanded", async () => {
  await render();
  const header = () => button((element) => element.textContent?.startsWith("All tasks") === true);
  expect(header().textContent).toBe("All tasks(6)");
  expect(header().getAttribute("aria-expanded")).toBe("false");
  expect(container.querySelector('input[aria-label="Filter tasks"]')).toBeNull();
  await act(async () => header().click());
  expect(header().textContent).toBe("All tasks(6)");
  expect(header().getAttribute("aria-expanded")).toBe("true");
  expect(rowTitles("Tasks updated last hour")[0]).toBe("Blocked: Fix the checkout");
  expect(rowTitles("Tasks updated earlier")).toEqual(["Done: Old cleanup"]);
  const viewing = [...container.querySelectorAll('li[aria-current="page"]')].map((row) => row.textContent);
  expect(viewing).toHaveLength(1);
  expect(viewing[0]).toContain("Viewing");
});

it("filters by text and status, and clears both at once", async () => {
  await render();
  await act(async () => button((element) => element.textContent?.startsWith("All tasks") === true).click());
  await type("the");
  expect(button((element) => element.textContent?.startsWith("All tasks") === true).textContent).toBe("All tasks(5 of 6)");
  await act(async () => button((element) => element.getAttribute("aria-label") === "Done, 1 task").click());
  expect(rowTitles("Tasks updated last hour")).toEqual(["Done: Write the copy"]);
  await type("nothing matches this");
  expect(container.textContent).toContain("No tasks match this filter.");
  await act(async () => button((element) => element.textContent === "Clear filter").click());
  expect(container.querySelector<HTMLInputElement>('input[aria-label="Filter tasks"]')?.value).toBe("");
  expect(button((element) => element.textContent?.startsWith("All tasks") === true).textContent).toBe("All tasks(6)");
});

it("opens a task in the side panel from its row, and never offers the task on the page", async () => {
  await render();
  await act(async () => button((element) => element.getAttribute("aria-label") === "Open ACM-3 in the side panel").click());
  expect(peek.open).toHaveBeenCalledWith({ taskRef: "ACM-3", title: "Build the page" });
  expect(button((element) => element.getAttribute("aria-label") === "Show ACM-4 in the side panel").getAttribute("aria-pressed")).toBe("true");
  await act(async () => button((element) => element.textContent?.startsWith("All tasks") === true).click());
  expect(container.querySelector('button[aria-label$="ACM-1 in the side panel"]')).toBeNull();
});

it("opens the task on the page from a row's title", async () => {
  await render();
  const title = [...container.querySelectorAll<HTMLAnchorElement>('ul[aria-label="Subtasks"] li a')][0]!;
  expect(title.getAttribute("href")).toBe("/issues/ACM-3");
  await act(async () => title.click());
  expect(peek.open).not.toHaveBeenCalled();
});

function pointer(target: Element, type: string) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  act(() => { target.dispatchEvent(event); });
}

it("keeps a row's side panel button in place through hover and press, so the click lands", async () => {
  await render();
  const find = () => button((element) => element.getAttribute("aria-label") === "Open ACM-3 in the side panel");
  pointer(find(), "pointerover");
  const hovered = find();
  pointer(hovered, "pointerdown");
  expect(hovered.isConnected).toBe(true);
  await act(async () => hovered.click());
  expect(peek.open).toHaveBeenCalledWith({ taskRef: "ACM-3", title: "Build the page" });
});

it("keeps a status chip in place through hover and press, so the filter toggles", async () => {
  await render();
  await act(async () => button((element) => element.textContent?.startsWith("All tasks") === true).click());
  const find = () => button((element) => element.getAttribute("aria-label") === "Done, 2 tasks");
  pointer(find(), "pointerover");
  const hovered = find();
  pointer(hovered, "pointerdown");
  expect(hovered.isConnected).toBe(true);
  await act(async () => hovered.click());
  expect(find().getAttribute("aria-pressed")).toBe("true");
});

it("shows the status a person sees, not the stored one", async () => {
  listedTasks = [
    task("acm-20", { title: "Watch the deploy", status: "in_progress", displayStatus: "monitoring" }),
    task("acm-21", { title: "Write the notes", status: "in_progress", displayStatus: "in_progress" }),
  ];
  await render();
  await act(async () => button((element) => element.textContent?.startsWith("All tasks") === true).click());
  expect(button((element) => element.getAttribute("aria-label") === "Monitoring, 1 task")).toBeTruthy();
  await act(async () => button((element) => element.getAttribute("aria-label") === "In Progress, 1 task").click());
  expect(rowTitles("Tasks updated last hour")).toEqual(["In Progress: Write the notes"]);
});

it("indexes a full list only when its data arrives, however often the filter changes", async () => {
  const statuses = ["todo", "in_progress", "in_review", "blocked", "backlog", "done", "cancelled"] as const;
  listedTasks = Array.from({ length: 200 }, (_, position) => task(`acm-${1000 + position}`, {
    title: `Task number ${position} ${position % 2 === 0 ? "even" : "odd"}`,
    status: statuses[position % statuses.length],
    assigneeAgentId: position % 3 === 0 ? "ada" : null,
    updatedAt: new Date(now - position * 3_600_000),
  }));
  indexWork.limit = listedTasks.length * 3;
  await render();
  const indexedOnLoad = indexWork.tasksIndexed;
  expect(indexedOnLoad).toBeGreaterThanOrEqual(listedTasks.length);
  indexWork.limit = indexedOnLoad;
  await act(async () => button((element) => element.textContent?.startsWith("All tasks") === true).click());
  expect(button((element) => element.textContent?.startsWith("All tasks") === true).textContent).toBe("All tasks(200+)");
  expect(container.querySelectorAll('[data-slot="task-browse-row"]').length).toBe(200 + subtasks.length);
  for (const query of ["t", "ta", "task number 1", "even ada", "even"]) await type(query);
  await act(async () => button((element) => element.getAttribute("aria-label")?.startsWith("Done, ") === true).click());
  await act(async () => button((element) => element.getAttribute("aria-label")?.startsWith("Blocked, ") === true).click());
  const shownRows = container.querySelectorAll('section[aria-label="All tasks"] [data-slot="task-browse-row"]').length;
  expect(shownRows).toBe(listedTasks.filter((item, position) => position % 2 === 0 && (item.status === "done" || item.status === "blocked")).length);
  await act(async () => button((element) => element.textContent === "Clear").click());
  expect(container.querySelectorAll('section[aria-label="All tasks"] [data-slot="task-browse-row"]').length).toBe(200);
  expect(indexWork.tasksIndexed).toBe(indexedOnLoad);
});

it("hides the side panel button and opens rows directly in the side panel when opensOnClick is true", async () => {
  await render({ ...peek, opensOnClick: true });

  expect(container.querySelector("button[data-task-peek]")).toBeNull();
  const title = [...container.querySelectorAll<HTMLAnchorElement>('ul[aria-label="Subtasks"] li a')][0]!;
  await act(async () => title.click());
  expect(peek.open).toHaveBeenCalledWith({ taskRef: "ACM-3", title: "Build the page" });

  vi.mocked(peek.open).mockClear();
  const metaClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, metaKey: true });
  await act(async () => { title.dispatchEvent(metaClick); });
  expect(peek.open).not.toHaveBeenCalled();

  await act(async () => button((element) => element.textContent?.startsWith("All tasks") === true).click());
  const currentRowLink = container.querySelector<HTMLAnchorElement>('li[aria-current="page"] a')!;
  await act(async () => currentRowLink.click());
  expect(peek.open).not.toHaveBeenCalled();
});
