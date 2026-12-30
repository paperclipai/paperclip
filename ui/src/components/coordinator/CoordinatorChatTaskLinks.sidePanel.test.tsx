// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AttentionItem, DecisionHistoryItem } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { TaskPanelPeekContext, type TaskPanelPeek } from "@/context/TaskPanelPeekContext";
import { CoordinatorChatPendingQuestion } from "./CoordinatorChatPendingQuestions";
import { CoordinatorChatDecisionReceipt } from "./CoordinatorChatDecisionReceipts";
import { CoordinatorInteractionReceipt } from "./CoordinatorInteractionReceipt";
import { TaskChatTaskCreatedCard } from "@/components/task-chat/TaskChatTaskCreatedCard";
import { MarkdownBody } from "@/components/MarkdownBody";
import { TaskChatProtocolActivityRow } from "@/components/task-chat/TaskChatProtocolActivityRow";
import type { IssueThreadInteraction } from "@/lib/issue-thread-interactions";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
    companies: [{ id: "company-1", issuePrefix: "PAP", name: "Paperclip" }],
  }),
  useOptionalCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "PAP", name: "Paperclip" },
    companies: [{ id: "company-1", issuePrefix: "PAP", name: "Paperclip" }],
  }),
}));

vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({
    theme: "light",
    resolvedTheme: "light",
    setTheme: vi.fn(),
  }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({
    enabled: true,
    loaded: true,
    userId: "user-1",
  }),
}));

vi.mock("@/components/AttentionInteractionResolver", () => ({
  AttentionInteractionResolver: ({ footerSlot }: { footerSlot?: React.ReactNode }) => (
    <div data-testid="mock-interaction-resolver">{footerSlot}</div>
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
const open = vi.fn();

const coordinatorPeek: TaskPanelPeek = {
  open,
  isOpen: () => false,
  currentTaskRefs: ["chat-issue-id", "PAP-100"],
  opensOnClick: true,
};

function makePendingConfirmationItem(): AttentionItem {
  return {
    id: "att-1",
    companyId: "company-1",
    kind: "interaction",
    sourceKind: "issue_thread_interaction",
    createdAt: "2026-12-30T15:00:00Z",
    updatedAt: "2026-12-30T15:00:00Z",
    originAgentName: "Mayer",
    subject: {
      kind: "issue_thread_interaction",
      id: "interaction-15871",
      companyId: "company-1",
      title: "Confirm PR changes",
      identifier: null,
      status: "pending",
      href: "/issues/PAP-15871#interaction-interaction-15871",
      metadata: {},
    },
    relatedIssue: {
      kind: "issue",
      id: "issue-15871",
      companyId: "company-1",
      title: "Unify promoted ask-question card in coordinator chat",
      identifier: "PAP-15871",
      status: "in_progress",
      href: "/PAP/issues/PAP-15871",
      metadata: {},
    },
    interaction: {
      id: "interaction-15871",
      companyId: "company-1",
      issueId: "issue-15871",
      kind: "request_confirmation",
      status: "pending",
      title: "Confirm PR changes",
      payload: { prompt: "Proceed with this change?" },
      createdAt: "2026-12-30T15:00:00Z",
      updatedAt: "2026-12-30T15:00:00Z",
    },
  } as unknown as AttentionItem;
}

function makeDecisionReceipt(): DecisionHistoryItem {
  return {
    id: "receipt-1",
    kind: "interaction",
    outcome: "accepted",
    action: "accept",
    label: "Approved",
    title: "Confirm PR changes",
    issueId: "issue-15871",
    issueIdentifier: "PAP-15871",
    href: "/PAP/issues/PAP-15871#interaction-interaction-15871",
    resolvedAt: "2026-12-30T15:05:00Z",
  } as unknown as DecisionHistoryItem;
}

function makeResolvedInteraction(): IssueThreadInteraction {
  return {
    id: "interaction-200",
    companyId: "company-1",
    issueId: "PAP-200",
    kind: "request_confirmation",
    status: "accepted",
    title: "Approve release",
    payload: { prompt: "Ship it?" },
    resolvedAt: "2026-12-30T15:10:00Z",
    createdAt: "2026-12-30T15:00:00Z",
    updatedAt: "2026-12-30T15:10:00Z",
  } as unknown as IssueThreadInteraction;
}

async function renderWithPeek(peek: TaskPanelPeek | null, ui: React.ReactNode) {
  await act(async () => {
    root.render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <TaskPanelPeekContext.Provider value={peek}>
            {ui}
          </TaskPanelPeekContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });
}

function dispatchClick(link: HTMLAnchorElement, init: MouseEventInit = {}) {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
  act(() => {
    link.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  open.mockClear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(api, "get").mockResolvedValue([]);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.restoreAllMocks();
});

describe("Coordinator chat task links in right-chat drawer", () => {
  it("opens promoted confirmation card footer task link in the right-hand task drawer and replaces the external-link icon", async () => {
    await renderWithPeek(coordinatorPeek, <CoordinatorChatPendingQuestion item={makePendingConfirmationItem()} />);
    await vi.waitFor(() => {
      expect(container.querySelector("a")).not.toBeNull();
    });

    const link = container.querySelector<HTMLAnchorElement>("a")!;
    expect(link.getAttribute("target")).toBeNull();
    expect(link.getAttribute("href")).toContain("/issues/PAP-15871#interaction-interaction-15871");
    expect(link.querySelector(".lucide-chevron-right")).not.toBeNull();
    expect(link.querySelector(".lucide-arrow-up-right")).toBeNull();

    const plainClick = dispatchClick(link);
    expect(plainClick.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith({
      taskRef: "PAP-15871",
      title: null,
      hash: "#interaction-interaction-15871",
    });

    open.mockClear();
    const cmdClick = dispatchClick(link, { metaKey: true });
    expect(cmdClick.defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("keeps normal navigation and ArrowUpRight icon outside coordinator views", async () => {
    await renderWithPeek(null, <CoordinatorChatPendingQuestion item={makePendingConfirmationItem()} />);
    await vi.waitFor(() => {
      expect(container.querySelector("a")).not.toBeNull();
    });

    const link = container.querySelector<HTMLAnchorElement>("a")!;
    expect(link.querySelector(".lucide-arrow-up-right")).not.toBeNull();
    expect(link.querySelector(".lucide-chevron-right")).toBeNull();

    dispatchClick(link);
    expect(open).not.toHaveBeenCalled();
  });

  it("opens coordinator decision receipt links (with #interaction hash) in the right-hand task drawer", async () => {
    await renderWithPeek(coordinatorPeek, <CoordinatorChatDecisionReceipt receipt={makeDecisionReceipt()} />);
    const link = container.querySelector<HTMLAnchorElement>("a")!;
    expect(link).not.toBeNull();

    const event = dispatchClick(link);
    expect(event.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith({
      taskRef: "PAP-15871",
      title: null,
      hash: "#interaction-interaction-15871",
    });
  });

  it("opens CoordinatorInteractionReceipt for another task in the right-hand task drawer with ChevronRight", async () => {
    await renderWithPeek(coordinatorPeek, <CoordinatorInteractionReceipt interaction={makeResolvedInteraction()} />);
    const link = container.querySelector<HTMLAnchorElement>("a")!;
    expect(link.querySelector(".lucide-chevron-right")).not.toBeNull();
    expect(link.querySelector(".lucide-arrow-up-right")).toBeNull();

    const event = dispatchClick(link);
    expect(event.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith({
      taskRef: "PAP-200",
      title: null,
      hash: "#interaction-interaction-200",
    });
  });

  it("opens TaskChatTaskCreatedCard in the right-hand task drawer and uses ChevronRight", async () => {
    await renderWithPeek(
      coordinatorPeek,
      <TaskChatTaskCreatedCard
        item={{
          id: "created-1",
          kind: "task_created",
          timestamp: "15:00",
          isSubtask: false,
          task: {
            id: "issue-300",
            identifier: "PAP-300",
            title: "Follow-up task",
            status: "todo",
          },
        }}
      />,
    );
    const link = container.querySelector<HTMLAnchorElement>("a")!;
    expect(link.querySelector(".lucide-chevron-right")).not.toBeNull();
    expect(link.querySelector(".lucide-arrow-up-right")).toBeNull();

    const event = dispatchClick(link);
    expect(event.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith({ taskRef: "PAP-300", title: null });
  });

  it("opens markdown task links (including hash links) and issue mention chips in the right-hand task drawer", async () => {
    await renderWithPeek(
      coordinatorPeek,
      <>
        <MarkdownBody>{"See [PAP-15871](/issues/PAP-15871#comment-12) for details."}</MarkdownBody>
        <MarkdownBody linkIssueReferences={false}>{"Mention [PAP-15872](/issues/PAP-15872)."}</MarkdownBody>
      </>,
    );
    const links = [...container.querySelectorAll<HTMLAnchorElement>('a[data-mention-kind="issue"]')];
    expect(links).toHaveLength(2);

    const commentEvent = dispatchClick(links[0]!);
    expect(commentEvent.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith({ taskRef: "PAP-15871", title: null, hash: "#comment-12" });

    open.mockClear();
    const mentionEvent = dispatchClick(links[1]!);
    expect(mentionEvent.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith({ taskRef: "PAP-15872", title: null });
  });

  it("opens internal task resource activity rows in the right-hand task drawer", async () => {
    await renderWithPeek(
      coordinatorPeek,
      <TaskChatProtocolActivityRow
        item={{
          id: "res-1",
          kind: "protocol",
          surface: "resource",
          resourceKind: "document",
          title: "Open PAP-15871",
          subtitle: "Saved document",
          href: "/issues/PAP-15871",
        }}
      />,
    );
    const link = container.querySelector<HTMLAnchorElement>("a")!;
    expect(link).not.toBeNull();

    const event = dispatchClick(link);
    expect(event.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith({ taskRef: "PAP-15871", title: null });
  });
});
