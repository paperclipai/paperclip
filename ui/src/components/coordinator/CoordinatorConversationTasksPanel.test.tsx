// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TASK_GROUPS, type Agent, type ConversationTaskHandoff, type ProjectChatTask, type ProjectChatTaskPage } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { projectsApi } from "@/api/projects";
import { MemoryRouter } from "@/lib/router";
import { DialogProvider, useDialogState } from "@/context/DialogContext";
import { TaskPanelPeekContext } from "@/context/TaskPanelPeekContext";
import { ToastProvider } from "@/context/ToastContext";
import {
  CHAT_TASKS_GROUP_PAGE_SIZE,
  CoordinatorConversationTasksPanel,
} from "./CoordinatorConversationTasksPanel";
import { CoordinatorProjectTasksPanel, groupSidebarTasks } from "./CoordinatorProjectTasksPanel";
import { CoordinatorCreatedTaskLink } from "./CoordinatorTaskCommitment";
import { AgentTaskCard } from "@/components/chat/AgentWorkPanels";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const defaultMockHandoffs: ConversationTaskHandoff[] = [
  {
    id: "task-waiting",
    issueId: "task-waiting",
    identifier: "PAP-100",
    title: "Approve rollout plan",
    status: "in_review",
    group: "waiting_on_you",
    groupReason: "Ready for your review",
    sourceRunId: null,
    suggestionInteractionId: null,
    createdAt: "2026-12-28T12:00:00.000Z",
    updatedAt: "2026-12-28T12:30:00.000Z",
  },
  {
    id: "task-1",
    issueId: "task-1",
    identifier: "PAP-101",
    title: "Refactor billing webhook",
    status: "in_progress",
    group: "working",
    groupReason: "Running",
    sourceRunId: null,
    suggestionInteractionId: null,
    createdAt: "2026-12-28T10:00:00.000Z",
    updatedAt: "2026-12-28T11:45:00.000Z",
  },
  {
    id: "task-2",
    issueId: "task-2",
    identifier: "PAP-102",
    title: "Update onboarding checklist",
    status: "todo",
    group: "working",
    groupReason: "Queued",
    sourceRunId: null,
    suggestionInteractionId: null,
    createdAt: "2026-12-28T11:00:00.000Z",
    updatedAt: "2026-12-28T11:15:00.000Z",
  },
  {
    id: "task-resolved",
    issueId: "task-resolved",
    identifier: "PAP-103",
    title: "Ship chat search bar",
    status: "done",
    group: "resolved",
    groupReason: "Done",
    sourceRunId: null,
    suggestionInteractionId: null,
    createdAt: "2026-12-28T09:00:00.000Z",
    updatedAt: "2026-12-28T09:30:00.000Z",
  },
];

let currentHandoffs: ConversationTaskHandoff[] = defaultMockHandoffs;
let currentHasNextPage = false;
let currentIsFetchingNextPage = false;
const fetchNextPageMock = vi.fn();

vi.mock("./CoordinatorChatTaskHandoffs", () => ({
  useCoordinatorChatTaskHandoffs: () => ({
    tasks: currentHandoffs,
    handoffs: currentHandoffs,
    status: "success",
    fetchStatus: "idle",
    isPending: false,
    isError: false,
    error: null,
    data: { pages: [{ items: currentHandoffs, nextCursor: currentHasNextPage ? "next-cursor" : null }], pageParams: [null] },
    hasNextPage: currentHasNextPage,
    isFetchingNextPage: currentIsFetchingNextPage,
    fetchNextPage: fetchNextPageMock,
    refetch: vi.fn(),
  }),
}));

const mockAgents: Agent[] = [
  {
    id: "agent-1",
    companyId: "company-1",
    name: "Antigravity",
    urlKey: "antigravity",
    role: "engineer",
    title: "Staff Engineer",
    status: "idle",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
  } as Agent,
  {
    id: "agent-2",
    companyId: "company-1",
    name: "Mayer",
    urlKey: "mayer",
    role: "general",
    title: "Chief of Staff",
    status: "idle",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
  } as Agent,
];

const mockProjectTasks: ProjectChatTask[] = [
  {
    id: "proj-task-1",
    issueId: "proj-task-1",
    identifier: "PAP-201",
    title: "Ship project chat toggle",
    status: "in_progress",
    assigneeAgentId: "agent-1",
    group: "working",
    groupReason: "Working",
    createdAt: "2026-12-28T10:00:00.000Z",
    updatedAt: "2026-12-28T12:00:00.000Z",
  },
  {
    id: "proj-task-2",
    issueId: "proj-task-2",
    identifier: "PAP-202",
    title: "Audit right sidebar agent indicator",
    status: "in_review",
    assigneeAgentId: "agent-2",
    group: "waiting_on_you",
    groupReason: "Question",
    createdAt: "2026-12-28T08:00:00.000Z",
    updatedAt: "2026-12-28T11:00:00.000Z",
  },
];

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: vi.fn(async () => mockAgents),
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    listChatTasks: vi.fn(async (): Promise<ProjectChatTaskPage> => ({
      items: mockProjectTasks,
      nextCursor: null,
    })),
  },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    chatSettings: vi.fn().mockResolvedValue({ updateLevel: "results", updateNote: null }),
    updateChatSettings: vi.fn(),
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
  }),
  useOptionalCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
  }),
}));

describe("CoordinatorConversationTasksPanel", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    currentHandoffs = defaultMockHandoffs;
    currentHasNextPage = false;
    currentIsFetchingNextPage = false;
    fetchNextPageMock.mockReset();
    vi.mocked(agentsApi.list).mockResolvedValue(mockAgents);
    vi.mocked(projectsApi.listChatTasks).mockResolvedValue({
      items: mockProjectTasks,
      nextCursor: null,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    container.remove();
  });

  async function render(node: React.ReactNode) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ToastProvider>
              <TaskPanelPeekContext.Provider value={{ opensOnClick: true, open: vi.fn(), isOpen: () => false, currentTaskRefs: [] }}>
                {node}
              </TaskPanelPeekContext.Provider>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("omits the redundant Tasks heading and puts expandable search next to Results in one row", async () => {
    await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);

    const section = container.querySelector('section[aria-label="Tasks from this conversation"]');
    expect(section).not.toBeNull();
    expect(section?.querySelector("h1, h2, h3")).toBeNull();

    await vi.waitFor(() => {
      expect(section!.querySelector<HTMLButtonElement>('[data-testid="chat-update-level"]')).not.toBeNull();
    });

    const search = section!.querySelector<HTMLDivElement>("[data-toolbar-search]");
    const trigger = section!.querySelector<HTMLButtonElement>("[data-toolbar-search-trigger]");
    const resultsButton = section!.querySelector<HTMLButtonElement>('[data-testid="chat-update-level"]');

    expect(search).not.toBeNull();
    expect(trigger).not.toBeNull();
    expect(resultsButton).not.toBeNull();
    expect(section!.querySelector('[data-testid="project-tasks-new-task"]')).toBeNull();
    expect(search?.parentElement).toBe(resultsButton?.parentElement);
    expect(search?.getAttribute("data-toolbar-search-expandable")).toBe("true");
    expect(search?.getAttribute("data-expanded")).toBe("false");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");

    // Expand search, filter tasks, then clear and collapse on Escape.
    await act(async () => {
      trigger!.click();
      await Promise.resolve();
    });
    expect(search?.getAttribute("data-expanded")).toBe("true");

    const input = search!.querySelector<HTMLInputElement>("input")!;
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setInputValue.call(input, "billing");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(section!.querySelector('a[href="/PAP/issues/PAP-101"]')).not.toBeNull();
    expect(section!.querySelector('a[href="/PAP/issues/PAP-102"]')).toBeNull();

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(input.value).toBe("");
    expect(section!.querySelector('a[href="/PAP/issues/PAP-102"]')).not.toBeNull();
    expect(search?.getAttribute("data-expanded")).toBe("true");

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await Promise.resolve();
    });
    expect(search?.getAttribute("data-expanded")).toBe("false");
  });

  it("renders muted group headers with right-side carets, borderless list rows without status copy, aligned status icons, and compact timestamps", async () => {
    await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);

    const groupsWrapper = container.querySelector('[data-testid="conversation-tasks-groups"]');
    expect(groupsWrapper?.className).toContain("space-y-5");

    const resolvedTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="conversation-tasks-resolved"] button',
    );
    expect(resolvedTrigger).not.toBeNull();
    expect(resolvedTrigger!.className).toContain("text-muted-foreground");
    expect(resolvedTrigger!.className).toContain("justify-between");
    // Caret sits on the right (last element inside the trigger).
    expect(resolvedTrigger!.lastElementChild?.tagName.toLowerCase()).toBe("svg");

    await act(async () => {
      resolvedTrigger!.click();
    });

    for (const group of ["waiting_on_you", "working", "resolved"] as const) {
      const section = container.querySelector(`[data-testid="conversation-tasks-${group}"]`);
      expect(section).not.toBeNull();
      const link = section!.querySelector<HTMLAnchorElement>("a.coordinator-created-task");
      expect(link).not.toBeNull();
      expect(link!.classList.contains("coordinator-created-task-list")).toBe(true);
      expect(link!.closest(".border-border")).toBeNull();
      expect(link!.closest(".bg-card")).toBeNull();
      // Status icon sits inside a title-line-height slot.
      const iconSlot = link!.querySelector('[data-status-icon-slot="true"]');
      expect(iconSlot).not.toBeNull();
      expect(iconSlot!.className).toContain("h-5");
      // Right side renders a compact relative time element and no trailing caret icon.
      const timeEl = link!.querySelector("time");
      expect(timeEl).not.toBeNull();
      expect(link!.lastElementChild).toBe(timeEl);
    }

    const waitingLink = container.querySelector<HTMLAnchorElement>('a[href="/PAP/issues/PAP-100"]')!;
    expect(waitingLink.textContent).toContain("Approve rollout plan");
    expect(waitingLink.textContent).not.toContain("PAP-100");
    expect(waitingLink.textContent).not.toContain("Ready for your review");

    const workingLink = container.querySelector<HTMLAnchorElement>('a[href="/PAP/issues/PAP-101"]')!;
    expect(workingLink.textContent).toContain("Refactor billing webhook");
    expect(workingLink.textContent).not.toContain("PAP-101");
    expect(workingLink.textContent).not.toContain("Running");
    expect(workingLink.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-28T11:45:00.000Z");
  });

  it("keeps search results borderless and compact without task IDs or redundant status text", async () => {
    await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);

    const trigger = container.querySelector<HTMLButtonElement>("[data-toolbar-search-trigger]")!;
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search conversation tasks"]')!;
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setInputValue.call(input, "PAP-103");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const resolvedSection = container.querySelector('[data-testid="conversation-tasks-resolved"]');
    expect(resolvedSection).not.toBeNull();
    const link = resolvedSection!.querySelector<HTMLAnchorElement>("a.coordinator-created-task");
    expect(link).not.toBeNull();
    expect(link!.classList.contains("coordinator-created-task-list")).toBe(true);
    expect(link!.closest(".border-border")).toBeNull();
    expect(link!.textContent).toContain("Ship chat search bar");
    expect(link!.textContent).not.toContain("PAP-103");
    expect(link!.querySelector("span.flex-1")?.textContent).toBe("Ship chat search bar");
  });

  it("paginates large groups like Resolved incrementally and triggers server pagination at the end", async () => {
    const resolvedTasks: ConversationTaskHandoff[] = Array.from({ length: CHAT_TASKS_GROUP_PAGE_SIZE + 5 }, (_, index) => ({
      id: `task-resolved-${index}`,
      issueId: `task-resolved-${index}`,
      identifier: `PAP-${200 + index}`,
      title: `Resolved task ${index + 1}`,
      status: "done",
      group: "resolved",
      groupReason: "Done",
      sourceRunId: null,
      suggestionInteractionId: null,
      createdAt: new Date(Date.parse("2026-12-28T12:00:00.000Z") - index * 60_000).toISOString(),
      updatedAt: new Date(Date.parse("2026-12-28T12:00:00.000Z") - index * 60_000).toISOString(),
    }));
    currentHandoffs = [defaultMockHandoffs[0]!, ...resolvedTasks];
    currentHasNextPage = true;

    await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);

    const resolvedTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="conversation-tasks-resolved"] button',
    )!;
    await act(async () => {
      resolvedTrigger.click();
    });

    const resolvedSection = container.querySelector('[data-testid="conversation-tasks-resolved"]')!;
    expect(resolvedSection.querySelectorAll("a.coordinator-created-task")).toHaveLength(CHAT_TASKS_GROUP_PAGE_SIZE);

    const loadMoreBtn = resolvedSection.querySelector<HTMLButtonElement>('[data-testid="conversation-tasks-resolved-load-more"]')!;
    expect(loadMoreBtn).not.toBeNull();
    expect(loadMoreBtn.textContent).toContain("Show more (5+ remaining)");

    await act(async () => {
      loadMoreBtn.click();
    });
    expect(resolvedSection.querySelectorAll("a.coordinator-created-task")).toHaveLength(CHAT_TASKS_GROUP_PAGE_SIZE + 5);
    expect(fetchNextPageMock).not.toHaveBeenCalled();

    // Now all loaded resolved items are visible, and server has more pages: clicking triggers fetchNextPage.
    const serverLoadMoreBtn = resolvedSection.querySelector<HTMLButtonElement>('[data-testid="conversation-tasks-resolved-load-more"]')!;
    expect(serverLoadMoreBtn).not.toBeNull();
    expect(serverLoadMoreBtn.textContent).toBe("Load more");
    await act(async () => {
      serverLoadMoreBtn.click();
    });
    expect(fetchNextPageMock).toHaveBeenCalledTimes(1);
  });

  it("preserves the default card variant of CoordinatorCreatedTaskLink for chat thread cards", async () => {
    await render(<CoordinatorCreatedTaskLink task={defaultMockHandoffs[1]!} />);
    const link = container.querySelector<HTMLAnchorElement>("a.coordinator-created-task");
    expect(link).not.toBeNull();
    expect(link!.classList.contains("coordinator-created-task-list")).toBe(false);
    expect(link!.textContent).toContain("PAP-101 · Running");
    expect(link!.lastElementChild?.tagName.toLowerCase()).toBe("svg");
  });

  it("shows the assigned agent indicator in place of the task ID below the title on right-sidebar task links", async () => {
    await render(
      <CoordinatorCreatedTaskLink
        task={defaultMockHandoffs[1]!}
        assigneeAgent={mockAgents[0]}
        variant="list"
      />,
    );
    const link = container.querySelector<HTMLAnchorElement>("a.coordinator-created-task")!;
    const indicator = link.querySelector<HTMLElement>('[data-slot="task-assignee-indicator"]');
    expect(indicator).not.toBeNull();
    expect(indicator?.getAttribute("title")).toBe("Assigned to Antigravity");
    expect(indicator?.textContent).toContain("Antigravity");
    expect(indicator?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();
    expect(link.textContent).not.toContain("PAP-101");
    const timeEl = link.querySelector("time");
    expect(link.lastElementChild).toBe(timeEl);
    expect(indicator?.closest("span.flex-1")?.textContent).toContain(defaultMockHandoffs[1]!.title);
  });

  it("shows the assigned agent indicator in place of the task ID on AgentTaskCard", async () => {
    await render(
      <AgentTaskCard
        task={{
          id: "task-card-1",
          companyId: "company-1",
          identifier: "PAP-404",
          title: "Investigate webhook retries",
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: "agent-1",
          assigneeUserId: null,
          projectId: "project-1",
          createdAt: new Date("2026-12-28T10:00:00.000Z"),
          updatedAt: new Date("2026-12-28T11:45:00.000Z"),
        } as never}
        assigneeAgent={mockAgents[0]}
      />,
    );
    const card = container.querySelector<HTMLAnchorElement>('[data-testid="agent-task-card"]')!;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain("Investigate webhook retries");
    expect(card.textContent).not.toContain("PAP-404");
    const indicator = card.querySelector<HTMLElement>('[data-slot="task-assignee-indicator"]');
    expect(indicator).not.toBeNull();
    expect(indicator?.textContent).toContain("Antigravity");
    expect(indicator?.querySelector('[data-slot="agent-avatar"]')).not.toBeNull();
    expect(card.querySelector("time")).not.toBeNull();
  });

  it("renders a plus icon immediately left of search in CoordinatorProjectTasksPanel that opens new task scoped to the project", async () => {
    function DialogStateProbe() {
      const { newIssueOpen, newIssueDefaults } = useDialogState();
      return (
        <output
          data-testid="dialog-state-probe"
          data-open={String(newIssueOpen)}
          data-project-id={newIssueDefaults.projectId ?? ""}
        />
      );
    }

    await render(
      <DialogProvider>
        <CoordinatorProjectTasksPanel
          companyId="company-1"
          projectId="project-1"
          conversationIssueId="chat-1"
        />
        <DialogStateProbe />
      </DialogProvider>,
    );

    const section = container.querySelector('section[aria-label="Project tasks"]');
    expect(section).not.toBeNull();

    await vi.waitFor(() => {
      expect(section!.querySelector<HTMLButtonElement>('[data-testid="chat-update-level"]')).not.toBeNull();
    });

    const addButton = section!.querySelector<HTMLButtonElement>('[data-testid="project-tasks-new-task"]');
    const search = section!.querySelector<HTMLDivElement>("[data-toolbar-search]");
    const trigger = section!.querySelector<HTMLButtonElement>("[data-toolbar-search-trigger]");
    const resultsButton = section!.querySelector<HTMLButtonElement>('[data-testid="chat-update-level"]');

    expect(addButton).not.toBeNull();
    expect(addButton?.getAttribute("aria-label")).toBe("Add new task in this project");
    expect(addButton?.getAttribute("title")).toBe("Add new task in this project");
    expect(addButton?.parentElement).toBe(search?.parentElement);
    expect(addButton?.nextElementSibling).toBe(search);
    expect(search?.parentElement).toBe(resultsButton?.parentElement);

    const probe = container.querySelector<HTMLOutputElement>('[data-testid="dialog-state-probe"]')!;
    expect(probe.dataset.open).toBe("false");

    await act(async () => {
      addButton!.click();
      await Promise.resolve();
    });

    expect(probe.dataset.open).toBe("true");
    expect(probe.dataset.projectId).toBe("project-1");

    // Expanding and collapsing search keeps the plus button cleanly positioned to its left.
    await act(async () => {
      trigger!.click();
      await Promise.resolve();
    });
    expect(search?.getAttribute("data-expanded")).toBe("true");
    expect(addButton?.nextElementSibling).toBe(search);

    const input = search!.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await Promise.resolve();
    });
    expect(search?.getAttribute("data-expanded")).toBe("false");
    expect(addButton?.nextElementSibling).toBe(search);
  });

  it("renders project-scoped tasks grouped with assigned agent indicators and no task IDs in CoordinatorProjectTasksPanel", async () => {
    await render(
      <CoordinatorProjectTasksPanel
        companyId="company-1"
        projectId="project-1"
        conversationIssueId="chat-1"
      />,
    );

    await vi.waitFor(() => {
      const taskOne = container.querySelector<HTMLAnchorElement>('a[href="/PAP/issues/PAP-201"]');
      const taskTwo = container.querySelector<HTMLAnchorElement>('a[href="/PAP/issues/PAP-202"]');
      expect(taskOne?.querySelector('[data-slot="task-assignee-indicator"]')?.textContent).toContain("Antigravity");
      expect(taskOne?.textContent).not.toContain("PAP-201");
      expect(taskTwo?.querySelector('[data-slot="task-assignee-indicator"]')?.textContent).toContain("Mayer");
      expect(taskTwo?.textContent).not.toContain("PAP-202");
    });
  });

  it("uses server-computed task groups, paginates older project tasks across pages, and searches older tasks on the server", async () => {
    const page1: ProjectChatTaskPage = {
      items: [
        {
          id: "blocked-on-task",
          issueId: "blocked-on-task",
          identifier: "PAP-301",
          title: "Waiting on upstream dependency",
          status: "blocked",
          assigneeAgentId: "agent-1",
          group: "working",
          groupReason: "Waiting on PAP-300",
          createdAt: "2026-12-28T12:00:00.000Z",
          updatedAt: "2026-12-28T12:00:00.000Z",
        },
        {
          id: "pending-question",
          issueId: "pending-question",
          identifier: "PAP-302",
          title: "Confirm deployment window",
          status: "in_progress",
          assigneeAgentId: "agent-2",
          group: "waiting_on_you",
          groupReason: "Question",
          createdAt: "2026-12-28T11:00:00.000Z",
          updatedAt: "2026-12-28T11:00:00.000Z",
        },
      ],
      nextCursor: "cursor-page-2",
    };
    const page2: ProjectChatTaskPage = {
      items: [
        {
          id: "older-open",
          issueId: "older-open",
          identifier: "PAP-050",
          title: "Older open billing fix",
          status: "in_progress",
          assigneeAgentId: "agent-1",
          group: "working",
          groupReason: "Working",
          createdAt: "2026-12-20T09:00:00.000Z",
          updatedAt: "2026-12-20T09:00:00.000Z",
        },
      ],
      nextCursor: null,
    };
    const searchMatch: ProjectChatTaskPage = {
      items: [
        {
          id: "very-old-task",
          issueId: "very-old-task",
          identifier: "PAP-012",
          title: "Archive old webhooks",
          status: "todo",
          assigneeAgentId: "agent-2",
          group: "not_started",
          groupReason: "Not started",
          createdAt: "2026-12-01T09:00:00.000Z",
          updatedAt: "2026-12-01T09:00:00.000Z",
        },
      ],
      nextCursor: null,
    };

    vi.mocked(projectsApi.listChatTasks).mockImplementation(async (_projectId, params) => {
      if (params?.q === "webhooks") return searchMatch;
      if (params?.cursor === "cursor-page-2") return page2;
      return page1;
    });

    await render(
      <CoordinatorProjectTasksPanel
        companyId="company-1"
        projectId="project-1"
        conversationIssueId="chat-1"
      />,
    );

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="conversation-tasks-working"] a[href="/PAP/issues/PAP-301"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="conversation-tasks-waiting_on_you"] a[href="/PAP/issues/PAP-302"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="conversation-tasks-waiting_on_you"] a[href="/PAP/issues/PAP-301"]')).toBeNull();

    const loadMoreBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Load more tasks"),
    );
    expect(loadMoreBtn).toBeTruthy();
    await act(async () => {
      loadMoreBtn!.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="conversation-tasks-working"] a[href="/PAP/issues/PAP-050"]')).not.toBeNull();
    });

    const trigger = container.querySelector<HTMLButtonElement>("[data-toolbar-search-trigger]")!;
    await act(async () => {
      trigger.click();
    });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search project tasks"]')!;
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setInputValue.call(input, "webhooks");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="conversation-tasks-not_started"] a[href="/PAP/issues/PAP-012"]')).not.toBeNull();
    });
  });

  it("groups and resolves assignees across 300 project tasks and 200 agents within a deterministic linear work bound", async () => {
    const AGENT_COUNT = 200;
    const TASK_COUNT = 300;
    const largeAgents: Agent[] = Array.from({ length: AGENT_COUNT }, (_, idx) => ({
      id: `agent-${idx}`,
      companyId: "company-1",
      name: `Agent ${String(idx).padStart(3, "0")}`,
      urlKey: `agent-${idx}`,
      role: "engineer",
      title: "Engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    }) as Agent);

    const groupsCycle = TASK_GROUPS;
    const largeTasks: ProjectChatTask[] = Array.from({ length: TASK_COUNT }, (_, idx) => ({
      id: `large-task-${idx}`,
      issueId: `large-task-${idx}`,
      identifier: `PAP-${1000 + idx}`,
      title: `Project work item ${idx}`,
      status: idx % 4 === 3 ? "done" : idx % 4 === 2 ? "todo" : "in_progress",
      assigneeAgentId: `agent-${idx % AGENT_COUNT}`,
      group: groupsCycle[idx % groupsCycle.length],
      groupReason: "Working",
      createdAt: "2026-12-28T10:00:00.000Z",
      updatedAt: "2026-12-28T12:00:00.000Z",
    }));

    vi.mocked(agentsApi.list).mockResolvedValue(largeAgents);
    vi.mocked(projectsApi.listChatTasks).mockResolvedValue({
      items: largeTasks,
      nextCursor: null,
    });

    let visitCount = 0;
    const grouped = groupSidebarTasks(largeTasks, () => {
      visitCount += 1;
      if (visitCount > TASK_COUNT) {
        throw new Error(`Exceeded O(N) grouping visit budget (${visitCount} > ${TASK_COUNT})`);
      }
    });
    expect(visitCount).toBe(TASK_COUNT);
    expect(grouped.map((entry) => [entry.group, entry.tasks.length])).toEqual(
      TASK_GROUPS.map((group) => [group, TASK_COUNT / TASK_GROUPS.length]),
    );

    let agentIdReads = 0;
    const MAX_AGENT_ID_READS = TASK_COUNT * 4 + AGENT_COUNT * 2;
    const instrumentedTasks = largeTasks.map((task) => {
      const value = task.assigneeAgentId;
      return Object.defineProperty({ ...task }, "assigneeAgentId", {
        enumerable: true,
        get() {
          agentIdReads += 1;
          if (agentIdReads > MAX_AGENT_ID_READS) {
            throw new Error(`Exceeded deterministic assignee lookup budget (${agentIdReads} > ${MAX_AGENT_ID_READS})`);
          }
          return value;
        },
      }) as ProjectChatTask;
    });
    vi.mocked(projectsApi.listChatTasks).mockResolvedValue({
      items: instrumentedTasks,
      nextCursor: null,
    });

    await render(
      <CoordinatorProjectTasksPanel
        companyId="company-1"
        projectId="project-large"
        conversationIssueId="chat-1"
      />,
    );

    const expectedPerGroup = String(TASK_COUNT / TASK_GROUPS.length);
    await vi.waitFor(() => {
      const waitingHeader = container.querySelector('[data-testid="conversation-tasks-waiting_on_you"] button');
      const workingHeader = container.querySelector('[data-testid="conversation-tasks-working"] button');
      expect(waitingHeader?.textContent).toContain(expectedPerGroup);
      expect(workingHeader?.textContent).toContain(expectedPerGroup);
    });

    const waitingSection = container.querySelector('[data-testid="conversation-tasks-waiting_on_you"]')!;
    expect(waitingSection.querySelectorAll("a.coordinator-created-task")).toHaveLength(CHAT_TASKS_GROUP_PAGE_SIZE);

    await vi.waitFor(() => {
      const firstLink = container.querySelector<HTMLAnchorElement>('a[href="/PAP/issues/PAP-1000"]');
      expect(firstLink?.querySelector('[data-slot="task-assignee-indicator"]')?.textContent).toContain("Agent 000");
    });
    expect(agentIdReads).toBeGreaterThan(0);
    expect(agentIdReads).toBeLessThanOrEqual(MAX_AGENT_ID_READS);
  });

  it("emits semantic transition cues on live arrivals, cross-section moves, in-place updates, and collapsed-section landings without flashing on initial mount", async () => {
    await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);

    // Cold initial load should never flash arrival cues or group pulses.
    expect(container.querySelector("[data-task-cue]")).toBeNull();
    expect(container.querySelector("[data-group-pulse]")).toBeNull();
    expect(container.querySelector('[data-testid="conversation-tasks-working"] [data-animated-count="true"]')).not.toBeNull();

    // 1. Live task arrival in Working.
    const arrivedTask: ConversationTaskHandoff = {
      id: "task-new",
      issueId: "task-new",
      identifier: "PAP-109",
      title: "Verify webhook retries",
      status: "in_progress",
      group: "working",
      groupReason: "Running",
      sourceRunId: null,
      suggestionInteractionId: null,
      createdAt: "2026-12-28T13:00:00.000Z",
      updatedAt: "2026-12-28T13:00:00.000Z",
    };
    currentHandoffs = [arrivedTask, ...defaultMockHandoffs];
    await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);
    expect(container.querySelector('[data-task-row-id="task-new"]')?.getAttribute("data-task-cue")).toBe("arrived");

    // 2. Cross-section move: Working -> Waiting on you (open -> open).
    currentHandoffs = currentHandoffs.map((task) =>
      task.id === "task-1"
        ? { ...task, status: "in_review", group: "waiting_on_you", groupReason: "Ready for your review", updatedAt: "2026-12-28T13:01:00.000Z" }
        : task,
    );
    await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);
    const movedRow = container.querySelector('[data-testid="conversation-tasks-waiting_on_you"] [data-task-row-id="task-1"]');
    expect(movedRow).not.toBeNull();
    expect(movedRow?.getAttribute("data-task-cue")).toBe("needs_you");
    expect(movedRow?.querySelector('[data-status-burst="review"]')).not.toBeNull();

    // 3. Cross-section move into collapsed Resolved -> pulses the Resolved trigger + shows +1 delta.
    currentHandoffs = currentHandoffs.map((task) =>
      task.id === "task-new"
        ? { ...task, status: "done", group: "resolved", groupReason: "Done", updatedAt: "2026-12-28T13:02:00.000Z" }
        : task,
    );
    await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);
    const resolvedTrigger = container.querySelector('[data-testid="conversation-tasks-resolved"] button');
    expect(resolvedTrigger?.getAttribute("data-group-pulse")).toBe("resolved");
    expect(resolvedTrigger?.textContent).toContain("2");
    expect(resolvedTrigger?.querySelector(".chat-tasks-count-delta")?.textContent).toBe("+1");

    // 4. In-place completion inside an open section fires the emerald micro-burst sparks.
    currentHandoffs = currentHandoffs.map((task) =>
      task.id === "task-2"
        ? { ...task, status: "done", title: "Update onboarding checklist (v2)", updatedAt: "2026-12-28T13:03:00.000Z" }
        : task,
    );
    await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);
    const updatedRow = container.querySelector('[data-task-row-id="task-2"]');
    expect(updatedRow?.getAttribute("data-task-cue")).toBe("resolved");
    expect(updatedRow?.querySelector('[data-status-burst="done"]')).not.toBeNull();
    expect(updatedRow?.textContent).toContain("Update onboarding checklist (v2)");
  });

  it("respects reduced motion by suppressing transition cues and rolling counters while keeping live state accurate", async () => {
    await render(
      <MotionConfig reducedMotion="always">
        <CoordinatorConversationTasksPanel conversationIssueId="chat-1" />
      </MotionConfig>,
    );

    const section = container.querySelector('section[aria-label="Tasks from this conversation"]');
    expect(section?.getAttribute("data-reduced-motion")).toBe("true");
    expect(section?.querySelector('[data-animated-count="true"]')).toBeNull();

    // Move task-1 to waiting_on_you and add a new task while reduced motion is active.
    currentHandoffs = [
      ...defaultMockHandoffs.map((task) =>
        task.id === "task-1"
          ? { ...task, status: "in_review" as const, group: "waiting_on_you" as const, updatedAt: "2026-12-28T13:10:00.000Z" }
          : task,
      ),
    ];
    await render(
      <MotionConfig reducedMotion="always">
        <CoordinatorConversationTasksPanel conversationIssueId="chat-1" />
      </MotionConfig>,
    );

    expect(section?.querySelector("[data-task-cue]")).toBeNull();
    expect(section?.querySelector("[data-group-pulse]")).toBeNull();
    expect(section?.querySelector("[data-status-burst]")).toBeNull();
    expect(section?.querySelector('[data-testid="conversation-tasks-waiting_on_you"] a[href="/PAP/issues/PAP-101"]')).not.toBeNull();
  });

  it("preserves keyboard focus on a highlighted task row and keeps the count pill container mounted across updates", async () => {
    vi.useFakeTimers();
    try {
      await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);

      const countContainerBefore = container.querySelector('[data-testid="conversation-tasks-working"] [data-animated-count="true"]');
      expect(countContainerBefore).not.toBeNull();

      // Arrive a new live task into Working.
      const arrivedTask: ConversationTaskHandoff = {
        id: "task-focus-check",
        issueId: "task-focus-check",
        identifier: "PAP-199",
        title: "Keep keyboard focus intact",
        status: "in_progress",
        group: "working",
        groupReason: "Running",
        sourceRunId: null,
        suggestionInteractionId: null,
        createdAt: "2026-12-28T14:00:00.000Z",
        updatedAt: "2026-12-28T14:00:00.000Z",
      };
      currentHandoffs = [arrivedTask, ...defaultMockHandoffs];
      await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);

      const countContainerAfter = container.querySelector('[data-testid="conversation-tasks-working"] [data-animated-count="true"]');
      expect(countContainerAfter).toBe(countContainerBefore);
      const firstFlashLayer = container.querySelector('[data-testid="conversation-tasks-working"] .chat-tasks-count-pill-flash');
      expect(firstFlashLayer).not.toBeNull();
      const firstTextFlash = countContainerAfter?.getAttribute("data-count-text-flash");
      expect(firstTextFlash).toMatch(/^working-[01]$/);

      // A second rapid arrival before the first flash clears must remount only the decorative flash layer
      // and toggle the text-color flash parity on the mounted digit container.
      const secondArrival: ConversationTaskHandoff = {
        ...arrivedTask,
        id: "task-focus-check-2",
        issueId: "task-focus-check-2",
        identifier: "PAP-200",
        title: "Second rapid live task",
        createdAt: "2026-12-28T14:01:00.000Z",
        updatedAt: "2026-12-28T14:01:00.000Z",
      };
      currentHandoffs = [secondArrival, arrivedTask, ...defaultMockHandoffs];
      await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);

      const secondFlashLayer = container.querySelector('[data-testid="conversation-tasks-working"] .chat-tasks-count-pill-flash');
      expect(secondFlashLayer).not.toBeNull();
      expect(secondFlashLayer).not.toBe(firstFlashLayer);
      const countContainerSecond = container.querySelector('[data-testid="conversation-tasks-working"] [data-animated-count="true"]');
      expect(countContainerSecond).toBe(countContainerBefore);
      expect(countContainerSecond?.getAttribute("data-count-text-flash")).toMatch(/^working-[01]$/);
      expect(countContainerSecond?.getAttribute("data-count-text-flash")).not.toBe(firstTextFlash);

      const link = container.querySelector<HTMLAnchorElement>('a[href="/PAP/issues/PAP-199"]')!;
      expect(link).not.toBeNull();
      link.focus();
      expect(document.activeElement).toBe(link);

      // Advance past the wash/settle cleanup window; the link node must stay mounted and focused.
      await act(async () => {
        vi.advanceTimersByTime(1500);
        await Promise.resolve();
      });

      expect(container.querySelector('[data-task-row-id="task-focus-check"]')?.getAttribute("data-task-cue")).toBeNull();
      expect(container.querySelector('a[href="/PAP/issues/PAP-199"]')).toBe(link);
      expect(document.activeElement).toBe(link);

      // While searching, a live arrival that does not match the search must NOT flash the unchanged filtered count.
      const searchTrigger = container.querySelector<HTMLButtonElement>("[data-toolbar-search-trigger]")!;
      await act(async () => {
        searchTrigger.click();
        await Promise.resolve();
      });
      const input = container.querySelector<HTMLInputElement>('input[aria-label="Search conversation tasks"]')!;
      const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => {
        setInputValue.call(input, "billing");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const nonMatchingArrival: ConversationTaskHandoff = {
        ...arrivedTask,
        id: "task-unmatched-search",
        issueId: "task-unmatched-search",
        identifier: "PAP-201",
        title: "Unrelated sidebar polish",
        createdAt: "2026-12-28T14:02:00.000Z",
        updatedAt: "2026-12-28T14:02:00.000Z",
      };
      currentHandoffs = [nonMatchingArrival, secondArrival, arrivedTask, ...defaultMockHandoffs];
      await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-1" />);
      expect(container.querySelector('[data-testid="conversation-tasks-working"] .chat-tasks-count-pill-flash')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles hundreds of tasks with bounded style reads and timers, and ignores historical server pages as live activity", async () => {
    vi.useFakeTimers();
    const MAX_STYLE_READS = 20;
    const MAX_CUE_TIMERS = 16;
    let styleReadCount = 0;
    let panelTimerCreates = 0;
    let activePanelTimers = 0;

    const origGetComputedStyle = window.getComputedStyle.bind(window);
    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      if (el === document.documentElement) {
        styleReadCount += 1;
        if (styleReadCount > MAX_STYLE_READS) {
          throw new Error(`Excessive root getComputedStyle calls: ${styleReadCount} > ${MAX_STYLE_READS}`);
        }
      }
      return origGetComputedStyle(el, pseudo);
    });

    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const trackedHandles = new Set<ReturnType<typeof setTimeout>>();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      const handle = origSetTimeout(
        (...cbArgs: unknown[]) => {
          if (trackedHandles.delete(handle)) activePanelTimers -= 1;
          if (typeof fn === "function") fn(...cbArgs);
        },
        delay,
        ...args,
      );
      if (typeof delay === "number" && delay >= 400 && delay <= 2500) {
        panelTimerCreates += 1;
        activePanelTimers += 1;
        trackedHandles.add(handle);
        if (panelTimerCreates > MAX_CUE_TIMERS) {
          throw new Error(`Excessive cue/pulse timers created for large conversation: ${panelTimerCreates} > ${MAX_CUE_TIMERS}`);
        }
      }
      return handle;
    }) as unknown as typeof setTimeout);
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined && trackedHandles.delete(handle)) {
        activePanelTimers -= 1;
      }
      return origClearTimeout(handle);
    }) as typeof clearTimeout);

    try {
      const baseMs = Date.parse("2026-12-28T12:00:00.000Z");
      const initial300: ConversationTaskHandoff[] = Array.from({ length: 300 }, (_, i) => ({
        id: `bulk-task-${i}`,
        issueId: `bulk-task-${i}`,
        identifier: `PAP-${1000 + i}`,
        title: `Bulk conversation task ${i}`,
        status: i < 20 ? "in_progress" : "done",
        group: i < 20 ? "working" : "resolved",
        groupReason: i < 20 ? "Running" : "Done",
        sourceRunId: null,
        suggestionInteractionId: null,
        createdAt: new Date(baseMs - i * 60_000).toISOString(),
        updatedAt: new Date(baseMs - i * 60_000).toISOString(),
      }));
      currentHandoffs = initial300;
      await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-bulk" />);

      // Initial mount of 300 tasks must read root styles once (O(1)), not per row, and emit zero cues.
      expect(styleReadCount).toBeLessThanOrEqual(3);
      expect(panelTimerCreates).toBe(0);
      expect(container.querySelector("[data-task-cue]")).toBeNull();

      // Loading an older historical server page of 50 tasks must NOT emit cues, pulses, or deltas.
      const historicalPage: ConversationTaskHandoff[] = Array.from({ length: 50 }, (_, i) => ({
        id: `hist-task-${i}`,
        issueId: `hist-task-${i}`,
        identifier: `PAP-${2000 + i}`,
        title: `Historical archived task ${i}`,
        status: "done",
        group: "resolved",
        groupReason: "Done",
        sourceRunId: null,
        suggestionInteractionId: null,
        createdAt: new Date(baseMs - (400 + i) * 60_000).toISOString(),
        updatedAt: new Date(baseMs - (400 + i) * 60_000).toISOString(),
      }));
      currentHandoffs = [...initial300, ...historicalPage];
      await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-bulk" />);

      expect(container.querySelector("[data-task-cue]")).toBeNull();
      expect(container.querySelector("[data-group-pulse]")).toBeNull();
      expect(container.querySelector(".chat-tasks-count-delta")).toBeNull();
      expect(panelTimerCreates).toBe(0);

      // Now apply 2 real live changes (1 arrival + 1 cross-section resolve) across the 350-task list.
      const liveArrival: ConversationTaskHandoff = {
        id: "live-arrival-1",
        issueId: "live-arrival-1",
        identifier: "PAP-3000",
        title: "Fresh live task",
        status: "in_progress",
        group: "working",
        groupReason: "Running",
        sourceRunId: null,
        suggestionInteractionId: null,
        createdAt: new Date(baseMs + 60_000).toISOString(),
        updatedAt: new Date(baseMs + 60_000).toISOString(),
      };
      currentHandoffs = [
        liveArrival,
        ...currentHandoffs.map((task) =>
          task.id === "bulk-task-0"
            ? { ...task, status: "done" as const, group: "resolved" as const, updatedAt: new Date(baseMs + 60_000).toISOString() }
            : task,
        ),
      ];
      await render(<CoordinatorConversationTasksPanel conversationIssueId="chat-bulk" />);

      expect(container.querySelector('[data-task-row-id="live-arrival-1"]')?.getAttribute("data-task-cue")).toBe("arrived");
      expect(container.querySelector('[data-testid="conversation-tasks-resolved"] button')?.getAttribute("data-group-pulse")).toBe("resolved");
      expect(container.querySelector('[data-testid="conversation-tasks-resolved"] .chat-tasks-count-delta')?.textContent).toBe("+1");
      expect(styleReadCount).toBeLessThanOrEqual(MAX_STYLE_READS);
      expect(panelTimerCreates).toBeLessThanOrEqual(MAX_CUE_TIMERS);

      // Unmounting while cues are active must clear every pending timer cleanly.
      await act(async () => {
        root.unmount();
      });
      expect(activePanelTimers).toBe(0);
      // Re-create root so afterEach unmount succeeds cleanly.
      root = createRoot(container);
    } finally {
      styleSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
