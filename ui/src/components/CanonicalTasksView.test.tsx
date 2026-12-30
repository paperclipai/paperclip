// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import * as TaskCollectionModule from "@/components/TaskCollection";
import { CanonicalTasksView, includeVisibleAgentSubtasks, prefetchCanonicalProjectTasks, type CanonicalTasksViewProps } from "./CanonicalTasksView";
import type { TaskListItem } from "@/components/TaskList";
import type { Issue } from "@paperclipai/shared";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-a";
const PROJECT_ID = "project-1";
const USER_ID = "user-a";

const openNewIssueMock = vi.hoisted(() => vi.fn());
const setBreadcrumbsMock = vi.hoisted(() => vi.fn());

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: COMPANY_ID }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: openNewIssueMock }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: setBreadcrumbsMock }),
}));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ userId: USER_ID, loaded: true, enabled: true }),
}));
vi.mock("@/hooks/useWarmTaskDetailCode", () => ({
  useWarmTaskDetailCode: () => {},
}));
vi.mock("@/hooks/useIssueRowDetails", () => ({
  useIssueRowDetails: () => ({
    enrichIssueRow: <T,>(issue: T) => issue,
    error: null,
    retry: vi.fn(),
  }),
}));

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function makeIssue(overrides: Record<string, unknown> = {}) {
  const now = "2026-04-01T12:00:00.000Z";
  return {
    id: "issue-1",
    companyId: COMPANY_ID,
    projectId: PROJECT_ID,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    title: "Project task alpha",
    description: null,
    status: "in_progress",
    displayStatus: "in_progress",
    priority: "medium",
    assigneeAgentId: null,
    assigneeUserId: USER_ID,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: null,
    createdByUserId: USER_ID,
    issueNumber: 1,
    identifier: "PAP-1",
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("CanonicalTasksView", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;
  let requestedUrls: string[];
  let mockIssues: Record<string, unknown>[];
  let mockAttentionIds: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    requestedUrls = [];
    mockAttentionIds = [];
    mockIssues = [
      makeIssue({ id: "issue-1", identifier: "PAP-1", title: "My project task", createdByUserId: USER_ID, assigneeUserId: USER_ID, projectId: PROJECT_ID }),
      makeIssue({ id: "issue-2", identifier: "PAP-2", title: "Teammate project task", createdByUserId: "user-other", assigneeUserId: "user-other", projectId: PROJECT_ID }),
      makeIssue({ id: "issue-3", identifier: "PAP-3", title: "Other project task", createdByUserId: USER_ID, assigneeUserId: USER_ID, projectId: "project-other" }),
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);
        const parsed = new URL(url, "http://localhost");
        if (parsed.pathname.endsWith("/agents")) {
          return Response.json([{ id: "agent-1", companyId: COMPANY_ID, name: "Codex", urlKey: "codex", status: "active", role: "engineer" }]);
        }
        if (parsed.pathname.endsWith("/projects")) {
          return Response.json([
            { id: PROJECT_ID, companyId: COMPANY_ID, name: "Platform Core", urlKey: "platform-core" },
            { id: "project-other", companyId: COMPANY_ID, name: "Other Project", urlKey: "other-project" },
          ]);
        }
        if (parsed.pathname.endsWith("/users/directory")) {
          return Response.json({ users: [] });
        }
        if (parsed.pathname.endsWith("/labels")) {
          return Response.json([]);
        }
        if (parsed.pathname.endsWith("/attention/tasks")) {
          return Response.json({ taskIds: mockAttentionIds });
        }
        if (parsed.pathname.endsWith("/issues")) {
          const projectId = parsed.searchParams.get("projectId");
          const idsParam = parsed.searchParams.get("ids");
          let rows = mockIssues;
          if (projectId) rows = rows.filter((row) => row.projectId === projectId);
          if (idsParam) {
            const idSet = new Set(idsParam.split(","));
            rows = rows.filter((row) => idSet.has(String(row.id)));
          }
          return Response.json(rows);
        }
        return Response.json([]);
      }),
    );

    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  async function renderView(initialEntry: string, props: CanonicalTasksViewProps = {}) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <TooltipProvider>
              <CanonicalTasksView {...props} />
              <LocationProbe />
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();
  }

  it("scopes API requests, hides the project filter, prefills projectId on New Task, and leaves breadcrumbs alone in project mode", async () => {
    await renderView("/ACME/projects/platform-core/issues", {
      projectId: PROJECT_ID,
      projectName: "Platform Core",
    });

    // Does not overwrite ProjectDetail breadcrumbs or rewrite clean project URL
    expect(setBreadcrumbsMock).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/ACME/projects/platform-core/issues");

    // Fetches with projectId and projection=index
    const issueRequests = requestedUrls.filter((u) => u.includes("/issues?"));
    expect(issueRequests.some((u) => u.includes(`projectId=${PROJECT_ID}`) && u.includes("view=index"))).toBe(true);

    // Displays only this project's tasks
    expect(container.textContent).toContain("My project task");
    expect(container.textContent).toContain("Teammate project task");
    expect(container.textContent).not.toContain("Other project task");

    // New Task prefills projectId
    const newTaskButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("New Task"));
    expect(newTaskButton).toBeTruthy();
    await act(async () => {
      newTaskButton!.click();
    });
    expect(openNewIssueMock).toHaveBeenCalledWith({ projectId: PROJECT_ID });

    // Project filter is hidden inside IssueFiltersPopover
    const filterButton = container.querySelector<HTMLButtonElement>('button[title="Filter"]');
    expect(filterButton).toBeTruthy();
    await act(async () => {
      filterButton!.click();
    });
    await flush();
    expect(document.body.textContent).not.toContain("Other Project");
  });

  it("supports view=mine and view=everything in project-scoped mode", async () => {
    await renderView("/ACME/projects/platform-core/issues?view=mine", {
      projectId: PROJECT_ID,
      projectName: "Platform Core",
    });

    expect(container.textContent).toContain("My project task");
    expect(container.textContent).not.toContain("Teammate project task");
    expect(container.textContent).not.toContain("Other project task");

    // Render with view=everything
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderView("/ACME/projects/platform-core/issues?view=everything", {
      projectId: PROJECT_ID,
      projectName: "Platform Core",
    });

    expect(container.textContent).toContain("My project task");
    expect(container.textContent).toContain("Teammate project task");
    expect(container.textContent).not.toContain("Other project task");
  });

  it("supports view=needs_attention in project-scoped mode without failing when other projects have attention tasks", async () => {
    mockAttentionIds = ["issue-1", "issue-3"];
    await renderView("/ACME/projects/platform-core/issues?view=needs_attention", {
      projectId: PROJECT_ID,
      projectName: "Platform Core",
    });

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain("My project task");
    expect(container.textContent).not.toContain("Other project task");
  });

  function taskListRequests() {
    return requestedUrls
      .map((url) => new URL(url, "http://localhost"))
      .filter((url) => url.pathname.endsWith("/issues"))
      .map((url) => url.searchParams);
  }

  it.each([
    ["mine", {}],
    ["all", {}],
    ["needs_attention", {}],
    ["everything", { projectId: PROJECT_ID, projectName: "Platform Core" }],
    ["needs_attention", { projectId: PROJECT_ID, projectName: "Platform Core" }],
  ])("asks for the viewer's read state without filtering rows in view=%s with %o", async (view, props) => {
    mockAttentionIds = ["issue-1"];
    await renderView(`/ACME/issues?view=${view}`, props);

    const requests = taskListRequests();
    expect(requests.length).toBeGreaterThan(0);
    for (const params of requests) {
      expect(params.get("includeReadState")).toBe("true");
      expect(params.has("unreadForUserId")).toBe(false);
    }
  });

  it("still filters to the viewer's unread tasks in the Unread view", async () => {
    await renderView("/ACME/issues?view=unread");

    expect(taskListRequests()[0]?.get("unreadForUserId")).toBe("me");
  });

  it("prefetches project tasks with the viewer's read state", async () => {
    await prefetchCanonicalProjectTasks(client, COMPANY_ID, PROJECT_ID, USER_ID);

    expect(taskListRequests().map((params) => params.get("includeReadState"))).toEqual(["true"]);
  });

  it("syncs column sorting to URL query params and toggles list/board layouts independently of /issues", async () => {
    await renderView("/ACME/projects/platform-core/issues", {
      projectId: PROJECT_ID,
      projectName: "Platform Core",
    });

    const sortButton = container.querySelector<HTMLButtonElement>('button[aria-label^="Task: sort"]');
    expect(sortButton).toBeTruthy();
    await act(async () => {
      sortButton!.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="location"]')?.textContent).toContain("sortField=title");

    // Board toggle persists under project-task-layout key, not coordinator-task-layout
    const boardButton = container.querySelector<HTMLButtonElement>('button[aria-label="Board view"]');
    expect(boardButton).toBeTruthy();
    await act(async () => {
      boardButton!.click();
    });
    expect(boardButton?.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem(JSON.stringify(["paperclip:project-task-layout:v1", COMPANY_ID, USER_ID]))).toBe("board");
    expect(localStorage.getItem(JSON.stringify(["paperclip:coordinator-task-layout:v1", COMPANY_ID, USER_ID]))).toBeNull();
  });

  it("shows project-specific empty state and prefills projectId from empty-state New Task CTA", async () => {
    mockIssues = [];
    await renderView("/ACME/projects/platform-core/issues", {
      projectId: PROJECT_ID,
      projectName: "Platform Core",
    });

    expect(container.textContent).toContain("No tasks in this project");
    const emptyCta = [...container.querySelectorAll("button")].filter((b) => b.textContent?.includes("New Task")).at(-1);
    expect(emptyCta).toBeTruthy();
    await act(async () => {
      emptyCta!.click();
    });
    expect(openNewIssueMock).toHaveBeenCalledWith({ projectId: PROJECT_ID });
  });

  it("migrates saved TaskCollection board layout and preserves Show agent-created tasks filtering in project mode", async () => {
    localStorage.setItem(
      JSON.stringify(["paperclip:task-collection-layout:v1", "project-issues", COMPANY_ID, USER_ID]),
      "board",
    );
    mockIssues = [
      makeIssue({ id: "issue-human", identifier: "PAP-10", title: "Human project task", createdByUserId: USER_ID, createdByAgentId: null, projectId: PROJECT_ID }),
      makeIssue({ id: "issue-agent", identifier: "PAP-11", title: "Agent automation task", createdByUserId: null, createdByAgentId: "agent-1", projectId: PROJECT_ID }),
    ];

    await renderView("/ACME/projects/platform-core/issues", {
      projectId: PROJECT_ID,
      projectName: "Platform Core",
    });

    // Restores Board layout from prior TaskCollection key
    const boardButton = container.querySelector<HTMLButtonElement>('button[aria-label="Board view"]');
    expect(boardButton?.getAttribute("aria-pressed")).toBe("true");

    // Agent-created task is hidden by default until Show agent-created tasks is enabled
    expect(container.textContent).toContain("Human project task");
    expect(container.textContent).not.toContain("Agent automation task");

    const filterButton = container.querySelector<HTMLButtonElement>('button[title="Filter"]');
    expect(filterButton).toBeTruthy();
    await act(async () => {
      filterButton!.click();
    });
    await flush();

    const agentCreatedLabel = [...document.body.querySelectorAll("label, button, [role='checkbox']")].find((el) =>
      el.textContent?.includes("Show agent-created tasks"),
    );
    expect(agentCreatedLabel).toBeTruthy();
    await act(async () => {
      (agentCreatedLabel as HTMLElement).click();
    });
    await flush();

    expect(container.textContent).toContain("Agent automation task");
  });

  it("keeps agent-created subtasks visible beneath human-created parents when Show agent-created tasks is off", async () => {
    mockIssues = [
      makeIssue({ id: "issue-parent", identifier: "PAP-20", title: "Human parent task", createdByUserId: USER_ID, createdByAgentId: null, projectId: PROJECT_ID }),
      makeIssue({ id: "issue-child", identifier: "PAP-21", parentId: "issue-parent", title: "Agent child subtask", createdByUserId: null, createdByAgentId: "agent-1", projectId: PROJECT_ID }),
      makeIssue({ id: "issue-standalone-agent", identifier: "PAP-22", title: "Standalone agent task", createdByUserId: null, createdByAgentId: "agent-1", projectId: PROJECT_ID }),
    ];

    await renderView("/ACME/projects/platform-core/issues", {
      projectId: PROJECT_ID,
      projectName: "Platform Core",
    });

    expect(container.textContent).toContain("Human parent task");
    expect(container.textContent).toContain("Agent child subtask");
    expect(container.textContent).not.toContain("Standalone agent task");
    expect(container.querySelector('button[aria-label="Collapse Human parent task"]')).toBeTruthy();
  });

  it("does not re-include filtered-out siblings under an ancestor-only parent and runs in O(N) on a deep reverse-ordered chain", () => {
    // 1. Ancestor-only parent whose matching child passes a status filter must NOT pull in filtered-out siblings.
    const parent = { issue: makeIssue({ id: "p1", status: "todo", createdByUserId: USER_ID }) as unknown as Issue };
    const matchingChild = { issue: makeIssue({ id: "c1", parentId: "p1", status: "blocked", createdByUserId: USER_ID }) as unknown as Issue };
    const filteredOutSibling = { issue: makeIssue({ id: "c2", parentId: "p1", status: "done", createdByAgentId: "agent-1", createdByUserId: null }) as unknown as Issue };
    const result = includeVisibleAgentSubtasks([parent, matchingChild, filteredOutSibling], [matchingChild]);
    expect(result.map((item) => item.issue.id)).toEqual(["p1", "c1"]);

    // 2. Realistic-size reverse-ordered 300-node chain must complete in O(N) parentId reads (no quadratic rescans).
    const COUNT = 300;
    let parentIdReads = 0;
    const chain: TaskListItem[] = Array.from({ length: COUNT }, (_, index) => {
      // Reverse order: deepest child first, root last.
      const depth = COUNT - 1 - index;
      const base = makeIssue({
        id: `node-${depth}`,
        parentId: depth === 0 ? null : `node-${depth - 1}`,
        createdByUserId: depth === 0 ? USER_ID : null,
        createdByAgentId: depth === 0 ? null : "agent-1",
      }) as unknown as Issue;
      const tracked = new Proxy(base, {
        get(target, prop, receiver) {
          if (prop === "parentId") parentIdReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      return { issue: tracked };
    });
    const rootItem = chain[COUNT - 1]!;
    const expanded = includeVisibleAgentSubtasks(chain, [rootItem]);
    expect(expanded).toHaveLength(COUNT);
    // Strictly linear: <= 3 reads per node (1 to index children + at most 2 in ancestor pass), never O(N^2) = 90,000.
    expect(parentIdReads).toBeLessThanOrEqual(COUNT * 4);
  });

  it("keeps memoized task items stable across expand/collapse renders when data has not changed", async () => {
    const buildSpy = vi.spyOn(TaskCollectionModule, "buildTaskListItems");
    mockIssues = [
      makeIssue({ id: "issue-parent", identifier: "PAP-30", title: "Parent task", createdByUserId: USER_ID, createdByAgentId: null, projectId: PROJECT_ID }),
      makeIssue({ id: "issue-child", identifier: "PAP-31", parentId: "issue-parent", title: "Child subtask", createdByUserId: null, createdByAgentId: "agent-1", projectId: PROJECT_ID }),
    ];

    await renderView("/ACME/projects/platform-core/issues", {
      projectId: PROJECT_ID,
      projectName: "Platform Core",
    });
    const callsAfterMount = buildSpy.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    // Collapsing and expanding a parent task must NOT rebuild task items when underlying query data is unchanged.
    const collapseButton = container.querySelector<HTMLButtonElement>('button[aria-label="Collapse Parent task"]');
    expect(collapseButton).toBeTruthy();
    await act(async () => {
      collapseButton!.click();
    });
    await flush();

    const expandButton = container.querySelector<HTMLButtonElement>('button[aria-label="Expand Parent task"]');
    expect(expandButton).toBeTruthy();
    await act(async () => {
      expandButton!.click();
    });
    await flush();

    expect(buildSpy.mock.calls.length).toBe(callsAfterMount);
    buildSpy.mockRestore();
  });
});
