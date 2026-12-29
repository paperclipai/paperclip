// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationTaskHandoff } from "@paperclipai/shared";
import { MemoryRouter } from "@/lib/router";
import { TaskPanelPeekContext } from "@/context/TaskPanelPeekContext";
import { ToastProvider } from "@/context/ToastContext";
import { CHAT_TASKS_GROUP_PAGE_SIZE, CoordinatorConversationTasksPanel } from "./CoordinatorConversationTasksPanel";
import { CoordinatorCreatedTaskLink } from "./CoordinatorTaskCommitment";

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
    expect(waitingLink.textContent).toContain("PAP-100");
    expect(waitingLink.textContent).not.toContain("Ready for your review");

    const workingLink = container.querySelector<HTMLAnchorElement>('a[href="/PAP/issues/PAP-101"]')!;
    expect(workingLink.textContent).toContain("Refactor billing webhook");
    expect(workingLink.textContent).toContain("PAP-101");
    expect(workingLink.textContent).not.toContain("Running");
    expect(workingLink.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-28T11:45:00.000Z");
  });

  it("keeps search results borderless and compact without redundant status text", async () => {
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
    expect(link!.textContent).toContain("PAP-103");
    expect(link!.textContent).not.toContain("PAP-103 · Done");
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
