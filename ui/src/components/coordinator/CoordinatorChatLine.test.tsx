// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationTaskHandoff, DecisionHistoryItem } from "@paperclipai/shared";
import { MemoryRouter } from "@/lib/router";
import { ThemeProvider } from "@/context/ThemeContext";
import { TaskChatPresentationProvider } from "@/components/task-chat/presentation-mode";
import { TaskChatThreadView } from "@/components/task-chat/TaskChatThreadView";
import type { TaskChatItem } from "@/components/task-chat/task-chat-model";
import { CoordinatorChatDecisionReceipt } from "./CoordinatorChatDecisionReceipts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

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

const NOW = new Date("2026-12-28T20:00:00.000Z");

function receipt(overrides: Partial<DecisionHistoryItem> = {}): DecisionHistoryItem {
  return {
    id: "issue_thread_interaction:review",
    sourceKind: "issue_thread_interaction",
    sourceId: "review",
    issueId: "task-1",
    issueIdentifier: "PAP-15381",
    issueTitle: "Ship private visibility for routines",
    agentId: "agent-1",
    agentName: "CodexCoder",
    projectId: null,
    projectName: null,
    title: "Review requested",
    outcome: "accepted",
    label: "Approved",
    action: { outcome: "approved", detail: null },
    resultOutcome: null,
    resolvedAt: "2026-12-28T19:00:00.000Z",
    resolvedByUserId: "user-1",
    resolvedByAgentId: null,
    href: "/PAP/issues/PAP-15381#interaction-review",
    target: null,
    ...overrides,
  } as DecisionHistoryItem;
}

function handoff(overrides: Partial<ConversationTaskHandoff> = {}): ConversationTaskHandoff {
  return {
    id: "handoff-1",
    issueId: "task-2",
    identifier: "PAP-15369",
    title: "Queue this week's social posts",
    status: "in_progress",
    createdAt: "2026-12-28T16:00:00.000Z",
    sourceRunId: null,
    suggestionInteractionId: null,
    ...overrides,
  };
}

describe("settled chat events as quiet lines", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  function render(node: React.ReactNode) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ThemeProvider><MemoryRouter>{node}</MemoryRouter></ThemeProvider>
        </QueryClientProvider>,
      );
    });
  }

  it("shows a closed request as one link line, not a card", () => {
    render(<CoordinatorChatDecisionReceipt receipt={receipt()} />);

    const line = host.querySelector<HTMLAnchorElement>('[data-testid="coordinator-chat-decision-receipt"]')!;
    expect(line.tagName).toBe("A");
    expect(line.getAttribute("href")).toBe("/PAP/issues/PAP-15381#interaction-review");
    expect(line.textContent).toBe("ApprovedReview requestedPAP-153811h ago");
    // The card treatment is gone: no card class, border or card surface.
    expect(line.className).not.toContain("coordinator-decision-receipt");
    expect(line.className).not.toMatch(/\bborder\b|\bbg-card\b/);
    expect(line.className).toContain("min-h-8");
  });

  it("keeps the server's label, including a verdict summary", () => {
    render(<CoordinatorChatDecisionReceipt receipt={receipt({ outcome: "answered", label: "3 approve, 2 hold", title: "Review 5 ready social posts", action: { outcome: "answered", detail: "3 approve, 2 hold" } })} />);

    expect(host.textContent).toContain("3 approve, 2 hold");
    expect(host.textContent).toContain("Review 5 ready social posts");
  });

  it("sets a request that closed without a person apart in italics", () => {
    render(<>
      <CoordinatorChatDecisionReceipt receipt={receipt({ id: "closed", label: "Closed with task", action: null, resultOutcome: "issue_closed", resolvedByUserId: null })} />
      <CoordinatorChatDecisionReceipt receipt={receipt({ id: "approved" })} />
      <CoordinatorChatDecisionReceipt receipt={receipt({ id: "older-server", action: undefined })} />
    </>);

    const leads = [...host.querySelectorAll('[data-testid="coordinator-chat-decision-receipt"]')]
      .map(line => line.children[1] as HTMLElement);
    expect(leads.map(lead => lead.textContent)).toEqual(["Closed with task", "Approved", "Approved"]);
    expect(leads.map(lead => lead.classList.contains("italic"))).toEqual([true, false, false]);
  });

  it("leaves out the task identifier when the request has no task", () => {
    render(<CoordinatorChatDecisionReceipt receipt={receipt({ issueId: null, issueIdentifier: null })} />);

    expect(host.textContent).toBe("ApprovedReview requested1h ago");
  });

  it("skips unchanged history when one task changes in a long chat", () => {
    let reads = 0;
    const readTitle = () => {
      if (++reads > 200) throw new Error("Repeated history scan");
      return "Original";
    };
    const items: TaskChatItem[] = [];
    for (let i = 0; i < 100; i++) {
      const task = { ...handoff({ id: `task-${i}` }), get title() { return readTitle(); } };
      const decision = { ...receipt({ id: `decision-${i}` }), get title() { return readTitle(); } };
      items.push({ id: task.id, kind: "task_handoff", handoff: task });
      items.push({ id: decision.id, kind: "decision_receipt", receipt: decision });
    }
    const show = () => render(<TaskChatThreadView items={[...items]} scroll={false} />);
    show();
    expect(reads).toBe(200);
    reads = 0;
    items[0] = { id: "task-0", kind: "task_handoff", handoff: handoff({ id: "task-0", title: "Updated" }) };
    show();
    expect(host.textContent).toContain("Updated");
    expect(reads).toBe(0);
  });

  it("stacks a run of lines as one list and keeps the gap around it", () => {
    const items: TaskChatItem[] = [
      { id: "reply", kind: "message", author: "agent", authorName: "Mayer", text: "Scheduled the reminder." },
      { id: "created", kind: "task_handoff", handoff: handoff() },
      { id: "answered", kind: "decision_receipt", receipt: receipt({ id: "answered", label: "Answers recorded", outcome: "answered" }) },
      { id: "approved", kind: "decision_receipt", receipt: receipt({ id: "approved" }) },
      { id: "follow-up", kind: "message", author: "human", authorName: "Sam", text: "Thanks." },
    ];
    render(
      <TaskChatPresentationProvider mode="streamlined">
        <TaskChatThreadView items={items} scroll={false} />
      </TaskChatPresentationProvider>,
    );

    const spacing = (id: string) =>
      [...host.querySelector(`[data-thread-anchor="${id}"]`)!.classList].filter(name => /^-?mt-/.test(name));
    expect(spacing("created")).toEqual(["mt-3"]);
    expect(spacing("answered")).toEqual([]);
    expect(spacing("approved")).toEqual([]);
    expect(spacing("follow-up")).toEqual(["mt-6"]);
  });

  it("stacks a run of lines in the classic thread layout too", () => {
    const items: TaskChatItem[] = [
      { id: "reply", kind: "message", author: "agent", authorName: "Mayer", text: "Scheduled the reminder." },
      { id: "created", kind: "task_handoff", handoff: handoff() },
      { id: "approved", kind: "decision_receipt", receipt: receipt({ id: "approved" }) },
    ];
    render(
      <TaskChatPresentationProvider mode="production">
        <TaskChatThreadView items={items} scroll={false} />
      </TaskChatPresentationProvider>,
    );

    const classes = (id: string) => [...host.querySelector(`[data-thread-anchor="${id}"]`)!.classList];
    // The classic layout spaces rows with a flex gap; a line after a line cancels it.
    expect(classes("created")).not.toContain("-mt-5");
    expect(classes("approved")).toContain("-mt-5");
  });
});
