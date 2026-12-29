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

const parent = task("acm-1", { title: "Launch the store" });
const subtasks = [
  task("acm-2", { parentId: parent.id, status: "done", title: "Write the copy", updatedAt: new Date(now - 180_000) }),
  task("acm-3", { parentId: parent.id, status: "in_progress", title: "Build the page", assigneeAgentId: "ada", updatedAt: new Date(now - 30_000) }),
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
    createdTasks: [task("anc-1", { title: "Parent epic", status: "in_progress" }), ...createdTasks],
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
