// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationTaskHandoff } from "@paperclipai/shared";
import { ToastProvider } from "@/context/ToastContext";
import { CoordinatorConversationTasksPanel } from "./CoordinatorConversationTasksPanel";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockHandoffs: ConversationTaskHandoff[] = [
  {
    id: "task-1",
    issueId: "task-1",
    identifier: "PAP-101",
    title: "Refactor billing webhook",
    status: "in_progress",
    group: "working",
    sourceRunId: null,
    suggestionInteractionId: null,
    createdAt: "2026-12-28T10:00:00.000Z",
  },
  {
    id: "task-2",
    issueId: "task-2",
    identifier: "PAP-102",
    title: "Update onboarding checklist",
    status: "todo",
    group: "working",
    sourceRunId: null,
    suggestionInteractionId: null,
    createdAt: "2026-12-28T11:00:00.000Z",
  },
];

vi.mock("./CoordinatorChatTaskHandoffs", () => ({
  useCoordinatorChatTaskHandoffs: () => ({
    handoffs: mockHandoffs,
    status: "success",
    fetchStatus: "idle",
    isPending: false,
    isError: false,
    error: null,
    data: { pages: [{ items: mockHandoffs, nextCursor: null }], pageParams: [null] },
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
  }),
}));

vi.mock("./CoordinatorTaskCommitment", () => ({
  CoordinatorCreatedTaskLink: ({ task }: { task: ConversationTaskHandoff }) => (
    <div data-testid={`task-row-${task.id}`}>
      {task.identifier} {task.title}
    </div>
  ),
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    chatSettings: vi.fn().mockResolvedValue({ updateLevel: "results", updateNote: null }),
    updateChatSettings: vi.fn(),
  },
}));

describe("CoordinatorConversationTasksPanel", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it("omits the redundant Tasks heading and puts expandable search next to Results in one row", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <CoordinatorConversationTasksPanel conversationIssueId="chat-1" />
          </ToastProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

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

    expect(section!.querySelector('[data-testid="task-row-task-1"]')).not.toBeNull();
    expect(section!.querySelector('[data-testid="task-row-task-2"]')).toBeNull();

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(input.value).toBe("");
    expect(section!.querySelector('[data-testid="task-row-task-2"]')).not.toBeNull();
    expect(search?.getAttribute("data-expanded")).toBe("true");

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await Promise.resolve();
    });
    expect(search?.getAttribute("data-expanded")).toBe("false");

    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
  });
});
