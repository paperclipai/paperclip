// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TaskPanelPeekContext, type TaskPanelPeek } from "@/context/TaskPanelPeekContext";
import { isTasksTabCarriedTo, resetTaskPanelBrowseForTests } from "@/lib/task-panel-browse";
import { TaskPanelIndex } from "./TaskPanelIndex";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/lib/router", () => ({
  Link: ({ to, children, disableIssueQuicklook: _quicklook, issuePrefetch: _prefetch, state: _state, ...props }: ComponentProps<"a"> & {
    to: string; children?: ReactNode; disableIssueQuicklook?: boolean; issuePrefetch?: unknown; state?: unknown;
  }) => <a href={to} {...props} onClick={(event) => { event.preventDefault(); props.onClick?.(event); }}>{children}</a>,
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
const peek: TaskPanelPeek = { open: vi.fn(), isOpen: (ref) => ref === "ACM-4", currentTaskRefs: [parent.id, "ACM-1"] };

async function render() {
  await act(async () => root.render(
    <QueryClientProvider client={client}><TooltipProvider><TaskPanelPeekContext.Provider value={peek}>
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
  vi.mocked(peek.open).mockClear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  vi.spyOn(api, "get").mockImplementation(async (path: string) => {
    if (path.includes("/issues?")) return allTasks;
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

it("carries the Tasks tab to the task whose title is clicked", async () => {
  await render();
  const title = [...container.querySelectorAll<HTMLAnchorElement>('ul[aria-label="Subtasks"] li a')][0]!;
  expect(title.getAttribute("href")).toBe("/issues/ACM-3");
  await act(async () => title.click());
  expect(isTasksTabCarriedTo({ id: "acm-3", identifier: "ACM-3" })).toBe(true);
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
