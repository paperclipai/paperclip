// @vitest-environment jsdom

import type { ComponentProps, ReactElement } from "react";
import { act, forwardRef, memo, Profiler, useImperativeHandle, useSyncExternalStore, type ForwardedRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadMarkdownEditor } from "@/components/LazyMarkdownEditor";

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: false, loaded: true }),
}));
import { ThemeProvider } from "@/context/ThemeContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConnectivityProvider, createConnectivityStore } from "@/lib/connectivity";
import {
  INITIAL_TRANSCRIPT_REVEAL_BUDGET_MS,
  loadTaskChatInteractionCard,
  loadTaskChatQueuedMessages,
  TaskChatThread,
} from "./TaskChatThread";
import type { TranscriptEntry } from "@/adapters";
import { DispositionRecoveryProvider } from "./DispositionRecoveryNotice";
import { compactWorkLabel } from "./task-chat/TaskChatRunnerTimeline";
import { STARTUP_LABEL_SHOW_DELAY_MS, startupLabelHoldMs } from "./task-chat/run-startup-stage";
import { QUEUED_START_GRACE_MS } from "./task-chat/useWaitingToStart";
import { IssueChatThread } from "./IssueChatThread";
import { TailOpeningHeaderContext, TaskChatAgentIdentity, TaskChatBubble, TaskTranscriptAgents } from "./task-chat/TaskChatBubble";
import { groupFastReplies } from "./task-chat/task-chat-adapter";
import type { TaskChatMessageItem } from "./task-chat/task-chat-model";
import type {
  Agent,
  ExecutionProjection,
  IssueDocument,
  IssueQueuedCommentQueue,
  IssueThreadInteraction,
  MusePickupEligibility,
  TaskBrowser,
} from "@paperclipai/shared";
import { heartbeatsApi } from "@/api/heartbeats";
import { dotInvitationsApi, type DotConnection } from "@/api/dotInvitations";
import { museInvitationsApi } from "@/api/museInvitations";
import * as companiesQuery from "@/api/companies-query";
import * as nativeTranscripts from "./transcript/useNativeRunTranscripts";
import { nativeRunEventsToTranscript } from "./transcript/native-run-events";
import { genericPendingRequestConfirmationInteraction, pendingConnectionIntentInteraction } from "@/fixtures/issueThreadInteractionFixtures";
import { TaskChatScrollNavigation, useTaskChatScrollNavigation } from "./task-chat/scroll-navigation";
import { CoordinatorPresentation } from "./coordinator/CoordinatorPresentation";
import type { HeartbeatRunEvent } from "@paperclipai/shared";
import type { HeartbeatRun } from "@paperclipai/shared";
import { waitForStoppedRuns } from "@/lib/wait-for-stopped-runs";
import { ApiError } from "@/api/api-error";
import * as runAnswerVisibility from "@/lib/run-answer-visibility";
import * as refresh from "@/lib/ui-refresh";

const transcriptState = vi.hoisted(() => ({
  transcriptByRun: new Map(),
  isInitialHydrating: false,
  hydratedRunIds: undefined as Set<string> | undefined,
  truncatedRunIds: new Set<string>(),
}));
const nativeTranscriptState = vi.hoisted(() => ({
  transcriptByRun: new Map(),
  errorsByRun: new Map(),
  hydratedRunIds: undefined as Set<string> | undefined,
  terminalHydratedRunIds: undefined as Set<string> | undefined,
}));
const transcriptHookRuns = vi.hoisted(() => ({
  legacy: [] as unknown[][],
  legacyReadLimits: [] as (number | undefined)[],
  native: [] as unknown[][],
}));
const sidebarState = vi.hoisted(() => ({ isMobile: false }));
const planState = vi.hoisted(() => ({ data: null as IssueDocument | null }));
const DIRECT_ADAPTER_TYPES = [
  "codex_local",
  "claude_local",
  "opencode_local",
  "process",
  "http",
  "custom_plugin",
] as const;
const editorCallbacks = vi.hoisted(() => ({ change: (_value: string) => {} }));
const streamlinedState = vi.hoisted(() => ({ enabled: true }));

vi.mock("@/components/transcript/useLiveRunTranscripts", () => ({
  useLiveRunTranscripts: ({ runs, logReadLimitBytes }: { runs: unknown[]; logReadLimitBytes?: number }) => {
    transcriptHookRuns.legacy.push(runs);
    transcriptHookRuns.legacyReadLimits.push(logReadLimitBytes);
    return {
      transcriptByRun: new Map(transcriptState.transcriptByRun),
      isInitialHydrating: transcriptState.isInitialHydrating,
      hydratedRunIds: transcriptState.hydratedRunIds,
      truncatedRunIds: transcriptState.truncatedRunIds,
    };
  },
}));
const threadStore = vi.hoisted(() => {
  let version = 0;
  const listeners = new Set<() => void>();
  return {
    get: () => version,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    notify: () => { version += 1; for (const listener of listeners) listener(); },
  };
});
vi.mock("@/components/transcript/useNativeRunTranscripts", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useNativeRunTranscripts: (runs: { id: string; status: string }[]) => {
      useSyncExternalStore(threadStore.subscribe, threadStore.get);
      transcriptHookRuns.native.push(runs);
      return {
        transcriptByRun: new Map(nativeTranscriptState.transcriptByRun),
        errorsByRun: new Map(nativeTranscriptState.errorsByRun),
        hydratedRunIds: nativeTranscriptState.hydratedRunIds,
        terminalHydratedRunIds: nativeTranscriptState.terminalHydratedRunIds ??
          new Set(runs.filter((run) => run.status !== "running" && run.status !== "queued").map((run) => run.id)),
      };
    },
  };
});
vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: sidebarState.isMobile }),
}));
vi.mock("@/hooks/useIssuePlanDocument", () => ({
  useIssuePlanDocument: () => planState,
}));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({
    enabled: streamlinedState.enabled,
    loaded: true,
  }),
}));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/issues/issue", hash: "", search: "", key: "test", state: null }),
  Link: ({
    to,
    children,
    ...props
  }: {
    to: string;
    children: React.ReactNode;
  }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));
vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: forwardRef(function MockMarkdownEditor(
    { value, onChange }: { value: string; onChange: (value: string) => void },
    ref: ForwardedRef<unknown>,
  ) {
    useImperativeHandle(ref, () => ({
      insertMarkdown: () => {},
      focus: () => {},
    }));
    editorCallbacks.change = onChange;
    return <div data-testid="mock-editor" contentEditable suppressContentEditableWarning>{value}</div>;
  }),
}));

let container: HTMLDivElement;
let root: Root | null = null;
let queryClient: QueryClient;

beforeAll(async () => {
  await Promise.all([
    loadMarkdownEditor(),
    loadTaskChatInteractionCard(),
    loadTaskChatQueuedMessages(),
  ]);
});

beforeEach(() => {
  localStorage.clear();
  transcriptState.transcriptByRun.clear();
  transcriptState.isInitialHydrating = false;
  transcriptState.hydratedRunIds = undefined;
  transcriptState.truncatedRunIds.clear();
  nativeTranscriptState.transcriptByRun.clear();
  nativeTranscriptState.errorsByRun.clear();
  nativeTranscriptState.hydratedRunIds = undefined;
  nativeTranscriptState.terminalHydratedRunIds = undefined;
  transcriptHookRuns.legacy.length = 0;
  transcriptHookRuns.legacyReadLimits.length = 0;
  transcriptHookRuns.native.length = 0;
  sidebarState.isMobile = false;
  planState.data = null;
  streamlinedState.enabled = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
});

afterEach(() => {
  flushSync(() => root?.unmount());
  queryClient.clear();
  root = null;
  container.remove();
  localStorage.clear();
  vi.restoreAllMocks();
});

function render(ui: ReactElement) {
  flushSync(() =>
    root!.render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider><TooltipProvider>{ui}</TooltipProvider></ThemeProvider>
      </QueryClientProvider>,
    ),
  );
}

function expandWorkedRow(scope: ParentNode = container) {
  const button = scope.querySelector<HTMLButtonElement>('[data-work-disclosure] > button');
  expect(button?.getAttribute("aria-expanded")).toBe("false");
  act(() => button!.click());
}

async function settleThreadLayout() {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
    expect(container.querySelector('[data-testid="task-chat-thread"] > [aria-busy="false"]')).not.toBeNull();
  });
}

it("opens the agent's chat from a task and settings from the direct chat", () => {
  const agent = { id: "agent-id", name: "Mira Vale", urlKey: "mira-vale-2" } as Agent;
  const identity = <TaskChatAgentIdentity agentName={agent.name} agent={agent} />;
  const link = () => container.querySelector("a")?.getAttribute("href");

  render(<TaskTranscriptAgents.Provider value={new Map([[agent.id, agent]])}>{identity}</TaskTranscriptAgents.Provider>);
  expect(link()).toBe("/chats/mira-vale-2");

  render(<TaskTranscriptAgents.Provider value={new Map()}>{identity}</TaskTranscriptAgents.Provider>);
  expect(link()).toBe("/chats/agent-id");

  render(identity);
  expect(link()).toBe("/agents/agent-id/overview");
});

it("keeps a late corrected reply before a queued session divider with and without live run anchors", () => {
  const at = (second: number) => new Date(2026, 0, 1, 10, 0, second);
  const input = (id: string, body: string, second: number) => ({
    id, body, companyId: "company", issueId: "chat", authorType: "user" as const,
    authorAgentId: null, authorUserId: "board", presentation: null, metadata: null,
    createdAt: at(second), updatedAt: at(second),
  });
  const response = (id: string, body: string, second: number) => ({
    ...input(id, body, second), authorType: "agent" as const, authorAgentId: "agent", authorUserId: null,
    createdByRunId: id, replyToCommentId: "question",
  });
  const question = input("question", "First request", 1);
  const correction = input("correction", "Use cedar", 2);
  const reset = { ...input("reset", "/new", 3), conversationSessionGeneration: 1, conversationSessionStartedAt: at(7) };
  const next = input("later", "Second request", 4);
  const prior = response("old", "Cedar result", 6);
  const current = response("current", "Cobalt result", 9);
  const show = (comments: ComponentProps<typeof TaskChatThread>["comments"]) =>
    render(<TaskChatThread conversationMode comments={comments} onAdd={async () => {}} />);
  show([{ ...question, conversationAnchorAt: at(5) }, correction, input("reset", "/new", 3), next]);
  expect(container.textContent).toMatch(/First request.*Use cedar.*\/new.*Second request/s);
  expect(container.textContent).not.toContain("New session");
  show([{ ...question, conversationAnchorAt: at(5) }, correction, { ...reset, conversationAnchorAt: at(7) }, next, prior]);
  expect(container.textContent).toMatch(/First request.*Use cedar.*Cedar result.*New session.*Second request/s);
  show([question, correction, reset, next, current]);
  expect(container.textContent).toMatch(/New session.*Second request.*Cobalt result/s);
  show([question, correction, reset, next, prior, current]);
  expect(container.textContent).toMatch(/First request.*Use cedar.*Cedar result.*New session.*Second request.*Cobalt result/s);
});

describe.each(["legacy", "native"] as const)("historical %s system status", (runtimeMode) => {
  const run = (id: string, status: string, minute: number) => ({
    runId: id, status, runtimeMode, agentId: "agent", agentName: "Assistant",
    adapterType: runtimeMode === "native" ? "paperclip_runner" : "claude_local",
    createdAt: `2025-01-01T10:0${minute}:00Z`, startedAt: `2025-01-01T10:0${minute}:01Z`,
    finishedAt: `2025-01-01T10:0${minute}:30Z`,
  });
  const comment = (id: string, body: string, runId?: string) => ({
    id, body, runId, companyId: "company", issueId: "issue", authorType: "agent" as const,
    authorAgentId: "agent", authorUserId: null, presentation: null, metadata: null,
    createdAt: new Date("2025-01-01T10:00:20Z"), updatedAt: new Date("2025-01-01T10:00:20Z"),
  });
  const setTranscript = (id: string) => {
    const state = runtimeMode === "native" ? nativeTranscriptState : transcriptState;
    state.transcriptByRun.set(id, [
      { kind: "assistant", channel: "progress", ts: "2025-01-01T10:00:02Z", text: "Inspected the source." },
      { kind: "tool_call", ts: "2025-01-01T10:00:03Z", name: "Read", input: { path: "README.md" }, toolUseId: "read" },
      { kind: "tool_result", ts: "2025-01-01T10:00:04Z", toolUseId: "read", content: "Source content" },
      { kind: "assistant", channel: "final", ts: "2025-01-01T10:00:20Z", text: "Saved the useful response." },
    ]);
  };

  it.each([true, false].flatMap(streamlined => ["done", "cancelled"].map(issueStatus => ({ streamlined, issueStatus }))))("removes failures, stops, waits and stored notices on $issueStatus tasks (streamlined=$streamlined)", ({ streamlined, issueStatus }) => {
    streamlinedState.enabled = streamlined;
    setTranscript("failed");
    const pausedAgent = { id: "agent", name: "Assistant", status: "paused", pauseReason: "manual" } as Agent;
    const props = {
      agentMap: new Map([[pausedAgent.id, pausedAgent]]),
      currentAssigneeValue: `agent:${pausedAgent.id}`,
      onResumeAssignee: vi.fn(),
      comments: [
        comment("response", "Saved the useful response.", "failed"),
        { ...comment("notice", "The previous execution needs to be checked.", "failed"), authorType: "system" as const,
          presentation: { kind: "system_notice" as const, tone: "warning" as const, title: "Recovery pending", detailsDefaultOpen: true } },
        { ...comment("human", "Please keep this message."), authorType: "user" as const, authorAgentId: null, authorUserId: "board" },
        { ...comment("session", "/new"), conversationSessionGeneration: 1 },
      ],
      linkedRuns: [run("failed", "failed", 0), run("stopped", "cancelled", 1),
        { ...run("wait", "cancelled", 2), startedAt: null, errorCode: "execution_reconciliation_required" },
        run("empty-success", "succeeded", 3)],
      onAdd: async () => {},
    };
    render(<TaskChatThread {...props} issueStatus="blocked" />);
    expect(container.querySelector('[data-testid="issue-assignee-paused-notice"]')).not.toBeNull();
    render(<TaskChatThread {...props} issueStatus={issueStatus} />);
    expect(container.querySelector('[data-testid="issue-assignee-paused-notice"]')).toBeNull();
    expect(container.querySelector('[data-testid="issue-assignee-paused-resume"]')).toBeNull();
    expect(container.textContent).toContain("Saved the useful response.");
    expect(container.textContent).toContain("Please keep this message.");
    expect(container.textContent).toContain("New session");
    for (const status of ["Run failed", "Stopped", "Worked", "Run cancelled", "Waiting to resume", "Recovery pending", "Run completed", "previous execution needs"]) {
      expect(container.textContent).not.toContain(status);
    }
    if (runtimeMode === "legacy") {
      const activity = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent?.startsWith("Activity"));
      expect(activity).toBeDefined();
      flushSync(() => activity!.click());
      expect(container.textContent).toContain("Inspected the source.");
    } else {
      expect(container.textContent).toContain("Inspected the source.");
    }
    expect(props.linkedRuns[0].status).toBe("failed");
    expect(props.comments).toHaveLength(4);
    render(<TaskChatThread {...props} issueStatus="todo" />);
    expect(container.querySelector('[data-testid="issue-assignee-paused-notice"]')).not.toBeNull();
    expect(pausedAgent.status).toBe("paused");
    expect(props.onResumeAssignee).not.toHaveBeenCalled();
  });

  it.runIf(runtimeMode === "native")("keeps a failed MCP start on a historical settled run while hiding other notices", () => {
    const prp = (seq: number, eventType: string, payload: Record<string, unknown>) => ({
      id: seq, companyId: "company", runId: "mcp", agentId: "agent", seq, eventType, stream: "system", level: "info",
      color: null, message: null, createdAt: new Date(`2025-01-01T10:00:0${seq}Z`),
      payload: { prpEvent: { schema: "paperclip.prp.event.v1", sourceEventId: `event-${seq}`, sourceSeq: seq,
        sourceInstanceId: "runner", sourceKind: "runner", runId: "mcp", normalizedSessionId: "session", eventType,
        schemaVersion: 1, priority: 1, emittedAt: `2025-01-01T10:00:0${seq}.000Z`, payload } },
    }) as Parameters<typeof nativeRunEventsToTranscript>[0][number];
    const notice = (seq: number, category: string, summary: string, details: unknown[] = []) => prp(seq, "provider.notice.recorded", {
      schema: "paperclip.provider.notice.v1", noticeId: `notice-${seq}`, severity: "warning", category, scope: "session",
      recoverable: true, userActionable: true, summary, details,
    });
    nativeTranscriptState.transcriptByRun.set("mcp", [
      ...nativeRunEventsToTranscript([
        notice(1, "mcp_server_startup_failed", "github MCP server failed to start: No such file or directory (os error 2)",
          [{ name: "server", value: "github" }, { name: "reason", value: "No such file or directory (os error 2)" }]),
        notice(2, "auth", "Sign in again"),
      ]),
      { kind: "assistant", channel: "progress", ts: "2025-01-01T10:00:05Z", text: "Inspected the source." },
      { kind: "assistant", channel: "final", ts: "2025-01-01T10:00:20Z", text: "I couldn't reach the GitHub MCP server." },
    ]);
    render(<TaskChatThread comments={[comment("response", "I couldn't reach the GitHub MCP server.", "mcp")]}
      linkedRuns={[run("mcp", "succeeded", 0)]} onAdd={async () => {}} issueStatus="done" />);
    const banners = container.querySelectorAll('[data-testid="task-chat-run-health-banner"]');
    expect([...banners].map((banner) => banner.textContent)).toEqual([
      "github MCP server failed to start: No such file or directory (os error 2)",
    ]);
    expect(container.textContent).not.toContain("Sign in again");
    expect(container.textContent).toContain("I couldn't reach the GitHub MCP server.");
  });

  it("replaces old failure and wait notices when a new attempt succeeds, regardless of fetch order", () => {
    setTranscript("old");
    const notice = { ...comment("notice", "Old recovery details."), authorType: "system" as const,
      metadata: { version: 1 as const, sourceRunId: "old", sections: [] } };
    const wait = { ...run("wait", "cancelled", 1), startedAt: null, errorCode: "execution_reconciliation_required" };
    const props = { comments: [notice, comment("response", "Saved the useful response.", "old")], onAdd: async () => {}, issueStatus: "in_progress" };
    render(<TaskChatThread {...props} linkedRuns={[run("old", "failed", 0), wait]} />);
    expect(container.textContent).toContain("Run failed");
    expect(container.textContent).toContain("Waiting to resume");
    for (const linkedRuns of [[run("new", "succeeded", 2), wait, run("old", "failed", 0)], [run("old", "failed", 0), wait, run("new", "succeeded", 2)]]) {
      render(<TaskChatThread {...props} linkedRuns={linkedRuns} />);
      expect(container.textContent).not.toContain("Run failed");
      expect(container.textContent).not.toContain("Waiting to resume");
      expect(container.textContent).not.toContain("Stopped");
      expect(container.querySelector('[data-testid="task-chat-system-notice"]')).toBeNull();
      expect(container.textContent).toContain("Saved the useful response.");
    }
  });

  it("keeps the latest failure actionable after hiding earlier errors", async () => {
    const retry = vi.fn();
    const linkedRuns = [run("new-failure", "failed", 2), run("old-failure", "failed", 0)];
    render(<TaskChatThread comments={[]} onAdd={async () => {}} issueStatus="blocked" linkedRuns={linkedRuns} onRetryFailedRun={retry} />);
    expect(container.textContent?.match(/Run failed/g)).toHaveLength(1);
    const button = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-run-failed-try-again"]');
    expect(button).not.toBeNull();
    flushSync(() => button!.click());
    await Promise.resolve();
    expect(retry).toHaveBeenCalledExactlyOnceWith("new-failure");
  });

  it.each(["in_progress", "done"])("preserves a child's stop relay after parent work (%s)", (issueStatus) => {
    const relay = { ...comment("child-relay", "System relay: [Child task](/issues/child) transitioned to `blocked`."),
      authorType: "system" as const, authorAgentId: null };
    render(<TaskChatThread comments={[relay]} onAdd={async () => {}} issueStatus={issueStatus}
      linkedRuns={[run("parent-follow-up", "succeeded", 1)]} />);
    expect(container.querySelector('[data-thread-anchor="child-relay"]')).not.toBeNull();
    expect(container.textContent).toContain("Child task");
  });

  it("clears old notices as soon as a successor is live, before history refreshes", () => {
    const old = run("old", "failed", 0);
    const live = { ...run("live", "running", 1), id: "live", finishedAt: null,
      invocationSource: "on_demand", triggerDetail: null };
    render(<TaskChatThread comments={[]} onAdd={async () => {}} issueStatus="in_progress"
      linkedRuns={[old]} activeRun={live} liveRuns={[live]} />);
    expect(container.textContent).not.toContain("Run failed");
    expect(container.querySelector('[data-testid="task-chat-run-failed-try-again"]')).toBeNull();
  });

  it("does not carry an old failure into a successful same-agent activity summary", () => {
    setTranscript("old");
    setTranscript("new");
    const response = comment("new-response", "The follow-up succeeded.", "new");
    response.createdAt = new Date("2025-01-01T10:01:20Z");
    render(<TaskChatThread comments={[comment("old-response", "Saved the useful response.", "old"), response]}
      onAdd={async () => {}} issueStatus="in_progress" linkedRuns={[run("old", "failed", 0), run("new", "succeeded", 1)]} />);
    expect(container.textContent).toContain("The follow-up succeeded.");
    if (runtimeMode === "native") expect(container.querySelector("[data-work-disclosure] > button")?.textContent).toBe("Read");
    else expect(container.textContent).toContain("Worked");
    expect(container.textContent).not.toContain("Stopped");
    expect(container.textContent).not.toContain("Run failed");
  });
});

it.each([true, false])("interleaves browser sessions with their requests and preserves position on status updates (streamlined=%s)", (streamlined) => {
  streamlinedState.enabled = streamlined;
  const onOpenBrowser = vi.fn();
  const comments = [0, 2, 4].map((minute) => ({
    id: `comment-${minute}`, companyId: "company", issueId: "issue",
    authorType: "user" as const, authorAgentId: null, authorUserId: "board",
    body: `Request at minute ${minute}`, presentation: null, metadata: null,
    createdAt: new Date(`2026-09-29T12:0${minute}:00Z`), updatedAt: new Date(`2026-09-29T12:0${minute}:00Z`),
  }));
  const browsers: TaskBrowser[] = [1, 3].map((minute) => ({
    id: `browser-${minute}`, sessionId: `session-${minute}`, issueId: "issue",
    status: "idle" as const, runStatus: "completed" as const, progress: null,
    costCents: 0, error: null, idleDeadline: null, expiresAt: null,
    createdAt: `2026-09-29T12:0${minute}:00Z`,
  }));
  const show = (next = browsers) => render(<TaskChatThread comments={comments} browsers={next} onOpenBrowser={onOpenBrowser} threadHeader={<div>Task title</div>} onAdd={async () => {}} />);
  show();
  const anchors = () => Array.from(container.querySelectorAll('[data-thread-anchor]')).map(el => el.getAttribute('data-thread-anchor'));
  const expected = ['comment-0', 'browser:session-1', 'comment-2', 'browser:session-3', 'comment-4'];
  expect(anchors()).toEqual(expected);
  expect(container.querySelector('[data-testid="task-chat-thread-header"]')?.textContent).toBe("Task title");
  const row = container.querySelector('[data-thread-anchor="browser:session-1"]');
  act(() => row?.querySelector<HTMLButtonElement>('button')?.click());
  expect(onOpenBrowser).toHaveBeenCalledWith('browser-1');
  // Provider IDs can become available after startup; session identity stays put.
  show([{ ...browsers[0], id: 'provider-browser-1', status: 'closed' }, browsers[1]]);
  expect(anchors()).toEqual(expected);
  expect(container.querySelector('[data-thread-anchor="browser:session-1"]')).toBe(row);
  expect(row?.textContent).toContain("View session");
  act(() => row?.querySelector<HTMLButtonElement>('button')?.click());
  expect(onOpenBrowser).toHaveBeenLastCalledWith('provider-browser-1');
  render(<TaskChatThread comments={comments.slice(1)} browsers={browsers} hasOlderComments onAdd={async () => {}} />);
  expect(anchors()).toEqual(['comment-2', 'browser:session-3', 'comment-4']);
  show();
  expect(anchors()).toEqual(expected);
});

it("interleaves inline timer receipts chronologically in the thread with Cancel and Reschedule actions", () => {
  streamlinedState.enabled = true;
  const onCancelTimer = vi.fn();
  const onRescheduleTimer = vi.fn();
  const comments = [0, 4].map((minute) => ({
    id: `comment-${minute}`, companyId: "company", issueId: "issue",
    authorType: "user" as const, authorAgentId: null, authorUserId: "board",
    body: `Message at minute ${minute}`, presentation: null, metadata: null,
    createdAt: new Date(`2026-09-29T12:0${minute}:00Z`), updatedAt: new Date(`2026-09-29T12:0${minute}:00Z`),
  }));
  const issueTimers = [
    {
      id: "timer-1",
      companyId: "company",
      issueId: "issue",
      status: "scheduled" as const,
      fireAt: "2026-09-29T18:00:00.000Z",
      timezone: "America/Los_Angeles",
      label: "Switch routine to Private",
      prompt: "Remind me to switch the routine to Private.",
      idempotencyKey: null,
      createdByAgentId: "agent-1",
      createdByUserId: null,
      createdByRunId: null,
      firedAt: null,
      cancelledAt: null,
      createdAt: "2026-09-29T12:02:00.000Z",
      updatedAt: "2026-09-29T12:02:00.000Z",
    },
  ];
  render(
    <TaskChatThread
      comments={comments}
      issueTimers={issueTimers}
      onCancelTimer={onCancelTimer}
      onRescheduleTimer={onRescheduleTimer}
      onAdd={async () => {}}
    />,
  );
  const anchors = Array.from(container.querySelectorAll('[data-thread-anchor]')).map((el) =>
    el.getAttribute("data-thread-anchor"),
  );
  expect(anchors).toEqual(["comment-0", "timer:timer-1", "comment-4"]);
  const receipt = container.querySelector('[data-slot="issue-timer-receipt"]');
  expect(receipt?.textContent).toContain("Switch routine to Private");
  const cancelBtn = Array.from(receipt?.querySelectorAll("button") ?? []).find(
    (btn) => btn.textContent?.trim() === "Cancel",
  );
  expect(cancelBtn).toBeDefined();
  act(() => cancelBtn?.click());
  expect(onCancelTimer).toHaveBeenCalledWith("timer-1");
});

it.each([true, false])("defers hidden content until history is ready and keeps it mounted through refresh (mobile=%s)", async (mobile) => {
  sidebarState.isMobile = mobile;
  const props = {
    issueId: "coordinated-issue",
    comments: [],
    onAdd: async () => {},
  };
  render(<TaskChatThread {...props} initialHistoryPending />);
  expect(container.querySelector('[data-testid="mock-editor"]')).toBeNull();
  expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(Boolean(container.querySelector('.task-chat-history-pending'))).toBe(mobile);
  expect(container.querySelector('[data-testid="task-chat-composer-dock"]')?.hasAttribute("inert")).toBe(true);
  render(<TaskChatThread {...props} initialHistoryPending={false} />);
  const composer = container.querySelector('[data-testid="mock-editor"]');
  expect(composer).not.toBeNull();
  await settleThreadLayout();
  expect(container.querySelector('[aria-busy="false"]')).not.toBeNull();
  expect(container.querySelector('.task-chat-history-pending')).toBeNull();
  expect(container.querySelector('[data-testid="task-chat-composer-dock"]')?.hasAttribute("inert")).toBe(false);
  expect(container.querySelector('[data-testid="mock-editor"]')).toBe(composer);
  render(<TaskChatThread {...props} initialHistoryPending />);
  expect(
    container.querySelector('[data-testid="task-chat-history-loading"]'),
  ).toBeNull();
  expect(container.querySelector('[data-testid="mock-editor"]')).toBe(composer);
  expect(container.querySelector('.task-chat-history-pending')).toBeNull();
});

it.each([true, false])("coordinates compact cards before first reveal and retains content during refresh (mobile=%s)", async (mobile) => {
  sidebarState.isMobile = mobile;
  const props = { issueId: "cold-issue", compactHistory: true, comments: createLongThreadComments(), threadHeader: <h2>Saved task title</h2>, historyControl: <button>More messages</button>, onAdd: async () => {} };
  render(<TaskChatThread {...props} initialHistoryPending />);
  expect(container.querySelector('[data-testid="task-chat-history-loading"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="task-chat-history-loading"]')?.textContent).not.toContain("Saved task title");
  render(<TaskChatThread {...props} initialHistoryPending={false} />);
  await settleThreadLayout();
  expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
  expect(container.textContent).toContain("Thread message 1");
  expect(container.textContent).toContain("Saved task title");
  expect(container.textContent).toContain("More messages");
  const editor = container.querySelector('[data-testid="mock-editor"]');
  expect(editor).not.toBeNull();
  render(<TaskChatThread {...props} initialHistoryPending />);
  expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
  expect(container.querySelector('[data-testid="mock-editor"]')).toBe(editor);
});

it("reveals immediately on frame 0 on SPA navigation when history is already cached and fonts are ready", () => {
  render(
    <TaskChatThread
      issueId="warm-cached-issue"
      comments={createLongThreadComments()}
      threadHeader={<h2>Cached task title</h2>}
      initialHistoryPending={false}
      preferImmediateReveal
      onAdd={async () => {}}
    />,
  );
  expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
  expect(container.querySelector('[data-testid="task-chat-thread"] > [aria-busy="false"]')).not.toBeNull();
  expect(container.textContent).toContain("Cached task title");
});

it.each([false, true])("waits for fonts but bounds a stalled request (stalled=%s)", async (stalled) => {
  const original = Object.getOwnPropertyDescriptor(document, "fonts");
  const fonts = { status: "loading" };
  Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
  vi.useFakeTimers();
  try {
    render(<TaskChatThread issueId="font-readiness" comments={createLongThreadComments()} onAdd={async () => {}} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(container.querySelector('[data-testid="task-chat-history-loading"]')).not.toBeNull();
    if (!stalled) fonts.status = "loaded";
    await act(async () => { await vi.advanceTimersByTimeAsync(stalled ? 3100 : 100); });
    expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-thread"] > [aria-busy="false"]')).not.toBeNull();
  } finally {
    if (original) Object.defineProperty(document, "fonts", original);
    else Reflect.deleteProperty(document, "fonts");
    vi.useRealTimers();
  }
});

it("keeps revealed history scrollable while metadata for another page is pending", async () => {
  function Readiness() { return <span data-testid="history-scroll-ready">{String(useTaskChatScrollNavigation().ready)}</span>; }
  const props = { issueId: "paged-chat", compactHistory: true, comments: createLongThreadComments(), onAdd: async () => {}, threadHeader: <Readiness /> };
  render(<TaskChatThread {...props} />);
  await settleThreadLayout();
  expect(container.querySelector('[data-testid="history-scroll-ready"]')?.textContent).toBe("true");
  render(<TaskChatThread {...props} initialHistoryPending />);
  expect(container.querySelector('[data-testid="history-scroll-ready"]')?.textContent).toBe("true");
});

it("waits for a same-task comment target before applying its scroll position without hiding the thread", async () => {
  function Readiness() { return <span data-testid="target-scroll-ready">{String(useTaskChatScrollNavigation().ready)}</span>; }
  const props = { issueId: "linked-task", compactHistory: true, comments: createLongThreadComments(), onAdd: async () => {}, threadHeader: <Readiness /> };
  const show = (hash: string, pending: boolean) => render(
    <TaskChatScrollNavigation.Provider value={{ key: hash || "initial", hash, restore: false }}>
      <TaskChatThread {...props} initialHistoryPending={pending} />
    </TaskChatScrollNavigation.Provider>,
  );
  show("", false);
  await settleThreadLayout();
  const editor = container.querySelector('[data-testid="mock-editor"]');
  show("#comment-older", true);
  expect(container.querySelector('[data-testid="target-scroll-ready"]')?.textContent).toBe("false");
  expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
  expect(container.querySelector('[data-testid="mock-editor"]')).toBe(editor);
  show("#comment-older", false);
  expect(container.querySelector('[data-testid="target-scroll-ready"]')?.textContent).toBe("true");
});

it("positions an available comment after the reveal deadline even if unrelated metadata is stalled", async () => {
  vi.useFakeTimers();
  try {
    function Readiness() { return <span data-testid="target-scroll-ready">{String(useTaskChatScrollNavigation().ready)}</span>; }
    render(<TaskChatScrollNavigation.Provider value={{ key: "available-target", hash: "#comment-comment-1", restore: false }}>
      <TaskChatThread issueId="available-target" comments={createLongThreadComments()} onAdd={async () => {}} initialHistoryPending threadHeader={<Readiness />} />
    </TaskChatScrollNavigation.Provider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(container.querySelector('[data-testid="target-scroll-ready"]')?.textContent).toBe("true");
    expect(container.querySelector('[data-testid="mock-editor"]')).not.toBeNull();
  } finally { vi.useRealTimers(); }
});

it("bounds the scroll wait for a same-task target that never arrives", async () => {
  const props = { issueId: "stalled-target", comments: createLongThreadComments(), onAdd: async () => {} };
  function Readiness() { return <span data-testid="target-scroll-ready">{String(useTaskChatScrollNavigation().ready)}</span>; }
  const show = (hash: string, pending: boolean) => render(<TaskChatScrollNavigation.Provider value={{ key: hash || "initial", hash, restore: false }}>
    <TaskChatThread {...props} initialHistoryPending={pending} threadHeader={<Readiness />} />
  </TaskChatScrollNavigation.Provider>);
  show("", false);
  await settleThreadLayout();
  vi.useFakeTimers();
  try {
    show("#comment-unavailable", true);
    expect(container.querySelector('[data-testid="target-scroll-ready"]')?.textContent).toBe("false");
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(container.querySelector('[data-testid="target-scroll-ready"]')?.textContent).toBe("true");
    expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
  } finally { vi.useRealTimers(); }
});

it.each([0, 32_000, 100_000])("offers earlier output only when a single legacy run exceeds the compact window (%s bytes)", (logBytes) => {
  const onExpandHistory = vi.fn();
  if (logBytes > 32_000) transcriptState.truncatedRunIds.add("legacy-run");
  const props = {
    issueId: "single-legacy-run", comments: [], onAdd: async () => {}, onExpandHistory,
    linkedRuns: [{ runId: "legacy-run", agentId: "agent", status: "succeeded", adapterType: "claude_local", runtimeMode: "legacy" as const, createdAt: "2025-01-01T10:00:00Z", startedAt: "2025-01-01T10:00:00Z", logBytes }],
  };
  render(<TaskChatThread {...props} compactHistory />);
  expect(container.textContent).not.toContain("More messages");
  const outputControl = [...container.querySelectorAll("button")].find((button) => button.textContent === "More run output");
  expect(Boolean(outputControl)).toBe(logBytes > 32_000);
  expect(transcriptHookRuns.legacyReadLimits.at(-1)).toBe(32_000);
  if (outputControl) {
    act(() => outputControl.click());
    expect(onExpandHistory).toHaveBeenCalledOnce();
    render(<TaskChatThread {...props} compactHistory={false} />);
    expect(container.textContent).not.toContain("More run output");
    expect(transcriptHookRuns.legacyReadLimits.at(-1)).toBeUndefined();
  }
});

it("defers initial history for a saved conversation with its own draft key", () => {
  render(<TaskChatThread comments={[]} onAdd={async () => {}} issueId="saved-chat"
    conversationMode draftKey="agent-chat:company:saved-agent" initialHistoryPending />);
  expect(container.querySelector('[data-testid="mock-editor"]')).toBeNull();
  expect(container.querySelector('[data-testid="task-chat-composer-dock"]')?.hasAttribute("inert")).toBe(true);
});

it.each([true, false])("keeps an upload attached when a conversation draft becomes a saved task (mobile=%s)", async (mobile) => {
  sidebarState.isMobile = mobile;
  const onAdd = vi.fn().mockResolvedValue(undefined);
  let resolveUpload!: (receipt: { id: string; contentPath: string; originalFilename: string }) => void;
  const onAttachImage = vi.fn().mockReturnValue(new Promise(resolve => { resolveUpload = resolve; }));
  const props = { comments: [], onAdd, onAttachImage, conversationMode: true, draftKey: "agent-chat:company:agent" };
  render(<TaskChatThread {...props} issueId="" />);
  await settleThreadLayout();
  const composer = container.querySelector('[data-testid="mock-editor"]');
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File(["notes"], "chat-notes.txt", { type: "text/plain" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(onAttachImage).toHaveBeenCalledExactlyOnceWith(file);
  expect(container.querySelector('[data-testid="task-chat-composer-attachments"]')?.textContent).toContain("chat-notes.txt");

  render(<TaskChatThread {...props} issueId="persisted-chat" initialHistoryPending />);
  expect(container.querySelector('[data-testid="mock-editor"]')).toBe(composer);
  expect(container.querySelector('[data-testid="task-chat-composer-attachments"]')?.textContent).toContain("chat-notes.txt");
  expect(onAdd).not.toHaveBeenCalled();
  const id = "9af8228f-0be7-45ae-a104-6fbe0af6f1d3";
  await act(async () => { resolveUpload({ id, contentPath: `/api/attachments/${id}/content`, originalFilename: file.name }); });
  render(<TaskChatThread {...props} issueId="persisted-chat" initialHistoryPending={false} />);
  await settleThreadLayout();
  const chip = container.querySelector('[data-testid="task-chat-composer-attachments"] [data-slot="attachment"]');
  expect(chip?.getAttribute("data-state")).toBe("done");
  const send = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!;
  expect(send.disabled).toBe(false);
  await act(async () => { send.click(); });
  expect(onAdd).toHaveBeenCalledTimes(1);
  expect(onAdd.mock.calls[0]?.[0]).toBe(`[chat-notes.txt](/api/attachments/${id}/content)`);
  expect(onAdd.mock.calls[0]?.[3]).toEqual([id]);
});

it("shows activity during admission and clears it when the saved follow-up enters backoff", async () => {
  const pending = { id: "optimistic-recovery", companyId: "company", issueId: "issue", authorType: "user" as const,
    authorAgentId: null, authorUserId: "board", body: "Confirm the existing result.", presentation: null, metadata: null,
    createdAt: new Date(), updatedAt: new Date(), clientStatus: "pending" as const };
  const show = (accepted: boolean) => render(<TaskChatThread issueId="issue" issueStatus="blocked" executionBlocked
    comments={[{ ...pending, clientStatus: accepted ? "queued" : "pending" }]}
    interruption={accepted ? { intentId: "saved-input", responsibility: "system", state: "retry_scheduled",
      nextRetryAt: new Date(Date.now() + 30_000).toISOString(), canRetry: true, userAction: null,
      sourceRunIds: ["failed-run"], observedRunId: "failed-run" } : null}
    onAdd={async () => {}} issueAssigneeAgentId="agent"
    agentMap={new Map([["agent", { id: "agent", name: "Worker", adapterType: "paperclip_runner" } as Agent]])} />);
  show(false);
  expect(container.textContent).toContain("Confirm the existing result.");
  expect(container.textContent).toContain("Working");
  expect(container.textContent).toContain("Getting ready");
  expect(container.textContent).not.toContain("Queued");
  show(true);
  expect(container.textContent).not.toContain("Thinking");
  expect(container.textContent).not.toContain("Getting ready");
  expect(container.textContent).not.toContain("Working");
});

it.each([["task", TaskChatThread], ["classic", IssueChatThread]] as const)(
  "keeps a saved reply visible in %s chat while run history catches up", (_surface, Thread) => {
    const runId = "answered";
    const reply = { id: "reply", companyId: "company", issueId: "issue", authorType: "agent" as const,
      authorAgentId: "agent", authorUserId: null, createdByRunId: runId, body: "The answer is here.",
      presentation: null, metadata: null, createdAt: new Date(), updatedAt: new Date() };
    const props = { comments: [reply], issueId: "issue", issueAssigneeAgentId: "agent", issueStatus: "in_progress",
      agentMap: new Map([["agent", { id: "agent", name: "Worker", adapterType: "paperclip_runner" } as Agent]]),
      onAdd: async () => {} };
    const working = { state: "working" as const, responsibility: "system" as const, userAction: null,
      canRetry: false, nextRetryAt: null, intentId: null, sourceRunIds: [runId], observedRunId: runId };
    render(<Thread {...props} interruption={{ ...working, observedRunStatus: "running" }} />);
    expect(container.textContent).toContain(reply.body);
    expect(container.textContent).not.toContain("Getting ready");

    // The server has now observed completion and is genuinely preparing a retry of that run.
    render(<Thread {...props} interruption={{ ...working, observedRunStatus: "succeeded", recoveryStep: "finishing_recovery" }} />);
    expect(container.textContent).toContain("Getting ready");
  },
);

it.each((["task", "legacy"] as const).flatMap(surface =>
  ([null, "failed", "resolved"] as const).map(previousState => ({ surface, previousState })),
))("keeps $surface admission identity through an old $previousState projection and comment acknowledgement", async ({ surface, previousState }) => {
  let acknowledge!: () => void;
  const onAdd = vi.fn<ComponentProps<typeof TaskChatThread>["onAdd"]>(() => new Promise<void>(resolve => { acknowledge = resolve; }));
  const refresh = vi.fn();
  const Component = surface === "task" ? TaskChatThread : IssueChatThread;
  const props = { comments: [], issueId: "issue", issueAssigneeAgentId: "agent", issueStatus: "todo", onAdd,
    onRefreshLatestComments: refresh,
    agentMap: new Map([["agent", { id: "agent", name: "Worker", adapterType: "paperclip_runner" } as Agent]]) };
  render(<Component {...props}
    interruption={previousState ? { intentId: "previous-intent", responsibility: "system", state: previousState,
      nextRetryAt: null, canRetry: previousState === "failed", userAction: null,
      sourceRunIds: ["previous-run"], observedRunId: "previous-run" } : null}
    />);
  await act(async () => { editorCallbacks.change("Save this note."); });
  const send = surface === "task"
    ? container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')
    : [...container.querySelectorAll("button")].find(button => button.textContent === "Send");
  expect(send).toBeDefined();
  vi.useFakeTimers();
  try {
    await act(async () => { send!.click(); });
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Working");
    expect(container.textContent).toContain("Getting ready");
    expect(container.textContent).not.toContain("Queued");
    const identity = container.querySelector('[data-testid="task-chat-agent-identity"]');
    render(<Component {...props} composerDisabledReason="Could not load task pause state." />);
    expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBe(identity);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(container.querySelector('[data-testid="task-chat-turn-status-header"]')?.textContent).toBe("Taking longer than usual…");
    expect(container.querySelector('[data-testid="task-chat-current-activity"]')).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => { acknowledge(); });
    expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBe(identity);
    expect(container.querySelector('[data-testid="task-chat-turn-status-header"]')?.textContent).toBe("Taking longer than usual…");
    expect(container.querySelector('[data-testid="task-chat-current-activity"]')).toBeNull();
    render(<Component {...props} interruption={{ intentId: "new-intent", responsibility: "system", state: "retry_scheduled",
      nextRetryAt: new Date(Date.now() + 30_000).toISOString(), canRetry: true, userAction: null,
      sourceRunIds: [], observedRunId: null }} />);
    expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("marks a message the server recorded as a /swarm request, and no other", () => {
  const comment = (id: string, body: string, nativeCommand?: "swarm") => ({ id, companyId: "company", issueId: "issue", authorType: "user" as const,
    authorAgentId: null, authorUserId: "board", body, presentation: null, metadata: null, ...(nativeCommand ? { nativeCommand } : {}),
    createdAt: new Date("2026-11-25T05:51:00Z"), updatedAt: new Date("2026-11-25T05:51:00Z") });
  render(<TaskChatThread comments={[comment("swarm", "Create u1.txt and u2.txt", "swarm"), comment("plain", "/swarm pasted as text")]}
    issueId="issue" issueStatus="done" onAdd={async () => {}} />);
  const markers = [...container.querySelectorAll('[data-testid="task-chat-swarm-marker"]')];
  expect(markers.map(marker => marker.textContent)).toEqual(["Swarm"]);
  expect(markers[0]!.closest("[data-conversation-message]")?.textContent).toContain("Create u1.txt and u2.txt");
});

it("explains a refused send under the composer until dismissed, and clears the optimistic Working row", async () => {
  let refuse!: (error: unknown) => void;
  const onAdd = vi.fn<ComponentProps<typeof TaskChatThread>["onAdd"]>(() => new Promise<void>((_, reject) => { refuse = reject; }));
  const message = "Swarm is not available while the task is in Plan mode: helpers change files. Approve the plan first, then send /swarm.";
  render(<TaskChatThread comments={[]} issueId="issue" issueAssigneeAgentId="agent" currentAssigneeValue="agent:agent" issueStatus="todo" onAdd={onAdd}
    agentMap={new Map([["agent", { id: "agent", name: "Worker", adapterType: "paperclip_runner" } as Agent]])} />);
  await act(async () => { editorCallbacks.change("do something"); });
  await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click(); });
  // Sends stay instant: the Working row appears before the server answers.
  expect(container.textContent).toContain("Working");
  await act(async () => { refuse(new ApiError(message, 422, { error: message })); });
  expect(container.textContent).not.toContain("Working");
  const error = () => container.querySelector('[data-testid="task-chat-goal-error"]');
  expect(error()?.textContent).toBe(message);
  await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-error-dismiss"]')!.click(); });
  expect(error()).toBeNull();
});

it.each((["task", "legacy"] as const).flatMap(surface =>
  ["done", "cancelled", "old-intent"].map(previous => ({ surface, previous })),
))("keeps $surface follow-up identity while $previous state catches up", async ({ surface, previous }) => {
  const Component = surface === "task" ? TaskChatThread : IssueChatThread;
  const onAdd = vi.fn<ComponentProps<typeof TaskChatThread>["onAdd"]>().mockResolvedValue(undefined);
  const interruption = { intentId: "old-intent", responsibility: "system" as const, state: "working" as const,
    nextRetryAt: null, canRetry: false, userAction: null, sourceRunIds: ["old-run"], observedRunId: "old-run" };
  const props = { issueId: "issue", issueStatus: previous === "old-intent" ? "blocked" : previous,
    issueAssigneeAgentId: "agent", currentAssigneeValue: "agent:agent", onAdd, comments: [],
    interruption: previous === "old-intent" ? interruption : null,
    agentMap: new Map([["agent", { id: "agent", name: "Worker", adapterType: "paperclip_runner" } as Agent]]) };
  render(<Component {...props} />);
  await act(async () => { editorCallbacks.change("Please check again."); });
  const send = surface === "task" ? container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')
    : [...container.querySelectorAll<HTMLButtonElement>('[data-testid="issue-chat-composer"] button')].find(button => button.textContent === "Send");
  await act(async () => { send!.click(); });
  expect(onAdd).toHaveBeenCalledTimes(1);
  const identity = container.querySelector('[data-testid="task-chat-agent-identity"]');
  expect(identity?.textContent).toBe("Worker");
  const saved = { id: "saved-message", companyId: "company", issueId: "issue", authorType: "user" as const,
    authorUserId: "board", authorAgentId: null, body: "Please check again.", presentation: null, metadata: null,
    clientRequestId: onAdd.mock.calls[0]?.[4], createdAt: new Date(), updatedAt: new Date() };
  render(<Component {...props} comments={[saved]}
    interruption={previous === "old-intent" ? { ...interruption, state: "resolved" } : null} />);
  expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBe(identity);
  render(<Component {...props} comments={[saved]} issueStatus="in_progress" interruption={null} />);
  expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBe(identity);
  if (surface === "task") {
    const run = { ...nativeRunningRun(), agentId: "agent", agentName: "Worker" };
    render(<Component {...props} comments={[saved]} issueStatus="in_progress" interruption={null} activeRun={run} />);
    expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBe(identity);
  }
});

it.each((["task", "legacy"] as const).flatMap(surface =>
  [-300_000, 0, 300_000].map(clockOffset => ({ surface, clockOffset })),
))("keeps an existing $surface thread's responder mounted with clock offset $clockOffset", async ({ surface, clockOffset }) => {
  const serverTime = new Date("2026-01-02T00:00:00Z").getTime();
  vi.spyOn(Date, "now").mockReturnValue(serverTime + clockOffset);
  const Component = surface === "task" ? TaskChatThread : IssueChatThread;
  let acknowledge!: () => void;
  const onAdd = vi.fn<ComponentProps<typeof TaskChatThread>["onAdd"]>(() => new Promise<void>(resolve => { acknowledge = resolve; }));
  const prior = { id: "prior-reply", companyId: "company", issueId: "issue", authorType: "agent" as const,
    authorAgentId: "agent", authorUserId: null, body: "Here is the previous answer.", presentation: null, metadata: null,
    createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01") };
  const props = { issueId: "issue", issueStatus: "in_progress", currentUserId: "board", issueAssigneeAgentId: "agent", onAdd,
    comments: [prior], agentMap: new Map([["agent", { id: "agent", name: "Worker", adapterType: "paperclip_runner" } as Agent]]) };
  render(<Component {...props} />);
  await act(async () => { editorCallbacks.change("Please check again."); });
  const send = surface === "task" ? container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')
    : [...container.querySelectorAll<HTMLButtonElement>('[data-testid="issue-chat-composer"] button')].find(button => button.textContent === "Send");
  await act(async () => { send!.click(); });
  expect(onAdd).toHaveBeenCalledTimes(1);
  const identity = container.querySelectorAll('[data-testid="task-chat-agent-identity"]');
  const responder = identity[identity.length - 1];
  const avatar = responder?.querySelector("img");
  expect(responder?.textContent).toBe("Worker");
  expect(avatar).not.toBeNull();
  const saved = { ...prior, id: "saved-message", authorType: "user" as const, authorAgentId: null, authorUserId: "board",
    body: "Please check again.", clientRequestId: onAdd.mock.calls[0]?.[4], createdAt: new Date(serverTime), updatedAt: new Date(serverTime) };
  render(<Component {...props} comments={[prior, saved]} />);
  await act(async () => { acknowledge(); });
  expect(container.contains(responder)).toBe(true);
  expect(responder.querySelector("img")).toBe(avatar);
  render(<Component {...props} comments={[prior, saved]} linkedRuns={[{
    runId: "older-run", agentId: "agent", status: "succeeded", createdAt: "2026-01-01", startedAt: "2026-01-01",
  }]} />);
  expect(container.contains(responder)).toBe(true);
  render(<Component {...props} comments={[prior, saved]} linkedRuns={[{
    runId: "new-run", agentId: "agent", status: "succeeded", createdAt: new Date(serverTime + 1), startedAt: new Date(serverTime + 1),
  }]} />);
  expect(container.contains(responder)).toBe(false);
});

it.each((["task", "legacy"] as const).flatMap(surface => [
  ...(["paused", "pending_approval", "terminated"] as const).map(status => ({ surface, reason: status, status, orgChainHealth: undefined })),
  ...(["missing_manager", "terminated_ancestor", "cycle"] as const).map(reason => ({ surface, reason, status: "idle" as const,
    orgChainHealth: { status: "invalid_org_chain", reason } as Agent["orgChainHealth"] })),
]))("does not show startup work with $reason in $surface chat", async ({ surface, status, orgChainHealth }) => {
  const Component = surface === "task" ? TaskChatThread : IssueChatThread;
  const onAdd = vi.fn<ComponentProps<typeof TaskChatThread>["onAdd"]>().mockResolvedValue(undefined);
  const agentMap = new Map([["agent", { id: "agent", name: "Worker", status, orgChainHealth, adapterType: "paperclip_runner" } as Agent]]);
  const props = { issueId: "issue", comments: [], issueStatus: "todo", issueAssigneeAgentId: "agent", agentMap, onAdd };
  render(<Component {...props} />);
  await act(async () => { editorCallbacks.change("Save a note for later."); });
  const send = surface === "task" ? container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')
    : [...container.querySelectorAll<HTMLButtonElement>('[data-testid="issue-chat-composer"] button')].find(button => button.textContent === "Send");
  await act(async () => { send!.click(); });
  expect(onAdd).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBeNull();
  expect(container.textContent).not.toContain("Thinking");
  expect(container.textContent).not.toContain("Getting ready");
  expect(container.textContent).not.toContain("Taking longer than usual");
});

it.each([null, "previous-agent"].flatMap(previousAgentId => ["paperclip_runner", "process"].map(adapterType => ({ previousAgentId, adapterType }))))("keeps the selected responder mounted across reassignment, acknowledgement and $adapterType startup (previous=$previousAgentId)", async ({ previousAgentId, adapterType }) => {
  let acknowledge!: () => void;
  const onAdd = vi.fn<ComponentProps<typeof TaskChatThread>["onAdd"]>(() => new Promise<void>(resolve => { acknowledge = resolve; }));
  const props = {
    issueId: "issue", issueStatus: "in_review", currentUserId: "board", comments: [], onAdd, enableReassign: true,
    suggestedAssigneeValue: "agent:next-agent",
    reassignOptions: [{ id: "agent:next-agent", label: "Next worker" }, { id: "agent:previous-agent", label: "Previous worker" }],
    agentMap: new Map([
      ["previous-agent", { id: "previous-agent", name: "Previous worker", adapterType: "paperclip_runner" } as Agent],
      ["next-agent", { id: "next-agent", name: "Next worker", adapterType } as Agent],
    ]),
  };
  render(<TaskChatThread {...props} issueAssigneeAgentId={previousAgentId} currentAssigneeValue={previousAgentId ? `agent:${previousAgentId}` : "user:board"} />);
  if (previousAgentId) {
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-assignee"]')!.click());
    await act(async () => document.querySelector('[data-assignee-identity="agent:next-agent"]')!.closest("button")!.click());
  }
  await act(async () => editorCallbacks.change("Please check this."));
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click());
  expect(onAdd.mock.calls[0]?.[2]).toEqual({ assigneeAgentId: "next-agent", assigneeUserId: null });
  const identity = container.querySelector('[data-testid="task-chat-agent-identity"]');
  expect(identity?.textContent).toBe("Next worker");
  const saved = { id: "saved-message", companyId: "company", issueId: "issue", authorType: "user" as const,
    authorAgentId: null, authorUserId: "board", body: "Please check this.", presentation: null, metadata: null,
    clientRequestId: onAdd.mock.calls[0]?.[4], createdAt: new Date(), updatedAt: new Date() };
  render(<TaskChatThread {...props} comments={[saved]} issueAssigneeAgentId="next-agent" currentAssigneeValue="agent:next-agent" />);
  await act(async () => acknowledge());
  expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBe(identity);
  expect(container.textContent).toContain("Working");
  expect(container.textContent).toContain("Getting ready");
  expect(container.textContent).not.toContain("Queued");
  // Choosing a recipient for the next draft does not change the sent request.
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-assignee"]')!.click());
  await act(async () => document.querySelector('[data-assignee-identity="agent:previous-agent"]')!.closest("button")!.click());
  expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBe(identity);
  const live = { ...nativeRunningRun(), runtimeMode: adapterType === "paperclip_runner" ? "native" as const : "legacy" as const, adapterType, agentId: "next-agent", agentName: "Next worker" };
  render(<TaskChatThread {...props} comments={[saved]} issueStatus="in_progress" issueAssigneeAgentId="next-agent" currentAssigneeValue="agent:next-agent" activeRun={live} liveRuns={[live]} />);
  expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBe(identity);
});

it("prepares comment-link history and its composer before reveal", async () => {
  const props = {
    issueId: "linked-issue",
    comments: createLongThreadComments(),
    onAdd: async () => {},
  };
  const show = (pending: boolean) => render(
    <TaskChatScrollNavigation.Provider value={{ key: "linked-entry", hash: "#comment-comment-1", restore: false }}>
      <TaskChatThread {...props} initialHistoryPending={pending} />
    </TaskChatScrollNavigation.Provider>,
  );
  show(true);
  const composer = container.querySelector('[data-testid="mock-editor"]');
  const row = container.querySelector('[data-thread-anchor="comment-1"]');
  expect(composer).not.toBeNull();
  expect(row).not.toBeNull();
  expect(row?.closest('[inert]')).not.toBeNull();
  show(false);
  await settleThreadLayout();
  expect(container.querySelector('[aria-busy="false"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="mock-editor"]')).toBe(composer);
  expect(container.querySelector('[data-thread-anchor="comment-1"]')).toBe(row);
});

it.each(["offline", "reconnecting"] as const)("reveals a cached task header while history waits through %s and keeps it after recovery", async status => {
  const store = createConnectivityStore({ probe: () => new Promise(() => {}) });
  store.setBrowserOnline(false);
  if (status === "reconnecting") store.setBrowserOnline(true);
  const show = (pending: boolean) => render(<ConnectivityProvider store={store}>
    <TaskChatThread issueId="cached-task" comments={[]} onAdd={async () => {}} initialHistoryPending={pending}
      threadHeader={<h2>Cached task title</h2>} emptyMessage="No comments yet" />
  </ConnectivityProvider>);
  try {
    show(true);
    const header = container.querySelector('[data-testid="task-chat-thread-header"]');
    expect(header?.textContent).toContain("Cached task title");
    expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
    expect(container.textContent).toContain("Loading task history…");
    expect(container.textContent).not.toContain("No comments yet");
    await act(async () => { store.setBrowserOnline(true); store.reportSuccess(); });
    expect(container.querySelector('[data-testid="task-chat-thread-header"]')).toBe(header);
    expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
    show(false);
    await settleThreadLayout();
    expect(container.textContent).not.toContain("Loading task history…");
    expect(container.textContent).toContain("No comments yet");
  } finally { store.dispose(); }
});

it.each([true, false])("reveals saved conversation when initial history stalls (mobile=%s)", async (mobile) => {
  vi.useFakeTimers();
  try {
    sidebarState.isMobile = mobile;
    const props = {
      issueId: "stalled-issue",
      comments: [{
        id: "saved-comment", body: "An already saved reply.", runId: null,
        companyId: "company", issueId: "stalled-issue", authorType: "agent" as const,
        authorAgentId: "agent", authorUserId: null, presentation: null, metadata: null,
        createdAt: new Date("2025-01-01T10:00:20Z"), updatedAt: new Date("2025-01-01T10:00:20Z"),
      }],
      onAdd: async () => {},
    };
    render(<TaskChatThread {...props} initialHistoryPending />);
    expect(container.querySelector('[data-testid="mock-editor"]')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(14_999); });
    expect(container.querySelector('[data-testid="task-chat-history-loading"]')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    const composer = container.querySelector('[data-testid="mock-editor"]');
    expect(composer).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-history-content"]')?.hasAttribute("inert")).toBe(false);
    expect(container.querySelector('[data-testid="task-chat-composer-dock"]')?.hasAttribute("inert")).toBe(false);
    expect(container.textContent).toContain("An already saved reply.");
    expect(container.textContent).toContain("Some task history is still loading.");
    expect(container.querySelector('[data-testid="mock-editor"]')).toBe(composer);
    render(<TaskChatThread {...props} initialHistoryPending={false} />);
    expect(container.textContent).not.toContain("Some task history is still loading.");
    expect(container.querySelector('[data-testid="mock-editor"]')).toBe(composer);

    // A timeout on one task must not bypass coordination on the next task.
    render(<TaskChatThread {...props} issueId="next-issue" initialHistoryPending />);
    expect(container.querySelector('[data-testid="task-chat-history-loading"]')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(container.querySelector('[data-testid="task-chat-history-loading"]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

describe.each(["legacy", "native"] as const)("%s task history readiness", (runtimeMode) => {
  const retryRun = {
    runId: "scheduled-run",
    runtimeMode,
    status: "scheduled_retry",
    agentId: "agent-1",
    adapterType: runtimeMode === "native" ? "paperclip_runner" : "codex_local",
    createdAt: "2026-08-25T18:00:00.000Z",
    startedAt: null,
  };

  beforeAll(async () => {
  await Promise.all([
    loadMarkdownEditor(),
    loadTaskChatInteractionCard(),
    loadTaskChatQueuedMessages(),
  ]);
});

beforeEach(() => {
    transcriptState.hydratedRunIds = new Set();
    nativeTranscriptState.hydratedRunIds = new Set();
  });

  it("opens saved compact replies without fetching their completed run and loads output on expansion", async () => {
    const props = {
      issueId: "saved-compact-task", compactHistory: true, onAdd: async () => {}, onExpandHistory: vi.fn(),
      linkedRuns: [{ ...retryRun, runId: "saved-run", status: "succeeded", startedAt: retryRun.createdAt }],
      comments: [{ ...createLongThreadComments()[3], id: "saved-answer", authorType: "agent" as const,
        authorAgentId: "agent-1", body: "Saved investigation result", runId: "saved-run" }],
    };
    render(<TaskChatThread {...props} initialHistoryPending />);
    expect(transcriptHookRuns.native.at(-1)).toEqual([]);
    expect(transcriptHookRuns.legacy.at(-1)).toEqual([]);
    render(<TaskChatThread {...props} initialHistoryPending={false} />);
    await settleThreadLayout();
    expect(container.textContent).toContain("Saved investigation result");
    expect(transcriptHookRuns.native.at(-1)).toEqual([]);
    expect(transcriptHookRuns.legacy.at(-1)).toEqual([]);
    const editor = container.querySelector('[data-testid="mock-editor"]');
    act(() => editorCallbacks.change("Keep this draft"));
    const output = [...container.querySelectorAll("button")].find(button => button.textContent === "More run output");
    expect(output).toBeDefined();
    act(() => output!.click());
    expect(props.onExpandHistory).toHaveBeenCalledOnce();
    render(<TaskChatThread {...props} compactHistory={false} />);
    expect((runtimeMode === "native" ? transcriptHookRuns.native : transcriptHookRuns.legacy).at(-1)).toMatchObject([{ id: "saved-run" }]);
    expect(container.querySelector('[data-testid="mock-editor"]')).toBe(editor);
    expect(editor?.textContent).toBe("Keep this draft");
  });

  it("loads a steered run on open, because its saved reply does not hold what came before the message", async () => {
    const [user, , , agent] = createLongThreadComments();
    transcriptState.hydratedRunIds = new Set(["steered-run"]);
    nativeTranscriptState.hydratedRunIds = new Set(["steered-run"]);
    render(<TaskChatThread issueId="saved-steered-task" compactHistory onAdd={async () => {}} onExpandHistory={vi.fn()}
      linkedRuns={[{ ...retryRun, runId: "steered-run", status: "succeeded", startedAt: retryRun.createdAt },
        { ...retryRun, runId: "plain-run", status: "succeeded", startedAt: retryRun.createdAt }]}
      comments={[
        { ...user, id: "joined", steeredIntoRunId: "steered-run", conversationAnchorAt: new Date(user!.createdAt) },
        { ...agent, id: "steered-answer", authorType: "agent" as const, authorAgentId: "agent-1", body: "Saved steered reply", runId: "steered-run" },
        { ...agent, id: "plain-answer", authorType: "agent" as const, authorAgentId: "agent-1", body: "Saved plain reply", runId: "plain-run" },
      ]} />);
    await settleThreadLayout();
    expect((runtimeMode === "native" ? transcriptHookRuns.native : transcriptHookRuns.legacy).at(-1)).toMatchObject([{ id: "steered-run" }]);
  });

  it("defers completed saved-reply runs in persistent agent chats while still hydrating required chat runs", async () => {
    const savedProps = {
      issueId: "saved-chat", compactHistory: true, conversationMode: true, onAdd: async () => {},
      linkedRuns: [{ ...retryRun, runId: "saved-run", status: "succeeded", startedAt: retryRun.createdAt }],
      comments: [{ ...createLongThreadComments()[3], id: "saved-answer", authorType: "agent" as const,
        authorAgentId: "agent-1", body: "Saved chat reply", runId: "saved-run" }],
    };
    render(<TaskChatThread {...savedProps} />);
    await settleThreadLayout();
    expect(container.textContent).toContain("Saved chat reply");
    expect(transcriptHookRuns.native.at(-1)).toEqual([]);
    expect(transcriptHookRuns.legacy.at(-1)).toEqual([]);
    render(<TaskChatThread {...savedProps} linkedRuns={[{ ...retryRun, runId: "live-chat-run", status: "running", startedAt: retryRun.createdAt }]} />);
    expect((runtimeMode === "native" ? transcriptHookRuns.native : transcriptHookRuns.legacy).at(-1)).toMatchObject([{ id: "live-chat-run" }]);
  });

  it("defers 300 completed chat runs with linear indexing and no extra work on unchanged re-render", async () => {
    const baseComment = createLongThreadComments()[3];
    const runCount = 300;
    const linkedRuns = Array.from({ length: runCount }, (_, index) => {
      const ts = new Date(Date.UTC(2026, 7, 25, 18, 0, index)).toISOString();
      return {
        ...retryRun,
        runId: `bulk-run-${index}`,
        status: "succeeded",
        createdAt: ts,
        startedAt: ts,
      };
    });
    const comments = Array.from({ length: runCount }, (_, index) => ({
      ...baseComment,
      id: `bulk-answer-${index}`,
      authorType: "agent" as const,
      authorAgentId: "agent-1",
      body: `Saved reply ${index}`,
      runId: `bulk-run-${index}`,
      createdAt: new Date(Date.UTC(2026, 7, 25, 18, 0, index)),
      updatedAt: new Date(Date.UTC(2026, 7, 25, 18, 0, index)),
    }));
    const onAdd = async () => {};
    const indexSpy = vi.spyOn(runAnswerVisibility, "indexVisibleAgentCommentIdsByRun");
    const lookupSpy = vi.spyOn(runAnswerVisibility, "hasIndexedVisibleRunAnswer");
    vi.useFakeTimers();
    try {
      const props = {
        issueId: "bulk-saved-chat",
        compactHistory: true,
        conversationMode: true,
        onAdd,
        linkedRuns,
        comments,
      };
      render(<TaskChatThread {...props} />);
      for (let frame = 0; frame < 3; frame++) {
        await act(async () => { vi.advanceTimersToNextFrame(); });
      }
      expect(container.querySelector('[data-testid="task-chat-thread"] > [aria-busy="false"]')).not.toBeNull();
      expect(transcriptHookRuns.native.at(-1)).toEqual([]);
      expect(transcriptHookRuns.legacy.at(-1)).toEqual([]);
      expect(indexSpy).toHaveBeenCalledTimes(1);
      expect(lookupSpy).toHaveBeenCalledTimes(runCount);

      // An unchanged re-render must reuse the memoized deferral result.
      render(<TaskChatThread {...props} />);
      expect(indexSpy).toHaveBeenCalledTimes(1);
      expect(lookupSpy).toHaveBeenCalledTimes(runCount);
    } finally {
      indexSpy.mockRestore();
      lookupSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["running", "failed", "no-reply", "placeholder", "yielded", "no-presentation", "progress"])("hydrates compact output when it is required (%s)", (scenario) => {
    const props = {
      issueId: "required-output", compactHistory: true, onAdd: async () => {}, onExpandHistory: vi.fn(),
      linkedRuns: [{ ...retryRun, runId: "saved-run", status: ["running", "failed"].includes(scenario) ? scenario : "succeeded", startedAt: retryRun.createdAt,
        resultJson: scenario === "yielded" ? { nativeResult: { schema: "paperclip.run_result.v1", reportedWorkDisposition: "yielded" } }
          : scenario === "no-presentation" ? { presentationDecision: { schema: "paperclip.run_presentation_decision.v1", commentId: null } }
          : scenario === "progress" ? { semanticToolReceipts: { progress: { operationId: "report_progress", result: { commentId: "saved-answer" } } } } : {} }],
      comments: scenario === "no-reply" ? [] : [{ ...createLongThreadComments()[3], id: "saved-answer", authorType: "agent" as const,
        authorAgentId: "agent-1", body: scenario === "placeholder" ? "Run completed. Agent did not post a summary comment this run (transcript withheld — see run log)." : "Saved investigation result", runId: "saved-run" }],
    };
    render(<TaskChatThread {...props} />);
    expect((runtimeMode === "native" ? transcriptHookRuns.native : transcriptHookRuns.legacy).at(-1)).toMatchObject([{ id: "saved-run" }]);
  });

  const transcriptHookCalls = () => runtimeMode === "native" ? transcriptHookRuns.native : transcriptHookRuns.legacy;
  const historyLoading = () => container.querySelector('[data-testid="task-chat-history-loading"]') !== null;
  // React commits the budget's state update when act() exits; the reveal then
  // needs a few more (fake) animation frames to confirm stable geometry.
  const passTranscriptBudget = async () => {
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    for (let frame = 0; frame < 3; frame++) await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  };

  it("reveals saved messages after the transcript budget and keeps a slow settled run behind a fixed control", async () => {
    vi.useFakeTimers();
    try {
      const props = {
        issueId: "slow-failed-run", compactHistory: true, onAdd: async () => {}, onExpandHistory: vi.fn(),
        linkedRuns: [{ ...retryRun, runId: "failed-run", status: "failed", startedAt: retryRun.createdAt }],
        comments: createLongThreadComments(),
      };
      render(<TaskChatThread {...props} />);
      expect(transcriptHookCalls().at(-1)).toMatchObject([{ id: "failed-run" }]);
      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_TRANSCRIPT_REVEAL_BUDGET_MS - 1); });
      expect(historyLoading()).toBe(true);
      await passTranscriptBudget();
      expect(historyLoading()).toBe(false);
      expect(container.textContent).toContain("Thread message 1");
      expect(container.querySelector('[data-testid="mock-editor"]')).not.toBeNull();
      expect(container.textContent).not.toContain("Some task history is still loading.");
      // The late transcript is no longer requested, so it cannot insert rows
      // above the reader; the output stays one click away.
      expect(transcriptHookCalls().at(-1)).toEqual([]);
      const output = [...container.querySelectorAll("button")].find(button => button.textContent === "More run output");
      expect(output).toBeDefined();
      act(() => output!.click());
      expect(props.onExpandHistory).toHaveBeenCalledOnce();
      render(<TaskChatThread {...props} compactHistory={false} />);
      expect(transcriptHookCalls().at(-1)).toMatchObject([{ id: "failed-run" }]);
    } finally { vi.useRealTimers(); }
  });

  it("reveals saved messages after the transcript budget while a live run keeps streaming", async () => {
    vi.useFakeTimers();
    try {
      const props = {
        issueId: "slow-live-run", compactHistory: true, onAdd: async () => {}, onExpandHistory: vi.fn(),
        linkedRuns: [{ ...retryRun, runId: "live-run", status: "running", startedAt: retryRun.createdAt }],
        comments: createLongThreadComments(),
      };
      render(<TaskChatThread {...props} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_TRANSCRIPT_REVEAL_BUDGET_MS - 1); });
      expect(historyLoading()).toBe(true);
      await passTranscriptBudget();
      expect(historyLoading()).toBe(false);
      expect(container.textContent).toContain("Thread message 1");
      expect(transcriptHookCalls().at(-1)).toMatchObject([{ id: "live-run" }]);
      // Finishing after the reveal keeps the visible transcript in place.
      render(<TaskChatThread {...props} linkedRuns={[{ ...props.linkedRuns[0], status: "succeeded" }]} />);
      expect(transcriptHookCalls().at(-1)).toMatchObject([{ id: "live-run" }]);
      expect(container.textContent).not.toContain("More run output");
    } finally { vi.useRealTimers(); }
  });

  it("keeps waiting for a settled transcript that would insert output when no compact control exists", async () => {
    vi.useFakeTimers();
    try {
      render(<TaskChatThread issueId="settled-full-history" onAdd={async () => {}} comments={createLongThreadComments()}
        linkedRuns={[{ ...retryRun, runId: "failed-run", status: "failed", startedAt: retryRun.createdAt }]} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_TRANSCRIPT_REVEAL_BUDGET_MS - 1); });
      await passTranscriptBudget();
      expect(historyLoading()).toBe(true);
      expect(transcriptHookCalls().at(-1)).toMatchObject([{ id: "failed-run" }]);
    } finally { vi.useRealTimers(); }
  });

  it("defers every slow settled run of a large compact task at the budget", async () => {
    vi.useFakeTimers();
    try {
      const linkedRuns = Array.from({ length: 300 }, (_, index) => ({
        ...retryRun, runId: `failed-run-${index}`, status: "failed",
        createdAt: new Date(Date.parse(retryRun.createdAt) + index * 60_000).toISOString(),
        startedAt: new Date(Date.parse(retryRun.createdAt) + index * 60_000).toISOString(),
      }));
      render(<TaskChatThread issueId="large-slow-task" compactHistory onAdd={async () => {}} onExpandHistory={vi.fn()}
        comments={createLongThreadComments()} linkedRuns={linkedRuns} />);
      expect(transcriptHookCalls().at(-1)?.length).toBeGreaterThan(0);
      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_TRANSCRIPT_REVEAL_BUDGET_MS - 1); });
      expect(historyLoading()).toBe(true);
      await passTranscriptBudget();
      expect(historyLoading()).toBe(false);
      expect(transcriptHookCalls().at(-1)).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("keeps the transcript budget when another transcript hydrates first", async () => {
    vi.useFakeTimers();
    try {
      const props = {
        issueId: "two-live-runs", compactHistory: true, onAdd: async () => {}, onExpandHistory: vi.fn(),
        linkedRuns: [
          { ...retryRun, runId: "fast-run", status: "running", startedAt: retryRun.createdAt },
          { ...retryRun, runId: "slow-run", status: "running", startedAt: retryRun.createdAt },
        ],
        comments: createLongThreadComments(),
      };
      render(<TaskChatThread {...props} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_TRANSCRIPT_REVEAL_BUDGET_MS - 100); });
      transcriptState.hydratedRunIds = new Set(["fast-run"]);
      nativeTranscriptState.hydratedRunIds = new Set(["fast-run"]);
      render(<TaskChatThread {...props} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(99); });
      expect(historyLoading()).toBe(true);
      // The budget still ends at its first deadline. It does not restart
      // because the fast transcript finished.
      await passTranscriptBudget();
      expect(historyLoading()).toBe(false);
      expect(transcriptHookCalls().at(-1)).toMatchObject([{ id: "fast-run" }, { id: "slow-run" }]);
    } finally { vi.useRealTimers(); }
  });

  it("keeps waiting for a live transcript that splits around a steering message", async () => {
    vi.useFakeTimers();
    try {
      const steering = {
        ...createLongThreadComments()[0], id: "steering-comment", body: "Change course now.",
        steeredIntoRunId: "live-run", conversationAnchorAt: new Date("2026-08-25T18:00:02.000Z"),
        createdAt: new Date("2026-08-25T18:00:02.000Z"), updatedAt: new Date("2026-08-25T18:00:02.000Z"),
      };
      render(<TaskChatThread issueId="steered-live-run" compactHistory onAdd={async () => {}} onExpandHistory={vi.fn()}
        comments={[...createLongThreadComments(), steering]}
        linkedRuns={[{ ...retryRun, runId: "live-run", status: "running", startedAt: retryRun.createdAt }]} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_TRANSCRIPT_REVEAL_BUDGET_MS - 1); });
      await passTranscriptBudget();
      // Its pre-steer output enters the main chronology above the steering
      // message, so revealing before it loads would move visible messages.
      expect(historyLoading()).toBe(true);
      expect(transcriptHookCalls().at(-1)).toMatchObject([{ id: "live-run" }]);
    } finally { vi.useRealTimers(); }
  });

  it("does not start the transcript budget while saved history is still loading", async () => {
    vi.useFakeTimers();
    try {
      const props = {
        issueId: "saved-history-first", compactHistory: true, onAdd: async () => {}, onExpandHistory: vi.fn(),
        linkedRuns: [{ ...retryRun, runId: "live-run", status: "running", startedAt: retryRun.createdAt }],
        comments: createLongThreadComments(),
      };
      render(<TaskChatThread {...props} initialHistoryPending />);
      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_TRANSCRIPT_REVEAL_BUDGET_MS * 3); });
      expect(historyLoading()).toBe(true);
      render(<TaskChatThread {...props} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_TRANSCRIPT_REVEAL_BUDGET_MS - 1); });
      expect(historyLoading()).toBe(true);
      await passTranscriptBudget();
      expect(historyLoading()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("retains a live transcript after the saved reply arrives", () => {
    const props = { issueId: "live-to-saved", compactHistory: true, onAdd: async () => {}, onExpandHistory: vi.fn(),
      linkedRuns: [{ ...retryRun, runId: "live-run", status: "running", startedAt: retryRun.createdAt }], comments: createLongThreadComments() };
    render(<TaskChatThread {...props} />);
    render(<TaskChatThread {...props} linkedRuns={[{ ...props.linkedRuns[0], status: "succeeded" }]}
      comments={[...props.comments, { ...props.comments[3], authorType: "agent", authorAgentId: "agent-1", runId: "live-run", body: "Just saved" }]} />);
    expect((runtimeMode === "native" ? transcriptHookRuns.native : transcriptHookRuns.legacy).at(-1)).toMatchObject([{ id: "live-run" }]);
  });

  it("reveals comments while a scheduled retry has no transcript to hydrate", async () => {
    renderThread({
      issueId: "issue-1",
      comments: createLongThreadComments(),
      onAdd: async () => {},
      linkedRuns: [retryRun],
    });
    await settleThreadLayout();

    expect(container.querySelector('[aria-busy="false"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="task-chat-history-loading"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-thread-anchor="comment-1"]')?.closest("[inert]"),
    ).toBeNull();
    expect(container.textContent).toContain("Thread message 1");
  });

  it("does not delay the first reveal for an older run outside the loaded comment window", async () => {
    renderThread({
      issueId: "issue-1",
      comments: createLongThreadComments(),
      onAdd: async () => {},
      linkedRuns: [{
        ...retryRun,
        runId: "older-run",
        status: "succeeded",
        createdAt: "2026-08-01T12:00:00.000Z",
        startedAt: "2026-08-01T12:00:00.000Z",
        finishedAt: "2026-08-01T12:01:00.000Z",
      }],
    });
    await settleThreadLayout();
    expect(container.querySelector('[aria-busy="false"]')).not.toBeNull();
  });

  it.each(["running", "succeeded"])(
    "reveals durable comments together with a %s run's initial history",
    async (status) => {
      const props = {
        issueId: "issue-1",
        comments: [...createLongThreadComments(), {
          ...createLongThreadComments()[3],
          id: "agent-answer",
          authorType: "agent" as const,
          authorAgentId: "agent-1",
          body: "Final saved reply",
          runId: "started-run",
          createdAt: new Date("2026-08-25T18:00:02.000Z"),
        }],
        onAdd: async () => {},
        linkedRuns: [
          retryRun,
          {
            ...retryRun,
            runId: "started-run",
            status,
            startedAt: "2026-08-25T18:00:00.000Z",
          },
        ],
      };
      render(<TaskChatThread {...props} />);
      expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
      expect(
        container.querySelector('[data-testid="task-chat-history-loading"]'),
      ).not.toBeNull();
      expect(container.textContent).not.toContain("Thread message 1");
      expect(container.querySelector('[data-thread-anchor="comment-1"]')).toBeNull();
      transcriptState.hydratedRunIds = new Set(["started-run"]);
      nativeTranscriptState.hydratedRunIds = new Set(["started-run"]);
      transcriptState.transcriptByRun.set("started-run", [{
        kind: "thinking", text: "Reasoning before the reply",
        ts: "2026-08-25T18:00:01.000Z",
      }]);
      nativeTranscriptState.transcriptByRun.set("started-run", [{
        kind: "assistant", text: "Reasoning before the reply", channel: "progress",
        ts: "2026-08-25T18:00:01.000Z",
      }]);
      render(<TaskChatThread {...props} />);
      await settleThreadLayout();

      expect(container.querySelector('[aria-busy="false"]')).not.toBeNull();
      expect(
        container.querySelector('[data-testid="task-chat-history-loading"]'),
      ).toBeNull();
      expect(container.querySelector('[data-thread-anchor="comment-1"]')?.closest('[inert]')).toBeNull();
      expect(container.textContent).toContain("Thread message 1");
      if (status === "succeeded" && runtimeMode === "native") {
        expandWorkedRow();
        expect(container.textContent).toContain("Reasoning before the reply");
        expect(container.textContent).toContain("Final saved reply");
        expect(container.textContent!.indexOf("Reasoning before the reply")).toBeLessThan(
          container.textContent!.indexOf("Final saved reply"),
        );
      }
    },
  );
});

it("preserves the typed disposition notice through the task-chat adapter", () => {
  renderThread({
    comments: [{
      id: "typed-recovery", companyId: "company", issueId: "issue", authorType: "system", authorAgentId: null, authorUserId: null,
      body: "Unrelated prose", createdAt: new Date(), updatedAt: new Date(),
      presentation: { kind: "system_notice", title: "Different wording", tone: "warning", detailsDefaultOpen: false, density: "compact" },
      metadata: { version: 1, sections: [], recovery: { kind: "disposition_repair_escalated", actionId: "action", assigneeAgentId: "agent", attemptCount: 2, maxAttempts: 2, reason: "unchanged_source_state_exhausted" } },
    }],
    onAdd: async () => {},
    issueStatus: "blocked",
  });
  expect(container.querySelector('[data-testid="disposition-recovery-notice"]')).not.toBeNull();
  expect(container.textContent).toContain("Two automatic attempts");
  expect(container.textContent).not.toContain("Unrelated prose");
});

it("renders and retries a board-escalated missing_disposition review-path notice even when system recovery comments are filtered", async () => {
  const onRetry = vi.fn(async (_actionId: string) => {});
  const action = {
    id: "action-review-path",
    status: "active" as const,
    kind: "missing_disposition" as const,
    ownerType: "board" as const,
    returnOwnerAgentId: "reviewer-1",
    wakePolicy: { type: "board_escalation" },
    cause: "issue_review_path_lost",
    attemptCount: 2,
    maxAttempts: 2,
    evidence: {
      correctiveRunId: "repair-run",
      terminalReason: "issue_review_path_lost",
      sourceAttemptCount: 2,
      sourceMaxAttempts: 2,
    },
  };
  const agentMap = new Map([["reviewer-1", { name: "Reviewer", status: "idle" as const }]]);
  const completedRepairRun = {
    runId: "repair-run",
    agentId: "reviewer-1",
    status: "succeeded",
    createdAt: "2026-08-25T18:00:00.000Z",
    startedAt: "2026-08-25T18:00:01.000Z",
    finishedAt: "2026-08-25T18:00:10.000Z",
    execution: {
      phase: "completed" as const,
      label: "Completed",
      cause: null,
      lastConfirmedActivityAt: null,
      retryAt: null,
      attempt: 2,
      maxAttempts: 2,
      recoveryOwner: "board" as const,
      nextAction: null,
      permittedActions: [],
      predecessorRunId: null,
      successorRunId: null,
    },
  };

  render(
    <DispositionRecoveryProvider
      value={{
        issue: {
          status: "blocked",
          assigneeAgentId: "reviewer-1",
          executionRunId: null,
          checkoutRunId: null,
          executionState: null,
          blockedBy: [],
          activeRecoveryAction: action,
        },
        agentMap,
        onRetry,
      }}
    >
      <TaskChatThread
        recoveryAction={null}
        issueStatus="blocked"
        linkedRuns={[completedRepairRun]}
        comments={[
          {
            id: "missing-disposition-comment",
            companyId: "company",
            issueId: "issue",
            authorType: "system",
            authorAgentId: null,
            authorUserId: null,
            body: "Review path lost",
            createdAt: new Date("2026-08-25T18:00:12.000Z"),
            updatedAt: new Date("2026-08-25T18:00:12.000Z"),
            presentation: {
              kind: "system_notice",
              title: "Review path lost",
              tone: "warning",
              detailsDefaultOpen: false,
              density: "compact",
            },
            metadata: {
              version: 1,
              sourceRunId: "repair-run",
              recoveryResponsibility: "system",
              sections: [
                {
                  title: "Recovery",
                  rows: [
                    {
                      type: "key_value",
                      label: "Action ID",
                      value: "action-review-path",
                    },
                  ],
                },
              ],
            },
          },
        ]}
        onAdd={async () => {}}
      />
    </DispositionRecoveryProvider>,
  );

  const notice = container.querySelector('[data-testid="disposition-recovery-notice"]');
  expect(notice).not.toBeNull();
  const retryButton = Array.from(notice!.querySelectorAll("button")).find(
    (button) => button.textContent?.includes("Retry agent"),
  );
  expect(retryButton).toBeDefined();
  await act(async () => {
    retryButton!.click();
    await Promise.resolve();
  });
  expect(onRetry).toHaveBeenCalledWith("action-review-path");
  expect(container.textContent).toContain("Retry requested");
  expect(container.textContent).toContain("The task was returned to To do for Reviewer.");
});

it("keeps an acknowledged optimistic bubble mounted with its canonical comment target", () => {
  const comment = {
    companyId: "company",
    issueId: "issue",
    authorAgentId: null,
    presentation: null,
    metadata: null,
    updatedAt: new Date("2026-09-09T12:00:00Z"),
    id: "optimistic-one",
    clientId: "optimistic-one",
    body: "Keep this message in place",
    authorType: "user" as const,
    authorUserId: "board",
    createdAt: new Date("2026-09-09T12:00:00Z"),
  };
  render(<TaskChatThread comments={[comment]} onAdd={async () => {}} />);
  const row = container.querySelector('[data-thread-anchor="optimistic-one"]');
  expect(row).not.toBeNull();
  renderThread({
    comments: [{ ...comment, id: "canonical-one" }],
    onAdd: async () => {},
  });
  expect(container.querySelector('[data-thread-anchor="optimistic-one"]')).toBe(
    row,
  );
  expect(row?.id).toBe("comment-canonical-one");
  expect(
    container.textContent?.match(/Keep this message in place/g),
  ).toHaveLength(1);
});

function fakeScrollGeometry(
  element: HTMLElement,
  { scrollHeight = 1000, clientHeight = 400, scrollTop = 600 } = {},
) {
  let currentScrollTop = scrollTop;
  Object.defineProperty(element, "scrollHeight", {
    value: scrollHeight,
    configurable: true,
  });
  Object.defineProperty(element, "clientHeight", {
    value: clientHeight,
    configurable: true,
  });
  Object.defineProperty(element, "scrollTop", {
    get: () => currentScrollTop,
    set: (value: number) => {
      currentScrollTop = value;
    },
    configurable: true,
  });
}

function planDocument(overrides: Partial<IssueDocument> = {}): IssueDocument {
  return {
    id: "document-plan",
    companyId: "company-1",
    issueId: "issue-1",
    key: "plan",
    title: "Plan",
    format: "markdown",
    body: "# Preview the Plan\n- Reuse the review card.\n- Stream live steps.\n- Reconcile the revision.",
    latestRevisionId: "revision-3",
    latestRevisionNumber: 3,
    createdByAgentId: "agent-1",
    createdByUserId: null,
    updatedByAgentId: "agent-1",
    updatedByUserId: null,
    lockedAt: null,
    lockedByAgentId: null,
    lockedByUserId: null,
    createdAt: new Date("2026-08-23T10:00:00.000Z"),
    updatedAt: new Date("2026-08-23T10:01:00.000Z"),
    ...overrides,
  };
}

function planReviewInteraction(
  status: "pending" | "accepted" | "expired" = "pending",
  revisionId = "revision-3",
  sourceRunId: string | null = "run-plan",
): IssueThreadInteraction {
  const isResolved = status !== "pending";
  return {
    id: "plan-review",
    companyId: "company-1",
    issueId: "issue-1",
    kind: "request_confirmation",
    title: "Review the Plan",
    summary: null,
    status,
    continuationPolicy: "wake_assignee",
    resolverPolicy: "anyone",
    requestedResolverPolicy: "anyone",
    effectiveResolverPolicy: "anyone",
    resolverPolicyProvenance: "inherited",
    effectiveResolverPolicySource: "requested",
    legacyResolverPolicyAliases: {
      requested: "board_or_agents",
      effective: "board_or_agents",
    },
    createdByAgentId: "agent-1",
    createdByUserId: null,
    sourceRunId,
    resolvedByAgentId: null,
    resolvedByUserId: isResolved ? "user-1" : null,
    createdAt: new Date("2026-08-23T10:01:01.000Z"),
    updatedAt: new Date("2026-08-23T10:01:01.000Z"),
    resolvedAt: isResolved ? new Date("2026-08-23T10:02:00.000Z") : null,
    payload: {
      version: 1,
      prompt: "Approve this Plan?",
      target: {
        type: "issue_document",
        issueId: "issue-1",
        documentId: "document-plan",
        key: "plan",
        revisionId,
        revisionNumber: 3,
        label: "Plan revision 3",
      },
    },
    result:
      status === "accepted"
        ? { outcome: "accepted" }
        : status === "expired"
          ? {
              outcome: "superseded_by_comment",
              commentId: "follow-up-comment",
            }
          : null,
  } as IssueThreadInteraction;
}

function questionInteraction(
  id: string,
  prompt: string,
  createdAt: string,
): IssueThreadInteraction {
  return {
    id,
    companyId: "company-1",
    issueId: "issue-1",
    kind: "ask_user_questions",
    title: prompt,
    status: "pending",
    continuationPolicy: "wake_assignee",
    resolverPolicy: "anyone",
    requestedResolverPolicy: "anyone",
    effectiveResolverPolicy: "anyone",
    resolverPolicyProvenance: "inherited",
    effectiveResolverPolicySource: "requested",
    legacyResolverPolicyAliases: {
      requested: "board_or_agents",
      effective: "board_or_agents",
    },
    createdByAgentId: "agent-1",
    createdByUserId: null,
    resolvedByAgentId: null,
    resolvedByUserId: null,
    createdAt: new Date(createdAt),
    updatedAt: new Date(createdAt),
    resolvedAt: null,
    payload: {
      version: 1,
      questions: [
        {
          id: `${id}-question`,
          prompt,
          selectionMode: "single",
          required: true,
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        },
      ],
    },
    result: null,
  } as IssueThreadInteraction;
}

function createLongThreadComments() {
  return Array.from({ length: 4 }, (_, index) => ({
    id: `comment-${index + 1}`,
    companyId: "company-1",
    issueId: "issue-1",
    authorType: "user" as const,
    authorAgentId: null,
    authorUserId: "user-1",
    body: `Thread message ${index + 1}`,
    presentation: null,
    metadata: null,
    createdAt: new Date(`2026-08-15T12:0${index}:00.000Z`),
    updatedAt: new Date(`2026-08-15T12:0${index}:00.000Z`),
  }));
}

function assistantEntry(ts: string, text: string, channel: string) {
  return {
    kind: "assistant",
    ts: ts,
    text: text,
    channel: channel,
  };
}

function nativeRunningRun() {
  return {
    id: "native-run",
    runtimeMode: "native" as const,
    status: "running" as const,
    invocationSource: "issue" as const,
    triggerDetail: null,
    startedAt: "2026-08-25T18:00:00.000Z",
    finishedAt: null,
    createdAt: "2026-08-25T18:00:00.000Z",
    agentId: "agent-1",
    agentName: "Runner",
    adapterType: "paperclip_runner",
  };
}

function grokRunnerAgent(id: string): Agent {
  return {
    id, companyId: "company", name: "Grok Bot", urlKey: "my-grok",
    role: "general", title: null, icon: null, status: "active", reportsTo: null, capabilities: null,
    adapterType: "paperclip_runner", adapterConfig: { provider: "grok_bot" }, runtimeConfig: {},
    budgetMonthlyCents: 0, spentMonthlyCents: 0, pauseReason: null, pausedAt: null,
    permissions: { canCreateAgents: false }, lastHeartbeatAt: null, metadata: null,
    createdAt: new Date(), updatedAt: new Date(),
  };
}

function museRunnerAgent(id: string): Agent {
  return { ...grokRunnerAgent(id), name: "Muse", urlKey: "my-muse", adapterConfig: { provider: "muse" } };
}

function nativePlanRun(id: string): NonNullable<ComponentProps<typeof TaskChatThread>["activeRun"]> {
  return {
    id: id,
    status: "running",
    invocationSource: "issue",
    triggerDetail: null,
    startedAt: "2026-08-25T18:00:00.000Z",
    finishedAt: null,
    createdAt: "2026-08-25T18:00:00.000Z",
    agentId: "agent-1",
    agentName: "Runner",
    adapterType: "paperclip_runner",
    runtimeMode: "native",
  };
}

function renderThread(props: ComponentProps<typeof TaskChatThread>) {
  render(<TaskChatThread {...props} />);
}

describe("TaskChatThread draft pass-through", () => {
  it.each(["original", "changed"])("groups PAP-2525 native image uploads with %s receipt wording", async (wording) => {
    const comment = (id: string, body: string, runId?: string) => ({
      id, body, companyId: "company", issueId: "issue", authorType: "agent" as const, authorAgentId: "agent", authorUserId: null,
      createdByRunId: runId ?? null, createdAt: new Date("2026-11-06T13:32:00Z"), updatedAt: new Date("2026-11-06T13:32:00Z"),
      metadata: null, presentation: null,
    });
    type Props = ComponentProps<typeof TaskChatThread>;
    const workProducts = [1, 2].map(n => ({
      id: `image-${n}`, type: "artifact", provider: "paperclip", title: `Screen ${n}`, status: "active", reviewState: "none", healthStatus: "unknown",
      createdByRunId: "images-run", createdAt: new Date(`2026-11-06T13:31:0${n}Z`), updatedAt: new Date(`2026-11-06T13:31:0${n}Z`),
      metadata: { attachmentId: `00000000-0000-4000-8000-00000000000${n}`, originalFilename: `screen-${n}.png`, contentType: "image/png", byteSize: 2048, contentPath: `/api/attachments/00000000-0000-4000-8000-00000000000${n}/content`, openPath: `/api/attachments/00000000-0000-4000-8000-00000000000${n}/content`, downloadPath: `/api/attachments/00000000-0000-4000-8000-00000000000${n}/content?download=1` },
    })) as unknown as NonNullable<Props["workProducts"]>;
    const attachments = workProducts.map((w, n) => ({ id: w.metadata!.attachmentId, issueCommentId: `receipt-${n}`, originatingRunId: "images-run", createdByAgentId: "agent",
      originalFilename: `screen-${n}.png`, contentType: "image/png", contentPath: w.metadata!.contentPath,
      createdAt: w.createdAt, updatedAt: w.updatedAt, byteSize: 2048,
    })) as unknown as NonNullable<Props["attachments"]>;
    const comments = workProducts.map((w, n) => ({ ...comment(`receipt-${n}`, wording === "original" ? `Prepared ${w.title} for this response.` : `Image ready: ${w.title}`, "images-run"),
      createdAt: new Date(new Date(w.createdAt).getTime() + 100),
      metadata: { version: 1 as const, sections: [], authorizationReason: "paperclip_runner_protocol",
        ...(wording === "changed" ? { attachmentPreparation: { attachmentId: String(w.metadata!.attachmentId) } } : {}),
      },
    }));
    const props: Props = { comments, workProducts, attachments, onAdd: async () => {}, issueStatus: "done" };
    render(<TaskChatThread {...props} />);
    await settleThreadLayout();
    for (const receipt of comments) expect(container.textContent).not.toContain(receipt.body);
    expect(container.querySelectorAll('[data-testid="task-chat-image-grid"]')).toHaveLength(1);
    expect(container.querySelectorAll('button[aria-label^="Open gallery:"]')).toHaveLength(2);
    // The same words written by a person are conversation and must remain.
    render(<TaskChatThread {...props} comments={[...comments, { ...comment("human-receipt-words", "Prepared Screen 1 for this response."), authorAgentId: null, authorType: "user", authorUserId: "viewer" }]} />);
    expect(container.textContent).toContain("Prepared Screen 1 for this response.");
    // Native progress messages share the protocol marker and can have attachments.
    render(<TaskChatThread {...props} comments={[{ ...comments[0], body: "Keep this image context", metadata: { ...comments[0].metadata, attachmentPreparation: undefined } }, comments[1]]} />);
    expect(container.textContent).toContain("Keep this image context");
  });

  it("shows a run's prepared text file once, as its file card, without the generated receipt", async () => {
    type Props = ComponentProps<typeof TaskChatThread>;
    const attachmentId = "00000000-0000-4000-8000-000000000011";
    const at = new Date("2026-11-25T05:51:50Z");
    const workProducts = [{
      id: "file-1", type: "artifact", provider: "paperclip", title: "u1.txt", status: "active", reviewState: "none", healthStatus: "unknown",
      createdByRunId: "swarm-run", createdAt: at, updatedAt: at,
      metadata: { attachmentId, originalFilename: "u1.txt", contentType: "text/plain", byteSize: 3, contentPath: `/api/attachments/${attachmentId}/content`, openPath: `/api/attachments/${attachmentId}/content`, downloadPath: `/api/attachments/${attachmentId}/content?download=1` },
    }] as unknown as NonNullable<Props["workProducts"]>;
    const attachments = [{ id: attachmentId, issueCommentId: "receipt-1", originatingRunId: "swarm-run", createdByAgentId: "agent",
      originalFilename: "u1.txt", contentType: "text/plain", contentPath: `/api/attachments/${attachmentId}/content`, createdAt: at, updatedAt: at, byteSize: 3,
    }] as unknown as NonNullable<Props["attachments"]>;
    const receipt = {
      id: "receipt-1", body: "Prepared u1.txt for this response.", companyId: "company", issueId: "issue", authorType: "agent" as const,
      authorAgentId: "agent", authorUserId: null, createdByRunId: "swarm-run", createdAt: new Date(at.getTime() + 100), updatedAt: at, presentation: null,
      metadata: { version: 1 as const, sections: [], authorizationReason: "paperclip_runner_protocol", attachmentPreparation: { attachmentId } },
    };
    render(<TaskChatThread comments={[receipt]} workProducts={workProducts} attachments={attachments} onAdd={async () => {}} issueStatus="done" />);
    await settleThreadLayout();
    expect(container.textContent).not.toContain("Prepared u1.txt for this response.");
    expect(container.textContent).toContain("u1.txt");
  });

  it("does not repeat a run's file card under that run's reply when the reply links the file", async () => {
    type Props = ComponentProps<typeof TaskChatThread>;
    const fileId = "00000000-0000-4000-8000-000000000021";
    const at = new Date("2026-11-25T07:49:27Z");
    const workProducts = [{
      id: "file-v1", type: "artifact", provider: "paperclip", title: "v1.txt deliverable", status: "active", reviewState: "none", healthStatus: "unknown",
      createdByRunId: "swarm-run", createdAt: at, updatedAt: at,
      metadata: { attachmentId: fileId, originalFilename: "v1.txt", contentType: "text/plain", byteSize: 3, contentPath: `/api/attachments/${fileId}/content`, openPath: `/api/attachments/${fileId}/content`, downloadPath: `/api/attachments/${fileId}/content?download=1` },
    }] as unknown as NonNullable<Props["workProducts"]>;
    const attachments = [{ id: fileId, issueCommentId: null, originatingRunId: "swarm-run", createdByAgentId: "agent",
      originalFilename: "v1.txt", contentType: "text/plain", contentPath: `/api/attachments/${fileId}/content`, createdAt: at, updatedAt: at, byteSize: 3,
    }] as unknown as NonNullable<Props["attachments"]>;
    const reply = (id: string, runId: string) => ({
      id, companyId: "company", issueId: "issue", authorType: "agent" as const, authorAgentId: "agent", authorUserId: null,
      createdByRunId: runId, runId, presentation: null, metadata: null, createdAt: new Date(at.getTime() + 9_000), updatedAt: at,
      body: `Created v1.txt.\n\n**Download**: [v1.txt](/api/attachments/${fileId}/content)`,
    });
    const chips = () => container.querySelectorAll('[data-testid="task-chat-bubble-attachments"], [data-testid="task-chat-bubble-artifacts-v1"]').length;

    render(<TaskChatThread comments={[reply("reply-1", "swarm-run")]} workProducts={workProducts} attachments={attachments} onAdd={async () => {}} issueStatus="done" />);
    await settleThreadLayout();
    expect(container.textContent).toContain("Created v1.txt.");
    expect(chips()).toBe(0);

    render(<TaskChatThread comments={[reply("reply-2", "later-run")]} workProducts={workProducts} attachments={attachments} onAdd={async () => {}} issueStatus="done" />);
    await settleThreadLayout();
    expect(chips()).toBe(1);
  });

  it("aligns the desktop thread header with the side-panel tab row", () => {
    renderThread({
      comments: [
        {
          id: "comment-1",
          companyId: "company-1",
          issueId: "issue-1",
          authorType: "user",
          authorAgentId: null,
          authorUserId: "user-1",
          body: "Header alignment fixture.",
          presentation: null,
          metadata: null,
          createdAt: new Date("2026-08-15T12:00:00.000Z"),
          updatedAt: new Date("2026-08-15T12:00:00.000Z"),
        },
      ],
      onAdd: async () => {},
    });

    const scroller = container.querySelector(
      '[data-testid="task-chat-scroller"]',
    );
    expect(scroller?.firstElementChild?.classList).toContain("pt-3");
  });

  it("lets the mobile composer dock use the full thread width", () => {
    renderThread({
      comments: [
        {
          id: "comment-1",
          companyId: "company-1",
          issueId: "issue-1",
          authorType: "user",
          authorAgentId: null,
          authorUserId: "user-1",
          body: "Waiting for the dependency.",
          presentation: null,
          metadata: null,
          createdAt: new Date("2026-08-15T12:00:00.000Z"),
          updatedAt: new Date("2026-08-15T12:00:00.000Z"),
        },
      ],
      onAdd: async () => {},
    });

    const dock = container.querySelector(
      '[data-testid="task-chat-composer-dock"]',
    );
    const thread = container.querySelector('[data-testid="task-chat-thread"]');
    expect(thread?.classList).not.toContain("h-(--tc-thread-max-h)");
    expect(thread?.classList).toContain("flex-1");
    expect(dock?.classList).toContain("px-1");
    expect(dock?.classList).toContain("md:px-0");
    expect(dock?.classList).not.toContain("px-2");
    expect(dock?.classList).not.toContain("-mt-(--radius-task-composer)");
    expect(dock?.classList).not.toContain("pt-1");
    expect(dock?.classList).toContain("md:pb-0");
    expect(dock?.classList).not.toContain("md:pb-4");
    expect(dock?.classList).not.toContain("bg-background/80");
    expect(dock?.classList).not.toContain("backdrop-blur");
  });

  it("forwards draftKey so the composer restores a task's saved draft", () => {
    localStorage.setItem("task-chat-draft:issue-1", "half-written thought");

    renderThread({
      comments: createLongThreadComments(),
      onAdd: async () => {},
      draftKey: "task-chat-draft:issue-1",
    });

    expect(
      container.querySelector('[data-testid="mock-editor"]')?.textContent,
    ).toBe("half-written thought");
  });

  it("forwards human profiles to the selected composer assignee", () => {
    renderThread({
      comments: [],
      onAdd: async () => {},
      enableReassign: true,
      reassignOptions: [{ id: "user:user-1", label: "Riley Board" }],
      currentAssigneeValue: "user:user-1",
      userProfileMap: new Map([
        ["user-1", { label: "Riley Board", image: "/riley-avatar.png" }],
      ]),
    });

    expect(
      container.querySelector('[data-assignee-trigger-avatar="user-1"]'),
    ).not.toBeNull();
  });
});

describe("TaskChatThread nested updates", () => {
  it("commits once per parent render while a reported native run is still marked legacy", () => {
    const saved = [{ runId: "native-run", runtimeMode: "native" as const, status: "running", agentId: "agent-1",
      adapterType: "paperclip_runner", createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z" }];
    const reported = { ...nativeRunningRun(), runtimeMode: "legacy" as const };
    let commits = 0;
    const renderParent = () => render(
      <Profiler id="thread" onRender={() => { commits += 1; }}>
        <TaskChatThread issueId="native-live" companyId="company" comments={[]} onAdd={async () => {}}
          issueStatus="in_progress" linkedRuns={saved.filter(() => true)} liveRuns={[reported]} activeRun={reported} />
      </Profiler>,
    );
    renderParent();
    renderParent();
    commits = 0;
    for (let index = 0; index < 5; index += 1) renderParent();
    expect(commits).toBe(5);
  });

  it("renders once per store notification when the parent copies unchanged pending inputs", () => {
    const interactions = [genericPendingRequestConfirmationInteraction];
    function Parent() {
      useSyncExternalStore(threadStore.subscribe, threadStore.get);
      return (
        <TaskChatThread issueId="issue-1" companyId="company" comments={[]} onAdd={async () => {}}
          issueStatus="in_progress" interactions={interactions.filter(() => true)} />
      );
    }
    render(<Parent />);
    act(() => threadStore.notify());
    const before = transcriptHookRuns.native.length;
    for (let index = 0; index < 5; index += 1) act(() => threadStore.notify());
    expect(transcriptHookRuns.native.length - before).toBe(5);
  });
});

describe("TaskChatThread runtime transcript selection", () => {
  it.each(["queued", "running"])("retains the live log transport for a %s native run with event history", (status) => {
    nativeTranscriptState.hydratedRunIds = new Set(["native-run"]);
    nativeTranscriptState.transcriptByRun.set("native-run", [
      { kind: "assistant", text: "Native progress", ts: "2026-08-25T18:00:01.000Z", channel: "progress" },
    ]);
    const props = {
      issueId: "native-live", comments: [], onAdd: async () => {},
      linkedRuns: [{ runId: "native-run", runtimeMode: "native" as const,
        status, agentId: "agent-1", adapterType: "paperclip_runner",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z" }],
    };
    render(<TaskChatThread {...props} />);
    expect(transcriptHookRuns.legacy.at(-1)).toMatchObject([{ id: "native-run", status }]);

    render(<TaskChatThread {...props} linkedRuns={[{ ...props.linkedRuns[0], status: "succeeded" }]} />);
    expect(transcriptHookRuns.legacy.at(-1)).toEqual([]);
  });

  it("does not download fallback logs until native events are empty or fail", () => {
    const props = {
      issueId: "native-history", comments: [], onAdd: async () => {},
      linkedRuns: [{ runId: "native-run", runtimeMode: "native" as const,
        status: "succeeded", agentId: "agent-1", adapterType: "paperclip_runner",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z" }],
    };
    nativeTranscriptState.hydratedRunIds = new Set();
    render(<TaskChatThread {...props} />);
    expect(transcriptHookRuns.legacy.at(-1)).toEqual([]);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();

    nativeTranscriptState.hydratedRunIds = new Set(["native-run"]);
    nativeTranscriptState.transcriptByRun.set("native-run", [{ kind: "assistant", text: "Native response", ts: "2026-08-25T18:00:01.000Z", channel: "final" }]);
    render(<TaskChatThread {...props} />);
    expect(transcriptHookRuns.legacy.at(-1)).toEqual([]);

    nativeTranscriptState.transcriptByRun.clear();
    render(<TaskChatThread {...props} />);
    expect(transcriptHookRuns.legacy.at(-1)).toMatchObject([{ id: "native-run" }]);

    nativeTranscriptState.hydratedRunIds = new Set();
    nativeTranscriptState.errorsByRun.set("native-run", { message: "Unavailable" });
    render(<TaskChatThread {...props} />);
    expect(transcriptHookRuns.legacy.at(-1)).toMatchObject([{ id: "native-run" }]);
  });

  it("selects persisted runtime facts while retaining the log parser as native fallback", () => {
    nativeTranscriptState.hydratedRunIds = new Set(["native-run"]);
    renderThread({
      comments: [],
      onAdd: async () => {},
      linkedRuns: [
          {
            runId: "native-run",
            runtimeMode: "native",
            status: "succeeded",
            agentId: "agent-1",
            adapterType: "paperclip_runner",
            createdAt: "2026-08-25T18:00:00.000Z",
            startedAt: "2026-08-25T18:00:00.000Z",
          },
          ...DIRECT_ADAPTER_TYPES.map((adapterType, index) => ({
            runId: `legacy-run-${index}`,
            runtimeMode: "legacy" as const,
            status: "succeeded",
            agentId: `agent-${index + 2}`,
            adapterType,
            createdAt: `2026-08-25T18:0${index + 1}:00.000Z`,
            startedAt: `2026-08-25T18:0${index + 1}:00.000Z`,
          })),
        ],
    });

    const legacyRuns = transcriptHookRuns.legacy.at(-1) as Array<{
      id: string;
    }>;
    const nativeRuns = transcriptHookRuns.native.at(-1) as Array<{
      id: string;
    }>;
    expect(legacyRuns.map((run) => run.id)).toEqual([
      "native-run",
      ...DIRECT_ADAPTER_TYPES.map((_, index) => `legacy-run-${index}`),
    ]);
    expect(nativeRuns.map((run) => run.id)).toEqual(["native-run"]);
  });

  it.each([false, true])("keeps the runner identity and activity mounted through startup (mobile=%s)", async (mobile) => {
    sidebarState.isMobile = mobile;
    const run = nativeRunningRun();
    const comment = {
      id: "startup-message", companyId: "company", issueId: "issue",
      authorType: "user" as const, authorUserId: "board", authorAgentId: null,
      body: "Check the sandbox configuration.",
      presentation: null, metadata: null,
      createdAt: new Date(), updatedAt: new Date(),
    };
    const props = {
      comments: [comment], onAdd: async () => {}, issueStatus: "in_progress",
      currentUserId: "board", issueAssigneeAgentId: "agent-1",
      agentMap: new Map([["agent-1", { id: "agent-1", name: "Runner", adapterType: "paperclip_runner", icon: "code" } as Agent]]),
    };
    renderThread({ ...props, comments: [] });
    await act(async () => { editorCallbacks.change(comment.body); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click();
    });
    renderThread({ ...props, comments: [{ ...comment, clientStatus: "pending" }] });
    const identity = container.querySelector('[data-testid="task-chat-agent-identity"]');
    const header = container.querySelector('[data-testid="task-chat-runner-identity-row"]');
    const activity = container.querySelector('[data-testid="task-chat-current-activity-label"]');
    expect(identity?.textContent).toBe("Runner");
    expect(identity?.querySelector("svg, img")).not.toBeNull();
    expect(activity?.textContent).toBe("Getting ready");

    renderThread(props);
    expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBe(identity);
    expect(container.querySelector('[data-testid="task-chat-runner-identity-row"]')).toBe(header);
    expect(container.querySelector('[data-testid="task-chat-current-activity-label"]')).toBe(activity);

    // The server's first stage after the claim is getting_ready, so the line does not change.
    for (const startup of [
      { ...run, runtimeMode: undefined, status: "queued", startedAt: null },
      { ...run, runtimeMode: "legacy" as const, currentStatusMessage: "run started", startupStage: "getting_ready" as const },
      { ...run, startupStage: "getting_ready" as const },
    ]) {
      renderThread({ ...props, activeRun: startup });
      expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBe(identity);
      expect(container.querySelector('[data-testid="task-chat-runner-identity-row"]')).toBe(header);
      expect(container.querySelector('[data-testid="task-chat-current-activity-label"]')).toBe(activity);
      expect(activity?.textContent).toBe("Getting ready");
      expect(header?.textContent).toContain("Working");
      expect(container.textContent).not.toContain("Queued");
      expect(container.querySelector('[data-testid="task-chat-live-run-pill"]')).toBeNull();
      expect(container.textContent).not.toContain("run started");
    }

    nativeTranscriptState.transcriptByRun.set(run.id, [
      { kind: "thinking", ts: "2026-08-25T18:00:01.000Z", text: "", lifecycle: "started", itemId: "reasoning-1" },
    ]);
    renderThread({ ...props, activeRun: run });
    expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBe(identity);
    expect(container.querySelector('[data-testid="task-chat-runner-identity-row"]')).toBe(header);
    expect(container.textContent).toContain("Thinking");
  });

  it("names a claimed run's startup stage in the activity slot until agent activity arrives", async () => {
    const run = nativeRunningRun();
    const props = {
      comments: [], onAdd: async () => {}, issueStatus: "in_progress",
      currentUserId: "board", issueAssigneeAgentId: "agent-1",
      agentMap: new Map([["agent-1", { id: "agent-1", name: "Runner", adapterType: "paperclip_runner", icon: "code" } as Agent]]),
    };
    const activity = () => container.querySelector('[data-testid="task-chat-current-activity-label"]');
    renderThread({ ...props, activeRun: { ...run, startupStage: "connecting_tools" } });
    expect(activity()?.textContent).toBe("Connecting tools");
    // The stage is the activity line; the header keeps its usual Working status.
    expect(container.querySelector('[data-testid="task-chat-turn-status-header"]')?.textContent).toContain("Working");

    // A shown stage stays up long enough to read; the next one shows once it has stayed current for the show delay.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, startupLabelHoldMs("Connecting tools"))); });
    renderThread({ ...props, activeRun: { ...run, startupStage: "starting_agent", startupSessionResumed: true } });
    expect(activity()?.textContent).toBe("Connecting tools");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, STARTUP_LABEL_SHOW_DELAY_MS + 50)); });
    expect(activity()?.textContent).toBe("Resuming session");

    nativeTranscriptState.transcriptByRun.set(run.id, [
      { kind: "thinking", ts: "2026-08-25T18:00:01.000Z", text: "", lifecycle: "started", itemId: "reasoning-1" },
    ]);
    renderThread({ ...props, activeRun: { ...run, startupStage: "starting_agent" } });
    expect(container.textContent).not.toContain("Starting agent");
    expect(container.textContent).not.toContain("Resuming session");
  });

  it("does not name a startup stage for a queued run", () => {
    const run = nativeRunningRun();
    renderThread({
      comments: [], onAdd: async () => {}, issueStatus: "in_progress",
      currentUserId: "board", issueAssigneeAgentId: "agent-1",
      agentMap: new Map([["agent-1", { id: "agent-1", name: "Runner", adapterType: "paperclip_runner", icon: "code" } as Agent]]),
      activeRun: { ...run, status: "queued", startedAt: null, startupStage: "connecting_tools" },
    });
    expect(container.textContent).not.toContain("Connecting tools");
  });

  it.each([
    ["an agent chat", { conversationMode: true }, 1],
    ["a chat whose run has ended", { conversationMode: true, activeRun: null }, 0],
    ["a chat with an agent that shows its own progress", { conversationMode: true, own: true }, 0],
    ["an ordinary task", {}, 0],
  ])("shows 👀 on a message that waits for the agent's first sign: %s", async (_name, { own, ...extra }: { own?: boolean; conversationMode?: boolean; activeRun?: null }, expected) => {
    const run = nativeRunningRun();
    const agent = own ? grokRunnerAgent(run.agentId)
      : { id: run.agentId, name: "Runner", adapterType: "paperclip_runner", icon: "code" } as Agent;
    vi.useFakeTimers();
    try {
      renderThread({
        comments: [{ ...createLongThreadComments()[0]!, id: "waiting", body: "Hello", authorType: "user", authorUserId: "board", authorAgentId: null, createdAt: new Date(Date.now() - 60_000), updatedAt: new Date(Date.now() - 60_000) }],
        onAdd: async () => {}, issueStatus: "in_progress", currentUserId: "board",
        agentMap: new Map([[agent.id, agent]]), activeRun: run, ...extra,
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(container.querySelectorAll('[data-testid="task-chat-seen"]')).toHaveLength(expected);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Grok guidance on the current turn through claim, reload, correction and retry", () => {
    vi.useFakeTimers();
    try {
      const run = nativeRunningRun();
      const grok = grokRunnerAgent(run.agentId);
      const props = { comments: [], onAdd: async () => {}, issueStatus: "in_progress", conversationMode: true,
        agentMap: new Map([[grok.id, grok]]) };
      const status = () => container.querySelector('[data-testid="task-chat-turn-status-header"]')?.textContent;
      const createdAt = new Date(Date.now() - 21_000).toISOString();
      renderThread({ ...props, activeRun: { ...run, createdAt, status: "queued", startedAt: null } });
      expect(status()).toBe("Working for 21s");

      const startedAt = new Date().toISOString();
      const execution: ExecutionProjection = {
        phase: "working", label: "Working", cause: null, canStop: true,
        lastConfirmedActivityAt: startedAt, retryAt: null, attempt: 1, maxAttempts: 3,
        recoveryOwner: null, nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
      };
      const activeRun = { ...run, createdAt, startedAt, execution };
      vi.setSystemTime(Date.now() + 1_000);
      renderThread({ ...props, activeRun });
      expect(status()).toBe("Working for 22s");
      expect(container.querySelector('a[href="/agents/my-grok/runtime"]')).toBeNull();

      vi.setSystemTime(Date.now() + 39_000);
      render(<TaskChatThread key="reopened" {...props} activeRun={activeRun} />);
      expect(status()).toBe("Working for 1m 1s");
      expect(container.querySelector('a[href="/agents/my-grok/runtime"]')?.textContent).toBe("View Grok Bot connection");

      const correction = { ...createLongThreadComments()[0]!, body: "Use the second number.",
        consumedByRunId: run.id, steeredIntoRunId: run.id, conversationAnchorAt: new Date(Date.now() - 3_000) };
      render(<TaskChatThread key="reopened" {...props} comments={[correction]} activeRun={activeRun} />);
      expect(status()).toBe("Working for 3s");
      expect(container.querySelector('a[href="/agents/my-grok/runtime"]')).toBeNull();

      const retry = { ...run, execution, id: "retry", createdAt: new Date(Date.now() - 5_000).toISOString(),
        startedAt: new Date(Date.now() - 1_000).toISOString() };
      render(<TaskChatThread key="reopened" {...props} comments={[correction]} activeRun={retry} />);
      expect(status()).toBe("Working for 5s");
      expect(container.querySelector('a[href="/agents/my-grok/runtime"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers to check the Grok Bot connection after a queued turn waits to start", async () => {
    const run = { ...nativeRunningRun(), status: "queued" as const, startedAt: null };
    const grok = grokRunnerAgent(run.agentId);
    const props = {
      comments: [], onAdd: async () => {}, issueStatus: "in_progress", conversationMode: true,
      agentMap: new Map([[grok.id, grok]]),
    };
    const connectionLink = () => container.querySelector('a[href="/agents/my-grok/runtime"]');
    const status = () => container.querySelector('[data-testid="task-chat-turn-status-header"]')?.textContent;
    vi.useFakeTimers();
    try {
      renderThread({ ...props, activeRun: { ...run, createdAt: new Date(Date.now() - QUEUED_START_GRACE_MS + 1_000).toISOString() } });
      expect(status()).toContain("Working");
      expect(connectionLink()).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
      expect(status()).toContain("Waiting to start");
      expect(connectionLink()?.textContent).toBe("Check Grok Bot connection");
    } finally {
      vi.useRealTimers();
    }

    const waitingRun = { ...run, createdAt: new Date(Date.now() - 60_000).toISOString() };
    renderThread({ ...props, activeRun: waitingRun });
    expect(status()).toContain("Waiting to start");
    expect(connectionLink()?.textContent).toBe("Check Grok Bot connection");

    renderThread({ ...props, activeRun: { ...waitingRun, execution: {
      phase: "waiting_for_provider", label: "Waiting for acknowledgement", cause: null,
      lastConfirmedActivityAt: null, retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null,
      nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
    } } });
    expect(status()).toContain("Waiting for acknowledgement");
    expect(connectionLink()).toBeNull();

    renderThread({ ...props, activeRun: { ...waitingRun, status: "running" } });
    expect(connectionLink()).toBeNull();
    renderThread({ ...props, conversationMode: false, activeRun: waitingRun });
    expect(connectionLink()?.textContent).toBe("Check Grok Bot connection");
    renderThread({
      ...props, activeRun: waitingRun,
      agentMap: new Map([[grok.id, { ...grok, adapterConfig: { provider: "codex" } }]]),
    });
    expect(connectionLink()).toBeNull();
    renderThread({
      ...props, activeRun: waitingRun,
      agentMap: new Map([[grok.id, { ...grok, runtimeConfig: { aiConnection: {
        mode: "router", connectionId: "00000000-0000-4000-8000-000000000001",
      } } }]]),
    });
    expect(connectionLink()).toBeNull();
  });

  it.each([
    { name: "Grok Bot", provider: "grok_bot", conversationMode: false },
    { name: "Grok Bot", provider: "grok_bot", conversationMode: true },
    { name: "Dot", provider: "openai_dot", conversationMode: false },
    { name: "Dot", provider: "openai_dot", conversationMode: true },
  ])("offers to view a delayed $name connection (personal chat=$conversationMode)", async ({ name, provider, conversationMode }) => {
    const run = nativeRunningRun();
    const agent = { ...grokRunnerAgent(run.agentId), name, urlKey: "waiting-agent", adapterConfig: { provider } };
    const onCancelRun = vi.fn(async () => {});
    const props = {
      comments: [], onAdd: async () => {}, issueStatus: "in_progress", conversationMode, onCancelRun,
      agentMap: new Map([[agent.id, agent]]),
    };
    const connectionLink = () => container.querySelector('a[href="/agents/waiting-agent/runtime"]');
    const status = () => container.querySelector('[data-testid="task-chat-turn-status-header"]')?.textContent;
    const waitingLabel = `Waiting for ${name}`;
    vi.useFakeTimers();
    try {
      const offeredAt = new Date(Date.now() - QUEUED_START_GRACE_MS + 1_000).toISOString();
      const execution: ExecutionProjection = {
        phase: "waiting_for_provider", label: waitingLabel, cause: null, canStop: true,
        lastConfirmedActivityAt: offeredAt,
        retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null,
        nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
      };
      const activeRun = { ...run, execution, createdAt: offeredAt, startedAt: offeredAt };
      renderThread({ ...props, activeRun });
      expect.soft(status()).toBe(`${waitingLabel} · 29s`);
      expect.soft(container.textContent?.split(waitingLabel)).toHaveLength(2);
      expect(connectionLink()).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
      expect(connectionLink()?.textContent).toBe(`View ${name} connection`);
      expect(status()).toBe(`${waitingLabel} · 30s`);
      expect(container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')?.disabled).toBe(false);

      render(<TaskChatThread key="reopened" {...props} activeRun={activeRun} />);
      expect(connectionLink()?.textContent).toBe(`View ${name} connection`);
      expect(status()).toBe(`${waitingLabel} · 30s`);
      expect(container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')?.disabled).toBe(false);
      renderThread({ ...props, activeRun: { ...run, execution: { ...execution, lastConfirmedActivityAt: null } } });
      expect(status()).toBe(waitingLabel);
      expect(connectionLink()).toBeNull();
      renderThread({ ...props, activeRun: { ...run, startedAt: new Date(Date.now() - 35_000).toISOString(),
        execution: { ...execution, phase: "working", label: "Working" } } });
      expect(status()).toMatch(/^Working for /);
      if (provider === "grok_bot") expect(connectionLink()?.textContent).toBe("View Grok Bot connection");
      else expect(connectionLink()).toBeNull();

      renderThread({ ...props, activeRun: { ...run, status: "queued", startedAt: null, execution: {
        ...execution, phase: "queued", label: waitingLabel, cause: "agent_at_capacity",
        agentQueue: { agentId: agent.id, agentName: agent.name, maxConcurrentRuns: 1, runningCount: 1, position: 1, queuedCount: 1 },
      } } });
      expect(connectionLink()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])("guides a delayed Dot chat until its reply (fast opening=%s)", async fastOpening => {
    const run = nativeRunningRun();
    const agent = { ...grokRunnerAgent(run.agentId), name: "Dot", adapterConfig: { provider: "openai_dot" } };
    const onCancelRun = vi.fn(async () => {});
    const question = { ...createLongThreadComments()[0], companyId: agent.companyId, issueId: "dot-chat",
      authorUserId: "operator", consumedByRunId: run.id, body: "Check the task status." };
    const opening = { ...question, id: "dot-receipt", authorType: "agent" as const, authorUserId: null, authorAgentId: agent.id,
      origin: "fast_response" as const, fastResponseSourceCommentId: question.id, body: "I’ll check." };
    const props = {
      comments: fastOpening ? [question, opening] : [question], onAdd: async () => {}, onCancelRun, issueStatus: "in_progress", conversationMode: true,
      companyId: agent.companyId, issueId: "dot-chat", currentUserId: "operator", agentMap: new Map([[agent.id, agent]]),
    };
    const approvalLink = () => container.querySelector<HTMLAnchorElement>('a[href="https://chatgpt.com/"]');
    const pickup = () => container.querySelector('button[aria-label="Copy Dot pickup prompt"]');
    const stop = () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    const status = () => container.querySelector('[data-testid="task-chat-turn-status-header"]')?.textContent;
    const readBinding = vi.spyOn(dotInvitationsApi, "connection");
    vi.useFakeTimers();
    try {
      const startedAt = new Date(Date.now() - 59_000).toISOString();
      const execution: ExecutionProjection = {
        phase: "working", label: "Working", cause: null, canStop: true, lastConfirmedActivityAt: startedAt,
        retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null,
        nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
      };
      const activeRun = { ...run, startedAt, createdAt: startedAt, execution };
      renderThread({ ...props, activeRun });
      expect(status()).toMatch(/^Working for /);
      expect(approvalLink()).toBeNull();
      expect(stop()?.disabled).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
      expect(approvalLink()?.parentElement?.textContent).toContain("Check your Dot conversation in ChatGPT for any approval request.");
      expect(approvalLink()?.rel).toContain("noreferrer");
      expect(status()).toMatch(/^Working for /);
      expect(pickup()).toBeNull();
      expect(readBinding).not.toHaveBeenCalled();

      render(<TaskChatThread key="reopened" {...props} activeRun={activeRun} />);
      expect(approvalLink()).not.toBeNull();
      expect(pickup()).toBeNull();
      expect(stop()?.disabled).toBe(false);
      if (fastOpening) expect(container.querySelector("#comment-dot-receipt")?.textContent).toContain(opening.body);

      const reply = "The task is done.";
      nativeTranscriptState.transcriptByRun.set(run.id, [assistantEntry(new Date().toISOString(), reply, "final")]);
      render(<TaskChatThread key="reopened" {...props} activeRun={activeRun} />);
      expect(container.textContent?.split(reply)).toHaveLength(2);
      expect(approvalLink()).toBeNull();
      expect(pickup()).toBeNull();

      nativeTranscriptState.transcriptByRun.set(run.id, []);
      render(<TaskChatThread key="reopened" {...props} activeRun={activeRun} />);
      expect(container.textContent?.split(reply)).toHaveLength(2);
      expect(approvalLink()).toBeNull();
      expect(pickup()).toBeNull();
      expect(stop()?.disabled).toBe(false);
      await act(async () => { stop()!.click(); });
      expect(onCancelRun).toHaveBeenCalledExactlyOnceWith();
      nativeTranscriptState.transcriptByRun.delete(run.id);
      renderThread({ ...props, activeRun, stoppingRunId: run.id });
      expect(approvalLink()).toBeNull();

      renderThread({ ...props, activeRun, conversationMode: false });
      expect(approvalLink()).toBeNull();
      renderThread({ ...props, activeRun: null });
      expect(approvalLink()).toBeNull();
      expect(stop()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("copies an optional pickup for only the current delayed Dot chat offer", async () => {
    const clipboard = await import("@/lib/clipboard");
    const write = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(undefined);
    const session = vi.spyOn(companiesQuery, "useAccountIdentity").mockReturnValue({
      userId: "operator", current: true, settled: true, failed: false, updatedAt: 0, bootstrap: undefined,
    });
    const run = { ...nativeRunningRun(), id: "7ee377c6-e110-4b1f-ba10-41efca5da9c6" };
    const agent = { ...grokRunnerAgent(run.agentId), name: "Dot", urlKey: "dot", adapterConfig: { provider: "openai_dot" } };
    const execution: ExecutionProjection = {
      phase: "waiting_for_provider", label: "Waiting for Dot", cause: null, canStop: true,
      lastConfirmedActivityAt: new Date(Date.now() - QUEUED_START_GRACE_MS - 1_000).toISOString(),
      retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null, nextAction: null,
      permittedActions: [], predecessorRunId: null, successorRunId: null,
    };
    const props = { comments: [], onAdd: async () => {}, onCancelRun: vi.fn(), issueStatus: "in_progress",
      conversationMode: true, companyId: agent.companyId, issueId: "dot-chat", currentUserId: "operator",
      agentMap: new Map([[agent.id, agent]]) };
    const bindingId = "e253d16a-07e9-4af0-b595-c7184ec00403";
    const assignmentId = "29723c13-b9fe-4c73-a844-334f57b7e223";
    const binding = {
      id: bindingId, generation: 2, status: "ready", connected: true, subscriptionVerified: true,
      hasPendingChallenge: false, pairingExpiresAt: null, challengeExpiresAt: null,
      pickupOffer: { assignmentId, runId: run.id, operatorId: "operator", expiresInMs: 60_000 },
    };
    const connection = {
      enabled: true, resourceUrl: "https://paperclip.example/mcp/runner", canConfigureConnection: true,
      agentLifecycleState: "ready" as const, agentStatus: "running", binding,
    };
    const readConnection = vi.spyOn(dotInvitationsApi, "connection").mockResolvedValue(connection);
    const runDetails = {
      id: run.id, agentId: agent.id, companyId: agent.companyId, issueId: props.issueId,
      driverKind: "openai_dot_mcp", status: "running", execution,
    } satisfies Pick<HeartbeatRun, "id" | "agentId" | "companyId" | "issueId" | "driverKind" | "status" | "execution">;
    const readRun = vi.spyOn(heartbeatsApi, "get").mockResolvedValue(runDetails as HeartbeatRun);
    const copy = () => container.querySelector<HTMLButtonElement>('button[aria-label="Copy Dot pickup prompt"]');
    const refreshPickup = () => act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["dot-chat-pickup"] });
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    const activeRun = { ...run, execution };
    renderThread({ ...props, activeRun, conversationMode: false });
    expect(copy()).toBeNull();
    expect(readConnection).not.toHaveBeenCalled();
    renderThread({ ...props, activeRun });
    await vi.waitFor(() => expect(copy()).not.toBeNull());

    const approvalLink = () => container.querySelector<HTMLAnchorElement>('a[href="https://chatgpt.com/"]');
    expect(approvalLink()?.textContent).toBe("ChatGPT");
    expect(approvalLink()?.parentElement?.textContent).toContain("Check your Dot conversation in ChatGPT for an approval request");
    expect(approvalLink()?.rel).toContain("noreferrer");
    readConnection.mockResolvedValueOnce({ ...connection, binding: { ...binding, pickupOffer: undefined } });
    await act(async () => { copy()!.click(); });
    expect(readConnection).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(approvalLink()).toBeNull());
    expect(document.body.querySelector('[aria-label="Setup prompt"]')).toBeNull();
    await refreshPickup();
    expect(copy()).not.toBeNull();

    write.mockRejectedValueOnce(new Error("clipboard is unavailable"));
    await act(async () => { copy()!.click(); });
    await vi.waitFor(() => expect(document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Setup prompt"]')?.value).toContain(run.id));

    let finishRecheck: ((value: DotConnection) => void) | undefined;
    readConnection.mockImplementationOnce(() => new Promise(resolve => { finishRecheck = resolve; }));
    await act(async () => { copy()!.click(); });
    expect(finishRecheck).toBeDefined();
    expect(document.body.querySelector('[aria-label="Setup prompt"]')).toBeNull();
    await act(async () => { finishRecheck!({ ...connection, binding: { ...binding, pickupOffer: undefined } }); });
    expect(write).toHaveBeenCalledTimes(1);
    await refreshPickup();
    await act(async () => { copy()!.click(); });
    const prompt = write.mock.calls.at(-1)?.[0];
    for (const value of [agent.companyId, agent.id, run.id, bindingId, assignmentId]) expect(prompt).toContain(value);
    expect(prompt).toMatch(/paperclip_dot_capabilities[\s\S]+paperclip_dot_inbox[\s\S]+pendingOffer[\s\S]+paperclip_dot_read[\s\S]+paperclip_dot_accept/);
    expect(prompt).not.toContain(connection.resourceUrl);
    expect(container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')?.disabled).toBe(false);

    readConnection.mockRejectedValueOnce(new Error("connection interrupted"));
    await refreshPickup();
    expect(copy()).toBeNull();
    const retry = container.querySelector<HTMLButtonElement>('[data-query-view="error"] button');
    expect(retry?.textContent).toBe("Retry");
    await act(async () => { retry!.click(); });
    await vi.waitFor(() => expect(copy()).not.toBeNull());
    expect(write).toHaveBeenCalledTimes(2);
    readConnection.mockResolvedValueOnce({ ...connection, binding: { ...binding, pickupOffer: { ...binding.pickupOffer, runId: "different-run" } } });
    await refreshPickup();
    expect(copy()).toBeNull();
    readConnection.mockResolvedValueOnce({ ...connection, binding: { ...binding, pickupOffer: { ...binding.pickupOffer, expiresInMs: 0 } } });
    await refreshPickup();
    expect(copy()).toBeNull();
    readRun.mockResolvedValueOnce({ ...runDetails, status: "cancelled" } as HeartbeatRun);
    await refreshPickup();
    expect(copy()).toBeNull();
    await refreshPickup();
    expect(copy()).not.toBeNull();

    session.mockReturnValue({ userId: "other-person", current: true, settled: true, failed: false, updatedAt: 0, bootstrap: undefined });
    renderThread({ ...props, activeRun });
    expect(copy()).toBeNull();
    expect(approvalLink()).toBeNull();
    session.mockReturnValue({ userId: "operator", current: true, settled: true, failed: false, updatedAt: 0, bootstrap: undefined });
    renderThread({ ...props, activeRun });
    await vi.waitFor(() => expect(copy()).not.toBeNull());
    renderThread({ ...props, activeRun: { ...run, startedAt: new Date(Date.now() - 61_000).toISOString(),
      execution: { ...execution, phase: "working", label: "Working" } } });
    expect(copy()).toBeNull();
    expect(approvalLink()?.parentElement?.textContent).toContain("for any approval request.");
    expect(approvalLink()?.parentElement?.textContent).not.toContain("pickup prompt");
    expect(write).toHaveBeenCalledTimes(2);

    queryClient.setQueryDefaults(["dot-chat-pickup"], { retry: 1, retryDelay: 30_000 });
    renderThread({ ...props, activeRun });
    await vi.waitFor(() => expect(copy()).not.toBeNull());
    readConnection.mockClear().mockRejectedValueOnce(new ApiError("rate limited", 429, null));
    write.mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => { copy()!.click(); await vi.advanceTimersByTimeAsync(100); });
      await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
      expect(container.textContent).toContain("Checking Dot pickup…");
      expect(copy()?.getAttribute("aria-disabled")).toBe("true");
      expect(document.body.querySelector('[aria-label="Setup prompt"]')).toBeNull();
      expect(readConnection).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(container.textContent).not.toContain("Checking Dot pickup…");
      expect(readConnection).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    renderThread({ ...props, activeRun, stoppingRunId: "another-run", stopPending: true });
    expect(copy()).not.toBeNull();
    write.mockClear();
    let releaseCheck: ((value: DotConnection) => void) | undefined;
    readConnection.mockImplementationOnce(() => new Promise(resolve => { releaseCheck = resolve; }));
    await act(async () => { copy()!.click(); });
    expect(releaseCheck).toBeDefined();
    renderThread({ ...props, activeRun, stoppingRunId: run.id });
    expect(copy()).toBeNull();
    await act(async () => { releaseCheck!(connection); });
    expect(write).not.toHaveBeenCalled();

    renderThread({ ...props, activeRun });
    await vi.waitFor(() => expect(copy()).not.toBeNull());
    nativeTranscriptState.transcriptByRun.set(run.id, [assistantEntry(new Date().toISOString(), "Answer arrived.", "final")]);
    renderThread({ ...props, activeRun });
    expect(container.textContent).toContain("Answer arrived.");
    expect(copy()).toBeNull();
    expect(approvalLink()).toBeNull();
    nativeTranscriptState.transcriptByRun.delete(run.id);
  });

  it("copies only the current Duet run for queued and offered work and removes the link on acceptance", async () => {
    const clipboard = await import("@/lib/clipboard");
    const write = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(undefined);
    const run = nativeRunningRun();
    const agent = { ...grokRunnerAgent(run.agentId), name: "Leo", urlKey: "leo", adapterConfig: { provider: "claude_duet" } };
    const props = { comments: [], onAdd: async () => {}, issueStatus: "in_progress", agentMap: new Map([[agent.id, agent]]) };
    const execution: ExecutionProjection = { phase: "waiting_for_provider", label: "Waiting for Claude Duet", cause: null, manualPickup: "claude_duet",
      canStop: true, lastConfirmedActivityAt: new Date(Date.now() - QUEUED_START_GRACE_MS - 1).toISOString(),
      retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null, nextAction: null,
      permittedActions: [], predecessorRunId: null, successorRunId: null };
    const link = () => container.querySelector<HTMLAnchorElement>('a[href="https://claude.ai/duet"]');
    const copyPickup = async () => {
      const copy = container.querySelector<HTMLButtonElement>('button[aria-label="Copy pickup prompt"]');
      await act(async () => { copy!.click(); });
      return write.mock.calls.at(-1)?.[0];
    };
    renderThread({ ...props, activeRun: { ...run, status: "queued", startedAt: null, createdAt: new Date().toISOString(),
      execution: { ...execution, phase: "queued", label: "Waiting for Claude Duet pickup", cause: "manual_pickup" } } });
    expect(link()?.rel).toContain("noreferrer");
    expect(container.textContent).toContain("Waiting for Claude Duet pickup");
    const prompt = await copyPickup();
    expect(prompt).toContain(`agentId is ${agent.id}`);
    expect(prompt).toContain("ready is true");
    expect(prompt).toContain(`paperclip_duet_pick_up with runId ${run.id}`);
    expect(prompt).toContain(`assignment.runId matches ${run.id}`);
    expect(prompt).not.toContain("pendingPickup");
    const access = { ...execution, manualPickup: undefined, cause: "duet_task_access",
      label: "Claude Duet needs access", nextAction: "Check task access before pickup." };
    renderThread({ ...props, activeRun: { ...run, execution: access } });
    expect(container.textContent).toContain(access.nextAction);
    expect(container.textContent).not.toContain("Copy pickup prompt");
    expect(container.querySelector(`a[href="/agents/leo/runs/${run.id}"]`)).not.toBeNull();
    expect(link()).toBeNull();
    expect(container.querySelector('a[href="/agents/leo/runtime"]')).toBeNull();
    renderThread({ ...props, activeRun: { ...run, execution } });
    expect(link()?.rel).toContain("noreferrer");
    expect(await copyPickup()).toBe(prompt);
    expect(write).toHaveBeenCalledTimes(2);
    expect(container.querySelector('a[href="/agents/leo/runtime"]')?.textContent).toBe("View Claude Duet connection");
    renderThread({ ...props, activeRun: { ...run, execution }, stopPending: true, stoppingRunId: "other" });
    expect(link()).not.toBeNull();
    renderThread({ ...props, activeRun: { ...run, execution }, stopPending: true });
    expect(link()).toBeNull();
    renderThread({ ...props, activeRun: { ...run, execution: { ...execution, phase: "working", label: "Working" } } });
    expect(link()).toBeNull();
    renderThread({ ...props, activeRun: { ...run, status: "queued", startedAt: null,
      execution: { ...execution, phase: "queued", label: "Queued", manualPickup: undefined } } });
    expect(link()).toBeNull();
  });

  it.each([false, true])("removes pickup and keeps Stop when a Duet offer expires (personal chat=%s)", conversationMode => {
    const run = nativeRunningRun();
    const agent = { ...grokRunnerAgent(run.agentId), name: "Leo", urlKey: "leo", adapterConfig: { provider: "claude_duet" } };
    const props = { comments: [], onAdd: async () => {}, onCancelRun: async () => {}, issueStatus: "in_progress",
      conversationMode, agentMap: new Map([[agent.id, agent]]) };
    const execution: ExecutionProjection = {
      phase: "waiting_for_provider", label: "Waiting for Claude Duet", cause: null, manualPickup: "claude_duet",
      canStop: true, lastConfirmedActivityAt: run.startedAt, retryAt: null, attempt: 1, maxAttempts: 3,
      recoveryOwner: null, nextAction: null, permittedActions: ["inspect_run"], predecessorRunId: null, successorRunId: null,
    };
    const copy = () => container.querySelector('button[aria-label="Copy pickup prompt"]');
    renderThread({ ...props, activeRun: { ...run, execution } });
    expect(copy()).not.toBeNull();
    const expired = { ...execution, manualPickup: undefined, cause: "duet_offer_expired", label: "Claude Duet offer expired",
      nextAction: "The pickup window closed. Wait for this run to end or use Stop." };
    renderThread({ ...props, activeRun: { ...run, execution: expired } });
    expect(container.textContent).toContain(expired.label);
    expect(container.textContent).toContain(expired.nextAction);
    expect(container.textContent).not.toMatch(/Working|Thinking|reconnect|task access/i);
    expect(copy()).toBeNull();
    expect(container.querySelector('a[href="https://claude.ai/duet"], a[href="/agents/leo/runtime"]')).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')?.disabled).toBe(false);
  });

  it.each(["task", "chat", "classic"] as const)("restores the two exact queued Duet pickups behind active work on %s reload", async surface => {
    const clipboard = await import("@/lib/clipboard");
    const write = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(undefined);
    const Thread = surface === "classic" ? IssueChatThread : TaskChatThread;
    const activeRun = nativeRunningRun();
    const queued = (position: number) => ({
      ...activeRun, id: `queued-${position}`, status: "queued" as const, startedAt: null, agentName: "Leo",
      execution: {
        manualPickup: "claude_duet", phase: "queued", label: "Waiting for Claude Duet pickup", cause: "agent_at_capacity",
        agentQueue: { agentId: activeRun.agentId, agentName: "Leo", position, queuedCount: 2, runningCount: 1, maxConcurrentRuns: 1 },
        nextAction: `This turn is ${position} of 2 in line. When the current work finishes, ask Claude Duet to collect this turn.`,
        lastConfirmedActivityAt: null, retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null,
        permittedActions: [], predecessorRunId: null, successorRunId: null,
      } satisfies ExecutionProjection,
    });
    // The agent list may still be loading. Only the projection identifies pickup work.
    const props = { comments: [], onAdd: async () => {}, issueStatus: "in_progress", issueId: "task-one",
      conversationMode: surface === "chat", liveRuns: [queued(2), queued(1), activeRun], activeRun };
    const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Copy pickup prompt"]')];
    render(<Thread {...props} />);
    expect(buttons()).toHaveLength(2);
    render(<Thread key="reload" {...props} />);
    expect(buttons()).toHaveLength(2);
    expect(container.textContent).toContain("1 of 2 in line");
    expect(container.textContent).toContain("2 of 2 in line");
    for (const button of buttons()) await act(async () => { button.click(); });
    expect(write.mock.calls.map(([prompt]) => prompt.match(/Only work on run ([\w-]+)/)?.[1])).toEqual(["queued-1", "queued-2"]);
    render(<Thread key="reload" {...props} stoppingRunId="queued-2" />);
    expect(buttons()).toHaveLength(1);
    expect(container.textContent).toContain("1 of 2 in line");
    expect(container.textContent).not.toContain("2 of 2 in line");
    render(<Thread key="reload" {...props} liveRuns={[queued(2)]} activeRun={queued(2)} />);
    expect(buttons()).toHaveLength(1);
    const blocked = queued(1);
    render(<Thread key="reload" {...props} liveRuns={[queued(2), { ...blocked, execution: {
      ...blocked.execution, manualPickup: undefined, cause: "duet_task_access", nextAction: "Check task access before pickup.",
    } }]} />);
    expect(container.textContent).toContain("Check task access before pickup.");
    expect(buttons()).toHaveLength(1);
    await act(async () => { buttons()[0]!.click(); });
    expect(write.mock.calls.at(-1)?.[0]).toContain("Only work on run queued-2");
    render(<Thread key="reload" {...props} issueStatus="cancelled" />);
    expect(buttons()).toHaveLength(0);
  });

  it.each([
    { conversationMode: true, fastOpening: false },
    { conversationMode: true, fastOpening: true },
    { conversationMode: false, fastOpening: false },
  ])("retires delayed Grok advice on stop or reply (chat=$conversationMode, fast opening=$fastOpening)", ({ conversationMode, fastOpening }) => {
    const run = nativeRunningRun();
    const grok = grokRunnerAgent(run.agentId);
    const question = { ...createLongThreadComments()[0], consumedByRunId: run.id, body: "Add one and two." };
    const opening = { ...question, id: "grok-receipt", authorType: "agent" as const, authorUserId: null, authorAgentId: grok.id,
      origin: "fast_response" as const, fastResponseSourceCommentId: question.id, body: "I’ll check." };
    const startedAt = new Date(Date.now() - 65_000).toISOString();
    const execution: ExecutionProjection = {
      phase: "working", label: "Working", cause: null, canStop: true, lastConfirmedActivityAt: startedAt,
      retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null, nextAction: null, permittedActions: [],
      predecessorRunId: null, successorRunId: null,
    };
    const props = { comments: fastOpening ? [question, opening] : [question], onAdd: async () => {}, onCancelRun: vi.fn(),
      conversationMode, issueStatus: "in_progress", agentMap: new Map([[grok.id, grok]]),
      activeRun: { ...run, startedAt, createdAt: startedAt, execution } };
    const advice = "You don’t need to resend your message.";
    const link = () => container.querySelector('a[href="/agents/my-grok/runtime"]');
    renderThread({ ...props, stoppingRunId: "other", stopPending: true });
    if (fastOpening) expect(container.querySelector("#comment-grok-receipt")?.textContent).toContain(opening.body);
    expect(link()).not.toBeNull();
    expect(container.textContent?.includes(advice)).toBe(conversationMode);
    renderThread({ ...props, stoppingRunId: run.id });
    expect(container.textContent).not.toContain(advice);
    expect(link()).toBeNull();
    renderThread({ ...props, stopPending: true });
    expect(link()).toBeNull();
    renderThread(props);
    expect(link()).not.toBeNull();
    nativeTranscriptState.transcriptByRun.set(run.id, [assistantEntry(new Date().toISOString(), "Sum is three.", "final")]);
    renderThread(props);
    expect(container.textContent).toContain("Sum is three.");
    expect(container.textContent).not.toContain(advice);
    expect(link()).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')?.disabled).toBe(false);
    nativeTranscriptState.transcriptByRun.delete(run.id);
  });

  it.each([false, true])("links to the current Grok run during slow preparation and to Runtime for setup (personal chat=%s)", async conversationMode => {
    vi.useFakeTimers();
    try {
      const run = nativeRunningRun();
      const agent = grokRunnerAgent(run.agentId);
      const props = { comments: [], onAdd: vi.fn(async () => {}), onCancelRun: vi.fn(async () => {}), conversationMode,
        issueStatus: "in_progress", agentMap: new Map([[agent.id, agent]]) };
      const execution: ExecutionProjection = {
        phase: "working", label: "Working", cause: null, canStop: true,
        lastConfirmedActivityAt: null, retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null,
        nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
      };
      const activeRun = { ...run, execution, startupStage: "preparing_workspace" as const,
        createdAt: new Date(Date.now() - 29_000).toISOString(), startedAt: new Date(Date.now() - 19_000).toISOString() };
      const details = () => container.querySelector('a[href="/agents/my-grok/runs/native-run"]');
      const settings = () => container.querySelector('a[href="/agents/my-grok/runtime"]');
      renderThread({ ...props, activeRun });
      expect(details()).toBeNull();
      expect(settings()).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
      expect(details()?.textContent).toBe("View run details");
      expect(settings()).toBeNull();
      expect(container.textContent).toContain("Preparing workspace");
      render(<TaskChatThread key="reopened" {...props} activeRun={activeRun} />);
      expect(details()?.textContent).toBe("View run details");
      renderThread({ ...props, activeRun: { ...activeRun, startupStage: null } });
      expect(settings()?.textContent).toBe("View Grok Bot connection");
      expect(details()).toBeNull();
      renderThread({ ...props, activeRun: { ...activeRun, runtimeMode: "legacy", execution: undefined } });
      expect(details()?.textContent).toBe("View run details");
      renderThread({ ...props, activeRun: { ...activeRun, startupStage: null,
        execution: { ...execution, phase: "reconnecting", label: "Confirming execution" } } });
      expect(details()?.textContent).toBe("View run details");
      renderThread({ ...props, activeRun: { ...activeRun, startupStage: null, execution: {
        ...execution, phase: "waiting_for_provider", label: "Waiting for Grok Bot",
        lastConfirmedActivityAt: new Date(Date.now() - 1_000).toISOString(),
      } } });
      expect(container.textContent).toContain("Waiting for Grok Bot · 1s");
      expect(settings()?.textContent).toBe("View Grok Bot connection");
      expect(details()).toBeNull();
      renderThread({ ...props, activeRun });
      const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')!;
      await act(async () => { stop.click(); });
      expect(props.onCancelRun).toHaveBeenCalledOnce();
      renderThread({ ...props, activeRun, stoppingRunId: run.id });
      expect(details()).toBeNull();
      const queued = { ...run, status: "queued" as const, createdAt: new Date().toISOString(), startedAt: null };
      for (const cause of ["agent_setup_pending", "agent_setup_failed"] as const) {
        renderThread({ ...props, activeRun: { ...queued, execution: { ...execution, phase: "queued", cause, label: "Agent setup" } } });
        expect(settings()?.textContent).toBe("Check Grok Bot setup");
        expect(details()).toBeNull();
      }
      renderThread({ ...props, activeRun: { ...queued, execution: { ...execution, phase: "queued", cause: "task_drain", label: "Waiting for maintenance" } } });
      expect(settings()).toBeNull();
      expect(props.onAdd).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])("keeps the Grok connection and Stop available on a long working turn after reload (personal chat=%s)", async (conversationMode) => {
    vi.useFakeTimers();
    try {
      const run = nativeRunningRun();
      const grok = grokRunnerAgent(run.agentId);
      const onAdd = vi.fn(async () => {});
      const onCancelRun = vi.fn(async () => {});
      const props = { comments: [], onAdd, onCancelRun, conversationMode, issueStatus: "in_progress",
        agentMap: new Map([[grok.id, grok]]) };
      const execution: ExecutionProjection = {
        phase: "working", label: "Working", cause: null, canStop: true,
        lastConfirmedActivityAt: new Date().toISOString(), retryAt: null, attempt: 1, maxAttempts: 3,
        recoveryOwner: null, nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
      };
      const activeRun = { ...run, execution, createdAt: new Date(Date.now() - 29_000).toISOString(),
        startedAt: new Date(Date.now() - 19_000).toISOString() };
      const link = () => container.querySelector('a[href="/agents/my-grok/runtime"]');
      renderThread({ ...props, activeRun });
      expect(link()).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
      expect(link()?.textContent).toBe("View Grok Bot connection");
      expect(container.textContent?.includes("You don’t need to resend your message.")).toBe(conversationMode);
      expect(container.textContent).not.toContain("Waiting for Grok Bot");
      render(<TaskChatThread key="reopened" {...props} activeRun={{ ...activeRun,
        startedAt: new Date(Date.now() - 298_000).toISOString() }} />);
      expect(link()?.textContent).toBe("View Grok Bot connection");
      expect(container.textContent?.includes("You don’t need to resend your message.")).toBe(conversationMode);
      const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')!;
      expect(stop.disabled).toBe(false);
      await act(async () => { stop.click(); });
      expect(onCancelRun).toHaveBeenCalledOnce();
      expect(onAdd).not.toHaveBeenCalled();
      render(<TaskChatThread key="reopened" {...props} />);
      expect(link()).toBeNull();
      expect(container.textContent).not.toContain("You don’t need to resend your message.");
      renderThread({ ...props, activeRun, agentMap: new Map([[grok.id, museRunnerAgent(grok.id)]]) });
      expect(container.textContent).not.toContain("You don’t need to resend your message.");
      renderThread({ ...props, activeRun: { ...activeRun, execution: { ...execution, phase: "reconnecting" } } });
      expect(link()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("Muse supervised pickup", () => {
    const reviewCommentId = "10000000-0000-4000-8000-000000000004";

    function setup() {
      const session = vi.spyOn(companiesQuery, "useAccountIdentity").mockReturnValue({
        userId: "operator", current: true, settled: true, failed: false, updatedAt: 1, bootstrap: undefined,
      });
      const run = { ...nativeRunningRun(), id: "10000000-0000-4000-8000-000000000001", status: "queued",
        startedAt: null, issueId: "10000000-0000-4000-8000-000000000002", adapterType: "",
        invocationSource: "assignment", runtimeMode: "legacy" as const };
      const agent: Agent = { ...museRunnerAgent(run.agentId), status: "idle" };
      const execution: ExecutionProjection = {
        phase: "queued", label: "No recent Muse detector check", cause: "muse_receiver_wait", museDetectorOverdue: true,
        canStop: true, lastConfirmedActivityAt: null, retryAt: null, attempt: 0, maxAttempts: 3, recoveryOwner: null,
        nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
      };
      const props = { comments: [], onAdd: vi.fn(), onCancelRun: vi.fn(), issueStatus: "todo", currentUserId: "operator",
        issueId: run.issueId, companyId: agent.companyId, issueAssigneeAgentId: agent.id, conversationMode: false,
        agentMap: new Map([[agent.id, agent]]), activeRun: { ...run, execution } };
      const selection = { issueId: run.issueId, runId: run.id, bindingId: "10000000-0000-4000-8000-000000000003", generation: 1,
        expectedRevision: 3, expectedIssueUpdatedAt: run.createdAt, expectedRunUpdatedAt: run.createdAt };
      const read = vi.spyOn(museInvitationsApi, "pickupEligibility").mockResolvedValue({
        selection, taskIdentifier: "PC-1", taskTitle: "Review monthly totals",
      });
      const send = vi.spyOn(museInvitationsApi, "requestPickup").mockResolvedValue({ runId: run.id, status: "submitted" });
      const button = (label: string) => Array.from(document.querySelectorAll("button")).find(node => node.textContent === label);
      const review = async () => {
        renderThread(props);
        await vi.waitFor(() => expect(button("Offer task in Muse")).toBeDefined());
        act(() => button("Offer task in Muse")!.click());
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Review monthly totals");
        expect(document.body.textContent).toContain("PC-1");
        expect(document.body.textContent).not.toContain(selection.bindingId);
        expect(send).not.toHaveBeenCalled();
      };
      return { props, agent, selection, read, send, session, button, review };
    }

    it("makes a queued Todo available when its busy agent becomes idle in the open thread", async () => {
      const { props, agent, read, send, button } = setup();
      read.mockResolvedValueOnce({ selection: null });
      const busy: Agent = { ...agent, status: "running" };
      renderThread({ ...props, agentMap: new Map([[busy.id, busy]]) });
      await vi.waitFor(() => {
        expect(read).toHaveBeenCalledOnce();
        expect(queryClient.isFetching({ queryKey: ["muse-run-pickup"] })).toBe(0);
      });
      expect(button("Offer task in Muse")).toBeUndefined();
      renderThread(props);
      await vi.waitFor(() => expect(button("Offer task in Muse")).toBeDefined());
      expect(read).toHaveBeenCalledTimes(2);
      expect(send).not.toHaveBeenCalled();
    });

    it("requires a new review after a queued task changes and keeps a submitted receipt on refresh", async () => {
      const { props, selection, read, send, button, review } = setup();
      await review();
      const issueUpdatedAt = "2026-08-25T18:01:00.000Z";
      const updated = { ...selection, expectedIssueUpdatedAt: issueUpdatedAt };
      read.mockResolvedValue({ selection: updated, taskTitle: "Review revised totals", taskIdentifier: "PC-1" });
      renderThread({ ...props, issueUpdatedAt });
      await vi.waitFor(() => {
        expect(button("Offer task")).toBeUndefined();
        expect(button("Offer task in Muse")?.disabled).toBe(false);
      });
      expect(send).not.toHaveBeenCalled();
      act(() => button("Offer task in Muse")!.click());
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Review revised totals");
      await act(async () => { button("Offer task")!.click(); });
      await vi.waitFor(() => expect(container.textContent).toContain("Offer requested"));
      renderThread({ ...props, issueUpdatedAt: "2026-08-25T18:02:00.000Z" });
      expect(container.textContent).toContain("Offer requested");
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[2]).toEqual({ ...updated, confirm: true });
    });

    it("submits the reviewed task once and only advises pickup during an open offer", async () => {
      const { props, agent, selection, send, button, review } = setup();
      await review();
      const confirm = button("Offer task")!;
      await act(async () => { confirm.click(); confirm.click(); });
      await vi.waitFor(() => expect(container.textContent).toContain("Offer requested"));
      expect(send).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledWith(agent.companyId, agent.id, { ...selection, confirm: true }, expect.any(AbortSignal));
      expect(container.textContent).not.toContain("pickup --brief");
      const offered = { ...props.activeRun, status: "running", startedAt: new Date().toISOString(),
        execution: { ...props.activeRun.execution, phase: "waiting_for_provider" as const, museDetectorOverdue: undefined } };
      renderThread({ ...props, activeRun: offered });
      expect(container.textContent).toContain("pickup --brief");
      expect(button("Offer task in Muse")).toBeUndefined();
      for (const cause of ["muse_offer_held", "muse_offer_expiring", null]) {
        renderThread({ ...props, activeRun: { ...offered, execution: { ...offered.execution, cause } } });
        expect(container.textContent).not.toContain("pickup --brief");
      }
      renderThread({ ...props, activeRun: offered, stoppingRunId: "other", stopPending: true });
      expect(container.textContent).toContain("pickup --brief");
      renderThread({ ...props, activeRun: offered, stopPending: true });
      expect(container.textContent).not.toContain("pickup --brief");
      expect(props.onAdd).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
    });

    it("reviews and offers exactly the original queued Muse chat message", async () => {
      const { props, agent, selection, read, send, button } = setup();
      const chatMessage = "Check the original totals.\n\nKeep <b>this</b> as plain text.";
      const chatSelection = { ...selection, kind: "message" as const, expectedChat: { commentId: reviewCommentId, digest: "a".repeat(64) } };
      const target = { taskTitle: "Client chat", taskIdentifier: "PC-1", selection: chatSelection, chatMessage };
      read.mockResolvedValue(target);
      const { issueId: _omittedIssueId, ...projectedRun } = props.activeRun;
      const chat = { ...props, conversationMode: true, issueStatus: "in_progress", activeRun: null, liveRuns: [projectedRun] };
      renderThread(chat);
      await vi.waitFor(() => expect(button("Offer message in Muse")).toBeDefined());
      expect(read).toHaveBeenCalledWith(agent.companyId, agent.id, selection.issueId, selection.runId, expect.any(AbortSignal));
      expect(container.textContent).not.toContain(chatMessage);

      act(() => button("Offer message in Muse")!.click());
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.querySelector("blockquote.ph-mask.ph-sensitive")?.textContent).toBe(chatMessage);
      expect(dialog?.querySelector("blockquote b")).toBeNull();
      expect(dialog?.textContent).toContain("Don’t resend this message.");
      expect(send).not.toHaveBeenCalled();
      act(() => button("Cancel")!.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(send).not.toHaveBeenCalled();

      act(() => button("Offer message in Muse")!.click());
      const confirm = button("Offer message")!;
      await act(async () => { confirm.click(); confirm.click(); });
      await vi.waitFor(() => expect(container.textContent).toContain("Offer requested"));
      expect(send).toHaveBeenCalledExactlyOnceWith(agent.companyId, agent.id, { ...chatSelection, confirm: true }, expect.any(AbortSignal));
      expect(props.onAdd).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("pickup --brief");

      const offered = { ...projectedRun, status: "running", startedAt: new Date().toISOString(),
        execution: { ...projectedRun.execution, phase: "waiting_for_provider" as const, museDetectorOverdue: undefined } };
      renderThread({ ...chat, liveRuns: [offered] });
      expect(container.textContent).toContain("for a request or safety notice.");
      expect(container.textContent).toContain("pickup --brief");
      expect(container.textContent).toContain("review this message before accepting");
      renderThread({ ...chat, liveRuns: [offered], stopPending: true });
      expect(container.textContent).not.toContain("pickup --brief");
    });

    it.each(["task receipt", "missing review text", "non-text review", "missing association", "missing kind", "unknown kind",
      "nested chat text", "other run", "other issue", "message on a task"] as const)(
      "does not offer a queued Muse run with %s",
      async (scope) => {
        const { props, selection, read, button, send } = setup();
        const expectedChat = { commentId: reviewCommentId, digest: "a".repeat(64) };
        const target = {
          taskTitle: "Client chat", taskIdentifier: "PC-1",
          selection: {
            ...selection,
            ...(scope === "missing kind" || scope === "task receipt" ? {} : { kind: scope === "unknown kind" ? "chat" : "message" }),
            expectedChat: scope === "missing association" || scope === "task receipt" ? undefined : expectedChat,
            ...(scope === "nested chat text" ? { chatMessage: "Private text" } : {}),
            runId: scope === "other run" ? "10000000-0000-4000-8000-000000000005" : selection.runId,
            issueId: scope === "other issue" ? "10000000-0000-4000-8000-000000000006" : selection.issueId,
          },
          chatMessage: scope === "missing review text" || scope === "task receipt" ? undefined
            : scope === "non-text review" ? { body: "Original message" } : "Original message",
        };
        read.mockResolvedValue(JSON.parse(JSON.stringify(target)) as MusePickupEligibility);
        renderThread({ ...props, conversationMode: scope !== "message on a task" });
        await vi.waitFor(() => {
          expect(read).toHaveBeenCalledOnce();
          expect(queryClient.isFetching({ queryKey: ["muse-run-pickup"] })).toBe(0);
        });
        expect(button("Offer message in Muse")).toBeUndefined();
        expect(button("Offer task in Muse")).toBeUndefined();
        expect(send).not.toHaveBeenCalled();
      },
    );

    it("removes Muse chat confirmation if the run names another issue or the viewer changes", async () => {
      const { props, selection, read, button, send, session } = setup();
      const chat = { ...props, conversationMode: true };
      const target = {
        taskTitle: "Client chat", taskIdentifier: "PC-1", chatMessage: "Original private text",
        selection: { ...selection, kind: "message" as const, expectedChat: { commentId: reviewCommentId, digest: "a".repeat(64) } },
      };
      read.mockResolvedValue(target);
      renderThread(chat);
      await vi.waitFor(() => expect(button("Offer message in Muse")).toBeDefined());
      act(() => button("Offer message in Muse")!.click());
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(target.chatMessage);
      renderThread({ ...chat, activeRun: null, liveRuns: [{ ...chat.activeRun, issueId: "another-issue" }] });
      expect(button("Offer message in Muse")).toBeUndefined();
      expect(document.body.textContent).not.toContain(target.chatMessage);
      expect(read).toHaveBeenCalledOnce();

      renderThread(chat);
      await vi.waitFor(() => expect(button("Offer message in Muse")).toBeDefined());
      act(() => button("Offer message in Muse")!.click());
      session.mockReturnValue({ userId: "other", current: true, settled: true, failed: false, updatedAt: 2, bootstrap: undefined });
      renderThread(chat);
      expect(document.body.textContent).not.toContain(target.chatMessage);
      expect(button("Offer message in Muse")).toBeUndefined();
      expect(send).not.toHaveBeenCalled();
    });

    it("skips other queues and removes confirmation when the account or selection changes", async () => {
      const { props, session, read, send, button, review } = setup();
      const run = props.activeRun;
      renderThread({ ...props, stopPending: true });
      renderThread({ ...props, activeRun: { ...run, issueId: "other" } });
      renderThread({ ...props, activeRun: { ...run, execution: { ...run.execution, museDetectorOverdue: undefined } } });
      renderThread({ ...props, activeRun: { ...run, execution: { ...run.execution, cause: "muse_stop_wait" } } });
      expect(read).not.toHaveBeenCalled();
      await review();
      read.mockResolvedValue({ selection: null });
      await act(async () => { await queryClient.invalidateQueries({ queryKey: ["muse-run-pickup"] }); });
      await vi.waitFor(() => expect(button("Offer task")).toBeUndefined());
      expect(button("Offer task in Muse")).toBeUndefined();
      session.mockReturnValue({ userId: "other", current: true, settled: true, failed: false, updatedAt: 2, bootstrap: undefined });
      renderThread(props);
      expect(document.body.textContent).not.toContain("Review monthly totals");
      expect(send).not.toHaveBeenCalled();
    });

    it.each([
      [new ApiError("stale", 409, null), "Review the latest task"],
      [new DOMException("timeout", "TimeoutError"), "couldn’t confirm"],
    ] as const)("requires a fresh review after %s", async (error, message) => {
      const { send, button, review } = setup();
      send.mockRejectedValue(error);
      await review();
      await act(async () => { button("Offer task")!.click(); });
      await vi.waitFor(() => expect(container.textContent).toContain(message));
      expect(button("Offer task in Muse")).toBeUndefined();
      await act(async () => { button("Refresh status")!.click(); });
      await vi.waitFor(() => expect(button("Offer task in Muse")).toBeDefined());
      expect(send).toHaveBeenCalledOnce();
    });
  });

  it.each([
    { conversationMode: false, runtimeMode: "legacy" as const, adapterType: "", cause: "muse_receiver_wait", label: "Waiting for Muse connection" },
    { conversationMode: true, runtimeMode: "native" as const, adapterType: "paperclip_runner", cause: "muse_receiver_wait", label: "Waiting for Muse connection" },
    { conversationMode: false, runtimeMode: "legacy" as const, adapterType: "", cause: "muse_receiver_wait", label: "No recent Muse detector check" },
    { conversationMode: true, runtimeMode: "native" as const, adapterType: "paperclip_runner", cause: "muse_receiver_wait", label: "No recent Muse detector check" },
    { conversationMode: false, runtimeMode: "legacy" as const, adapterType: "", cause: "muse_stop_wait", label: "Confirm earlier Muse worker stopped" },
    { conversationMode: true, runtimeMode: "native" as const, adapterType: "paperclip_runner", cause: "muse_stop_wait", label: "Review unresolved Muse effects" },
  ])("offers Muse connection links and Stop before pickup for $label (chat=$conversationMode)", async ({ conversationMode, runtimeMode, adapterType, cause, label }) => {
    const run = nativeRunningRun();
    const muse = museRunnerAgent(run.agentId);
    const onCancelRun = vi.fn(async () => {});
    const onAdd = vi.fn(async () => {});
    const execution: ExecutionProjection = {
      phase: "queued", label, cause, canStop: true,
      lastConfirmedActivityAt: null, retryAt: null, attempt: 0, maxAttempts: 3, recoveryOwner: null,
      nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
    };
    renderThread({ comments: [], onAdd, onCancelRun, conversationMode, issueStatus: "todo",
      agentMap: new Map([[muse.id, muse]]), activeRun: { ...run, runtimeMode, adapterType,
        status: "queued", startedAt: null, createdAt: new Date().toISOString(), execution } });
    expect(container.textContent).toContain(execution.label);
    expect(container.querySelector('a[href="/agents/my-muse/runtime"]')?.textContent).toBe("View Muse connection");
    expect(container.querySelector('a[href="https://muse.ai"]')).toBeNull();
    expect(container.textContent?.includes("Paperclip hasn’t offered this request to Muse")).toBe(cause === "muse_receiver_wait");
    expect(container.textContent).not.toMatch(/accepted|resend/i);
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    expect(stop?.disabled).toBe(false);
    await act(async () => { stop!.click(); });
    expect(onCancelRun).toHaveBeenCalledOnce();
    expect(onAdd).not.toHaveBeenCalled();
  });

  it.each([
    { runtimeMode: "legacy" as const, adapterType: "" },
    { runtimeMode: "native" as const, adapterType: "paperclip_runner" },
  ])("offers immediate Muse review links and Stop for a held $runtimeMode offer", async ({ runtimeMode, adapterType }) => {
    const run = nativeRunningRun();
    const muse = museRunnerAgent(run.agentId);
    const onCancelRun = vi.fn(async () => {});
    const execution: ExecutionProjection = {
      phase: "waiting_for_provider", label: "Muse paused for review", cause: "muse_offer_held", canStop: true,
      lastConfirmedActivityAt: new Date().toISOString(), retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null,
      nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
    };
    renderThread({ comments: [], onAdd: async () => {}, onCancelRun, conversationMode: true, issueStatus: "in_progress",
      agentMap: new Map([[muse.id, muse]]), activeRun: { ...run, runtimeMode, adapterType, execution } });
    expect(container.textContent).toContain(execution.label);
    expect(container.textContent).toContain("Check the notice in Muse’s main chat. To cancel this assignment, use Stop in Paperclip.");
    expect(container.querySelector('a[href="https://muse.ai"]')?.textContent).toBe("Muse’s main chat");
    expect(container.querySelector('a[href="/agents/my-muse/runtime"]')?.textContent).toBe("View Muse connection");
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    expect(stop?.disabled).toBe(false);
    await act(async () => { stop!.click(); });
    expect(onCancelRun).toHaveBeenCalledOnce();
  });

  it.each([
    { runtimeMode: "native" as const, adapterType: "paperclip_runner" },
    { runtimeMode: "legacy" as const, adapterType: "" },
  ])("removes Muse pickup advice when the $runtimeMode offer closes and keeps Stop available", async ({ runtimeMode, adapterType }) => {
    const run = { ...nativeRunningRun(), runtimeMode, adapterType };
    const muse = museRunnerAgent(run.agentId);
    const onCancelRun = vi.fn(async () => {});
    const show = (cause: string | null, label: string) => renderThread({
      comments: [], onAdd: async () => {}, onCancelRun, conversationMode: true, issueStatus: "in_progress",
      agentMap: new Map([[muse.id, muse]]), activeRun: { ...run, execution: {
        phase: "waiting_for_provider", label, cause, canStop: true,
        lastConfirmedActivityAt: run.startedAt, retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null,
        nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
      } },
    });
    const advice = () => container.querySelectorAll('a[href="https://muse.ai"], a[href="/agents/my-muse/runtime"]');
    vi.useFakeTimers();
    try {
      const start = Date.parse(run.startedAt);
      vi.setSystemTime(start + 341_000);
      show(null, "Waiting for Muse");
      expect(container.textContent).toContain("Waiting for Muse");
      expect(advice()).toHaveLength(2);
      vi.setSystemTime(start + 599_999);
      show("muse_receiver_wait", "No recent Muse detector check");
      expect(container.textContent).toContain("No recent Muse detector check");
      expect(container.textContent).not.toContain("hasn’t offered");
      expect(container.textContent).toContain("request or safety notice");
      show("muse_claimed", "Acceptance unconfirmed");
      expect(container.textContent).toContain("Acceptance unconfirmed");
      expect(container.textContent).not.toMatch(/Working|inspect the original|pickup --brief|request or safety notice/);
      expect(advice()).toHaveLength(0);
      for (const ms of [600_000, 686_000]) {
        vi.setSystemTime(start + ms);
        show("muse_offer_expiring", "Waiting for Runner to confirm Muse offer expiry");
        expect(container.textContent).toContain("Waiting for Runner to confirm Muse offer expiry");
        expect(container.textContent).not.toMatch(/Working|detector check|request or safety notice/);
        expect(advice()).toHaveLength(0);
      }
      const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
      expect(stop?.disabled).toBe(false);
      await act(async () => { stop!.click(); });
      expect(onCancelRun).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each([
    { conversationMode: false, adapterType: "paperclip_runner", ageMs: 0 },
    { conversationMode: true, adapterType: "paperclip_runner", ageMs: 0 },
    { conversationMode: true, adapterType: "", ageMs: 341_000 },
  ])("guides inspection of a presented Muse offer until Stop (chat: $conversationMode, age: $ageMs)", async ({ conversationMode, adapterType, ageMs }) => {
    const run = { ...nativeRunningRun(), adapterType };
    const muse = museRunnerAgent(run.agentId);
    const onCancelRun = vi.fn(async () => {});
    const onAdd = vi.fn(async () => {});
    const show = (stopping: boolean) => renderThread({
      comments: [], onAdd, onCancelRun, conversationMode, issueStatus: "in_progress",
      agentMap: new Map([[muse.id, muse]]), activeRun: { ...run, execution: {
        phase: stopping ? "finishing" : "waiting_for_provider", canStop: !stopping,
        cause: stopping ? "muse_stopping" : "muse_offer_presented",
        label: stopping ? "Stopping in Paperclip" : "Awaiting Muse acceptance",
        lastConfirmedActivityAt: new Date(Date.now() - ageMs).toISOString(), retryAt: null, attempt: 1, maxAttempts: 3,
        recoveryOwner: null, nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
      } },
    });
    show(false);
    expect(container.textContent).toContain("Awaiting Muse acceptance");
    expect(container.textContent).toContain("Paperclip can’t confirm delivery");
    expect(container.textContent).toContain("inspect the original offer");
    expect(container.textContent).toContain("Don’t repeat pickup");
    expect(container.textContent).toContain("If the saved offer is missing or you’re unsure, use Stop");
    expect(container.textContent).not.toMatch(/pickup --brief|paused for review|detector check/);
    expect(container.querySelector('a[href="https://muse.ai"]')?.textContent).toBe("Muse’s main chat");
    const stop = () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    await act(async () => { stop()!.click(); });
    show(true);
    expect(container.textContent?.match(/Stopping in Paperclip/g)).toHaveLength(1);
    expect(container.textContent).not.toMatch(/Working|inspect the original|pickup --brief|saved offer is missing/);
    expect(container.querySelector('a[href="https://muse.ai"]')).toBeNull();
    expect(stop()).toBeNull();
    expect(onCancelRun).toHaveBeenCalledOnce();
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("offers Muse connection links for queued personal chats and delayed pickup", async () => {
    const run = nativeRunningRun();
    const muse = museRunnerAgent(run.agentId);
    const props = { comments: [], onAdd: async () => {}, issueStatus: "in_progress", conversationMode: true,
      agentMap: new Map([[muse.id, muse]]) };
    const connectionLink = () => container.querySelector<HTMLAnchorElement>('a[href="/agents/my-muse/runtime"]');
    const reviewLink = () => container.querySelector<HTMLAnchorElement>('a[href="https://muse.ai"]');
    vi.useFakeTimers();
    try {
      renderThread({ ...props, activeRun: { ...run, status: "queued", startedAt: null,
        createdAt: new Date(Date.now() - QUEUED_START_GRACE_MS - 1).toISOString() } });
      expect(container.textContent).toContain("Paperclip queued your message. No need to resend it.");
      expect(connectionLink()?.textContent).toBe("View Muse connection");
      expect(reviewLink()).toBeNull();

      const execution: ExecutionProjection = { phase: "waiting_for_provider", label: "Waiting for Muse", cause: null,
        canStop: true, lastConfirmedActivityAt: new Date(Date.now() - QUEUED_START_GRACE_MS + 1_000).toISOString(),
        retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null, nextAction: null,
        permittedActions: [], predecessorRunId: null, successorRunId: null };
      renderThread({ ...props, conversationMode: false, activeRun: { ...run, execution } });
      expect(connectionLink()).toBeNull();
      expect(reviewLink()).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
      expect(container.textContent).not.toContain("Paperclip queued your message");
      expect(connectionLink()?.textContent).toBe("View Muse connection");
      expect(reviewLink()?.rel).toContain("noreferrer");
      expect(container.textContent).toContain("Muse has not accepted this assignment yet. Check Muse’s main chat for a request or safety notice.");
      expect(container.textContent).not.toContain("Muse paused for review");
      renderThread({ ...props, activeRun: { ...run, execution } });
      expect(reviewLink()?.textContent).toBe("Muse’s main chat");
      renderThread({ ...props, activeRun: { ...run, execution: { ...execution, phase: "working", label: "Working" } } });
      expect(reviewLink()).toBeNull();
      expect(connectionLink()).toBeNull();
      renderThread({ ...props, activeRun: { ...run, execution }, agentMap: new Map([[muse.id, {
        ...muse, runtimeConfig: { aiConnection: { mode: "router", connectionId: "00000000-0000-4000-8000-000000000001" } },
      }]]) });
      expect(connectionLink()).toBeNull();
      expect(reviewLink()).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it.each(["echo", "different answer", "yielded wait"] as const)("keeps a saved Grok comment visible with %s", (mode) => {
    const run = { ...nativeRunningRun(), agentName: "Grok Bot" };
    const agent: Agent = {
      id: run.agentId, companyId: "company", name: "Grok Bot", urlKey: "my-grok",
      role: "general", title: null, icon: null, status: "active", reportsTo: null, capabilities: null,
      adapterType: "paperclip_runner", adapterConfig: { provider: "grok_bot" }, runtimeConfig: {},
      budgetMonthlyCents: 0, spentMonthlyCents: 0, pauseReason: null, pausedAt: null,
      permissions: { canCreateAgents: false }, lastHeartbeatAt: null, metadata: null,
      createdAt: new Date(), updatedAt: new Date(),
    };
    const body = mode === "yielded wait" ? "Waiting for the review." : "The checkpoint comment is saved.";
    const reply = mode === "different answer" ? "The Grok task is done." : body;
    const commentAt = "2026-08-25T18:00:02.000Z";
    const finalAt = "2026-08-25T18:00:05.000Z";
    const comment = {
      id: "grok-saved-checkpoint", companyId: "company", issueId: "issue", createdByRunId: run.id, runId: run.id,
      authorType: "agent" as const, authorAgentId: run.agentId, authorUserId: null,
      body, presentation: null, metadata: null,
      createdAt: new Date(commentAt), updatedAt: new Date(commentAt),
    };
    const props = { onAdd: async () => {}, agentMap: new Map([[agent.id, agent]]), issueStatus: "in_progress" };
    const liveProps = { ...props, activeRun: run };
    const occurrences = (text: string) => (container.textContent ?? "").split(text).length - 1;
    const progress = assistantEntry("2026-08-25T18:00:01.000Z", "Working on the checkpoint.", "progress");
    nativeTranscriptState.transcriptByRun.set(run.id, [progress]);
    nativeTranscriptState.terminalHydratedRunIds = new Set();
    renderThread({ ...liveProps, comments: [] });

    renderThread({ ...liveProps, comments: [comment] });
    expect(occurrences(body)).toBe(1);
    expect(container.textContent).toContain("Working on the checkpoint.");

    renderThread({ ...props, comments: [comment] });
    expect(occurrences(body)).toBe(1);

    if (mode === "yielded wait") {
      nativeTranscriptState.transcriptByRun.set(run.id, [
        progress, assistantEntry(finalAt, reply, "final"),
        {
          kind: "run_result", ts: "2026-08-25T18:00:06.000Z", disposition: "yielded",
          summary: body, objectiveSatisfied: false, verification: [], remainingWork: [], blocker: null, artifacts: [],
        },
      ]);
      renderThread({ ...props, comments: [comment] });
      expect(occurrences(body)).toBe(1);
      return;
    }

    nativeTranscriptState.transcriptByRun.set(run.id, [progress, assistantEntry(finalAt, reply, "final")]);
    renderThread({ ...props, comments: [comment] });
    expect(occurrences(body)).toBe(1);
    expect(occurrences(reply)).toBe(1);

    nativeTranscriptState.transcriptByRun.set(run.id, [progress]);
    renderThread({ ...props, comments: [comment] });
    expect(occurrences(body)).toBe(1);
    expect(occurrences(reply)).toBe(1);

    const finalComment = mode === "echo" ? comment : {
      ...comment, id: "grok-saved-final", body: reply, createdAt: new Date(finalAt), updatedAt: new Date(finalAt),
    };
    const linkedRun = {
      ...run, runId: run.id, status: "succeeded", finishedAt: finalAt,
      resultJson: { presentationDecision: {
        schema: "paperclip.run_presentation_decision.v1",
        chosenSource: "final_agent_message",
        commentId: finalComment.id,
      } },
    };
    if (mode === "different answer") {
      renderThread({ ...props, linkedRuns: [{ ...linkedRun, resultJson: null }], comments: [comment] });
      expect(occurrences(body)).toBe(1);
      expect(occurrences(reply)).toBe(1);
    }
    nativeTranscriptState.transcriptByRun.set(run.id, [progress, assistantEntry(finalAt, reply, "final")]);
    nativeTranscriptState.terminalHydratedRunIds = new Set([run.id]);
    renderThread({
      ...props, issueStatus: "done", linkedRuns: [linkedRun],
      comments: mode === "echo" ? [comment] : [comment, finalComment],
    });
    expect(occurrences(body)).toBe(1);
    expect(occurrences(reply)).toBe(1);
    expect(container.querySelector('[data-testid="task-chat-live-transcript"]')).toBeNull();
  });

  it.each([false, true].flatMap(mobile => ["streamed", "late", "absent"].map(reply => ({ mobile, reply }))))(
    "keeps report fallbacks behind complete terminal history ($reply, mobile=$mobile)",
    ({ mobile, reply }) => {
      sidebarState.isMobile = mobile;
      const run = nativeRunningRun();
      const summary = "The report contains a longer account of the completed work.";
      const finalText = "The final reply is complete.";
      const result = {
        schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary,
        completionClaim: { objectiveSatisfied: true, remainingWork: [] },
      };
      const events: HeartbeatRunEvent[] = [];
      const append = (eventType: string, payload: Record<string, unknown>) => {
        const seq = events.length + 1;
        events.push({
          id: seq, runId: run.id, seq, eventType,
          companyId: "company", agentId: run.agentId, stream: "system", level: "info", color: null, message: null,
          createdAt: new Date(`2026-08-25T18:00:0${seq}.000Z`),
          payload: { prpEvent: {
            schema: "paperclip.prp.event.v1", schemaVersion: 1,
            runId: run.id, eventType, sourceEventId: `event-${seq}`,
            itemId: "final-reply", payload,
          } },
        });
        nativeTranscriptState.transcriptByRun.set(run.id, nativeRunEventsToTranscript(events));
      };
      const props = { comments: [], onAdd: async () => {}, issueStatus: "in_progress" };
      nativeTranscriptState.terminalHydratedRunIds = new Set();
      append("run.result.proposed", result);
      renderThread({ ...props, activeRun: run });
      const identity = container.querySelector('[data-testid="task-chat-agent-identity"]');
      expect(container.textContent).not.toContain(summary);

      if (reply === "streamed") {
        append("item.delta", { kind: "agentMessage", channel: "final", text: "The final reply" });
        renderThread({ ...props, activeRun: run });
        expect(container.textContent).toContain("The final reply");
        const firstWord = container.querySelector('[data-testid="task-chat-final-response"] .conversation-stream-word');
        expect(firstWord?.textContent).toBe("The");
        append("item.delta", { kind: "agentMessage", channel: "final", text: " is" });
        renderThread({ ...props, activeRun: run });
        expect(container.textContent).toContain("The final reply is");
        expect(container.querySelector('[data-testid="task-chat-final-response"] .conversation-stream-word')).toBe(firstWord);
        expect(container.textContent).not.toContain(summary);
        expect(container.querySelector('[data-testid="task-chat-agent-identity"]')).toBe(identity);
        append("item.completed", { kind: "agentMessage", channel: "final", text: finalText });
        renderThread({ ...props, activeRun: run });
        expect(container.textContent?.split(finalText)).toHaveLength(2);
      }

      const linkedRun = {
        ...run, runId: run.id, status: "succeeded", finishedAt: "2026-08-25T18:00:10.000Z",
        resultJson: { nativeResult: result },
      };
      renderThread({ ...props, linkedRuns: [linkedRun] });
      expect(container.textContent).not.toContain(summary);

      if (reply === "late") {
        append("item.completed", { kind: "agentMessage", channel: "final", text: finalText });
      }
      nativeTranscriptState.terminalHydratedRunIds = new Set([run.id]);
      renderThread({ ...props, linkedRuns: [linkedRun] });
      const displayed = reply === "absent" ? summary : finalText;
      expect(container.textContent?.split(displayed)).toHaveLength(2);
      if (reply !== "absent") expect(container.textContent).not.toContain(summary);

      renderThread({
        ...props, linkedRuns: [linkedRun], comments: [{
          id: "saved-response", companyId: "company", issueId: "issue", runId: run.id,
          authorType: "agent", authorAgentId: run.agentId, authorUserId: null,
          body: displayed, presentation: null, metadata: null,
          createdAt: new Date("2026-08-25T18:00:10.000Z"), updatedAt: new Date("2026-08-25T18:00:10.000Z"),
        }],
      });
      expect(container.textContent?.split(displayed)).toHaveLength(2);
      if (reply !== "absent") expect(container.textContent).not.toContain(summary);
    },
  );

  it.each([true, false])("shows a joined run's closing summary only while its message stands (undone: %s)", (undone) => {
    const run = nativeRunningRun();
    const summary = "Here is the poem you asked for.";
    nativeTranscriptState.transcriptByRun.set(run.id, [
      { kind: "tool_call", ts: "2026-08-25T18:00:02.000Z", name: "Read", input: { path: "README.md" }, toolUseId: "read" },
      assistantEntry("2026-08-25T18:00:08.000Z", summary, "final"),
    ]);
    nativeTranscriptState.terminalHydratedRunIds = new Set([run.id]);
    renderThread({
      comments: [], onAdd: async () => {}, issueStatus: "in_progress",
      linkedRuns: [{
        ...run, runId: run.id, status: "succeeded", finishedAt: "2026-08-25T18:00:10.000Z",
        undoneFrom: undone ? "2026-08-25T18:00:05.000Z" : null,
        resultJson: { nativeResult: { schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary } },
      }],
    });
    expect(container.textContent?.includes(summary)).toBe(!undone);
    expect(container.textContent).not.toContain("The runner returned no user-facing response.");
  });

  it.each(["summary", "provider", "empty"])("keeps empty terminal history pending before resolving its %s response", (response) => {
    const run = nativeRunningRun();
    const summary = "The accepted report is ready.";
    const finalText = "The provider's actual final reply.";
    const props = { comments: [], onAdd: async () => {}, issueStatus: "in_progress" };
    nativeTranscriptState.terminalHydratedRunIds = new Set();
    nativeTranscriptState.transcriptByRun.set(run.id, []);
    renderThread({ ...props, activeRun: run });
    const linkedRun = {
      ...run, runId: run.id, status: "succeeded", finishedAt: "2026-08-25T18:00:10.000Z",
      resultJson: response === "empty" ? null : {
        nativeResult: { schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary },
      },
    };
    renderThread({ ...props, linkedRuns: [linkedRun] });
    expect(container.textContent).not.toContain(summary);
    expect(container.textContent).not.toContain("The runner returned no user-facing response.");

    if (response === "provider") {
      nativeTranscriptState.transcriptByRun.set(run.id, [assistantEntry("2026-08-25T18:00:05.000Z", finalText, "final")]);
    }
    nativeTranscriptState.terminalHydratedRunIds = new Set([run.id]);
    renderThread({ ...props, linkedRuns: [linkedRun] });
    if (response === "empty") {
      expect(container.textContent).toContain("The runner returned no user-facing response.");
    } else {
      expect(container.textContent?.split(response === "summary" ? summary : finalText)).toHaveLength(2);
      expect(container.textContent).not.toContain("The runner returned no user-facing response.");
      if (response === "provider") expect(container.textContent).not.toContain(summary);
    }
  });

  it("keeps runner layout during admission and native transcripts scoped to native runs", () => {
    nativeTranscriptState.transcriptByRun.set("native-run", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Checking the task.", "progress"),
      assistantEntry("2026-08-25T18:00:02.000Z", "The task is ready.", "final"),
    ]);

    const run = nativeRunningRun();

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: run,
    });

    expect(
      container.querySelector('[data-testid="task-chat-runner-turn"]'),
    ).not.toBeNull();
    expandWorkedRow();
    expect(container.textContent).toContain("Checking the task.");
    expect(container.textContent).toContain("The task is ready.");

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: { ...run, runtimeMode: "legacy" },
    });

    expect(
      container.querySelector('[data-testid="task-chat-runner-turn"]'),
    ).not.toBeNull();
    expect(transcriptHookRuns.native.at(-1)).toEqual([]);

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: { ...run, adapterType: "codex_local" },
    });

    expect(
      container.querySelector('[data-testid="task-chat-runner-turn"]'),
    ).toBeNull();
  });


  it.each((["matching", "document_only", "absent", "other_revision"] as const).flatMap(evidence =>
    ["restore_unsafe_archive", "restore_invalid_metadata"].map(code => [evidence, code] as const)))("reports %s saved-plan evidence for %s without offering another provider turn", (evidence, code) => {
    if (evidence !== "absent") planState.data = planDocument();
    renderThread({
      issueId: "issue-1",
      comments: [],
      onAdd: async () => {},
      issueStatus: "blocked",
      interactions: evidence === "absent" || evidence === "document_only" ? [] : [planReviewInteraction("accepted", evidence === "matching" ? "revision-3" : "revision-2", "restore-run")],
      onRetryFailedRun: vi.fn(),
      linkedRuns: [{
        runId: "restore-run", runtimeMode: "legacy", status: "failed", errorCode: "workspace_restore_failed",
        agentId: "agent-1", agentName: "Runner", adapterType: "grok_local",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z", finishedAt: "2026-08-25T18:00:02.000Z",
        resultJson: { workspaceRestoreFailure: code, workspaceRestorePath: ".claude/skills/paperclip", finalResponseRecorded: false,
          ...(evidence === "document_only" ? { savedPlanRevisionId: "revision-3" } : {}),
        },
      }],
    });
    const marker = container.querySelector('[data-testid="task-chat-collapsible-marker"]');
    expect(marker?.textContent).toContain("Workspace restore failed");
    flushSync(() => marker!.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
    expect(marker?.textContent).toContain("Workspace files need recovery");
    expect(marker?.textContent).toContain("No final response was recorded");
    expect(marker?.textContent).toContain(".claude/skills/paperclip");
    expect(marker?.querySelector('a[href*="/runs/restore-run"]')).not.toBeNull();
    expect(marker?.textContent.includes("after the plan was saved")).toBe(evidence === "matching" || evidence === "document_only");
    expect(Boolean(marker?.querySelector('a[href*="document-plan"]'))).toBe(evidence === "matching" || evidence === "document_only");
    expect(marker?.querySelector('[data-testid="task-chat-run-failed-try-again"]')).toBeNull();
  });

  it("uses neutral wording for an unclassified historical legacy failure", () => {
    renderThread({
      comments: [],
      onAdd: async () => {},
      linkedRuns: [{
        runId: "old-run", runtimeMode: "legacy", status: "failed", errorCode: "adapter_failed",
        agentId: "agent-1", agentName: "Runner", adapterType: "grok_local",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: null, finishedAt: "2026-08-25T18:00:02.000Z",
      }],
    });
    expect(container.textContent).toContain("The run failed");
    expect(container.textContent).not.toContain("before returning an answer");
    expect(container.textContent).not.toContain("Workspace restore failed");
  });

  it("directs a missing starting branch to repair instead of offering an unchanged retry", () => {
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "blocked",
      onRetryFailedRun: vi.fn(),
      linkedRuns: [{
        runId: "missing-branch-run", runtimeMode: "legacy", status: "failed", errorCode: "configuration_incomplete",
        agentId: "agent-1", agentName: "Worker", adapterType: "claude_local",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: null, finishedAt: "2026-08-25T18:00:02.000Z",
        resultJson: { configurationIncomplete: { reason: "workspace_base_ref_unresolved", requestedRef: "main" } },
      }],
    });
    expect(container.textContent).toContain("Starting branch unavailable");
    expect(container.textContent).toContain("Repair the starting branch below before retrying.");
    expect(container.querySelector('[data-testid="task-chat-run-failed-try-again"]')).toBeNull();
  });

  it.each(["legacy", "native"] as const)("keeps a %s credential denial expanded and replaces it after a successful attempt", (runtimeMode) => {
    const denied = {
      runId: "credential-run", runtimeMode, status: "failed", errorCode: "configuration_incomplete",
      agentId: "agent-1", agentName: "Codie", adapterType: runtimeMode === "native" ? "paperclip_runner" : "codex_local",
      responsibleUserId: "nicky", createdAt: "2026-08-25T18:00:00Z", startedAt: null, finishedAt: "2026-08-25T18:00:02Z",
      resultJson: { configurationIncomplete: { selectionFailure: "ai_connection_credential_not_shared", credentialAccess: { connectionName: "Dotta’s API Key" } } },
    };
    const props = { comments: [], onAdd: async () => {}, issueStatus: "blocked", currentUserId: "nicky", onRetryFailedRun: vi.fn() };
    render(<TaskChatThread {...props} linkedRuns={[denied]} />);
    const alert = container.querySelector('[data-testid="task-chat-credential-access-notice"]');
    expect(alert?.getAttribute("role")).toBe("alert");
    expect(alert?.textContent).toContain("Codie is configured to use Dotta’s API Key, but you don’t have access");
    expect(alert?.querySelector('a[href="/agents/agent-1/runtime"]')).not.toBeNull();
    expect(alert?.querySelector('a[href*="/runs/credential-run"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-run-failed-try-again"]')).toBeNull();
    render(<TaskChatThread {...props} linkedRuns={[denied, { ...denied, runId: "new-run", status: "succeeded",
      resultJson: null, errorCode: null, createdAt: "2026-08-25T18:01:00Z", startedAt: "2026-08-25T18:01:00Z", finishedAt: "2026-08-25T18:01:02Z" }]} />);
    expect(container.querySelector('[data-testid="task-chat-credential-access-notice"]')).toBeNull();
  });

  it("directs a missing personal AI credential to its card without offering a premature retry", () => {
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "blocked",
      onRetryFailedRun: vi.fn(),
      interactions: [{
        ...pendingConnectionIntentInteraction, sourceRunId: "missing-ai-run",
        payload: { ...pendingConnectionIntentInteraction.payload, purpose: "ai" },
      }],
      linkedRuns: [{
        runId: "missing-ai-run", runtimeMode: "legacy", status: "failed", errorCode: "configuration_incomplete",
        agentId: "agent-1", agentName: "Chief of Staff", adapterType: "claude_local",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: null, finishedAt: "2026-08-25T18:00:02.000Z",
      }],
    });
    expect(container.textContent).toContain("AI connection needed");
    expect(container.textContent).toContain("Use the connection card below to continue.");
    expect(container.textContent).not.toContain("The selected AI account is unavailable");
    expect(container.querySelector('[data-testid="task-chat-run-failed-try-again"]')).toBeNull();
  });

  it.each(["timestamp", "resolved-review"].flatMap(owner => [false, true].map(coordinator => ({ owner, coordinator }))))("keeps a saved Plan visible while its completed output is deferred ($owner, Coordinator=$coordinator)", async ({ owner, coordinator }) => {
    const runId = "saved-plan-run";
    planState.data = planDocument({ updatedAt: new Date("2026-08-25T18:00:02.000Z") });
    nativeTranscriptState.hydratedRunIds = new Set();
    nativeTranscriptState.terminalHydratedRunIds = new Set();
    const props = {
      issueId: "issue-1", compactHistory: true, onAdd: async () => {}, onExpandHistory: vi.fn(),
      comments: [{ ...createLongThreadComments()[3], id: "saved-plan-reply", authorType: "agent" as const,
        authorAgentId: "agent-1", body: "The saved Plan is ready.", runId }],
      interactions: owner === "resolved-review" ? [planReviewInteraction("accepted", "revision-3", runId)] : [],
      linkedRuns: [{ runId, runtimeMode: "native" as const, status: "succeeded", agentId: "agent-1", adapterType: "paperclip_runner",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z", finishedAt: "2026-08-25T18:00:03.000Z" }],
    };
    const show = (compactHistory: boolean) => render(<CoordinatorPresentation.Provider value={coordinator}>
      <TaskChatThread {...props} compactHistory={compactHistory} />
    </CoordinatorPresentation.Provider>);
    show(true);
    await settleThreadLayout();
    expect(transcriptHookRuns.native.at(-1)).toEqual([]);
    expect(container.querySelectorAll('[data-testid="task-chat-plan-preview"]')).toHaveLength(1);
    expect(container.textContent).toContain("Preview the Plan");
    const editor = container.querySelector('[data-testid="mock-editor"]');
    show(false);
    expect(container.querySelectorAll('[data-testid="task-chat-plan-preview"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="mock-editor"]')).toBe(editor);
  });

  it("projects the saved Plan inline at its native write_document boundary", async () => {
    planState.data = planDocument({
      updatedAt: new Date("2026-08-25T18:00:02.000Z"),
    });
    nativeTranscriptState.transcriptByRun.set("native-plan", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Preparing the Plan.", "progress"),
      {
        kind: "tool_call",
        ts: "2026-08-25T18:00:02.000Z",
        name: "write_document",
        toolUseId: "write-plan",
        input: { key: "plan" },
      },
      {
        kind: "tool_result",
        ts: "2026-08-25T18:00:02.100Z",
        toolUseId: "write-plan",
        toolName: "write_document",
        content: "revision-3",
      },
      assistantEntry("2026-08-25T18:00:03.000Z", "Plan revision is ready for review.", "progress"),
    ]);

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: nativePlanRun("native-plan"),
    });

    const preview = await vi.waitFor(() => {
      const el = container.querySelector('[data-testid="task-chat-plan-preview"]');
      expect(el).not.toBeNull();
      return el;
    });
    expect(preview?.textContent).toContain("Preview the Plan");
    expect(
      preview?.closest('[data-testid="task-chat-runner-turn"]'),
    ).not.toBeNull();
    const rows = [
      ...container.querySelectorAll(
        '[data-testid="task-chat-turn-timeline-row"]',
      ),
    ];
    expect(rows.findIndex((row) => row.contains(preview))).toBeGreaterThan(0);
  });

  it.each([
    { name: "write_document", anchored: true },
    { name: "mcp__paperclip__write_document", anchored: false },
  ])("anchors a settled ACP Plan only at the normalized display name $name", ({ name, anchored }) => {
    const runId = "acpx-plan";
    planState.data = planDocument({ updatedAt: new Date("2026-08-25T18:00:02.000Z") });
    const events = ["started", "completed"].map((phase, index) => ({
      id: index + 1,
      companyId: "company-1",
      agentId: "agent-1",
      stream: "system",
      level: "info",
      color: null,
      message: null,
      runId,
      seq: index + 1,
      eventType: `tool.execution.${phase}`,
      createdAt: new Date(`2026-08-25T18:00:0${index + 1}.000Z`),
      payload: {
        prpEvent: {
          schema: "paperclip.prp.event.v1",
          schemaVersion: 1,
          runId,
          eventType: `tool.execution.${phase}`,
          sourceEventId: `acpx-write-${index + 1}`,
          sourceKind: "runner",
          sourceInstanceId: "runner-1",
          sourceSeq: index + 1,
          normalizedSessionId: "session-1",
          emittedAt: `2026-08-25T18:00:0${index + 1}.000Z`,
          payload: {
            schema: "paperclip.tool.execution.v1",
            executionId: "write-plan",
            transport: anchored ? "mcp" : "builtin",
            namespace: anchored ? "paperclip" : null,
            name,
            operation: "execute",
            readOnly: false,
            status: phase === "completed" ? "completed" : "running",
            output: null,
            outputBytes: 0,
            outputTruncated: false,
            outputDigest: null,
          },
        },
      },
    } satisfies HeartbeatRunEvent));
    // Exercise persisted ACP display events, without native raw arguments or
    // a fabricated semantic-tool receipt, through the actual transcript parser.
    nativeTranscriptState.transcriptByRun.set(runId, nativeRunEventsToTranscript(events));
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "blocked",
      linkedRuns: [{
        runId,
        runtimeMode: "native",
        status: "succeeded",
        agentId: "agent-1",
        agentName: "Runner",
        adapterType: "paperclip_runner",
        createdAt: "2026-08-25T18:00:00.000Z",
        startedAt: "2026-08-25T18:00:00.000Z",
        finishedAt: "2026-08-25T18:00:03.000Z",
      }],
    });
    const preview = container.querySelector('[data-testid="task-chat-plan-preview"]');
    const fallback = container.querySelector('[data-testid="task-chat-plan-preview-fallback"]');
    expect(Boolean(preview)).toBe(anchored);
    expect(Boolean(fallback)).toBe(!anchored);
    expect((preview ?? fallback)?.textContent).toContain("Preview the Plan");
    expect((preview ?? fallback)?.closest('[data-testid="task-chat-turn"][data-settled="true"]')).not.toBeNull();
  });

  it("retains a native Plan as a visible fallback while its write boundary is unavailable", () => {
    planState.data = planDocument({
      updatedAt: new Date("2026-08-25T18:00:02.000Z"),
    });
    nativeTranscriptState.transcriptByRun.set("native-plan-fallback", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Recovering the Plan transcript.", "progress"),
    ]);

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: nativePlanRun("native-plan-fallback"),
    });

    const fallback = container.querySelector(
      '[data-testid="task-chat-plan-preview-fallback"]',
    );
    expect(fallback?.textContent).toContain("Preview the Plan");
    expect(
      fallback?.closest('[data-testid="task-chat-runner-turn"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="task-chat-plan-preview"]'),
    ).toBeNull();
  });

  it("suppresses early provider wait prose when its native interaction is pending", () => {
    nativeTranscriptState.transcriptByRun.set("native-wait", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Waiting for Plan approval.", "final"),
    ]);

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      interactions: [
        planReviewInteraction("pending", "revision-3", "native-wait"),
      ],
      activeRun: nativePlanRun("native-wait"),
    });

    expect(container.textContent).toContain("Review the Plan");
    expect(container.textContent).not.toContain("Waiting for Plan approval.");
    expect(
      container.querySelector('[data-testid="task-chat-final-response"]'),
    ).toBeNull();
  });

  it("uses the live log when a native run has no persisted event transcript", () => {
    transcriptState.transcriptByRun.set("native-run", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Visible from the runner log fallback.", "progress"),
    ]);

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: nativeRunningRun(),
    });

    expect(container.textContent).toContain(
      "Visible from the runner log fallback.",
    );
  });

  it("uses a fresher live log when native event polling fails after earlier events", () => {
    nativeTranscriptState.transcriptByRun.set("native-run", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Stale native activity.", "progress"),
    ]);
    nativeTranscriptState.errorsByRun.set("native-run", {
      message: "event endpoint unavailable",
      failedAt: "2026-08-25T18:00:02.000Z",
    });
    transcriptState.transcriptByRun.set("native-run", [
      assistantEntry("2026-08-25T18:00:03.000Z", "Fresh activity from the runner log.", "progress"),
    ]);

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: nativeRunningRun(),
    });

    expect(container.textContent).toContain(
      "Fresh activity from the runner log.",
    );
    expect(container.textContent).not.toContain("Stale native activity.");
    expect(container.textContent).not.toContain("temporarily unavailable");
  });

  it("keeps legacy channel-less native messages readable across settlement", () => {
    nativeTranscriptState.transcriptByRun.set("native-run", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Persisted before message channels existed.", "unknown"),
    ]);

    const run = nativeRunningRun();

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: run,
    });

    expect(
      container.querySelector('[data-testid="task-chat-phase-interstitial"]')
        ?.textContent,
    ).toContain("Persisted before message channels existed.");
    expect(
      container.querySelector('[data-testid="task-chat-final-response"]'),
    ).toBeNull();

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "done",
      activeRun: {
        ...run,
        status: "succeeded",
        finishedAt: "2026-08-25T18:00:02.000Z",
      },
    });

    expect(
      container.querySelector('[data-testid="task-chat-phase-interstitial"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="task-chat-final-response"]')
        ?.textContent,
    ).toContain("Persisted before message channels existed.");
  });

  it("recomputes a runner turn when only the message channel changes", () => {
    const run = nativeRunningRun();
    const renderRun = () =>
      renderThread({
        comments: [],
        onAdd: async () => {},
        issueStatus: "in_progress",
        activeRun: run,
      });

    nativeTranscriptState.transcriptByRun.set("native-run", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Same text.", "progress"),
    ]);
    renderRun();
    expect(
      container.querySelector('[data-testid="task-chat-phase-interstitial"]')
        ?.textContent,
    ).toContain("Same text.");
    expect(
      container.querySelector('[data-testid="task-chat-final-response"]'),
    ).toBeNull();

    nativeTranscriptState.transcriptByRun.set("native-run", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Same text.", "final"),
    ]);
    renderRun();
    expect(
      container.querySelector('[data-testid="task-chat-phase-interstitial"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="task-chat-final-response"]')
        ?.textContent,
    ).toContain("Same text.");
  });

  it("recomputes a runner turn when only usage totals change", () => {
    const run = nativeRunningRun();
    const usageEntry = (inputTokens: number) => ({
      kind: "result" as const,
      ts: "2026-08-25T18:00:01.000Z",
      text: "",
      inputTokens,
      outputTokens: 5,
      cachedTokens: 0,
      costUsd: 0,
      subtype: "paperclip_runner_usage",
      isError: false,
      errors: [],
    });
    const renderRun = () =>
      renderThread({
        comments: [],
        onAdd: async () => {},
        issueStatus: "in_progress",
        activeRun: run,
      });
    const revealUsage = () => {
      const summary = container.querySelector<HTMLButtonElement>(
        '[data-testid="task-chat-activity-phase-toggle"]',
      );
      expect(summary).not.toBeNull();
      if (summary?.getAttribute("aria-expanded") !== "true") {
        flushSync(() => summary!.click());
      }
    };

    nativeTranscriptState.transcriptByRun.set("native-run", [usageEntry(10)]);
    renderRun();
    revealUsage();
    expect(container.textContent).toContain("↑10");

    nativeTranscriptState.transcriptByRun.set("native-run", [usageEntry(20)]);
    renderRun();
    revealUsage();
    expect(container.textContent).toContain("↑20");
    expect(container.textContent).not.toContain("↑10");
  });

  it("keeps a failed native run actionable after progress was rendered", async () => {
    const onRetryFailedRun = vi.fn();
    nativeTranscriptState.transcriptByRun.set("native-failed", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Started the provider request.", "progress"),
    ]);

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "blocked",
      onRetryFailedRun: onRetryFailedRun,
      linkedRuns: [
        {
          runId: "native-failed",
          runtimeMode: "native",
          status: "failed",
          errorCode: "provider_transport_failed",
          agentId: "agent-1",
          agentName: "Runner",
          adapterType: "paperclip_runner",
          createdAt: "2026-08-25T18:00:00.000Z",
          startedAt: "2026-08-25T18:00:00.000Z",
          finishedAt: "2026-08-25T18:00:02.000Z",
        },
      ],
    });

    expect(container.textContent).toContain("Started the provider request.");
    const marker = container.querySelector(
      '[data-testid="task-chat-collapsible-marker"]',
    );
    expect(marker?.textContent).toContain("Run failed");
    const retry = container.querySelector<HTMLButtonElement>(
      '[data-testid="task-chat-run-failed-try-again"]',
    );
    expect(retry).not.toBeNull();
    flushSync(() => retry!.click());
    await Promise.resolve();
    expect(onRetryFailedRun).toHaveBeenCalledWith("native-failed");
  });

  it.each([false, true])("keeps a later bootstrap failure actionable only after the old recovery has a successor: %s", async (continued) => {
    const onRetryFailedRun = vi.fn();
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "blocked",
      onRetryFailedRun: onRetryFailedRun,
      linkedRuns: [
        {
          runId: "old-native", runtimeMode: "native", status: "failed", errorCode: "adapter_failed",
          agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
          createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z",
          finishedAt: "2026-08-25T18:00:02.000Z",
          execution: {
            phase: continued ? "completed" : "recovery_needed", label: continued ? "Continued in another run" : "Stopped",
            cause: "native_continuation_requires_reconciliation", lastConfirmedActivityAt: null,
            retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null, nextAction: null,
            permittedActions: ["inspect_run"], predecessorRunId: null, successorRunId: continued ? "failed-bootstrap" : null,
          },
        },
        {
          runId: "failed-bootstrap", runtimeMode: "legacy", status: "failed", errorCode: "setup_failed",
          agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
          createdAt: "2026-08-25T18:01:00.000Z", startedAt: "2026-08-25T18:01:00.000Z",
          finishedAt: "2026-08-25T18:01:02.000Z",
        },
      ],
    });
    const retryButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="task-chat-run-failed-try-again"]'));
    if (!continued) {
      expect(retryButtons).toHaveLength(0);
      return;
    }
    expect(retryButtons.length).toBeGreaterThan(0);
    flushSync(() => retryButtons.at(-1)!.click());
    await Promise.resolve();
    expect(onRetryFailedRun).toHaveBeenCalledExactlyOnceWith("failed-bootstrap");
  });

  it.each([false, true])("never offers the old quarantined run as Try again after continuation: %s", continued => {
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      onRetryFailedRun: vi.fn(),
      linkedRuns: [{
        runId: "quarantined", runtimeMode: "native", status: "failed", errorCode: "native_session_cleanup_quarantined",
        agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z", finishedAt: "2026-08-25T18:00:02.000Z",
        ...(continued ? { execution: { phase: "completed" as const, label: "Continued in another run", cause: "native_session_cleanup_quarantined",
          lastConfirmedActivityAt: null, retryAt: null, attempt: 2, maxAttempts: 3, recoveryOwner: null, nextAction: null,
          permittedActions: ["inspect_run" as const], predecessorRunId: null, successorRunId: "fresh-run" } } : {}),
      }],
    });
    expect(container.textContent?.includes("Run failed")).toBe(!continued);
    expect(container.querySelector('[data-testid="task-chat-run-failed-try-again"]')).toBeNull();
  });

  it("explains a full sandbox disk without exposing its error code", async () => {
    renderThread({
      comments: [], onAdd: async () => {}, issueStatus: "blocked", onRetryFailedRun: vi.fn(),
      linkedRuns: [{
        runId: "native-disk-full", runtimeMode: "native", status: "failed", errorCode: "sandbox_disk_full",
        agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z", finishedAt: "2026-08-25T18:00:02.000Z",
      }],
    });
    const marker = container.querySelector('[data-testid="task-chat-collapsible-marker"]');
    expect(marker?.textContent).toContain("Disk full");
    flushSync(() => marker!.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click());
    const details = container.querySelector('[data-testid="task-chat-collapsible-marker-details"]');
    expect(details?.textContent).toContain("Ask the agent to use less disk space");
    expect(details?.textContent).not.toContain("sandbox_disk_full");
  });

  it("explains a full sandbox disk beside the task's interruption without a second Retry", async () => {
    renderThread({
      comments: [], onAdd: async () => {}, issueStatus: "blocked", onRetryFailedRun: vi.fn(),
      interruption: { intentId: null, responsibility: "system", state: "failed", nextRetryAt: null, canRetry: true,
        userAction: null, sourceRunIds: ["native-disk-full"], observedRunId: "native-disk-full" },
      linkedRuns: [{
        runId: "native-disk-full", runtimeMode: "native", status: "failed", errorCode: "sandbox_disk_full",
        agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z", finishedAt: "2026-08-25T18:00:02.000Z",
      }],
    });
    const marker = container.querySelector('[data-testid="task-chat-collapsible-marker"]');
    expect(marker?.textContent).toContain("Disk full");
    flushSync(() => marker!.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click());
    expect(container.querySelector('[data-testid="task-chat-collapsible-marker-details"]')?.textContent)
      .toContain("Ask the agent to use less disk space");
    expect(container.querySelector('[data-testid="task-chat-run-failed-try-again"]')).toBeNull();
  });

  it("explains a native provider usage limit without exposing its error code", async () => {
    const onRetryFailedRun = vi.fn();
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "blocked",
      onRetryFailedRun: onRetryFailedRun,
      linkedRuns: [
        {
          runId: "native-usage-limit",
          runtimeMode: "native",
          status: "failed",
          errorCode: "native_provider_usage_limit",
          agentId: "agent-1",
          agentName: "Runner",
          adapterType: "paperclip_runner",
          createdAt: "2026-08-25T18:00:00.000Z",
          startedAt: "2026-08-25T18:00:00.000Z",
          finishedAt: "2026-08-25T18:00:02.000Z",
        },
      ],
    });

    const marker = container.querySelector(
      '[data-testid="task-chat-collapsible-marker"]',
    );
    expect(marker?.textContent).toContain("Usage limit reached");
    expect(marker?.textContent).not.toContain("Run failed");
    const disclosure = marker?.querySelector<HTMLButtonElement>(
      'button[aria-expanded="false"]',
    );
    expect(disclosure).not.toBeNull();
    flushSync(() => disclosure!.click());
    const details = container.querySelector(
      '[data-testid="task-chat-collapsible-marker-details"]',
    );
    expect(details?.textContent).toContain(
      "The model provider has reached its current usage limit. Try again after the limit resets.",
    );
    expect(details?.textContent).not.toContain("native_provider_usage_limit");
    const retry = container.querySelector<HTMLButtonElement>(
      '[data-testid="task-chat-run-failed-try-again"]',
    );
    expect(retry).not.toBeNull();
    flushSync(() => retry!.click());
    await Promise.resolve();
    expect(onRetryFailedRun).toHaveBeenCalledWith("native-usage-limit");
  });

  it("explains a legacy run prevented from starting by a reconciliation hold", () => {
    renderThread({
      comments: [],
      onAdd: async () => {},
      linkedRuns: [{
        runId: "blocked-legacy", runtimeMode: "legacy", status: "cancelled",
        errorCode: "execution_reconciliation_required", agentId: "agent-1", agentName: "Runner",
        adapterType: "claude_local", createdAt: "2026-08-25T18:00:00.000Z",
        startedAt: null, finishedAt: "2026-08-25T18:00:00.012Z",
      }],
    });
    expect(container.textContent).toContain("Waiting to resume");
    expect(container.textContent).not.toContain("No user-facing response");
    expect(container.textContent).not.toContain("Run completed");
    expect(container.querySelector(".text-destructive")).toBeNull();
  });

  it.each(["legacy", "native"] as const)("groups repeated %s pre-start holds without hiding executed work", (runtimeMode) => {
    const heldRun = (id: string, recoveryActionId: string, startedAt: string | null = null) => ({
      runId: id, runtimeMode, status: "cancelled", errorCode: "execution_reconciliation_required",
      agentId: "agent-1", adapterType: runtimeMode === "native" ? "paperclip_runner" : "claude_local",
      createdAt: "2026-09-10T18:00:00.000Z", finishedAt: "2026-09-10T18:00:01.000Z", startedAt,
      resultJson: { executionWait: { recoveryActionId } },
    });
    renderThread({
      comments: [],
      onAdd: async () => {},
      linkedRuns: [
      ...Array.from({ length: 100 }, (_, i) => heldRun(`wait-${i}`, "hold-1")),
      heldRun("ran", "hold-1", "2026-09-10T18:00:00.500Z"),
      heldRun("new-hold", "hold-2"),
      heldRun("same-new-hold", "hold-2"),
    ],
    });
    expect(container.textContent?.match(/Waiting to resume/g)).toHaveLength(2);
    expect(container.textContent).not.toContain("Couldn't start");
    expect(container.textContent).toContain(runtimeMode === "native" ? "Run cancelled" : "Stopped");
  });

  it("shows cancellation after native progress without offering a retry", () => {
    nativeTranscriptState.transcriptByRun.set("native-cancelled", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Work was in progress.", "progress"),
    ]);

    renderThread({
      comments: [],
      onAdd: async () => {},
      linkedRuns: [
        {
          runId: "native-cancelled",
          runtimeMode: "native",
          status: "cancelled",
          agentId: "agent-1",
          agentName: "Runner",
          adapterType: "paperclip_runner",
          createdAt: "2026-08-25T17:59:39.000Z",
          startedAt: "2026-08-25T18:00:00.000Z",
          finishedAt: "2026-08-25T18:00:02.000Z",
        },
      ],
    });

    expect(container.textContent).toContain("Work was in progress.");
    expect(container.querySelector('[data-testid="task-chat-turn-summary"]')?.textContent).toContain("Stopped after 2s");
    expect(container.querySelector('[data-testid="task-chat-collapsible-marker"] button')?.classList).toContain("text-muted-foreground");
    expect(container.querySelector('[data-testid="task-chat-collapsible-marker"] .text-destructive')).toBeNull();
    expect(
      container.querySelector('[data-testid="task-chat-collapsible-marker"]')
        ?.textContent,
    ).toContain("Run cancelled");
    expect(
      container.querySelector('[data-testid="task-chat-run-failed-try-again"]'),
    ).toBeNull();
  });

  it.each([
    ["failed", "Run failed"],
    ["timed_out", "Run timed out"],
    ["cancelled", "Run cancelled"],
    ["interrupted", "Run interrupted"],
  ] as const)(
    "does not claim a native %s run returned no answer when its final response is visible",
    (status, expectedLabel) => {
      nativeTranscriptState.transcriptByRun.set(`native-${status}`, [
        {
          kind: "assistant",
          ts: "2026-08-25T18:00:01.000Z",
          text: `Final response before ${status}.`,
          channel: "final",
        },
      ]);

      renderThread({
        comments: [],
        onAdd: async () => {},
        linkedRuns: [
            {
              runId: `native-${status}`,
              runtimeMode: "native",
              status,
              errorCode: `native_${status}`,
              agentId: "agent-1",
              agentName: "Runner",
              adapterType: "paperclip_runner",
              createdAt: "2026-08-25T18:00:00.000Z",
              startedAt: "2026-08-25T18:00:00.000Z",
              finishedAt: "2026-08-25T18:00:02.000Z",
            },
          ],
      });

      const finalResponses = container.querySelectorAll(
        '[data-testid="task-chat-final-response"]',
      );
      expect(finalResponses).toHaveLength(1);
      expect(finalResponses[0]?.textContent).toContain(
        `Final response before ${status}.`,
      );

      const marker = container.querySelector(
        '[data-testid="task-chat-collapsible-marker"]',
      );
      expect(marker?.textContent).toContain(expectedLabel);
      const markerToggle = marker?.querySelector<HTMLButtonElement>(
        'button[aria-expanded="false"]',
      );
      expect(markerToggle).not.toBeNull();
      flushSync(() => markerToggle!.click());

      const detail = container.querySelector(
        '[data-testid="task-chat-collapsible-marker-details"]',
      );
      expect(detail?.textContent).toContain("after returning a final response");
      expect(detail?.textContent).not.toContain("before returning an answer");
      expect(container.textContent).not.toContain(
        "The runner returned no user-facing response.",
      );
    },
  );

  it("shows an actionable approval-required reason for a stopped native run", () => {
    renderThread({
      comments: [],
      onAdd: async () => {},
      linkedRuns: [{
        runId: "approval-required", runtimeMode: "native", status: "failed",
        errorCode: "native_provider_approval_required",
        agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
        startedAt: "2026-09-14T15:00:00.000Z", createdAt: "2026-09-14T15:00:00.000Z",
        finishedAt: "2026-09-14T15:00:02.000Z",
      }],
    });
    const marker = container.querySelector('[data-testid="task-chat-collapsible-marker"]');
    expect(marker?.textContent).toContain("Approval required");
    flushSync(() => marker!.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click());
    expect(container.textContent).toContain("Review the operation and update the agent's permission setting before retrying");
    expect(container.textContent).not.toContain("The runner stopped");
  });

  it.each([
    "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
    "The selected model is not supported by the current ChatGPT connection. Choose a supported model or a compatible AI connection.",
  ])("promotes a rejected model above the runner's generated failure response: %s", (error) => {
    nativeTranscriptState.transcriptByRun.set("model-rejected", [{
      kind: "run_result", ts: "2026-08-25T18:00:01.000Z",
      summary: "The Codex run failed before it completed.",
      disposition: "needs_review", objectiveSatisfied: false, verification: [],
      remainingWork: [], blocker: null, artifacts: [],
    }]);
    renderThread({
      comments: [],
      onAdd: async () => {},
      interruption: { intentId: null, responsibility: "user", state: "waiting_for_user", nextRetryAt: null,
        canRetry: false, userAction: "choose_model", sourceRunIds: ["model-rejected"], observedRunId: "model-rejected" },
      linkedRuns: [{
        runId: "model-rejected", runtimeMode: "native", status: "failed",
        errorCode: "native_provider_model_rejected",
        error,
        agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z",
        finishedAt: "2026-08-25T18:00:02.000Z",
      }],
    });
    const marker = container.querySelector('[data-testid="task-chat-collapsible-marker"]');
    expect(marker?.textContent).toContain("Model unavailable");
    flushSync(() => marker!.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click());
    expect(container.textContent).toContain(error);
    expect(container.textContent).toContain("clear the task's model override, then retry");
    expect(container.textContent).not.toContain("after returning a final response");
  });

  it("offers Try again on a model-unavailable failure and retries that run", async () => {
    const onRetryFailedRun = vi.fn();
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "blocked",
      onRetryFailedRun,
      interruption: { intentId: null, responsibility: "user", state: "waiting_for_user", nextRetryAt: null,
        canRetry: false, userAction: "choose_model", rejectedModel: "openrouter/missing", sourceRunIds: ["model-rejected"], observedRunId: "model-rejected" },
      linkedRuns: [{
        runId: "model-rejected", runtimeMode: "native", status: "failed",
        errorCode: "native_provider_model_rejected",
        error: "The selected model is not available.",
        agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z",
        finishedAt: "2026-08-25T18:00:02.000Z",
      }],
    });
    const marker = container.querySelector('[data-testid="task-chat-collapsible-marker"]');
    expect(marker?.textContent).toContain("Model unavailable");
    const retry = marker?.querySelector<HTMLButtonElement>('[data-testid="task-chat-run-failed-try-again"]');
    expect(retry).not.toBeNull();
    flushSync(() => retry!.click());
    await Promise.resolve();
    expect(onRetryFailedRun).toHaveBeenCalledWith("model-rejected");
  });

  it("names the rejected model id that the task interruption carries", () => {
    renderThread({
      comments: [],
      onAdd: async () => {},
      interruption: { intentId: null, responsibility: "user", state: "waiting_for_user", nextRetryAt: null,
        canRetry: false, userAction: "choose_model", rejectedModel: "chaos-missing-model-1234", sourceRunIds: ["model-missing"], observedRunId: "model-missing" },
      linkedRuns: [{
        runId: "model-missing", runtimeMode: "native", status: "failed",
        errorCode: "native_provider_model_rejected",
        error: "The selected model is not available through the current AI connection. Choose a supported model or a compatible AI connection.",
        agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z",
        finishedAt: "2026-08-25T18:00:02.000Z",
      }],
    });
    const marker = container.querySelector('[data-testid="task-chat-collapsible-marker"]');
    expect(marker?.textContent).toContain("Model unavailable");
    flushSync(() => marker!.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click());
    expect(container.textContent).toContain('The provider rejected the model "chaos-missing-model-1234".');
    expect(container.textContent).toContain("Choose a supported model");
  });

  it("keeps workspace contention out of the conversation's cancellation markers", () => {
    renderThread({
      comments: [],
      onAdd: async () => {},
      linkedRuns: [{
        runId: "workspace-wait", runtimeMode: "native", status: "cancelled", errorCode: "workspace_busy",
        agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner", startedAt: null,
        createdAt: "2026-09-12T18:00:00.000Z", finishedAt: "2026-09-12T18:00:01.000Z",
      }],
    });
    expect(container.textContent).not.toContain("Run cancelled");
    expect(container.textContent).not.toContain("Run failed");
    expect(container.textContent).not.toContain("before returning an answer");
  });

  it("does not render an empty response notice for a conversation reset", () => {
    renderThread({
      comments: [],
      onAdd: async () => {},
      linkedRuns: [{
        runId: "chat-reset", status: "succeeded", startedAt: null, resultJson: { conversationReset: true },
        agentId: "agent-1", agentName: "Claude", adapterType: "claude_local",
        createdAt: "2026-09-11T18:00:00.000Z", finishedAt: "2026-09-11T18:00:01.000Z",
      }],
    });
    expect(container.textContent).not.toContain("The runner returned no user-facing response.");
    expect(container.textContent).not.toContain("Run completed");
  });

  it.each([
    ["legacy", "issue_not_in_progress"],
    ["native", "issue_not_in_progress"],
    ["legacy", "issue_terminal_status"],
    ["native", "issue_terminal_status"],
  ] as const)(
    "hides a redundant cancelled continuation (%s, %s)",
    (runtimeMode, errorCode) => {
      renderThread({
        comments: [],
        onAdd: async () => {},
        linkedRuns: [
          {
            runId: "connection-continuation-skipped",
            runtimeMode,
            status: "cancelled",
            errorCode,
            startedAt: null,
            agentId: "agent-1",
            agentName: "Runner",
            adapterType: "paperclip_runner",
            createdAt: "2026-09-07T18:00:00.000Z",
            finishedAt: "2026-09-07T18:00:01.000Z",
          },
        ],
      });
      expect(container.textContent).not.toContain(
        "The runner returned no user-facing response.",
      );
      expect(container.textContent).not.toContain("Run completed");
      expect(container.textContent).not.toContain("Couldn't start");
      expect(container.textContent).not.toContain("Run cancelled");
      expect(container.textContent).not.toContain("before returning an answer");
    },
  );

  it.each(["legacy", "native"] as const)(
    "hides a superseded chat completion turn (%s)",
    (runtimeMode) => {
      renderThread({
        comments: [],
        onAdd: async () => {},
        linkedRuns: [
          {
            runId: "superseded-completion-turn",
            runtimeMode,
            status: "cancelled",
            errorCode: "chat_completion_superseded",
            startedAt: "2026-09-07T18:00:00.500Z",
            agentId: "agent-1",
            agentName: "Runner",
            adapterType: "paperclip_runner",
            createdAt: "2026-09-07T18:00:00.000Z",
            finishedAt: "2026-09-07T18:00:01.000Z",
          },
        ],
      });
      expect(container.textContent).not.toContain("retry this message");
      expect(container.textContent).not.toContain("Run cancelled");
      expect(container.textContent).not.toContain("Stopped");
    },
  );

  it.each(["legacy", "native"] as const)(
    "keeps a cancellation visible when the %s run had already started",
    (runtimeMode) => {
      renderThread({
        comments: [],
        onAdd: async () => {},
        linkedRuns: [
          {
            runId: "started-cancellation",
            runtimeMode,
            status: "cancelled",
            errorCode: "issue_terminal_status",
            agentId: "agent-1",
            agentName: "Runner",
            adapterType: "paperclip_runner",
            createdAt: "2026-09-07T18:00:00.000Z",
            startedAt: "2026-09-07T18:00:00.500Z",
            finishedAt: "2026-09-07T18:00:01.000Z",
          },
        ],
      });
      expect(container.textContent).toContain(
        runtimeMode === "native" ? "Run cancelled" : "Stopped",
      );
    },
  );

  it("shows a refused /swarm in its own plain words, without its code or a Retry", () => {
    const plain = "Swarm is not available with Gemini 4 Neon (Low) yet, so nothing was changed: choose another model for this agent, such as Gemini 4 Argon, and send /swarm again.";
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "blocked",
      onRetryFailedRun: vi.fn(),
      linkedRuns: [{
        runId: "swarm-refused", runtimeMode: "native", status: "failed", errorCode: "antigravity_swarm_unavailable", error: plain,
        resultJson: { providerFailure: { provider: "antigravity", retryability: "requires_action" } },
        agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
        createdAt: "2026-11-24T18:00:00.000Z", startedAt: "2026-11-24T18:00:00.000Z", finishedAt: "2026-11-24T18:00:08.000Z",
      }],
    } as Parameters<typeof renderThread>[0]);
    const marker = container.querySelector('[data-testid="task-chat-collapsible-marker"]');
    expect(marker?.textContent).toContain("Swarm did not start");
    flushSync(() => marker!.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click());
    const details = container.querySelector('[data-testid="task-chat-collapsible-marker-details"]')?.textContent ?? "";
    expect(details).toContain(plain);
    expect(container.textContent).not.toMatch(/antigravity_swarm_unavailable|The runner stopped/);
    expect(container.textContent).not.toMatch(/Try again|Retry/);
  });

  it("keeps Retry for a swarm that ran and failed, as the server does", async () => {
    const plain = "The swarm ended without doing any work. Send /swarm again to retry.";
    const onRetryFailedRun = vi.fn();
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "blocked",
      onRetryFailedRun,
      linkedRuns: [{
        runId: "swarm-no-result", runtimeMode: "native", status: "failed", errorCode: "antigravity_swarm_unavailable", error: plain,
        resultJson: { providerFailure: { provider: "antigravity", retryability: "unknown" } },
        agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
        createdAt: "2026-11-24T18:00:00.000Z", startedAt: "2026-11-24T18:00:00.000Z", finishedAt: "2026-11-24T18:00:08.000Z",
      }],
    } as Parameters<typeof renderThread>[0]);
    expect(container.textContent).toContain("Swarm did not finish");
    const button = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-run-failed-try-again"]');
    expect(button).not.toBeNull();
    flushSync(() => button!.click());
    await Promise.resolve();
    expect(onRetryFailedRun).toHaveBeenCalledExactlyOnceWith("swarm-no-result");
  });

  it("does not treat a progress comment as the final response of a failed native run", () => {
    nativeTranscriptState.transcriptByRun.set("native-progress-failed", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Still working through the provider request.", "progress"),
    ]);

    renderThread({
      comments: [
        {
          id: "progress-comment",
          companyId: "company-1",
          issueId: "issue-1",
          authorType: "agent",
          authorAgentId: "agent-1",
          authorUserId: null,
          body: "Progress checkpoint only.",
          presentation: null,
          metadata: null,
          runId: "native-progress-failed",
          createdAt: new Date("2026-08-25T18:00:01.500Z"),
          updatedAt: new Date("2026-08-25T18:00:01.500Z"),
        },
      ],
      onAdd: async () => {},
      linkedRuns: [
        {
          runId: "native-progress-failed",
          runtimeMode: "native",
          status: "failed",
          errorCode: "provider_transport_failed",
          agentId: "agent-1",
          agentName: "Runner",
          adapterType: "paperclip_runner",
          createdAt: "2026-08-25T18:00:00.000Z",
          startedAt: "2026-08-25T18:00:00.000Z",
          finishedAt: "2026-08-25T18:00:02.000Z",
          resultJson: {
            presentationDecision: {
              schema: "paperclip.run_presentation_decision.v1",
              chosenSource: "none",
              commentId: null,
            },
          },
        },
      ],
    });

    const marker = container.querySelector(
      '[data-testid="task-chat-collapsible-marker"]',
    );
    const markerToggle = marker?.querySelector<HTMLButtonElement>(
      'button[aria-expanded="false"]',
    );
    expect(markerToggle).not.toBeNull();
    flushSync(() => markerToggle!.click());
    expect(
      container.querySelector(
        '[data-testid="task-chat-collapsible-marker-details"]',
      )?.textContent,
    ).toContain("The runner stopped (provider_transport_failed).");
    expect(
      container.querySelector('[data-testid="task-chat-final-response"]'),
    ).toBeNull();
  });

  it("does not repeat progress when the persisted completion comment owns the same text", () => {
    const repeated = "BASELINE-DONE";
    nativeTranscriptState.transcriptByRun.set("native-repeated-final", [
      assistantEntry("2026-08-25T18:00:01.000Z", repeated, "progress"),
      assistantEntry("2026-08-25T18:00:02.000Z", repeated, "final"),
    ]);

    renderThread({
      comments: [
        {
          id: "native-repeated-final-comment",
          companyId: "company-1",
          issueId: "issue-1",
          authorType: "agent",
          authorAgentId: "agent-1",
          authorUserId: null,
          body: repeated,
          presentation: null,
          metadata: null,
          runId: "native-repeated-final",
          createdAt: new Date("2026-08-25T18:00:03.000Z"),
          updatedAt: new Date("2026-08-25T18:00:03.000Z"),
        },
      ],
      onAdd: async () => {},
      linkedRuns: [
        {
          runId: "native-repeated-final",
          runtimeMode: "native",
          status: "succeeded",
          agentId: "agent-1",
          agentName: "Runner",
          adapterType: "paperclip_runner",
          createdAt: "2026-08-25T18:00:00.000Z",
          startedAt: "2026-08-25T18:00:00.000Z",
          finishedAt: "2026-08-25T18:00:03.000Z",
          resultJson: {
            presentationDecision: {
              schema: "paperclip.run_presentation_decision.v1",
              chosenSource: "final_agent_message",
              commentId: "native-repeated-final-comment",
            },
          },
        },
      ],
    });

    expect(container.textContent?.split(repeated)).toHaveLength(2);
    expect(
      Array.from(
        container.querySelectorAll(
          '[data-testid="task-chat-phase-interstitial"]',
        ),
      ).some((element) => element.textContent?.includes(repeated)),
    ).toBe(false);
    expect(
      container.querySelector('[data-testid="task-chat-agent-bubble"]')
        ?.textContent,
    ).toContain(repeated);
  });

  it("removes only the final repeated progress across steering segments", () => {
    const repeated = "SAME-BEFORE-AND-AFTER";
    nativeTranscriptState.transcriptByRun.set("native-steered-repetition", [
      assistantEntry("2026-08-25T18:00:01.000Z", repeated, "progress"),
      assistantEntry("2026-08-25T18:00:03.000Z", repeated, "progress"),
      assistantEntry("2026-08-25T18:00:04.000Z", repeated, "final"),
    ]);

    renderThread({
      comments: [
        {
          id: "steering-comment",
          companyId: "company-1",
          issueId: "issue-1",
          authorType: "user",
          authorAgentId: null,
          authorUserId: "user-1",
          body: "Steer this run.",
          presentation: null,
          metadata: null,
          runId: null,
          followUpRequested: true,
          consumedByRunId: "native-steered-repetition",
          steeredIntoRunId: "native-steered-repetition",
          conversationAnchorAt: new Date("2026-08-25T18:00:02.000Z"),
          createdAt: new Date("2026-08-25T17:59:32.000Z"),
          updatedAt: new Date("2026-08-25T18:00:02.000Z"),
        },
        {
          id: "native-steered-repetition-final",
          companyId: "company-1",
          issueId: "issue-1",
          authorType: "agent",
          authorAgentId: "agent-1",
          authorUserId: null,
          body: repeated,
          presentation: null,
          metadata: null,
          runId: "native-steered-repetition",
          createdAt: new Date("2026-08-25T18:00:05.000Z"),
          updatedAt: new Date("2026-08-25T18:00:05.000Z"),
        },
      ],
      onAdd: async () => {},
      linkedRuns: [
        {
          runId: "native-steered-repetition",
          runtimeMode: "native",
          status: "succeeded",
          agentId: "agent-1",
          agentName: "Runner",
          adapterType: "paperclip_runner",
          createdAt: "2026-08-25T18:00:00.000Z",
          startedAt: "2026-08-25T18:00:00.000Z",
          finishedAt: "2026-08-25T18:00:05.000Z",
          resultJson: {
            presentationDecision: {
              schema: "paperclip.run_presentation_decision.v1",
              chosenSource: "final_agent_message",
              commentId: "native-steered-repetition-final",
            },
          },
        },
      ],
    });

    const matchingPhases = Array.from(
      container.querySelectorAll(
        '[data-testid="task-chat-phase-interstitial"]',
      ),
    ).filter((element) => element.textContent?.includes(repeated));
    expect(matchingPhases).toHaveLength(1);
    expect(
      container.querySelector('[data-testid="task-chat-agent-bubble"]')
        ?.textContent,
    ).toContain(repeated);
    expect(container.textContent).toContain(
      new Date("2026-08-25T17:59:32.000Z").toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
    );
    const turnHeaders = Array.from(
      container.querySelectorAll('[data-testid="task-chat-turn-summary"]'),
    );
    expect(turnHeaders).toHaveLength(2);
    expect(turnHeaders[0]?.textContent).not.toContain(
      "Continued after steering",
    );
    expect(turnHeaders[1]?.textContent).toContain(
      "Continued after steering",
    );
  });

  it("keeps an answer to a steered message visible when the run ends, and folds only the work", async () => {
    const runId = "native-steered-answer";
    const command = (ts: string, toolUseId: string) => [
      { kind: "tool_call", ts, name: "command_execution", toolUseId, input: { command: `sleep-${toolUseId}` } },
      { kind: "tool_result", ts, toolUseId, content: "", isError: false },
    ];
    nativeTranscriptState.transcriptByRun.set(runId, [
      assistantEntry("2026-08-25T18:00:01.000Z", "Starting.", "progress"),
      ...command("2026-08-25T18:00:03.000Z", "one"),
      assistantEntry("2026-08-25T18:00:04.000Z", "17 times 3 is 51.", "progress"),
      ...command("2026-08-25T18:00:05.000Z", "two"),
      assistantEntry("2026-08-25T18:00:06.000Z", "All done.", "final"),
    ]);
    const comment = { companyId: "company-1", issueId: "issue-1", presentation: null, metadata: null };
    renderThread({
      comments: [
        { ...comment, id: "steered-question", authorType: "user", authorAgentId: null, authorUserId: "user-1", body: "What is 17 times 3?",
          runId: null, consumedByRunId: runId, steeredIntoRunId: runId, conversationAnchorAt: new Date("2026-08-25T18:00:02.000Z"),
          createdAt: new Date("2026-08-25T18:00:02.000Z"), updatedAt: new Date("2026-08-25T18:00:02.000Z") },
        { ...comment, id: "steered-final", authorType: "agent", authorAgentId: "agent-1", authorUserId: null, body: "All done.",
          runId, createdAt: new Date("2026-08-25T18:00:07.000Z"), updatedAt: new Date("2026-08-25T18:00:07.000Z") },
      ],
      onAdd: async () => {},
      linkedRuns: [{ runId, runtimeMode: "native", status: "succeeded", agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
        createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z", finishedAt: "2026-08-25T18:00:07.000Z",
        resultJson: { presentationDecision: { schema: "paperclip.run_presentation_decision.v1", chosenSource: "final_agent_message", commentId: "steered-final" } } }],
    });
    const fold = [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find(button => button.textContent?.includes("Ran"))!;
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).toContain("17 times 3 is 51.");
    expect(container.querySelector('[aria-label="Activity history"]')).toBeNull();
    await act(async () => fold.click());
    expect(container.querySelectorAll('[aria-label="Activity history"]')).toHaveLength(2);
    expect(container.textContent!.split("17 times 3 is 51.")).toHaveLength(2);
  });

  it("keeps a pending native permission answerable after same-turn steering", async () => {
    const runId = "native-pending-steered";
    nativeTranscriptState.transcriptByRun.set(runId, [
      { kind: "runtime_request", ts: "2026-08-25T18:00:01.000Z", requestId: "permission-1",
        requestKind: "permission_approval", turnId: "provider-turn-1", requestType: "permission", status: "pending",
        prompt: "Pi write", choices: [{ key: "decline", label: "Deny" }], fields: [] },
      assistantEntry("2026-08-25T18:00:03.000Z", "Steering acknowledged.", "progress"),
    ]);
    const resolve = vi.spyOn(heartbeatsApi, "resolveRuntimeRequest").mockResolvedValue({} as never);
    renderThread({
      comments: [{
        id: "pending-steering-comment", companyId: "company-1", issueId: "issue-1", authorType: "user",
        authorAgentId: null, authorUserId: "user-1", body: "Change course.", presentation: null, metadata: null,
        runId: null, consumedByRunId: runId, steeredIntoRunId: runId,
        conversationAnchorAt: new Date("2026-08-25T18:00:02.000Z"),
        createdAt: new Date("2026-08-25T18:00:02.000Z"), updatedAt: new Date("2026-08-25T18:00:02.000Z"),
      }],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: {
        id: runId, runtimeMode: "native", status: "running", invocationSource: "issue", triggerDetail: null,
        startedAt: "2026-08-25T18:00:00.000Z", finishedAt: null, createdAt: "2026-08-25T18:00:00.000Z",
        agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
      },
    });
    const deny = await vi.waitFor(() => {
      const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter(button => button.textContent === "Deny");
      expect(buttons).toHaveLength(1);
      return buttons;
    });
    expect(deny[0].disabled).toBe(false);
    expect(container.textContent).not.toContain("Cancelled");
    await act(async () => deny[0].click());
    expect(resolve).toHaveBeenCalledWith({ runId, requestId: "permission-1", turnId: "provider-turn-1",
      requestKind: "permission_approval", resolution: { action: "decline" } });
  });

  it("dismisses a runtime permission without resolving it and retains the feed action after reload", async () => {
    const runId = "dismissed-native-permission";
    nativeTranscriptState.transcriptByRun.set(runId, [
      { kind: "runtime_request", ts: "2026-08-25T18:00:01.000Z", requestId: "permission-1",
        requestKind: "permission_approval", turnId: "provider-turn-1", requestType: "permission", status: "pending",
        prompt: "Pi write", choices: [{ key: "decline", label: "Deny" }], fields: [] },
    ]);
    const resolve = vi.spyOn(heartbeatsApi, "resolveRuntimeRequest").mockResolvedValue({} as never);
    const show = () => renderThread({
      issueId: "issue-1", currentUserId: "user-board", comments: [], onAdd: async () => {}, issueStatus: "in_progress",
      activeRun: { id: runId, runtimeMode: "native", status: "running", invocationSource: "issue", triggerDetail: null,
        startedAt: "2026-08-25T18:00:00.000Z", finishedAt: null, createdAt: "2026-08-25T18:00:00.000Z",
        agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner" },
    });
    show();
    const takeover = () => container.querySelector('[data-testid="task-chat-composer-takeover"]');
    await act(async () => takeover()!.querySelector<HTMLButtonElement>('[aria-label^="Dismiss "]')!.click());
    expect(resolve).not.toHaveBeenCalled();
    expect(takeover()).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-pending-input-indicator"]')).toBeNull();
    flushSync(() => root!.unmount());
    root = createRoot(container);
    show();
    expect(takeover()).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-pending-input-indicator"]')).toBeNull();
    await act(async () => {
      const details = container.querySelector<HTMLDetailsElement>('[data-testid="task-chat-pending-runtime-request"]')!;
      details.open = true;
      details.dispatchEvent(new Event("toggle", { bubbles: true }));
    });
    const deny = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent === "Deny");
    expect(deny).toBeDefined();
    await act(async () => deny!.click());
    expect(resolve).toHaveBeenCalledWith({ runId, requestId: "permission-1", turnId: "provider-turn-1",
      requestKind: "permission_approval", resolution: { action: "decline" } });
  });

  it.each([["live", "unknown"], ["live", "final"], ["settled", "progress"], ["settled", "unknown"], ["settled", "final"]] as const)(
    "keeps a %s %s message whole above the message that joined while it was written", (phase, channel) => {
      const runId = `story-${phase}-${channel}`;
      const live = phase === "live";
      const story = { itemId: "story" };
      nativeTranscriptState.transcriptByRun.set(runId, [
        ...(live
          ? [{ ...assistantEntry("2026-08-25T18:00:01.000Z", "The keeper lit ", channel), ...story, delta: true },
            { ...assistantEntry("2026-08-25T18:00:03.000Z", "the lamp.", channel), ...story, delta: true }]
          : [{ ...assistantEntry("2026-08-25T18:00:03.000Z", "The keeper lit the lamp.", channel), ...story, startedTs: "2026-08-25T18:00:01.000Z" }]),
        ...(live ? [] : [{ ...assistantEntry("2026-08-25T18:00:04.000Z", "Marisol it is.", "final"), itemId: "reply" }]),
      ]);
      const comment = { companyId: "company-1", issueId: "issue-1", authorAgentId: null, authorUserId: null, presentation: null, metadata: null };
      renderThread({
        comments: [
          { ...comment, id: "joined", authorType: "user", authorUserId: "user-1", body: "Name her Marisol.", runId: null,
            consumedByRunId: runId, steeredIntoRunId: runId, conversationAnchorAt: new Date("2026-08-25T18:00:02.000Z"),
            createdAt: new Date("2026-08-25T18:00:02.000Z"), updatedAt: new Date("2026-08-25T18:00:02.000Z") },
          ...(live ? [] : [{ ...comment, id: "saved-reply", authorType: "agent" as const, authorAgentId: "agent-1", body: "Marisol it is.", runId,
            createdAt: new Date("2026-08-25T18:00:05.000Z"), updatedAt: new Date("2026-08-25T18:00:05.000Z") }]),
        ],
        onAdd: async () => {},
        ...(live
          ? { issueStatus: "in_progress", activeRun: { id: runId, runtimeMode: "native", status: "running", invocationSource: "issue",
            triggerDetail: null, startedAt: "2026-08-25T18:00:00.000Z", finishedAt: null, createdAt: "2026-08-25T18:00:00.000Z",
            agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner" } }
          : { linkedRuns: [{ runId, runtimeMode: "native", status: "succeeded", agentId: "agent-1", agentName: "Runner",
            adapterType: "paperclip_runner", createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z",
            finishedAt: "2026-08-25T18:00:05.000Z", resultJson: { presentationDecision: {
              schema: "paperclip.run_presentation_decision.v1", chosenSource: "final_agent_message", commentId: "saved-reply" } } }] }),
      });
      const text = container.textContent ?? "";
      expect(text.split("The keeper lit the lamp.")).toHaveLength(2);
      expect(text.indexOf("The keeper lit the lamp.")).toBeLessThan(text.indexOf("Name her Marisol."));
      if (!live) expect(text.indexOf("Marisol it is.")).toBeGreaterThan(text.indexOf("Name her Marisol."));
    });

  it("keeps the work before a steered message on screen while the finished run is loaded", () => {
    const runId = "steered-handover";
    nativeTranscriptState.transcriptByRun.set(runId, [
      { ...assistantEntry("2026-08-25T18:00:01.000Z", "The keeper lit the lamp.", "progress"), itemId: "story" },
      { ...assistantEntry("2026-08-25T18:00:04.000Z", "Marisol it is.", "final"), itemId: "reply" },
    ]);
    const run = { runtimeMode: "native" as const, invocationSource: "issue", triggerDetail: null, startedAt: "2026-08-25T18:00:00.000Z",
      createdAt: "2026-08-25T18:00:00.000Z", agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner" };
    const props = {
      issueId: "steered-handover", onAdd: async () => {}, issueStatus: "in_progress",
      comments: [{ ...createLongThreadComments()[0], id: "joined", body: "Name her Marisol.", consumedByRunId: runId,
        steeredIntoRunId: runId, conversationAnchorAt: new Date("2026-08-25T18:00:02.000Z") }],
    };
    const expectStoryAbove = () => {
      const text = container.textContent ?? "";
      expect(text.split("The keeper lit the lamp.")).toHaveLength(2);
      expect(text.split("Marisol it is.")).toHaveLength(2);
      expect(text.indexOf("The keeper lit the lamp.")).toBeLessThan(text.indexOf("Name her Marisol."));
      expect(text.indexOf("Marisol it is.")).toBeGreaterThan(text.indexOf("Name her Marisol."));
    };
    renderThread({ ...props, activeRun: { ...run, id: runId, status: "running", finishedAt: null } });
    expectStoryAbove();
    renderThread({ ...props, activeRun: null, liveRuns: [] });
    expectStoryAbove();
    renderThread({ ...props, activeRun: null, liveRuns: [], linkedRuns: [{ ...run, runId, status: "running", finishedAt: null }] });
    expectStoryAbove();
    renderThread({ ...props, activeRun: null, liveRuns: [],
      linkedRuns: [{ ...run, runId, status: "succeeded", finishedAt: "2026-08-25T18:00:05.000Z" }] });
    expectStoryAbove();
  });

  it.each(["outdated live run", "outdated run history"])("keeps the work before a steered message on screen with an %s", (outdated) => {
    const runId = "steered-outdated", nextRunId = "steered-next";
    nativeTranscriptState.transcriptByRun.set(runId, [
      { ...assistantEntry("2026-08-25T18:00:01.000Z", "The keeper lit the lamp.", "progress"), itemId: "story" },
      { ...assistantEntry("2026-08-25T18:00:04.000Z", "Marisol it is.", "progress"), itemId: "reply" },
      ...(outdated === "outdated run history" ? [{ kind: "run_terminal" as const, ts: "2026-08-25T18:00:05.000Z",
        turnState: "completed" as const, runState: "succeeded" as const, disposition: "done" as const }] : []),
    ]);
    const run = { runtimeMode: "native" as const, invocationSource: "issue", triggerDetail: null, startedAt: "2026-08-25T18:00:00.000Z",
      createdAt: "2026-08-25T18:00:00.000Z", agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner" };
    const listed = { ...run, runId, status: "running", finishedAt: null };
    renderThread({
      issueId: "steered-outdated", onAdd: async () => {}, issueStatus: "in_progress", linkedRuns: [listed],
      comments: [{ ...createLongThreadComments()[0], id: "joined", body: "Name her Marisol.", consumedByRunId: runId,
        steeredIntoRunId: runId, conversationAnchorAt: new Date("2026-08-25T18:00:02.000Z") }],
      activeRun: outdated === "outdated live run"
        ? { ...run, id: runId, runtimeMode: "legacy", status: "running", finishedAt: null }
        : { ...run, id: nextRunId, status: "running", finishedAt: null, createdAt: "2026-08-25T18:01:00.000Z", startedAt: "2026-08-25T18:01:00.000Z" },
    });
    const text = container.textContent ?? "";
    expect(text.split("The keeper lit the lamp.")).toHaveLength(2);
    expect(text.split("Marisol it is.")).toHaveLength(2);
    expect(text.indexOf("The keeper lit the lamp.")).toBeLessThan(text.indexOf("Name her Marisol."));
    expect(text.indexOf("Marisol it is.")).toBeGreaterThan(text.indexOf("Name her Marisol."));
  });

  it("keeps an earlier answer on screen while the run history still lists its run as running", () => {
    const issueId = "steered-stale-history", runId = "stale-first", nextRunId = "stale-next";
    nativeTranscriptState.transcriptByRun.set(runId, [
      { ...assistantEntry("2026-08-25T18:00:01.000Z", "The keeper lit the lamp.", "progress"), itemId: "story" },
      { ...assistantEntry("2026-08-25T18:00:04.000Z", "Marisol it is.", "progress"), itemId: "reply" },
      { kind: "run_terminal", ts: "2026-08-25T18:00:05.000Z", turnState: "completed", runState: "succeeded", disposition: "done" },
    ]);
    const run = { runtimeMode: "native" as const, invocationSource: "issue", triggerDetail: null, startedAt: "2026-08-25T18:00:00.000Z",
      createdAt: "2026-08-25T18:00:00.000Z", agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner" };
    const next = { ...run, createdAt: "2026-08-25T18:01:00.000Z", startedAt: "2026-08-25T18:01:00.000Z", status: "running", finishedAt: null };
    const props = {
      issueId, onAdd: async () => {}, issueStatus: "in_progress",
      linkedRuns: [{ ...run, runId, status: "running", finishedAt: null }],
      comments: [{ ...createLongThreadComments()[0], id: "joined", body: "Name her Marisol.", consumedByRunId: runId,
        steeredIntoRunId: runId, conversationAnchorAt: new Date("2026-08-25T18:00:02.000Z") }],
    };
    const expectAnswer = () => {
      const text = container.textContent ?? "";
      expect(text.split("The keeper lit the lamp.")).toHaveLength(2);
      expect(text.split("Marisol it is.")).toHaveLength(2);
    };
    renderThread({ ...props, activeRun: { ...next, id: nextRunId } });
    expectAnswer();
    renderThread({ ...props, activeRun: null, liveRuns: [] });
    expectAnswer();
    renderThread({ ...props, activeRun: null, liveRuns: [], linkedRuns: [...props.linkedRuns, { ...next, runId: nextRunId, status: "succeeded", finishedAt: "2026-08-25T18:01:05.000Z" }] });
    expectAnswer();
  });

  it("keeps an unfinished tool on screen when a steered run ends", () => {
    const runId = "steered-unfinished-tool";
    nativeTranscriptState.transcriptByRun.set(runId, [
      { kind: "tool_call", ts: "2026-08-25T18:00:01.000Z", name: "command_execution", toolUseId: "tool-1", input: { command: "light-the-lamp" } },
      { ...assistantEntry("2026-08-25T18:00:04.000Z", "Marisol it is.", "progress"), itemId: "reply" },
    ]);
    const props = {
      issueId: "steered-unfinished-tool", onAdd: async () => {}, issueStatus: "in_progress",
      comments: [{ ...createLongThreadComments()[0], id: "joined", body: "Name her Marisol.", consumedByRunId: runId,
        steeredIntoRunId: runId, conversationAnchorAt: new Date("2026-08-25T18:00:02.000Z") }],
    };
    renderThread({ ...props, activeRun: { id: runId, runtimeMode: "native", status: "running", invocationSource: "issue", triggerDetail: null,
      startedAt: "2026-08-25T18:00:00.000Z", finishedAt: null, createdAt: "2026-08-25T18:00:00.000Z",
      agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner" } });
    expect(container.textContent?.split("Ran commands")).toHaveLength(2);
    renderThread({ ...props, activeRun: null, liveRuns: [] });
    expect(container.textContent).toContain("Marisol it is.");
    expect(container.textContent?.split("Ran commands")).toHaveLength(2);
  });

  it("never removes a chat answer between its last word and the saved reply", () => {
    const runId = "native-chat-answer";
    const reply = "Got it: the new animal is a parrot.";
    const at = (second: number) => `2026-08-25T18:00:0${second}.000Z`;
    const comment = { companyId: "company-1", issueId: "issue-1", authorAgentId: null, authorUserId: null, presentation: null, metadata: null };
    const joined = { ...comment, id: "joined", authorType: "user" as const, authorUserId: "user-1", body: "Got it?", runId: null, consumedByRunId: runId,
      steeredIntoRunId: runId, conversationAnchorAt: new Date(at(2)), createdAt: new Date(at(2)), updatedAt: new Date(at(2)) };
    const saved = { ...comment, id: "saved", authorType: "agent" as const, authorAgentId: "agent-1", body: reply, runId, createdAt: new Date(at(7)), updatedAt: new Date(at(7)) };
    const nativeResult = { schema: "paperclip.run_result.v1", reportedWorkDisposition: "yielded", summary: reply,
      continuation: { kind: "response_wake", idempotencyKey: "chat-reply" } };
    const run = { runId, runtimeMode: "native" as const, agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
      createdAt: at(0), startedAt: at(0), finishedAt: at(6) };
    const streamed: TranscriptEntry = { ...assistantEntry(at(4), reply, "unknown"), itemId: "answer", delta: true } as TranscriptEntry;
    const completed: TranscriptEntry = { ...assistantEntry(at(5), reply, "final"), itemId: "answer", startedTs: at(4) } as TranscriptEntry;
    const accepted: TranscriptEntry = { kind: "run_result", ts: at(5), disposition: "yielded", summary: reply, objectiveSatisfied: false,
      verification: [], remainingWork: [], blocker: null, artifacts: [], summaryIsReply: true };
    const show = (entries: TranscriptEntry[], phase: "live" | "settling" | "saved") => {
      nativeTranscriptState.transcriptByRun.set(runId, entries);
      renderThread({
        comments: phase === "saved" ? [joined, saved] : [joined],
        conversationMode: true,
        onAdd: async () => {},
        issueStatus: "in_progress",
        activeRun: phase === "live" ? { ...run, id: runId, status: "running", invocationSource: "issue", triggerDetail: null, finishedAt: null } : null,
        linkedRuns: phase === "live" ? [] : [{ ...run, status: "succeeded", resultJson: { nativeResult, ...(phase === "saved" ? { presentationDecision: {
          schema: "paperclip.run_presentation_decision.v1", chosenSource: "final_agent_message", commentId: "saved" } } : {}) } }],
      });
      expect(container.textContent?.split(reply)).toHaveLength(2);
    };
    show([streamed], "live");
    show([completed], "live");
    show([streamed, accepted], "live");
    show([streamed, accepted], "settling");
    show([completed, accepted], "live");
    show([completed, accepted], "settling");
    show([completed, accepted], "saved");
  });

  it.each([[true, "final"], [false, "final"], [false, "unknown"]] as const)("keeps a streamed answer on screen until its late saved copy arrives (task finished=%s, channel=%s)", async (finished, channel) => {
    vi.useFakeTimers({ now: new Date("2026-08-25T18:00:00.000Z") });
    try {
      const runId = "native-late-answer", reply = "VEGA";
      const at = (second: number) => `2026-08-25T18:00:0${second}.000Z`;
      nativeTranscriptState.transcriptByRun.set(runId, [assistantEntry(at(2), reply, channel)]);
      const run = { runtimeMode: "native" as const, agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
        createdAt: at(0), startedAt: at(0) };
      const onRefreshLatestComments = vi.fn(async () => {});
      const show = (phase: "live" | "ended" | "saved") => renderThread({
        comments: phase === "saved" ? [{ id: "saved", companyId: "company", issueId: "issue", authorType: "agent" as const, authorAgentId: "agent-1",
          authorUserId: null, body: reply, runId, presentation: null, metadata: null, createdAt: new Date(at(5)), updatedAt: new Date(at(5)) }] : [],
        onAdd: async () => {}, onRefreshLatestComments,
        issueStatus: phase !== "live" && finished ? "done" : "in_progress",
        activeRun: phase === "live" ? { ...run, id: runId, status: "running", invocationSource: "issue", triggerDetail: null, finishedAt: null } : null,
        linkedRuns: phase === "saved" ? [{ ...run, runId, status: "succeeded", finishedAt: at(3), resultJson: {} }] : [],
      });
      const answers = () => container.textContent!.split(reply).length - 1;
      show("live");
      show("ended");
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(onRefreshLatestComments).toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(answers()).toBe(1);
      const reads = onRefreshLatestComments.mock.calls.length;
      show("saved");
      expect(answers()).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(onRefreshLatestComments).toHaveBeenCalledTimes(reads);
      expect(answers()).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it.each(["progress", "final"] as const)("shows a failed run's text once when it saved no reply (channel=%s)", async (channel) => {
    vi.useFakeTimers({ now: new Date("2026-08-25T18:00:00.000Z") });
    try {
      const runId = "native-failed", text = "Checking the build logs";
      const at = (second: number) => `2026-08-25T18:00:0${second}.000Z`;
      nativeTranscriptState.transcriptByRun.set(runId, [assistantEntry(at(2), text, channel)]);
      const run = { runtimeMode: "native" as const, agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner",
        createdAt: at(0), startedAt: at(0) };
      const show = (live: boolean) => renderThread({
        comments: [], onAdd: async () => {}, issueStatus: "in_progress",
        activeRun: live ? { ...run, id: runId, status: "running", invocationSource: "issue", triggerDetail: null, finishedAt: null } : null,
        linkedRuns: live ? [] : [{ ...run, runId, status: "failed", finishedAt: at(3), resultJson: {} }],
      });
      show(true);
      show(false);
      expect(container.textContent!.split(text).length - 1).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(container.textContent!.split(text).length - 1).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it("shows a finished answer once when the last live copy of its run still said legacy", async () => {
    vi.useFakeTimers({ now: new Date("2026-08-25T18:00:00.000Z") });
    try {
      const runId = "late-native", reply = "VEGA";
      const at = (second: number) => `2026-08-25T18:00:0${second}.000Z`;
      nativeTranscriptState.transcriptByRun.set(runId, [assistantEntry(at(2), reply, "final")]);
      transcriptState.transcriptByRun.set(runId, [assistantEntry(at(2), reply, "final")]);
      const run = { agentId: "agent-1", agentName: "Runner", adapterType: "paperclip_runner", createdAt: at(0), startedAt: at(0) };
      const saved = { id: "saved", companyId: "company", issueId: "issue", authorType: "agent" as const, authorAgentId: "agent-1",
        authorUserId: null, body: reply, runId, presentation: null, metadata: null, createdAt: new Date(at(5)), updatedAt: new Date(at(5)) };
      const show = (live: boolean) => renderThread({
        comments: live ? [] : [saved], onAdd: async () => {}, issueStatus: "in_progress",
        activeRun: live ? { ...run, id: runId, runtimeMode: "legacy", status: "running", invocationSource: "issue", triggerDetail: null, finishedAt: null } : null,
        linkedRuns: live ? [] : [{ ...run, runId, runtimeMode: "native", status: "running", finishedAt: null, resultJson: null }],
      });
      const answers = () => container.textContent!.split(reply).length - 1;
      show(true);
      expect(answers()).toBe(1);
      show(false);
      expect(answers()).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(answers()).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it("labels the live tail as a continuation after the steering bubble", () => {
    nativeTranscriptState.transcriptByRun.set("native-live-steered", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Work before steering.", "progress"),
      assistantEntry("2026-08-25T18:00:03.000Z", "Work after steering.", "progress"),
    ]);

    renderThread({
      comments: [
        {
          id: "live-steering-comment",
          companyId: "company-1",
          issueId: "issue-1",
          authorType: "user",
          authorAgentId: null,
          authorUserId: "user-1",
          body: "Change course now.",
          presentation: null,
          metadata: null,
          runId: null,
          consumedByRunId: "native-live-steered",
          steeredIntoRunId: "native-live-steered",
          conversationAnchorAt: new Date("2026-08-25T18:00:02.000Z"),
          createdAt: new Date("2026-08-25T17:59:32.000Z"),
          updatedAt: new Date("2026-08-25T18:00:02.000Z"),
        },
      ],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: {
        id: "native-live-steered",
        runtimeMode: "native",
        status: "running",
        invocationSource: "issue",
        triggerDetail: null,
        startedAt: "2026-08-25T18:00:00.000Z",
        finishedAt: null,
        createdAt: "2026-08-25T18:00:00.000Z",
        agentId: "agent-1",
        agentName: "Runner",
        adapterType: "paperclip_runner",
      },
    });

    expect(
      container.querySelector('[data-testid="task-chat-turn-summary"]')
        ?.textContent,
    ).not.toContain("Continued after steering");
    expect(
      container.querySelector('[data-testid="task-chat-turn-status-header"]')
        ?.textContent,
    ).toMatch(/^Working for/);
    expect(container.textContent).not.toMatch(/Continued after steering|Worked for/);
    expect(container.textContent).toContain(
      new Date("2026-08-25T17:59:32.000Z").toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
    );
  });

  it.each([
    "missing_result_metadata",
    "yielded_result_metadata",
    "steered_missing_result_metadata",
    "persisted_response_comment",
    "pending_attention",
    "live",
    "failed",
    "proposed",
    "question",
    "approval",
  ])("renders only an authorized terminal response-wake answer: %s", (mode) => {
    const runId = "native-checklist-response";
    const summary =
      "**Before release**\n- Test and rehearse rollback.\n\n**During release**\n- Deploy incrementally and watch errors.\n\n**After release**\n- Verify workflows and record follow-ups.";
    const result = {
      schema: "paperclip.run_result.v1",
      reportedWorkDisposition: "yielded",
      summary,
      completionClaim: { objectiveSatisfied: true, remainingWork: [] },
      continuation: {
        kind: "response_wake",
        idempotencyKey: "next-chat-input",
      },
      attentionRequests:
        mode === "question" || mode === "approval"
          ? [
              {
                kind:
                  mode === "question"
                    ? "ask_user_questions"
                    : "request_confirmation",
              },
            ]
          : [],
      evidence: [],
      verification: [],
      artifacts: [],
    };
    const event = (
      seq: number,
      eventType: string,
      payload: Record<string, unknown>,
    ) =>
      ({
        id: seq,
        companyId: "company-1",
        agentId: "agent-1",
        stream: "system",
        level: "info",
        color: null,
        message: null,
        runId,
        seq,
        eventType,
        createdAt: new Date("2026-08-25T18:00:00Z"),
        payload: {
          prpEvent: {
            schema: "paperclip.prp.event.v1",
            schemaVersion: 1,
            runId,
            eventType,
            sourceEventId: `checklist-${seq}`,
            sourceKind:
              eventType === "run.result.accepted" ||
              eventType === "run.terminal"
                ? "control_plane"
                : "runner",
            sourceInstanceId: "runner-1",
            sourceSeq: seq,
            normalizedSessionId: "session-1",
            emittedAt: `2026-08-25T18:00:0${seq}Z`,
            payload,
          },
        },
      }) satisfies HeartbeatRunEvent;
    nativeTranscriptState.transcriptByRun.set(
      runId,
      nativeRunEventsToTranscript([
        event(1, "item.completed", {
          kind: "agentMessage",
          channel: "progress",
          item: {
            id: "preamble",
            type: "agentMessage",
            channel: "progress",
            text: "I’m providing the requested checklist and leaving the task open.",
          },
        }),
        event(2, "run.result.proposed", result),
        ...(mode === "proposed"
          ? []
          : [event(3, "run.result.accepted", { result })]),
        event(4, "run.terminal", {
          schema: "paperclip.prp.terminal.v1",
          turnTerminalState: "completed",
          runTerminalState: "succeeded",
          reportedWorkDisposition: "yielded",
        }),
      ]),
    );
    renderThread({
      comments: mode === "steered_missing_result_metadata"
      ? [
          {
            id: "response-wake-steering",
            companyId: "company-1",
            issueId: "issue-1",
            authorType: "user",
            authorAgentId: null,
            authorUserId: "user-1",
            body: "Keep the task open for follow-up.",
            presentation: null,
            metadata: null,
            runId: null,
            followUpRequested: true,
            consumedByRunId: runId,
            steeredIntoRunId: runId,
            conversationAnchorAt: new Date("2026-08-25T18:00:03.500Z"),
            createdAt: new Date("2026-08-25T18:00:03.000Z"),
            updatedAt: new Date("2026-08-25T18:00:03.500Z"),
          },
        ]
      : mode === "persisted_response_comment"
        ? [
            {
              id: "private-board-response",
              companyId: "company-1",
              issueId: "issue-1",
              authorType: "agent",
              authorAgentId: "agent-1",
              authorUserId: null,
              body: summary,
              presentation: null,
              metadata: null,
              createdByRunId: runId,
              runId,
              createdAt: new Date("2026-08-25T18:00:29.000Z"),
              updatedAt: new Date("2026-08-25T18:00:29.000Z"),
            },
          ]
        : [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      interactions: mode === "pending_attention"
      ? [planReviewInteraction("pending", "revision-3", runId)]
      : [],
      activeRun: mode === "live"
      ? {
          id: runId,
          runtimeMode: "native",
          status: "running",
          invocationSource: "issue",
          triggerDetail: null,
          agentId: "agent-1",
          agentName: "Runner",
          adapterType: "paperclip_runner",
          createdAt: "2026-08-25T18:00:00Z",
          startedAt: "2026-08-25T18:00:00Z",
          finishedAt: null,
        }
      : undefined,
      linkedRuns: [
        {
          runId,
          runtimeMode: "native",
          status:
            mode === "live"
              ? "running"
              : mode === "failed"
                ? "failed"
                : "succeeded",
          agentId: "agent-1",
          agentName: "Runner",
          adapterType: "paperclip_runner",
          createdAt: "2026-08-25T18:00:00Z",
          startedAt: "2026-08-25T18:00:00Z",
          finishedAt: mode === "live" ? null : "2026-08-25T18:00:30Z",
          resultJson: mode.endsWith("missing_result_metadata")
            ? { recoveredExecutionFailure: { errorCode: "adapter_failed" } }
            : {
                nativeResult: result,
                ...(mode === "persisted_response_comment"
                  ? {
                      presentationDecision: {
                        schema: "paperclip.run_presentation_decision.v1",
                        chosenSource: "existing_issue_comment",
                        commentId: "private-board-response",
                      },
                    }
                  : {}),
              },
        },
      ],
    });
    const responses = container.querySelectorAll(
      '[data-testid="task-chat-final-response"]',
    );
    if (mode === "persisted_response_comment") {
      expect(responses).toHaveLength(0);
      expect(container.textContent?.split("Before release")).toHaveLength(2);
      expect(
        container.querySelector('[data-testid="task-chat-agent-bubble"]')
          ?.textContent,
      ).toContain("After release");
      return;
    }
    if (
      mode !== "missing_result_metadata" &&
      mode !== "yielded_result_metadata" &&
      mode !== "steered_missing_result_metadata"
    ) {
      expect(responses).toHaveLength(0);
      return;
    }
    expect(responses).toHaveLength(1);
    expect(responses[0]?.textContent).toContain("Before release");
    expect(responses[0]?.textContent).toContain("After release");
    expect(responses[0]?.textContent).not.toContain("I’m providing");
    expect(container.textContent).not.toContain(
      "The runner returned no user-facing response.",
    );
  });

  it("keeps a streamed interview reply visible after its run yields to a question card", () => {
    // Mirrors a staging onboarding interview: the first-task agent streams a
    // user-facing reply, posts an interview question card, and settles with
    // reportedWorkDisposition "yielded". The reply must not vanish on settle.
    const runId = "interview-run";
    const reply =
      "I've posted a question card on this task that asks four things. When you answer, I'll save a written plan.";
    const event = (
      seq: number,
      eventType: string,
      payload: Record<string, unknown>,
    ) =>
      ({
        id: seq,
        companyId: "company-1",
        agentId: "agent-1",
        stream: "system",
        level: "info",
        color: null,
        message: null,
        runId,
        seq,
        eventType,
        createdAt: new Date("2026-08-25T18:00:00Z"),
        payload: {
          prpEvent: {
            schema: "paperclip.prp.event.v1",
            schemaVersion: 1,
            runId,
            eventType,
            sourceEventId: `interview-${seq}`,
            sourceKind:
              eventType === "run.result.accepted" || eventType === "run.terminal"
                ? "control_plane"
                : "runner",
            sourceInstanceId: "runner-1",
            sourceSeq: seq,
            normalizedSessionId: "session-1",
            emittedAt: `2026-08-25T18:00:${String(seq).padStart(2, "0")}Z`,
            payload,
          },
        },
      }) satisfies HeartbeatRunEvent;
    const result = {
      schema: "paperclip.run_result.v1",
      reportedWorkDisposition: "yielded",
      summary: "Waiting for user answers on the interview question card.",
      continuation: {
        kind: "response_wake",
        idempotencyKey: "first-task-interview-wait-v1",
      },
      completionClaim: { objectiveSatisfied: false, remainingWork: [] },
      attentionRequests: [],
      evidence: [],
      verification: [],
      artifacts: [],
    };
    const streamed = event(2, "item.delta", {
      kind: "agentMessage",
      channel: "final",
      text: reply,
      item: { id: "reply", type: "agentMessage", channel: "final" },
    });
    const completed = event(3, "item.completed", {
      kind: "agentMessage",
      channel: "final",
      text: reply,
      item: { id: "reply", type: "agentMessage", channel: "final", text: reply },
    });
    const question = {
      ...questionInteraction(
        "interview-questions",
        "What does your organization do?",
        "2026-08-25T18:00:04.000Z",
      ),
      sourceRunId: runId,
    } as IssueThreadInteraction;
    const linkedRun = (status: "running" | "succeeded") => ({
      runId,
      runtimeMode: "native" as const,
      status,
      agentId: "agent-1",
      agentName: "Runner",
      adapterType: "paperclip_runner",
      createdAt: "2026-08-25T18:00:00Z",
      startedAt: "2026-08-25T18:00:00Z",
      finishedAt: status === "running" ? null : "2026-08-25T18:00:30Z",
      resultJson: status === "running" ? null : { nativeResult: result },
    });

    // 1. Live: the reply streams in and is visible.
    nativeTranscriptState.transcriptByRun.set(
      runId,
      nativeRunEventsToTranscript([streamed]),
    );
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      interactions: [],
      activeRun: { ...nativeRunningRun(), id: runId },
      linkedRuns: [linkedRun("running")],
    });
    expect(container.textContent).toContain("I've posted a question card");

    // 2. Still live: the question card the reply describes lands first.
    nativeTranscriptState.transcriptByRun.set(
      runId,
      nativeRunEventsToTranscript([streamed, completed]),
    );
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      interactions: [question],
      activeRun: { ...nativeRunningRun(), id: runId },
      linkedRuns: [linkedRun("running")],
    });
    expect(container.textContent).toContain("I've posted a question card");

    // 3. Settled: the run yielded to the question card it posted.
    nativeTranscriptState.transcriptByRun.set(
      runId,
      nativeRunEventsToTranscript([
        streamed,
        completed,
        event(4, "run.result.proposed", result),
        event(5, "run.result.accepted", { result }),
        event(6, "run.terminal", {
          schema: "paperclip.prp.terminal.v1",
          turnTerminalState: "completed",
          runTerminalState: "succeeded",
          reportedWorkDisposition: "yielded",
        }),
      ]),
    );
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      interactions: [question],
      activeRun: undefined,
      linkedRuns: [linkedRun("succeeded")],
    });
    expect(container.textContent).toContain("I've posted a question card");
    expect(container.textContent).not.toContain(
      "Waiting for user answers on the interview question card.",
    );

    // 4. Answered: the card leaves pending and the turn becomes an accepted
    // response wake. The authored reply must keep its slot, not be replaced
    // by the wait summary.
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      interactions: [
        {
          ...question,
          status: "answered",
          resolvedAt: new Date("2026-08-25T18:01:00.000Z"),
          updatedAt: new Date("2026-08-25T18:01:00.000Z"),
        } as IssueThreadInteraction,
      ],
      activeRun: undefined,
      linkedRuns: [linkedRun("succeeded")],
    });
    expect(container.textContent).toContain("I've posted a question card");
    expect(container.textContent).not.toContain(
      "Waiting for user answers on the interview question card.",
    );
  });

  it("keeps a steered yielded turn's reply in the segment that wrote it", () => {
    const runId = "steered-interview";
    nativeTranscriptState.transcriptByRun.set(runId, [
      assistantEntry("2026-08-25T18:00:02.000Z", "Here is the question card I just posted for you.", "final"),
      assistantEntry("2026-08-25T18:00:10.000Z", "Folding in the steering note.", "progress"),
    ]);
    renderThread({
      comments: [
        {
          id: "steer",
          companyId: "company-1",
          issueId: "issue-1",
          authorType: "user",
          authorAgentId: null,
          authorUserId: "user-1",
          body: "Steering note from the user.",
          presentation: null,
          metadata: null,
          runId: null,
          consumedByRunId: runId,
          steeredIntoRunId: runId,
          conversationAnchorAt: new Date("2026-08-25T18:00:05.000Z"),
          createdAt: new Date("2026-08-25T18:00:05.000Z"),
          updatedAt: new Date("2026-08-25T18:00:05.000Z"),
        },
      ],
      onAdd: async () => {},
      issueStatus: "in_progress",
      interactions: [
        {
          ...questionInteraction("steered-card", "Pick one", "2026-08-25T18:00:03.000Z"),
          sourceRunId: runId,
        } as IssueThreadInteraction,
      ],
      linkedRuns: [
        {
          runId,
          runtimeMode: "native",
          status: "succeeded",
          agentId: "agent-1",
          agentName: "Runner",
          adapterType: "paperclip_runner",
          createdAt: "2026-08-25T18:00:00.000Z",
          startedAt: "2026-08-25T18:00:00.000Z",
          finishedAt: "2026-08-25T18:00:20.000Z",
          resultJson: {
            nativeResult: {
              schema: "paperclip.run_result.v1",
              reportedWorkDisposition: "yielded",
              summary: "Waiting for Pick one.",
            },
          },
        },
      ],
    });
    const text = container.textContent ?? "";
    const replyAt = text.indexOf("Here is the question card I just posted");
    const steerAt = text.indexOf("Steering note from the user.");
    expect(replyAt).toBeGreaterThanOrEqual(0);
    expect(steerAt).toBeGreaterThanOrEqual(0);
    expect(replyAt).toBeLessThan(steerAt);
    expect(text.split("Here is the question card I just posted")).toHaveLength(2);
  });

  it("keeps a yielded question turn out of the final-response slot", () => {
    nativeTranscriptState.transcriptByRun.set("native-question", [
      assistantEntry("2026-08-25T18:00:01.000Z", "Preparing the verification question.", "progress"),
      assistantEntry("2026-08-25T18:00:02.000Z", "Waiting for Choose the verification word.", "final"),
    ]);
    nativeTranscriptState.transcriptByRun.set("native-continuation", [
      assistantEntry("2026-08-25T18:01:01.000Z", "Cobalt was selected and the task is complete.", "final"),
    ]);

    renderThread({
      comments: [
        {
          id: "native-question-placeholder",
          companyId: "company-1",
          issueId: "issue-1",
          authorType: "agent",
          authorAgentId: "agent-1",
          authorUserId: null,
          body: "Run completed. Agent did not post a summary comment this run (transcript withheld — see run log).",
          presentation: null,
          metadata: null,
          runId: "native-question",
          createdAt: new Date("2026-08-25T18:00:03.000Z"),
          updatedAt: new Date("2026-08-25T18:00:03.000Z"),
        },
      ],
      onAdd: async () => {},
      linkedRuns: [
        {
          runId: "native-question",
          runtimeMode: "native",
          status: "succeeded",
          agentId: "agent-1",
          agentName: "Runner",
          adapterType: "paperclip_runner",
          createdAt: "2026-08-25T18:00:00.000Z",
          startedAt: "2026-08-25T18:00:00.000Z",
          finishedAt: "2026-08-25T18:00:03.000Z",
          resultJson: {
            nativeResult: {
              schema: "paperclip.run_result.v1",
              reportedWorkDisposition: "yielded",
              summary: "Waiting for Choose the verification word.",
            },
            presentationDecision: {
              schema: "paperclip.run_presentation_decision.v1",
              chosenSource: "none",
              commentId: null,
            },
          },
        },
        {
          runId: "native-continuation",
          runtimeMode: "native",
          status: "succeeded",
          agentId: "agent-1",
          agentName: "Runner",
          adapterType: "paperclip_runner",
          createdAt: "2026-08-25T18:01:00.000Z",
          startedAt: "2026-08-25T18:01:00.000Z",
          finishedAt: "2026-08-25T18:01:02.000Z",
          resultJson: {
            nativeResult: {
              schema: "paperclip.run_result.v1",
              reportedWorkDisposition: "done",
              summary: "Cobalt was selected and the task is complete.",
            },
            presentationDecision: {
              schema: "paperclip.run_presentation_decision.v1",
              chosenSource: "none",
              commentId: null,
            },
          },
        },
      ],
    });

    const finalResponses = container.querySelectorAll(
      '[data-testid="task-chat-final-response"]',
    );
    expect(finalResponses).toHaveLength(1);
    expect(finalResponses[0]?.textContent).toContain(
      "Cobalt was selected and the task is complete.",
    );
    expect(container.textContent).toContain(
      "Preparing the verification question.",
    );
    expect(container.textContent).not.toContain(
      "Waiting for Choose the verification word.",
    );
    expect(container.textContent).not.toContain("transcript withheld");
  });

  it.each(["failed", "timed_out", "cancelled"] as const)(
    "keeps an empty legacy %s actionable without turning Stop into Retry",
    async (status) => {
      const onRetryFailedRun = vi.fn();
      renderThread({
        comments: [],
        onAdd: async () => {},
        issueStatus: "blocked",
        onRetryFailedRun: onRetryFailedRun,
        linkedRuns: [
          {
            runId: "legacy-failed",
            runtimeMode: "legacy",
            status,
            errorCode: "legacy_process_exited",
            agentId: "agent-1",
            agentName: "Direct Codex",
            adapterType: "codex_local",
            createdAt: "2026-08-25T18:00:00.000Z",
            startedAt: "2026-08-25T18:00:00.000Z",
            finishedAt: "2026-08-25T18:00:02.000Z",
          },
        ],
      });

      expect(container.textContent).toContain(status === "cancelled" ? "Stopped" : "Run failed");
      if (status !== "cancelled") {
        expect(container.textContent).toContain("You can retry this message now.");
      }
      expect(
        container.querySelector('[data-testid="task-chat-collapsible-marker"]'),
      ).toBeNull();
      const retry = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-run-failed-try-again"]');
      if (status === "cancelled") {
        expect(retry).toBeNull();
      } else {
        expect(retry).not.toBeNull();
        flushSync(() => retry!.click());
        await Promise.resolve();
        expect(onRetryFailedRun).toHaveBeenCalledExactlyOnceWith("legacy-failed");
      }
      expect(
        container.querySelector('[data-testid="task-chat-runner-turn"]'),
      ).toBeNull();
    },
  );

  it.each(["failed", "timed_out"] as const)(
    "retries the latest legacy %s attempt even when it has a transcript and final comment",
    async (status) => {
      const onRetryFailedRun = vi.fn();
      transcriptState.transcriptByRun.set("latest-attempt", [{
        kind: "assistant",
        ts: "2026-08-25T18:01:01.000Z",
        text: "Starting the requested revision.",
      }]);
      const run = {
        runtimeMode: "legacy" as const,
        adapterType: "claude_local",
        agentId: "agent-1",
        agentName: "Direct agent",
        startedAt: null,
      };
      renderThread({
        comments: [{
          id: "failure-comment",
          companyId: "company-1",
          issueId: "issue-1",
          authorAgentId: "agent-1",
          authorUserId: null,
          authorType: "agent",
          presentation: null,
          metadata: null,
          body: "The startup handshake timed out.",
          runId: "latest-attempt",
          createdAt: new Date("2026-08-25T18:01:02.000Z"),
          updatedAt: new Date("2026-08-25T18:01:02.000Z"),
        }],
        onAdd: async () => {},
        issueStatus: "todo",
        onRetryFailedRun: onRetryFailedRun,
        linkedRuns: [
          { ...run, runId: "original-failure", status: "failed",
            createdAt: "2026-08-25T18:00:00.000Z", startedAt: "2026-08-25T18:00:00.000Z",
            finishedAt: "2026-08-25T18:00:02.000Z" },
          { ...run, runId: "latest-attempt", status, errorCode: "acpx_handshake_timeout",
            createdAt: "2026-08-25T18:01:00.000Z", startedAt: "2026-08-25T18:01:00.000Z",
            finishedAt: "2026-08-25T18:01:02.000Z",
            resultJson: { presentationDecision: { commentId: "failure-comment" } } },
          { ...run, runId: "cancelled-automatic-retry", status: "cancelled",
            errorCode: "execution_reconciliation_required",
            createdAt: "2026-08-25T18:02:00.000Z", finishedAt: "2026-08-25T18:02:02.000Z" },
        ],
      });

      expect(container.textContent).toContain("The startup handshake timed out.");
      const buttons = container.querySelectorAll<HTMLButtonElement>('[data-testid="task-chat-run-failed-try-again"]');
      expect(buttons).toHaveLength(1);
      flushSync(() => buttons[0]!.click());
      await Promise.resolve();
      expect(onRetryFailedRun).toHaveBeenCalledExactlyOnceWith("latest-attempt");
    },
  );

  it.each(["Muse", "Dot"].flatMap(
    (provider) => [false, true].map((hasTranscript) => ({ provider, hasTranscript })),
  ))(
    "hides a previous agent's Retry while waiting for $provider acceptance (transcript: $hasTranscript)",
    async ({ provider, hasTranscript }) => {
      const onRetryFailedRun = vi.fn();
      if (hasTranscript) transcriptState.transcriptByRun.set("previous-failure", [{
        kind: "assistant", ts: "2026-08-25T18:00:01.000Z", text: "Starting the task.",
      }]);
      const failedRun = {
        runId: "previous-failure",
        runtimeMode: "legacy" as const,
        status: "failed",
        errorCode: "legacy_process_exited",
        agentId: "previous-agent",
        agentName: "Direct Codex",
        adapterType: "codex_local",
        createdAt: "2026-08-25T18:00:00.000Z",
        startedAt: "2026-08-25T18:00:00.000Z",
        finishedAt: "2026-08-25T18:00:02.000Z",
      };
      const waitingRun = {
        runId: "external-offer",
        runtimeMode: "native" as const,
        status: "queued",
        agentId: "external-agent",
        agentName: provider,
        adapterType: "paperclip_runner",
        createdAt: "2026-08-25T18:01:00.000Z",
        startedAt: null,
        finishedAt: null,
        execution: {
          phase: "waiting_for_provider" as const,
          label: `Waiting for ${provider}`,
          cause: null,
          lastConfirmedActivityAt: null,
          retryAt: null,
          attempt: 1,
          maxAttempts: 3,
          recoveryOwner: null,
          nextAction: null,
          permittedActions: [],
          predecessorRunId: null,
          successorRunId: null,
        },
      };
      const renderRun = (waiting: boolean) => render(
        <TaskChatThread
          comments={[]}
          onAdd={async () => {}}
          issueStatus="in_progress"
          onRetryFailedRun={onRetryFailedRun}
          linkedRuns={waiting ? [failedRun, waitingRun] : [failedRun]}
        />,
      );
      // The linked projection must guard Retry before active/live-run polling arrives.
      renderRun(true);
      expect(container.textContent).toContain("Your message is preserved.");
      expect(container.textContent).not.toContain("You can retry this message now.");
      expect(container.querySelector('[data-testid="task-chat-run-failed-try-again"]')).toBeNull();
      expect(onRetryFailedRun).not.toHaveBeenCalled();
      renderRun(false);
      expect(container.textContent).toContain("You can retry this message now.");
      const retry = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-run-failed-try-again"]');
      expect(retry).not.toBeNull();
      flushSync(() => retry!.click());
      await Promise.resolve();
      expect(onRetryFailedRun).toHaveBeenCalledExactlyOnceWith("previous-failure");
    },
  );

  it.each(["active execution", "pending decision", "recovery hold"].flatMap(
    (gate) => [false, true].map((hasTranscript) => ({ gate, hasTranscript })),
  ))(
    "does not promise legacy Retry during $gate (transcript: $hasTranscript) and restores it when the gate clears",
    ({ gate, hasTranscript }) => {
      const onRetryFailedRun = vi.fn();
      if (hasTranscript) transcriptState.transcriptByRun.set("legacy-failed", [{
        kind: "assistant", ts: "2026-08-25T18:00:01.000Z", text: "Starting the task.",
      }]);
      const failedRun = {
        runId: "legacy-failed",
        runtimeMode: "legacy" as const,
        status: "failed",
        errorCode: "legacy_process_exited",
        agentId: "agent-1",
        agentName: "Direct Codex",
        adapterType: "codex_local",
        createdAt: "2026-08-25T18:00:00.000Z",
        startedAt: "2026-08-25T18:00:00.000Z",
        finishedAt: "2026-08-25T18:00:02.000Z",
      };
      const gateProps: Partial<ComponentProps<typeof TaskChatThread>> =
        gate === "pending decision"
          ? { interactions: [planReviewInteraction()] }
          : {
              linkedRuns: [{
                ...failedRun,
                execution: {
                  phase: gate === "active execution" ? "working" : "recovery_needed",
                  label: "Waiting",
                  cause: null,
                  lastConfirmedActivityAt: null,
                  retryAt: null,
                  attempt: 1,
                  maxAttempts: 3,
                  recoveryOwner: null,
                  nextAction: null,
                  permittedActions: [],
                  predecessorRunId: null,
                  successorRunId: null,
                },
              }],
            };
      const renderRun = (held: boolean) => render(
        <TaskChatThread
          comments={[]}
          onAdd={async () => {}}
          issueStatus="blocked"
          onRetryFailedRun={onRetryFailedRun}
          linkedRuns={[failedRun]}
          {...(held ? gateProps : {})}
        />,
      );
      renderRun(true);
      expect(container.textContent).toContain("Your message is preserved.");
      expect(container.textContent).not.toContain("You can retry this message now.");
      expect(container.querySelector('[data-testid="task-chat-run-failed-try-again"]')).toBeNull();
      renderRun(false);
      expect(container.textContent).toContain("You can retry this message now.");
      expect(container.querySelector('[data-testid="task-chat-run-failed-try-again"]')).not.toBeNull();
    },
  );

  it.each([
    ...["claude_local", "codex_local", "cursor", "gemini_local", "opencode_local",
      "pi_local", "grok_local", "kimi_local", "hermes_local"].flatMap((adapterType) =>
      ["failed", "timed_out"].map((status) => ({ adapterType, status, runtimeMode: "legacy" as const,
        cause: "legacy_execution_requires_reconciliation", canRetry: true }))),
    { adapterType: "paperclip_runner", status: "failed", runtimeMode: "native" as const,
      cause: "legacy_execution_requires_reconciliation", canRetry: false },
    { adapterType: "process", status: "failed", runtimeMode: "legacy" as const,
      cause: "legacy_execution_requires_reconciliation", canRetry: false },
    { adapterType: "claude_local", status: "failed", runtimeMode: "legacy" as const,
      cause: "uncertain_provider_action", canRetry: false },
    { adapterType: "claude_local", status: "cancelled", runtimeMode: "legacy" as const,
      cause: "legacy_execution_requires_reconciliation", canRetry: false },
  ].flatMap(testCase => [false, true].map(withRecoveryNotice => ({ ...testCase, withRecoveryNotice }))))("offers only explicit conversation retries: $runtimeMode/$adapterType/$status/$cause (recovery notice=$withRecoveryNotice)", async (testCase) => {
    const retry = vi.fn();
    const recoveryRetry = vi.fn();
    renderThread({
      comments: testCase.withRecoveryNotice ? [{
        id: "recovery-after-stop", companyId: "company", issueId: "issue", metadata: null,
        authorType: "system", authorAgentId: null, authorUserId: null,
        body: "Paperclip retried continuation, but it still has no live execution path.",
        presentation: { kind: "system_notice", title: "No live execution path", tone: "danger", detailsDefaultOpen: false },
        createdAt: new Date("2026-08-25T18:00:03.000Z"), updatedAt: new Date("2026-08-25T18:00:03.000Z"),
      }] : [],
      onAdd: async () => {},
      issueStatus: "blocked",
      onRetryFailedRun: retry,
      onTryAgainNoLiveExecutionPath: recoveryRetry,
      linkedRuns: [{
        runId: "stopped-run",
        runtimeMode: testCase.runtimeMode,
        adapterType: testCase.adapterType,
        status: testCase.status,
        agentId: "agent-1",
        agentName: "Stopped agent",
        createdAt: "2026-08-25T18:00:00.000Z",
        startedAt: "2026-08-25T18:00:00.000Z",
        finishedAt: "2026-08-25T18:00:02.000Z",
        execution: {
          phase: "recovery_needed", label: "Stopped", cause: testCase.cause,
          lastConfirmedActivityAt: null, retryAt: null, attempt: 1, maxAttempts: 3,
          recoveryOwner: null, nextAction: null, permittedActions: [],
          predecessorRunId: null, successorRunId: null,
        },
      }],
    });
    const button = container.querySelector<HTMLButtonElement>(testCase.withRecoveryNotice
      ? '[data-testid="task-chat-no-live-path-try-again"]'
      : '[data-testid="task-chat-run-failed-try-again"]');
    expect(Boolean(button)).toBe(testCase.canRetry);
    if (testCase.withRecoveryNotice) {
      expect(container.textContent).toContain("No live execution path");
      expect(container.textContent).not.toContain("Run failed");
    } else if (testCase.canRetry) expect(container.textContent).toContain("You can retry this message now.");
    else expect(container.textContent).not.toContain("You can retry this message now.");
    if (button) {
      flushSync(() => button.click());
      await Promise.resolve();
      expect(retry).toHaveBeenCalledExactlyOnceWith("stopped-run");
    }
    expect(recoveryRetry).not.toHaveBeenCalled();
  });

  it.each(DIRECT_ADAPTER_TYPES)(
    "keeps active %s output on the legacy live-tail surface",
    (adapterType) => {
      const runId = `active-${adapterType}`;
      transcriptState.transcriptByRun.set(runId, [
        {
          kind: "assistant",
          ts: "2026-08-25T18:00:01.000Z",
          text: `Active ${adapterType} output`,
        },
      ]);

      renderThread({
        comments: [],
        onAdd: async () => {},
        issueStatus: "in_progress",
        activeRun: {
          id: runId,
          runtimeMode: "legacy",
          status: "running",
          invocationSource: "issue",
          triggerDetail: null,
          startedAt: "2026-08-25T18:00:00.000Z",
          finishedAt: null,
          createdAt: "2026-08-25T18:00:00.000Z",
          agentId: "agent-1",
          agentName: "Direct agent",
          adapterType,
        },
      });

      expect(
        container.querySelector('[data-testid="task-chat-live-run-pill"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="task-chat-phase-interstitial"]')
          ?.textContent,
      ).toContain(`Active ${adapterType} output`);
      expect(
        container.querySelector('[data-testid="task-chat-runner-turn"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="task-chat-queued-messages"]'),
      ).toBeNull();
    },
  );

  it.each(DIRECT_ADAPTER_TYPES)(
    "keeps settled %s activity in the shared legacy turn",
    (adapterType) => {
      const runId = `settled-${adapterType}`;
      transcriptState.transcriptByRun.set(runId, [
        {
          kind: "tool_call",
          ts: "2026-08-25T18:00:01.000Z",
          name: "Read",
          toolUseId: `${runId}-tool`,
          input: { file_path: "src/legacy.ts" },
        },
        {
          kind: "tool_result",
          ts: "2026-08-25T18:00:02.000Z",
          toolUseId: `${runId}-tool`,
          toolName: "Read",
          content: "legacy contents",
          isError: false,
        },
      ]);

      renderThread({
        comments: [],
        onAdd: async () => {},
        linkedRuns: [
          {
            runId,
            runtimeMode: "legacy",
            status: "succeeded",
            agentId: "agent-1",
            agentName: "Direct agent",
            adapterType,
            createdAt: "2026-08-25T18:00:00.000Z",
            startedAt: "2026-08-25T18:00:00.000Z",
            finishedAt: "2026-08-25T18:00:03.000Z",
          },
        ],
      });

      expect(
        container.querySelector('[data-testid="task-chat-turn"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="task-chat-turn-summary"]')
          ?.textContent,
      ).toContain("Worked");
      expect(
        container.querySelector('[data-testid="task-chat-runner-turn"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="task-chat-final-response"]'),
      ).toBeNull();
    },
  );

  it.each(DIRECT_ADAPTER_TYPES)(
    "keeps an empty active %s run on the legacy status surface",
    (adapterType) => {
      renderThread({
        comments: [],
        onAdd: async () => {},
        issueStatus: "in_progress",
        activeRun: {
            id: `empty-${adapterType}`,
            runtimeMode: "legacy",
            status: "running",
            invocationSource: "issue",
            triggerDetail: null,
            currentStatusMessage: "Preparing direct runtime",
            startedAt: "2026-08-25T18:00:00.000Z",
            finishedAt: null,
            createdAt: "2026-08-25T18:00:00.000Z",
            agentId: "agent-1",
            agentName: "Direct agent",
            adapterType,
          },
      });

      const tail = container.querySelector(
        '[data-testid="task-chat-live-transcript"]',
      );
      expect(tail?.textContent).toContain("Preparing direct runtime");
      expect(
        container.querySelector('[data-testid="task-chat-runner-turn"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="task-chat-composer-takeover"]'),
      ).toBeNull();
    },
  );

  it.each(DIRECT_ADAPTER_TYPES)(
    "keeps durable questions usable for an active %s run without runner controls",
    (adapterType) => {
      renderThread({
        comments: [],
        interactions: [
            questionInteraction(
              `question-${adapterType}`,
              "Which legacy path should continue?",
              "2026-08-25T18:00:01.000Z",
            ),
          ],
        onAdd: async () => {},
        onSubmitInteractionAnswers: async () => {},
        issueStatus: "in_progress",
        activeRun: {
            id: `question-run-${adapterType}`,
            runtimeMode: "legacy",
            status: "running",
            invocationSource: "issue",
            triggerDetail: null,
            startedAt: "2026-08-25T18:00:00.000Z",
            finishedAt: null,
            createdAt: "2026-08-25T18:00:00.000Z",
            agentId: "agent-1",
            agentName: "Direct agent",
            adapterType,
          },
      });

      expect(
        container.querySelector('[data-testid="task-chat-composer-takeover"]')
          ?.textContent,
      ).toContain("Which legacy path should continue?");
      expect(
        container.querySelector('[data-testid="task-chat-runner-turn"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="task-chat-queued-messages"]'),
      ).toBeNull();
    },
  );
});

describe.each([true, false])("Unanswered question history (conversationMode=%s)", conversationMode => {
  const old = questionInteraction("old", "Which color?", "2026-08-15T12:00:01Z");
  const newer = questionInteraction("new", "Which tone?", "2026-08-15T12:05:00Z");
  const movedOn = createLongThreadComments();
  const props = { conversationMode, issueId: "issue-1", currentUserId: "user-board", onAdd: async () => {}, onSubmitInteractionAnswers: vi.fn() };
  const takeover = () => container.querySelector('[data-testid="task-chat-composer-takeover"]');
  const pendingIndicator = () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-pending-input-indicator"]');
  it("keeps the paused agent action in the dock with an open question", () => {
    vi.spyOn(refresh, "uiRefresh", "get").mockReturnValue(true);
    const agent = { id: "agent", name: "Assistant", status: "paused", pauseReason: "manual" } as Agent;
    const onResume = vi.fn();
    render(<TaskChatThread
      {...props}
      comments={[]}
      interactions={[newer]}
      agentMap={new Map([[agent.id, agent]])}
      currentAssigneeValue={`agent:${agent.id}`}
      onResumeAssignee={onResume}
    />);
    const dock = takeover()?.closest('[data-testid="task-chat-composer-dock"]');
    expect(dock).toBeTruthy();
    const resume = dock!.querySelector<HTMLButtonElement>('[data-testid="issue-assignee-paused-resume"]');
    expect(resume).not.toBeNull();
    act(() => resume!.click());
    expect(onResume).toHaveBeenCalledOnce();
  });

  it("keeps the paused agent notice above the composer without an open question", () => {
    vi.spyOn(refresh, "uiRefresh", "get").mockReturnValue(true);
    const agent = { id: "agent", name: "Assistant", status: "paused", pauseReason: "manual" } as Agent;
    render(<TaskChatThread {...props} comments={[]} interactions={[]} agentMap={new Map([[agent.id, agent]])}
      currentAssigneeValue={`agent:${agent.id}`} onResumeAssignee={vi.fn()} />);
    expect(takeover()).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-composer-dock"] [data-testid="issue-assignee-paused-notice"]')).not.toBeNull();
  });

  it.each([false, true])("removes an old plan approval as soon as the newer document arrives (coordinator=%s)", coordinator => {
    const review = planReviewInteraction();
    planState.data = planDocument();
    const show = (interactions = [review]) => render(<CoordinatorPresentation.Provider value={coordinator}>
      <TaskChatThread {...props} comments={[]} interactions={interactions} onAcceptInteraction={vi.fn()} />
    </CoordinatorPresentation.Provider>);
    show();
    expect(takeover()?.textContent).toContain("Do you accept this plan?");

    planState.data = planDocument({ latestRevisionId: "revision-4", latestRevisionNumber: 4, updatedAt: new Date("2026-08-23T10:03:00Z") });
    show();
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-pending-request"]')).toBeNull();

    const replacement = { ...planReviewInteraction("pending", "revision-4"), id: "new-review", createdAt: new Date("2026-08-23T10:04:00Z") };
    show([review, replacement]);
    expect(takeover()?.textContent).toContain("Do you accept this plan?");
    expect(takeover()?.textContent).not.toContain("2 pending");
    expect(review.status).toBe("pending");
  });

  it("keeps a new approval when its document query is still on an older revision", () => {
    planState.data = planDocument({ latestRevisionId: "revision-2", latestRevisionNumber: 2 });
    render(<TaskChatThread {...props} comments={[]} interactions={[planReviewInteraction()]} />);
    expect(takeover()?.textContent).toContain("Do you accept this plan?");
  });

  it.each(["id", "number"] as const)("removes an older plan review that has only a revision %s", reference => {
    const review = {
      ...planReviewInteraction(),
      payload: {
        version: 1,
        prompt: "Approve this Plan?",
        target: { type: "issue_document", key: "plan", ...(reference === "id" ? { revisionId: "revision-3" } : { revisionNumber: 3 }) },
      },
    } as IssueThreadInteraction;
    planState.data = planDocument({ latestRevisionId: "revision-4", latestRevisionNumber: 4, updatedAt: new Date("2026-08-23T10:03:00Z") });
    render(<TaskChatThread {...props} comments={[]} interactions={[review]} />);
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).toBeNull();
  });

  it("links a review request's own document so the person can open what it asks them to review", () => {
    const review = { ...planReviewInteraction(), id: "draft-review", title: "Review draft", payload: { version: 1, prompt: "Review the unpublished draft.",
      target: { type: "issue_document", key: "draft", revisionId: "draft-revision-1" } } } as IssueThreadInteraction;
    render(<TaskChatThread {...props} comments={[]} interactions={[review]} />);
    const link = takeover()?.querySelector<HTMLAnchorElement>('a[href="#document-draft"]');
    expect(link?.textContent).toContain("draft");
  });

  it("keeps unrelated approvals and accepted plan history when a plan changes", () => {
    planState.data = planDocument({ latestRevisionId: "revision-4", latestRevisionNumber: 4, updatedAt: new Date("2026-08-23T10:03:00Z") });
    const review = { ...planReviewInteraction(), payload: { version: 1, prompt: "Review another task", target: { type: "issue_document", issueId: "other-task", key: "plan", revisionId: "revision-3" } } } as IssueThreadInteraction;
    render(<TaskChatThread {...props} comments={[]} interactions={[review, { ...planReviewInteraction("accepted"), id: "accepted-plan" }]} />);
    expect(takeover()).not.toBeNull();
    expect(container.querySelector('#interaction-accepted-plan')).not.toBeNull();
  });
  const dismiss = async () => {
    await act(async () => takeover()!.querySelector<HTMLButtonElement>('[aria-label^="Dismiss "]')!.click());
  };
  const click = async (text: string) => {
    const button = Array.from(
      container.querySelectorAll<HTMLElement>(
        'button, [role="radio"], [role="checkbox"]',
      ),
    ).find(button => button.textContent?.trim() === text);
    expect(button).toBeTruthy();
    await act(async () => button!.click());
  };

  it("leaves a compact, reopenable question on reload after moving on", async () => {
    render(<TaskChatThread {...props} comments={movedOn} interactions={[old]} />);
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).toBeNull();
    const row = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-unanswered-question"]');
    expect(row?.textContent).toContain("Which color?");
    await act(async () => row!.click());
    expect(takeover()?.textContent).toContain("Which color?");
    await click("Yes");
    await click("Submit answers");
    expect(props.onSubmitInteractionAnswers).toHaveBeenCalledWith(old, [{ questionId: "old-question", optionIds: ["yes"] }]);
  });

  it.each([
    { name: "that wakes the agent", policy: "wake_assignee", issueId: "issue-1", shows: true },
    { name: "that wakes nobody", policy: "none", issueId: "issue-1", shows: false },
    { name: "for another task", policy: "wake_assignee", issueId: "issue-2", shows: false },
  ] as const)("shows the agent's row together with the receipt of an answer $name", async ({ policy, issueId, shows }) => {
    const question = { ...newer, issueId, continuationPolicy: policy } as IssueThreadInteraction;
    let respond!: () => void;
    const onSubmit = vi.fn(() => new Promise<void>(resolve => { respond = resolve; }));
    const agent = { id: "agent-1", name: "Assistant", status: "idle" } as Agent;
    const show = (interaction: IssueThreadInteraction, extra = {}) => render(<TaskChatThread {...props} comments={[]}
      interactions={[interaction]} onSubmitInteractionAnswers={onSubmit} agentMap={new Map([[agent.id, agent]])}
      issueAssigneeAgentId={agent.id} currentAssigneeValue={`agent:${agent.id}`} issueStatus="in_progress" {...extra} />);
    const row = () => container.querySelector('[data-testid="task-chat-live-transcript"]') !== null;
    show(question);
    await click("Yes");
    await click("Submit answers");
    // Not saved yet: nothing in the thread moves.
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(row()).toBe(false);
    // The live update arrives before the response.
    const answered = { ...question, status: "answered", resolvedAt: new Date("2026-08-15T12:06:00Z"),
      result: { version: 1, answers: [{ questionId: "new-question", optionIds: ["yes"] }], summaryMarkdown: null } } as IssueThreadInteraction;
    show(answered);
    expect(row()).toBe(shows);
    await act(async () => { respond(); });
    expect(row()).toBe(shows);
    // A run that finished before the page saw it live ends the row.
    show(answered, {
      comments: [{ id: "interaction-response:new", companyId: "company-1", issueId, authorType: "user", authorAgentId: null,
        authorUserId: "user-board", body: "Yes", presentation: null, metadata: null, consumedByRunId: "answer-run",
        createdAt: answered.resolvedAt, updatedAt: answered.resolvedAt }],
      linkedRuns: [{ runId: "answer-run", status: "succeeded", agentId: agent.id, agentName: agent.name, adapterType: "process",
        createdAt: "2026-08-15T12:06:01Z", startedAt: "2026-08-15T12:06:01Z", finishedAt: "2026-08-15T12:06:02Z" }],
    });
    expect(container.textContent).not.toContain("Getting ready");
  });

  it("ends the agent's row and says so when the saved answer never reaches the agent", async () => {
    const question = { ...newer, continuationPolicy: "wake_assignee" } as IssueThreadInteraction;
    const answered = { ...question, status: "answered", resolvedAt: new Date("2026-08-15T12:06:00Z"),
      result: { version: 1, answers: [{ questionId: "new-question", optionIds: ["yes"] }], summaryMarkdown: null } } as IssueThreadInteraction;
    const receipt = { id: "interaction-response:new", companyId: "company-1", issueId: "issue-1", authorType: "user" as const, authorAgentId: null,
      authorUserId: "user-board", body: "Yes", presentation: null, metadata: null, consumedByRunId: null,
      createdAt: new Date("2026-08-15T12:06:00Z"), updatedAt: new Date("2026-08-15T12:06:00Z") };
    const show = (interaction: IssueThreadInteraction, comments: import("@/lib/issue-chat-messages").IssueChatComment[]) => render(<TaskChatThread {...props}
      comments={comments} interactions={[interaction]} onSubmitInteractionAnswers={async () => {}}
      issueAssigneeAgentId="agent-1" issueStatus="in_progress" />);
    const row = () => container.querySelector('[data-testid="task-chat-live-transcript"]') !== null;
    show(question, []);
    await click("Yes");
    await click("Submit answers");
    show(answered, [receipt]);
    expect(row()).toBe(true);
    expect(container.textContent).not.toContain("did not reach the agent");
    show(answered, [{ ...receipt, deliveryFailed: true }]);
    expect(row()).toBe(false);
    expect(container.textContent).toContain("did not reach the agent");
  });

  it("does not show the agent's row when the answer could not be saved", async () => {
    render(<TaskChatThread {...props} comments={[]} interactions={[newer]} issueAssigneeAgentId="agent-1" issueStatus="in_progress"
      onSubmitInteractionAnswers={async () => { throw new Error("offline"); }} />);
    await click("Yes");
    await click("Submit answers");
    expect(container.querySelector('[data-testid="task-chat-live-transcript"]')).toBeNull();
    expect(takeover()?.textContent).toContain("offline");
  });

  it("unfolds the docked question when its row is clicked again, and keeps the chosen answer", async () => {
    render(<TaskChatThread {...props} comments={movedOn} interactions={[old]} />);
    const row = () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-unanswered-question"]')!;
    const fold = () => takeover()!.querySelector<HTMLButtonElement>('button[aria-label^="Collapse "], button[aria-label^="Expand "]')!;
    await act(async () => row().click());
    await click("Yes");
    for (let round = 0; round < 2; round += 1) {
      await act(async () => fold().click());
      expect(fold().getAttribute("aria-expanded")).toBe("false");
      // An ordinary refresh leaves it folded; only the person's click opens it.
      await act(async () => render(<TaskChatThread {...props} comments={movedOn} interactions={[{ ...old }]} />));
      expect(fold().getAttribute("aria-expanded")).toBe("false");
      await act(async () => row().click());
      expect(fold().getAttribute("aria-expanded")).toBe("true");
    }
    expect(takeover()!.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toContain("Yes");
  });

  it("collapses a displayed question when a new user message arrives", async () => {
    render(<TaskChatThread {...props} comments={[]} interactions={[old]} />);
    expect(takeover()).not.toBeNull();
    await act(async () => render(<TaskChatThread {...props} comments={movedOn} interactions={[old]} />));
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).toBeNull();
    expect(container.querySelector('[data-testid="task-chat-unanswered-question"]')).not.toBeNull();
  });

  it.each(["request_confirmation", "request_checkbox_confirmation"] as const)("immediately closes %s while a new message is sending and keeps it reopenable", async kind => {
    const fixtures = await import("@/fixtures/issueThreadInteractionFixtures");
    const request = kind === "request_confirmation"
      ? fixtures.genericPendingRequestConfirmationInteraction
      : fixtures.pendingRequestCheckboxConfirmationInteraction;
    let finishSend!: () => void;
    const onAdd = vi.fn(() => new Promise<void>(resolve => { finishSend = resolve; }));
    const onAcceptInteraction = vi.fn();
    const onRejectInteraction = vi.fn();
    const show = () => render(<TaskChatThread {...props} comments={[]} interactions={[request]}
      onAdd={onAdd} onAcceptInteraction={onAcceptInteraction} onRejectInteraction={onRejectInteraction} />);
    show();
    expect(takeover()).not.toBeNull();
    await act(async () => editorCallbacks.change("Let's discuss something else first."));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click());
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(takeover()).toBeNull();
    await act(async () => finishSend());
    expect(pendingIndicator()).toBeNull();
    flushSync(() => root!.unmount());
    root = createRoot(container);
    show();
    expect(takeover()).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="Open request: ${request.title}"]`)!.click());
    expect(takeover()).not.toBeNull();
    expect(request.status).toBe("pending");
    expect(onAcceptInteraction).not.toHaveBeenCalled();
    expect(onRejectInteraction).not.toHaveBeenCalled();
    await act(async () => editorCallbacks.change("Keep the review for later."));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click());
    expect(takeover()).toBeNull();
    await act(async () => finishSend());
    expect(takeover()).toBeNull();
  });

  it("leaves an earlier confirmation in history after a newer user message, including on reload", async () => {
    const request = { ...genericPendingRequestConfirmationInteraction, createdAt: old.createdAt };
    const show = (comments = movedOn.slice(0, 0)) => render(<TaskChatThread {...props} comments={comments} interactions={[request]} />);
    show();
    expect(takeover()).not.toBeNull();
    await act(async () => show(movedOn));
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).toBeNull();
    flushSync(() => root!.unmount());
    root = createRoot(container);
    show(movedOn);
    expect(takeover()).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="Open request: ${request.title}"]`)!.click());
    expect(takeover()).not.toBeNull();
  });

  it("keeps a governed confirmation reachable in the composer pending indicator after a newer user message", async () => {
    const governed = {
      ...genericPendingRequestConfirmationInteraction,
      id: "governed-tool-action",
      title: "Approve production deploy",
      createdAt: old.createdAt,
      effectiveResolverPolicySource: "company_cap" as const,
    };
    const show = (comments = movedOn.slice(0, 0)) => render(<TaskChatThread {...props} comments={comments} interactions={[governed]} />);
    show();
    expect(takeover()).not.toBeNull();
    await act(async () => show(movedOn));
    // Sending or having a newer user comment collapses the full takeover so typing stays free,
    // but the governed gate must remain reachable via the composer pending indicator.
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).not.toBeNull();
    await act(async () => pendingIndicator()!.click());
    expect(takeover()).not.toBeNull();
  });

  it.each(["not_creator", "human_only"] as const)("keeps a plain confirmation reachable in the composer pending indicator on a %s review issue after a newer user message", async (issueReviewPolicy) => {
    const plainReview = {
      ...genericPendingRequestConfirmationInteraction,
      id: `${issueReviewPolicy}-review-confirmation`,
      title: "Approve deliverable",
      createdAt: old.createdAt,
      effectiveResolverPolicySource: "requested" as const,
    };
    const show = (comments = movedOn.slice(0, 0)) => render(
      <TaskChatThread {...props} issueReviewPolicy={issueReviewPolicy} comments={comments} interactions={[plainReview]} />,
    );
    show();
    expect(takeover()).not.toBeNull();
    await act(async () => show(movedOn));
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).not.toBeNull();
    await act(async () => pendingIndicator()!.click());
    expect(takeover()).not.toBeNull();
  });

  it.each([true, false])("keeps a new confirmation open when an earlier message finishes sending (success=%s)", async success => {
    const request = genericPendingRequestConfirmationInteraction;
    const next = { ...request, id: "new-review", title: "New review", createdAt: new Date("2026-11-06T12:00:00Z") };
    let finishSend!: () => void;
    let rejectSend!: (error: Error) => void;
    const onAdd = vi.fn(() => new Promise<void>((resolve, reject) => { finishSend = resolve; rejectSend = reject; }));
    const show = (interactions = [request]) => render(<TaskChatThread {...props} comments={[]} interactions={interactions} onAdd={onAdd} />);
    show();
    await act(async () => editorCallbacks.change("Let's discuss something else first."));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click());
    expect(takeover()).toBeNull();
    await act(async () => show([request, next]));
    expect(takeover()?.textContent).toContain("New review");
    await act(async () => {
      if (success) finishSend();
      else rejectSend(new Error("Message not sent"));
    });
    expect(takeover()?.textContent).toContain("New review");
  });

  it("restores the confirmation when sending a separate message fails", async () => {
    render(<TaskChatThread {...props} comments={[]} interactions={[genericPendingRequestConfirmationInteraction]}
      onAdd={vi.fn().mockRejectedValue(new Error("Message not sent"))} />);
    await act(async () => editorCallbacks.change("Let's discuss something else first."));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click());
    expect(takeover()).not.toBeNull();
    expect(container.querySelector('[data-testid="mock-editor"]')?.textContent).toContain("Let's discuss something else first.");
  });

  it.each([false, true])("restores a reopened historical confirmation after a failed optimistic send (rollback=%s)", async rollback => {
    const request = { ...genericPendingRequestConfirmationInteraction, createdAt: old.createdAt };
    let rejectSend!: (error: Error) => void;
    const onAdd = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectSend = reject; }));
    const show = (comments = movedOn) => render(<TaskChatThread {...props} comments={comments} interactions={[request]} onAdd={onAdd} />);
    show();
    await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="Open request: ${request.title}"]`)!.click());
    expect(takeover()).not.toBeNull();
    await act(async () => editorCallbacks.change("Let's discuss something else first."));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click());
    const optimistic = { ...movedOn[0]!, id: "optimistic-send", createdAt: new Date("2026-08-15T12:10:00Z") };
    await act(async () => show([...movedOn, optimistic]));
    expect(takeover()).toBeNull();
    await act(async () => {
      if (rollback) show();
      rejectSend(new Error("Message not sent"));
    });
    expect(takeover()).not.toBeNull();
    expect(takeover()?.textContent).toContain(request.title);
    expect(container.querySelector('[data-testid="mock-editor"]')?.textContent).toContain("Let's discuss something else first.");
  });

  it("does not restore an earlier confirmation after the person opens and dismisses another request during a failed send", async () => {
    const first = { ...genericPendingRequestConfirmationInteraction, id: "earlier-review", title: "Earlier review", createdAt: old.createdAt };
    const second = { ...first, id: "later-review", title: "Later review" };
    let rejectSend!: (error: Error) => void;
    const onAdd = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectSend = reject; }));
    render(<TaskChatThread {...props} comments={movedOn} interactions={[first, second]} onAdd={onAdd} />);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open request: Earlier review"]')!.click());
    await act(async () => editorCallbacks.change("Let's discuss something else first."));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open request: Later review"]')!.click());
    await dismiss();
    await act(async () => rejectSend(new Error("Message not sent")));
    expect(takeover()).toBeNull();
  });

  it.each(["Cancel", "dismiss"])("leaves only the history card after %s on a fresh question", async action => {
    render(<TaskChatThread {...props} comments={[]} interactions={[old]} />);
    await click("Yes");
    if (action === "Cancel") await click("Cancel");
    else await dismiss();
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Answer question: Which color?"]')!.click());
    expect(takeover()?.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toContain("Yes");
  });

  it("keeps multiple historical questions out of the composer after reopening and dismissing one", async () => {
    const anotherOld = questionInteraction("another-old", "Which format?", "2026-08-15T12:00:02Z");
    render(<TaskChatThread {...props} comments={movedOn} interactions={[old, anotherOld]} />);
    expect(container.querySelectorAll('[data-testid="task-chat-unanswered-question"]')).toHaveLength(2);
    expect(pendingIndicator()).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Answer question: Which color?"]')!.click());
    expect(takeover()?.textContent).toContain("Which color?");
    expect(takeover()?.textContent).not.toContain("2 pending");
    await dismiss();
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).toBeNull();
  });

  it("counts and cycles approvals without including fresh or historical question cards", async () => {
    const approval = { ...planReviewInteraction(), id: "approval", title: "Approve the outline?", payload: { version: 1, prompt: "Approve the outline?" } } as IssueThreadInteraction;
    const nextApproval = { ...approval, id: "next-approval", title: "Approve the note?", createdAt: new Date("2026-08-23T10:02:00Z"), payload: { version: 1, prompt: "Approve the note?" } } as IssueThreadInteraction;
    render(<TaskChatThread {...props} comments={movedOn} interactions={[old, newer, approval, nextApproval]} />);
    expect(takeover()?.textContent).toContain("Approve the note?");
    await click("2 pending");
    expect(takeover()?.textContent).toContain("Approve the outline?");
    await click("2 pending");
    expect(takeover()?.textContent).toContain("Approve the note?");
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Answer question: Which color?"]')!.click());
    expect(takeover()?.textContent).toContain("Which color?");
    expect(takeover()?.textContent).toContain("2 pending");
    expect(takeover()?.textContent).not.toContain("3 pending");
    await dismiss();
    expect(pendingIndicator()?.textContent).toContain("2 pending inputs");
    await act(async () => pendingIndicator()!.click());
    expect(takeover()?.textContent).toContain("Approve the note?");
  });

  it("navigates a multi-card pending tool-action batch with progress, Prev/Next, queue switcher, and advances on approve/deny", async () => {
    const { pendingToolActionWriteInteraction } = await import("@/fixtures/issueThreadInteractionFixtures");
    const makeToolAction = (
      id: string,
      appDisplayName: string,
      toolDisplayName: string,
      summary: string,
      createdAt: string,
    ): IssueThreadInteraction => ({
      ...pendingToolActionWriteInteraction,
      id,
      title: "Approve tool action",
      createdAt: new Date(createdAt),
      updatedAt: new Date(createdAt),
      payload: {
        ...pendingToolActionWriteInteraction.payload,
        toolAction: {
          ...pendingToolActionWriteInteraction.payload.toolAction!,
          actionRequestId: `req-${id}`,
          invocationId: `inv-${id}`,
          appDisplayName,
          toolDisplayName,
          previewMarkdown: summary,
        },
      },
    });
    const first = makeToolAction("batch-1", "Gmail", "Reply to Maya", "Send launch confirmation email to Maya.", "2026-08-23T10:03:00Z");
    const second = makeToolAction("batch-2", "Slack", "Post in #launch", "Post rollout summary in #launch channel.", "2026-08-23T10:02:00Z");
    const third = makeToolAction("batch-3", "Linear", "Update Linear ticket", "Move launch checklist issue to Done.", "2026-08-23T10:01:00Z");

    let currentInteractions: IssueThreadInteraction[] = [first, second, third];
    const onAcceptInteraction = vi.fn(async (interaction: IssueThreadInteraction) => {
      currentInteractions = currentInteractions.map((row) =>
        row.id === interaction.id ? { ...row, status: "accepted" } : row,
      );
    });
    const onRejectInteraction = vi.fn(async (interaction: IssueThreadInteraction) => {
      currentInteractions = currentInteractions.map((row) =>
        row.id === interaction.id ? { ...row, status: "rejected" } : row,
      );
    });

    const rerender = () =>
      render(
        <TaskChatThread
          {...props}
          comments={[]}
          interactions={currentInteractions}
          onAcceptInteraction={onAcceptInteraction}
          onRejectInteraction={onRejectInteraction}
        />,
      );
    rerender();

    const progress = () => takeover()?.querySelector('[data-testid="task-chat-composer-takeover-progress"]')?.textContent;
    const body = () => takeover()?.querySelector('[data-testid="task-chat-composer-takeover-body"]')?.textContent;
    const queue = () => takeover()?.querySelector('[data-testid="task-chat-composer-pending-queue"]');

    expect(progress()).toBe("1 of 3");
    expect(takeover()?.textContent).toContain("3 pending");
    expect(takeover()?.querySelector('[aria-label="Dismiss Approve tool action"]')).not.toBeNull();
    expect(body()).toContain("Send launch confirmation email to Maya.");
    const queueButtons = Array.from(queue()!.querySelectorAll("button")).map((btn) => btn.textContent);
    expect(queueButtons).toEqual([
      "1.Gmail · Reply to Maya",
      "2.Slack · Post in #launch",
      "3.Linear · Update Linear ticket",
    ]);

    await act(async () => takeover()!.querySelector<HTMLButtonElement>('[aria-label="Next pending input"]')!.click());
    expect(progress()).toBe("2 of 3");
    expect(body()).toContain("Post rollout summary in #launch channel.");

    await act(async () => takeover()!.querySelector<HTMLButtonElement>('[aria-label="Previous pending input"]')!.click());
    expect(progress()).toBe("1 of 3");
    expect(body()).toContain("Send launch confirmation email to Maya.");

    await act(async () => queue()!.querySelectorAll<HTMLButtonElement>("button")[2]!.click());
    expect(progress()).toBe("3 of 3");
    expect(body()).toContain("Move launch checklist issue to Done.");

    await act(async () => queue()!.querySelectorAll<HTMLButtonElement>("button")[0]!.click());
    expect(progress()).toBe("1 of 3");
    const allowBtn = Array.from(takeover()!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Approve & run"),
    );
    expect(allowBtn).toBeTruthy();
    await act(async () => allowBtn!.click());
    expect(onAcceptInteraction).toHaveBeenCalledTimes(1);
    expect(onAcceptInteraction.mock.calls[0][0].id).toBe("batch-1");
    rerender();
    expect(progress()).toBe("1 of 2");
    expect(body()).toContain("Post rollout summary in #launch channel.");

    const denyBtn = Array.from(takeover()!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.trim() === "Decline",
    );
    expect(denyBtn).toBeTruthy();
    await act(async () => denyBtn!.click());
    expect(onRejectInteraction).toHaveBeenCalledTimes(1);
    expect(onRejectInteraction.mock.calls[0][0].id).toBe("batch-2");
    rerender();
    expect(body()).toContain("Move launch checklist issue to Done.");
    expect(queue()).toBeNull();
  });

  it("does not overwrite a newer queue selection when an earlier approval finishes", async () => {
    const { pendingToolActionWriteInteraction } = await import("@/fixtures/issueThreadInteractionFixtures");
    const makeToolAction = (id: string, app: string, tool: string, summary: string, createdAt: string): IssueThreadInteraction => ({
      ...pendingToolActionWriteInteraction,
      id,
      title: "Approve tool action",
      createdAt: new Date(createdAt),
      updatedAt: new Date(createdAt),
      payload: {
        ...pendingToolActionWriteInteraction.payload,
        toolAction: {
          ...pendingToolActionWriteInteraction.payload.toolAction!,
          actionRequestId: `req-${id}`,
          invocationId: `inv-${id}`,
          appDisplayName: app,
          toolDisplayName: tool,
          previewMarkdown: summary,
        },
      },
    });
    const first = makeToolAction("late-1", "Gmail", "Reply to Maya", "First action body", "2026-08-23T10:03:00Z");
    const second = makeToolAction("late-2", "Slack", "Post in #launch", "Second action body", "2026-08-23T10:02:00Z");
    const third = makeToolAction("late-3", "Linear", "Update ticket", "Third action body", "2026-08-23T10:01:00Z");

    let finishFirst!: () => void;
    let currentInteractions: IssueThreadInteraction[] = [first, second, third];
    const onAcceptInteraction = vi.fn(
      (interaction: IssueThreadInteraction) =>
        new Promise<void>((resolve) => {
          finishFirst = () => {
            currentInteractions = currentInteractions.map((row) =>
              row.id === interaction.id ? { ...row, status: "accepted" } : row,
            );
            resolve();
          };
        }),
    );

    const rerender = () =>
      render(
        <TaskChatThread
          {...props}
          comments={[]}
          interactions={currentInteractions}
          onAcceptInteraction={onAcceptInteraction}
        />,
      );
    rerender();

    const body = () => takeover()?.querySelector('[data-testid="task-chat-composer-takeover-body"]')?.textContent;
    const queue = () => takeover()?.querySelector('[data-testid="task-chat-composer-pending-queue"]');
    const allowBtn = Array.from(takeover()!.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Approve & run"),
    );
    await act(async () => {
      allowBtn!.click();
    });
    await act(async () => queue()!.querySelectorAll<HTMLButtonElement>("button")[2]!.click());
    expect(body()).toContain("Third action body");

    await act(async () => {
      finishFirst();
    });
    rerender();
    expect(body()).toContain("Third action body");
    expect(body()).not.toContain("Second action body");
  });

  it("disambiguates pending batch queue pills and timeline rows when multiple tool-action approvals share the same tool name or metadata", async () => {
    const { pendingToolActionWriteInteraction } = await import("@/fixtures/issueThreadInteractionFixtures");
    const makeToolReply = (
      id: string,
      appDisplayName: string,
      toolDisplayName: string,
      previewMarkdown: string,
      createdAt: string,
    ): IssueThreadInteraction => ({
      ...pendingToolActionWriteInteraction,
      id,
      title: "Approve tool action",
      createdAt: new Date(createdAt),
      updatedAt: new Date(createdAt),
      payload: {
        ...pendingToolActionWriteInteraction.payload,
        toolAction: {
          ...pendingToolActionWriteInteraction.payload.toolAction!,
          actionRequestId: `req-${id}`,
          invocationId: `inv-${id}`,
          appDisplayName,
          toolDisplayName,
          risk: "destructive",
          previewMarkdown,
        },
      },
    });
    const joshua = makeToolReply(
      "plain-1",
      "Plain Customer Support",
      "replyToCustomerSupportThread",
      "replyToCustomerSupportThread. This can permanently change or remove data.\n\n**Markdown Content:**\n\nHi Joshua,\n\nSorry you ran into this bug — we merged #26155.",
      "2026-08-23T10:05:00Z",
    );
    const kareem = makeToolReply(
      "plain-2",
      "Plain Customer Support",
      "replyToCustomerSupportThread",
      "replyToCustomerSupportThread. This can permanently change or remove data. · **Subject:** Re: Hermes Gateway\n\n**Markdown Content:**\n\nHi Kareem,\n\nThanks for reporting this.",
      "2026-08-23T10:04:00Z",
    );
    const slackSupportOne = makeToolReply(
      "slack-1",
      "Slack",
      "postMessage",
      "postMessage. This can permanently change or remove data. · **Channel:** #customer-support\n\n**Text:**\n\nDeploy v2.4.1 completed cleanly.",
      "2026-08-23T10:03:00Z",
    );
    const slackSupportTwo = makeToolReply(
      "slack-2",
      "Slack",
      "postMessage",
      "postMessage. This can permanently change or remove data. · **Channel:** #customer-support\n\n**Text:**\n\nRollback playbook verified on staging.",
      "2026-08-23T10:02:00Z",
    );
    const slackIncidents = makeToolReply(
      "slack-3",
      "Slack",
      "postMessage",
      "postMessage. This can permanently change or remove data. · **Channel:** #incidents\n\n**Text:**\n\nAll green after canary check.",
      "2026-08-23T10:01:00Z",
    );

    render(
      <TaskChatThread
        {...props}
        comments={[]}
        interactions={[joshua, kareem, slackSupportOne, slackSupportTwo, slackIncidents]}
        onAcceptInteraction={vi.fn()}
        onRejectInteraction={vi.fn()}
      />,
    );

    const queue = takeover()?.querySelector('[data-testid="task-chat-composer-pending-queue"]');
    expect(queue).not.toBeNull();
    const queueButtonEls = Array.from(queue!.querySelectorAll("button"));
    const queueButtons = queueButtonEls.map((btn) => btn.textContent ?? "");
    const queueDetails = Array.from(queue!.querySelectorAll('[data-testid="pending-queue-item-detail"]')).map(
      (el) => el.textContent ?? "",
    );
    expect(queueButtons).toHaveLength(5);
    expect(queueDetails).toHaveLength(5);
    expect(new Set(queueDetails).size).toBe(5);

    // Excerpt leads before the shared long app/tool label so truncation cannot hide it
    expect(queueButtons[0]!.indexOf("Hi Joshua")).toBeGreaterThan(-1);
    expect(queueButtons[0]!.indexOf("Hi Joshua")).toBeLessThan(
      queueButtons[0]!.indexOf("Plain Customer Support"),
    );
    expect(queueButtons[1]).toContain("Re: Hermes Gateway");

    // Two Slack posts to the same #customer-support channel fall back to distinguishing body text
    expect(queueButtons[2]).toContain("Deploy v2.4.1 completed cleanly.");
    expect(queueButtons[3]).toContain("Rollback playbook verified on staging.");
    expect(queueButtons[4]).toContain("Channel: #incidents");

    // Timeline rows also render body excerpts even when the first paragraph contains metadata
    const timelineRows = Array.from(container.querySelectorAll('[data-testid="task-chat-tool-review"]')).map(
      (el) => el.textContent ?? "",
    );
    expect(timelineRows.some((text) => text.includes("Hi Joshua"))).toBe(true);
    expect(timelineRows.some((text) => text.includes("Hi Kareem"))).toBe(true);
    expect(timelineRows.some((text) => text.includes("Deploy v2.4.1 completed cleanly."))).toBe(true);
    expect(timelineRows.some((text) => text.includes("Rollback playbook verified on staging."))).toBe(true);
  });

  it.each(["request_confirmation", "request_checkbox_confirmation", "request_item_verdicts", "suggest_tasks"] as const)("keeps dismissed %s in the feed through reload", async kind => {
    const fixtures = await import("@/fixtures/issueThreadInteractionFixtures");
    const source = {
      request_confirmation: fixtures.genericPendingRequestConfirmationInteraction,
      request_checkbox_confirmation: fixtures.pendingRequestCheckboxConfirmationInteraction,
      request_item_verdicts: fixtures.pendingRequestItemVerdictsInteraction,
      suggest_tasks: fixtures.pendingSuggestedTasksInteraction,
    }[kind];
    const request = { ...source, id: "deferred-request", title: "Review requested" };
    const onDismissInteraction = vi.fn().mockResolvedValue(undefined);
    const show = () => render(<TaskChatThread {...props} comments={[]} interactions={[request]} onDismissInteraction={onDismissInteraction} />);
    show();
    expect(takeover()).not.toBeNull();
    await dismiss();
    expect(onDismissInteraction).toHaveBeenCalledWith(request);
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).toBeNull();
    flushSync(() => root!.unmount());
    root = createRoot(container);
    show();
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open request: Review requested"]')!.click());
    expect(takeover()).not.toBeNull();
  });

  it("honors a saved dismissal on another browser and surfaces save failures", async () => {
    const review = { ...planReviewInteraction(), title: "Review requested", payload: { version: 1, prompt: "Review the work?" } } as IssueThreadInteraction;
    render(<TaskChatThread {...props} comments={[]} interactions={[{ ...review, dismissedAt: new Date() }]} />);
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open request: Review requested"]')!.click());
    const onDismissInteraction = vi.fn().mockRejectedValue(new Error("Dismissal could not be saved"));
    render(<TaskChatThread {...props} comments={[]} interactions={[review]} onDismissInteraction={onDismissInteraction} />);
    await dismiss();
    expect(takeover()).not.toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Dismissal could not be saved");
  });

  it("keeps the newly opened request visible when an earlier dismissal finishes saving", async () => {
    const { genericPendingRequestConfirmationInteraction } = await import("@/fixtures/issueThreadInteractionFixtures");
    const first = { ...genericPendingRequestConfirmationInteraction, id: "first-review", title: "First review" };
    const second = { ...first, id: "second-review", title: "Second review" };
    let finishDismiss!: () => void;
    const onDismissInteraction = vi.fn(() => new Promise<void>(resolve => { finishDismiss = resolve; }));
    render(<TaskChatThread {...props} comments={[]} interactions={[first, second]} onDismissInteraction={onDismissInteraction} />);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open request: First review"]')!.click());
    await dismiss();
    expect(onDismissInteraction).toHaveBeenCalledWith(first);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open request: Second review"]')!.click());
    expect(takeover()?.textContent).toContain("Second review");
    await act(async () => finishDismiss());
    expect(takeover()?.textContent).toContain("Second review");
    expect(takeover()?.textContent).not.toContain("First review");
  });

  it("keeps a reopened dismissed review visible when a delayed human comment refresh arrives", async () => {
    const { genericPendingRequestConfirmationInteraction } = await import("@/fixtures/issueThreadInteractionFixtures");
    const review = { ...genericPendingRequestConfirmationInteraction, title: "Reopened review" };
    const show = (comments = movedOn.slice(0, 0)) => render(<TaskChatThread {...props} comments={comments} interactions={[review]} />);
    show();
    await dismiss();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open request: Reopened review"]')!.click());
    expect(takeover()?.textContent).toContain("Reopened review");
    await act(async () => show(movedOn));
    expect(takeover()?.textContent).toContain("Reopened review");
  });

  it("opens the new question but can reopen the exact historical native question", async () => {
    const nativeOld = { ...old, sourceRunId: "old-run", payload: { ...old.payload, runtimeRequestId: "old-request" } } as IssueThreadInteraction;
    render(<TaskChatThread {...props} comments={movedOn} interactions={[nativeOld, newer]} />);
    expect(takeover()?.textContent).toContain("Which tone?");
    const oldRow = container.querySelector<HTMLButtonElement>('[aria-label="Answer question: Which color?"]');
    await act(async () => oldRow!.click());
    expect(takeover()?.textContent).toContain("Which color?");
    expect(takeover()?.textContent).not.toContain("2 pending");
    render(<TaskChatThread {...props} comments={[...movedOn]} interactions={[nativeOld, newer]} />);
    expect(takeover()?.textContent).toContain("Which color?");
    await dismiss();
    expect(pendingIndicator()).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Answer question: Which tone?"]')!.click());
    expect(takeover()?.textContent).toContain("Which tone?");
  });

  it.each([true, false])("only collapses the question after a successful send (success=%s)", async success => {
    const onAdd = success ? vi.fn().mockResolvedValue(undefined) : vi.fn().mockRejectedValue(new Error("Message not sent"));
    render(<TaskChatThread {...props} comments={[]} interactions={[old]} onAdd={onAdd} />);
    await click("Yes");
    await act(async () => editorCallbacks.change("Let's talk about tasks instead."));
    const send = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]');
    expect(send?.disabled).toBe(false);
    await act(async () => send!.click());
    expect(onAdd).toHaveBeenCalledTimes(1);
    if (success) {
      expect(takeover()).toBeNull();
      expect(pendingIndicator()).toBeNull();
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="task-chat-unanswered-question"]')!.click());
    }
    expect(takeover()).not.toBeNull();
    expect(takeover()?.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toContain("Yes");
    expect(container.querySelector('[data-testid="task-chat-unanswered-question"]')).not.toBeNull();
  });

  it.each(["Cancel", "dismiss"])("keeps a fresh question dismissed after remounting (%s)", async action => {
    const show = () => render(<TaskChatThread {...props} comments={[]} interactions={[old]} />);
    show();
    await click("Yes");
    if (action === "Cancel") await click("Cancel");
    else await dismiss();
    flushSync(() => root!.unmount());
    root = createRoot(container);
    show();
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Answer question: Which color?"]')!.click());
    expect(takeover()?.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toContain("Yes");
  });

  it("shows a newly asked question after dismissing an older one", async () => {
    render(<TaskChatThread {...props} comments={[]} interactions={[old]} />);
    await dismiss();
    await act(async () => render(<TaskChatThread {...props} comments={[]} interactions={[old, newer]} />));
    expect(takeover()?.textContent).toContain("Which tone?");
    expect(takeover()?.textContent).not.toContain("Which color?");
    expect(container.querySelectorAll('[data-testid="task-chat-unanswered-question"]')).toHaveLength(2);
  });

  it("preserves a question dismissal saved by another tab", async () => {
    render(<TaskChatThread {...props} comments={[]} interactions={[old]} />);
    // The other tab saves after this thread has loaded its dismissal state.
    localStorage.setItem("paperclip:task-question-dismissals:user-board:issue-1", JSON.stringify([newer.id]));
    await dismiss();
    flushSync(() => root!.unmount());
    root = createRoot(container);
    render(<TaskChatThread {...props} comments={[]} interactions={[old, newer]} />);
    expect(takeover()).toBeNull();
    expect(pendingIndicator()).toBeNull();
    expect(container.querySelectorAll('[data-testid="task-chat-unanswered-question"]')).toHaveLength(2);
  });

  it("scopes dismissal to the person and task", async () => {
    const show = (userId: string, issueId: string) => render(<TaskChatThread {...props} currentUserId={userId} issueId={issueId} comments={[]} interactions={[old]} />);
    show("user-board", "issue-1");
    await dismiss();
    flushSync(() => root!.unmount());
    root = createRoot(container);
    show("another-user", "issue-1");
    expect(takeover()).not.toBeNull();
    flushSync(() => root!.unmount());
    root = createRoot(container);
    show("user-board", "issue-2");
    expect(takeover()).not.toBeNull();
  });
});

describe("TaskChatThread pending card takeover state", () => {
  function pendingInteraction(
    id: string,
    kind: "request_checkbox_confirmation" | "suggest_tasks",
    createdAt: string,
    payload: Record<string, unknown>,
  ): IssueThreadInteraction {
    return {
      ...questionInteraction(id, id, createdAt),
      kind,
      payload: { version: 1, ...payload },
    } as IssueThreadInteraction;
  }

  function takeover() {
    const element = container.querySelector(
      '[data-testid="task-chat-composer-takeover"]',
    );
    expect(element).not.toBeNull();
    return element!;
  }

  function tickedLabels() {
    return Array.from(
      takeover().querySelectorAll('[role="checkbox"][aria-checked="true"]'),
    ).map(
      (checkbox) =>
        checkbox.closest("label")?.textContent ??
        checkbox.getAttribute("aria-label")?.replace(/^Include /, ""),
    );
  }

  async function click(element: Element | null | undefined) {
    expect(element).toBeTruthy();
    await act(async () => {
      (element as HTMLElement).click();
    });
  }

  function button(label: string) {
    return Array.from(takeover().querySelectorAll("button")).find(
      (candidate) => candidate.textContent === label,
    );
  }

  function checkbox(label: string) {
    return (
      Array.from(takeover().querySelectorAll("label"))
        .find((candidate) => candidate.textContent === label)
        ?.querySelector('[role="checkbox"]') ??
      takeover().querySelector(`[role="checkbox"][aria-label="Include ${label}"]`)
    );
  }

  it("gives the next pending checkbox card its own ticks, submission and draft", async () => {
    const first = pendingInteraction(
      "checkbox-first",
      "request_checkbox_confirmation",
      "2026-08-25T18:00:02.000Z",
      {
        prompt: "First card",
        options: [
          { id: "first-a", label: "First A" },
          { id: "first-b", label: "First B" },
        ],
        defaultSelectedOptionIds: ["first-a"],
      },
    );
    const second = pendingInteraction(
      "checkbox-second",
      "request_checkbox_confirmation",
      "2026-08-25T18:00:01.000Z",
      {
        prompt: "Second card",
        options: [
          { id: "second-a", label: "Second A" },
          { id: "second-b", label: "Second B" },
        ],
        defaultSelectedOptionIds: ["second-b"],
      },
    );
    const onAcceptInteraction = vi.fn(async () => {});
    const props = {
      issueId: "issue-1",
      comments: [],
      onAdd: async () => {},
      onAcceptInteraction,
      onRejectInteraction: async () => {},
    };

    render(<TaskChatThread {...props} interactions={[first, second]} />);
    expect(takeover().textContent).toContain("First card");
    await click(checkbox("First B"));
    expect(tickedLabels()).toEqual(["First A", "First B"]);
    await click(button("Confirm selection"));
    expect(onAcceptInteraction).toHaveBeenLastCalledWith(first, undefined, [
      "first-a",
      "first-b",
    ]);

    render(
      <TaskChatThread
        {...props}
        interactions={[{ ...first, status: "accepted" }, second]}
      />,
    );
    expect(takeover().textContent).toContain("Second card");
    expect(tickedLabels()).toEqual(["Second B"]);
    expect(
      JSON.parse(
        localStorage.getItem(
          "paperclip:task-input:issue-1:interaction:checkbox-second",
        ) ?? "null",
      ),
    ).toEqual({ selected: ["second-b"], reason: "" });
    await click(button("Confirm selection"));
    expect(onAcceptInteraction).toHaveBeenLastCalledWith(second, undefined, [
      "second-b",
    ]);
  });

  it("gives the next pending suggested-tasks card its own selection", async () => {
    const first = pendingInteraction(
      "tasks-first",
      "suggest_tasks",
      "2026-08-25T18:00:02.000Z",
      {
        tasks: [
          { clientKey: "first-a", title: "First A" },
          { clientKey: "first-b", title: "First B" },
        ],
      },
    );
    const second = pendingInteraction(
      "tasks-second",
      "suggest_tasks",
      "2026-08-25T18:00:01.000Z",
      {
        tasks: [
          { clientKey: "second-a", title: "Second A" },
          { clientKey: "second-b", title: "Second B" },
        ],
      },
    );
    const onAcceptInteraction = vi.fn(async () => {});
    const props = {
      issueId: "issue-1",
      comments: [],
      onAdd: async () => {},
      onAcceptInteraction,
      onRejectInteraction: async () => {},
    };

    render(<TaskChatThread {...props} interactions={[first, second]} />);
    await click(checkbox("First B"));
    expect(tickedLabels()).toEqual(["First A"]);
    await click(button("Create selected"));
    expect(onAcceptInteraction).toHaveBeenLastCalledWith(first, ["first-a"]);

    render(
      <TaskChatThread
        {...props}
        interactions={[{ ...first, status: "accepted" }, second]}
      />,
    );
    expect(tickedLabels()).toEqual(["Second A", "Second B"]);
    expect(
      JSON.parse(
        localStorage.getItem(
          "paperclip:task-input:issue-1:interaction:tasks-second",
        ) ?? "null",
      ),
    ).toEqual({ selected: ["second-a", "second-b"], reason: "" });
    await click(button("Create selected"));
    expect(onAcceptInteraction).toHaveBeenLastCalledWith(second, [
      "second-a",
      "second-b",
    ]);
  });
});

describe("TaskChatThread composer alignment", () => {
  it("matches the thread width at every breakpoint", () => {
    render(<TaskChatThread comments={[]} onAdd={async () => {}} />);

    const dock = container
      .querySelector('[data-testid="mock-editor"]')
      ?.closest('[data-testid="task-chat-composer-dock"]') as HTMLElement | null;

    expect(dock?.className).toContain("w-full");
    expect(dock?.className).toContain("max-w-(--tc-shell-max-w)");
    expect(dock?.className).not.toContain("md:w-(--pct-80)");
  });

  it("uses master's production composer and gutters when Streamlined UI is off", () => {
    streamlinedState.enabled = false;
    render(<TaskChatThread comments={[]} onAdd={async () => {}} />);

    const dock = container.querySelector(
      '[data-testid="task-chat-composer-dock"]',
    );
    const composer = container.querySelector(".paperclip-task-chat-composer");
    const send = container.querySelector(
      '[data-testid="task-chat-composer-send"]',
    );

    expect(dock?.classList).not.toContain("md:px-0");
    expect(dock?.classList).not.toContain("md:pb-4");
    expect(dock?.classList).toContain("bg-background/80");
    expect(dock?.classList).toContain("pt-1");
    expect(dock?.classList).not.toContain("-mt-(--radius-task-composer)");
    expect(composer?.classList).not.toContain("border");
    expect(composer?.classList).toContain("bg-card");
    expect(send?.classList).toContain("rounded-full");
    expect(send?.classList).not.toContain("rounded-md");
  });
});

describe("TaskChatThread no-live-execution-path recovery", () => {
  const noLivePathComment = {
    id: "comment-no-live-path",
    companyId: "company-1",
    issueId: "issue-1",
    authorType: "system" as const,
    authorAgentId: null,
    authorUserId: null,
    body: "Paperclip retried continuation, but it still has no live execution path.",
    presentation: {
      kind: "system_notice" as const,
      tone: "danger" as const,
      title: "No live execution path",
      detailsDefaultOpen: false,
    },
    metadata: null,
    createdAt: new Date("2026-08-26T12:00:00.000Z"),
    updatedAt: new Date("2026-08-26T12:00:00.000Z"),
  };

  it.each((["native", "legacy"] as const).flatMap(runtimeMode => [true, false].flatMap(streamlined => [true, false].map(recoveryIsLatest => ({ runtimeMode, streamlined, recoveryIsLatest })))))
    ("keeps the last adjacent error for $runtimeMode (streamlined=$streamlined, recoveryIsLatest=$recoveryIsLatest)", ({ runtimeMode, streamlined, recoveryIsLatest }) => {
      streamlinedState.enabled = streamlined;
      render(<TaskChatThread
        comments={[noLivePathComment]} onAdd={async () => {}} showComposer={false} issueStatus="blocked"
        onTryAgainNoLiveExecutionPath={async () => {}}
        linkedRuns={[{
          runId: "failed-run", status: "failed", runtimeMode, agentId: "agent-1", agentName: "Coder",
          adapterType: runtimeMode === "native" ? "paperclip_runner" : "claude_local",
          createdAt: "2026-08-26T11:58:00.000Z", startedAt: "2026-08-26T11:58:01.000Z",
          finishedAt: recoveryIsLatest ? "2026-08-26T11:59:00.000Z" : "2026-08-26T12:01:00.000Z",
          errorCode: "runner_exited",
        }]}
      />);
      expect(container.textContent?.includes("Run failed")).toBe(!recoveryIsLatest);
      expect(container.textContent?.includes("No live execution path")).toBe(recoveryIsLatest);
      expect(container.querySelector(".border-dashed")).toBeNull();
      expect(container.querySelectorAll('button[data-testid$="try-again"]')).toHaveLength(1);
    });

  it("offers Try again only while the task is blocked", async () => {
    const onTryAgain = vi.fn();
    const props = {
      comments: [noLivePathComment],
      onAdd: async () => {},
      onTryAgainNoLiveExecutionPath: onTryAgain,
      showComposer: false,
    };

    render(<TaskChatThread {...props} issueStatus="blocked" />);
    const tryAgain = container.querySelector<HTMLButtonElement>(
      '[data-testid="task-chat-no-live-path-try-again"]',
    );
    expect(tryAgain).not.toBeNull();

    flushSync(() => tryAgain!.click());
    await Promise.resolve();
    expect(onTryAgain).toHaveBeenCalledTimes(1);

    render(<TaskChatThread {...props} issueStatus="todo" />);
    expect(
      container.querySelector(
        '[data-testid="task-chat-no-live-path-try-again"]',
      ),
    ).toBeNull();
  });
});

describe("TaskChatThread blocker links", () => {
  it("shows the direct and server-selected terminal blocker at the top and bottom", () => {
    const terminalBlocker = {
      id: "terminal-2",
      identifier: "PAP-777",
      title: "Actual work",
      status: "in_progress" as const,
      priority: "high" as const,
      assigneeAgentId: "agent-2",
      assigneeUserId: null,
    };
    const directBlocker = {
      id: "direct-2",
      identifier: "PAP-600",
      title: "Waiting in review",
      status: "in_review" as const,
      priority: "medium" as const,
      assigneeAgentId: "agent-1",
      assigneeUserId: null,
      terminalBlockers: [terminalBlocker],
    };

    renderThread({
      comments: createLongThreadComments(),
      onAdd: async () => {},
      issueStatus: "blocked",
      blockedBy: [
        {
          id: "direct-1",
          identifier: "PAP-500",
          title: "Different dependency",
          status: "todo",
          priority: "low",
          assigneeAgentId: null,
          assigneeUserId: null,
        },
        directBlocker,
      ],
      blockerAttention: {
        state: "needs_attention",
        reason: "attention_required",
        unresolvedBlockerCount: 2,
        coveredBlockerCount: 0,
        stalledBlockerCount: 0,
        attentionBlockerCount: 1,
        sampleBlockerIdentifier: "PAP-777",
        sampleStalledBlockerIdentifier: null,
        terminalBlockerIssueId: terminalBlocker.id,
      },
    });

    const notices = container.querySelectorAll(
      '[data-testid="task-chat-blocker-links"]',
    );
    expect(notices).toHaveLength(2);
    expect(notices[0]?.getAttribute("data-placement")).toBe("top");
    expect(notices[1]?.getAttribute("data-placement")).toBe("bottom");
    expect(notices[0]?.textContent).toContain(
      "Blocked byPAP-600Waiting in review",
    );
    expect(notices[0]?.textContent).toContain("Root blockerPAP-777Actual work");
    expect(notices[1]?.textContent).toContain(
      "Still blocked byPAP-600Waiting in review",
    );
    expect(notices[1]?.textContent).toContain(
      "Root blocker remainsPAP-777Actual work",
    );
    for (const notice of notices) {
      expect(notice.querySelector('a[href="/issues/PAP-600"]')).not.toBeNull();
      expect(notice.querySelector('a[href="/issues/PAP-777"]')).not.toBeNull();
    }
    expect(container.textContent).not.toContain("Different dependency");
    expect(container.textContent).not.toContain(
      "This task resumes automatically",
    );
  });

  it("shows the ordered live-work queue at the top and bottom", () => {
    const terminalBlocker = {
      id: "terminal-running",
      identifier: "PAP-17426",
      title: "Restore live alias projection",
      status: "in_progress" as const,
      priority: "high" as const,
      assigneeAgentId: "agent-3",
      assigneeUserId: null,
    };

    renderThread({
      comments: createLongThreadComments(),
      onAdd: async () => {},
      issueStatus: "blocked",
      liveIssueIds: new Set(["direct-running", "terminal-running"]),
      blockerAttention: {
        state: "covered",
        reason: "active_dependency",
        unresolvedBlockerCount: 2,
        coveredBlockerCount: 2,
        stalledBlockerCount: 0,
        attentionBlockerCount: 0,
        sampleBlockerIdentifier: "PAP-17426",
        sampleStalledBlockerIdentifier: null,
        blockingTreeLive: true,
        directBlockerIssueId: "direct-running",
        terminalBlockerIssueId: terminalBlocker.id,
        terminalBlocker,
      },
      blockedBy: [
        {
          id: "direct-queued",
          identifier: "PAP-17427",
          title: "Verify the completed projection",
          status: "todo",
          priority: "medium",
          assigneeAgentId: "agent-4",
          assigneeUserId: null,
        },
        {
          id: "direct-running",
          identifier: "PAP-17425",
          title: "Verify the live projection",
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: "agent-2",
          assigneeUserId: null,
          terminalBlockers: [terminalBlocker],
        },
        {
          id: "direct-done",
          identifier: "PAP-17424",
          title: "Run the guarded cutover",
          status: "done",
          priority: "medium",
          assigneeAgentId: "agent-1",
          assigneeUserId: null,
        },
      ],
    });

    const notices = container.querySelectorAll(
      '[data-testid="task-chat-live-work-links"]',
    );
    expect(notices).toHaveLength(2);
    expect(notices[0]?.getAttribute("data-placement")).toBe("top");
    expect(notices[1]?.getAttribute("data-placement")).toBe("bottom");
    expect(notices[0]?.textContent).toContain("Waiting on live work");
    expect(notices[1]?.textContent).toContain("Still waiting on live work");
    for (const notice of notices) {
      const orderedLinks = [
        ...notice.querySelectorAll(
          '[data-testid="task-chat-live-work-step"] a',
        ),
      ].map((link) => link.textContent);
      // Each step leads with the shared task status glyph (its <title> is
      // the status label), the same glyph the task list draws (BUG-07).
      expect(orderedLinks).toEqual([
        "DonePAP-17424Run the guarded cutover",
        "In ProgressPAP-17425Verify the live projection",
        "TodoPAP-17427Verify the completed projection",
      ]);
      expect(notice.textContent).toContain(
        "Now runningIn ProgressPAP-17426Restore live alias projection",
      );
      expect(
        notice.querySelector('a[href="/issues/PAP-17426"]'),
      ).not.toBeNull();
      expect(
        notice.querySelector('[data-testid="task-chat-live-work-step"] > a'),
      ).not.toBeNull();
      expect(
        notice.querySelector('[data-testid="task-chat-live-work-step"] > span'),
      ).toBeNull();
    }
    expect(
      container.querySelector('[data-testid="task-chat-blocker-links"]'),
    ).toBeNull();
  });

  it("keeps the compact blocker rows when covered work is no longer live", () => {
    renderThread({
      comments: createLongThreadComments(),
      onAdd: async () => {},
      issueStatus: "blocked",
      liveIssueIds: new Set(),
      blockerAttention: {
        state: "covered",
        reason: "active_dependency",
        unresolvedBlockerCount: 1,
        coveredBlockerCount: 1,
        stalledBlockerCount: 0,
        attentionBlockerCount: 0,
        sampleBlockerIdentifier: "PAP-500",
        sampleStalledBlockerIdentifier: null,
        blockingTreeLive: false,
      },
      blockedBy: [
        {
          id: "direct-1",
          identifier: "PAP-500",
          title: "Direct dependency",
          status: "todo",
          priority: "medium",
          assigneeAgentId: "agent-1",
          assigneeUserId: null,
        },
      ],
    });

    expect(
      container.querySelector('[data-testid="task-chat-live-work-links"]'),
    ).toBeNull();
    expect(
      container.querySelectorAll('[data-testid="task-chat-blocker-links"]'),
    ).toHaveLength(2);
  });

  it("shows only the direct row when the blocker has no deeper unresolved leaf", () => {
    renderThread({
      comments: createLongThreadComments(),
      onAdd: async () => {},
      issueStatus: "blocked",
      blockedBy: [
        {
          id: "direct-1",
          identifier: "PAP-500",
          title: "Direct dependency",
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: "agent-1",
          assigneeUserId: null,
        },
      ],
    });

    expect(
      container.querySelectorAll('[data-testid="task-chat-blocker-links"]'),
    ).toHaveLength(2);
    expect(container.textContent).toContain(
      "Blocked byPAP-500Direct dependency",
    );
    expect(container.textContent).not.toContain("Ultimately blocked by");
    expect(container.textContent).not.toContain("Root blocker");
  });

  it("keeps a server-selected intermediate blocker on its direct chain", () => {
    const selectedIntermediate = {
      id: "intermediate-2",
      identifier: "PAP-650",
      title: "Stalled intermediate review",
    };
    const selectedDirect = {
      id: "direct-2",
      identifier: "PAP-600",
      title: "Selected dependency",
      status: "blocked" as const,
      priority: "medium" as const,
      assigneeAgentId: "agent-1",
      assigneeUserId: null,
      terminalBlockers: [
        {
          id: "leaf-2",
          identifier: "PAP-700",
          title: "Deeper structural leaf",
          status: "todo" as const,
          priority: "medium" as const,
          assigneeAgentId: "agent-2",
          assigneeUserId: null,
        },
      ],
    };

    renderThread({
      comments: createLongThreadComments(),
      onAdd: async () => {},
      issueStatus: "blocked",
      blockedBy: [
        {
          id: "direct-1",
          identifier: "PAP-500",
          title: "Unrelated dependency",
          status: "todo",
          priority: "low",
          assigneeAgentId: null,
          assigneeUserId: null,
        },
        selectedDirect,
      ],
      blockerAttention: {
        state: "stalled",
        reason: "stalled_review",
        unresolvedBlockerCount: 2,
        coveredBlockerCount: 0,
        stalledBlockerCount: 1,
        attentionBlockerCount: 1,
        sampleBlockerIdentifier: "PAP-650",
        sampleStalledBlockerIdentifier: "PAP-650",
        directBlockerIssueId: selectedDirect.id,
        terminalBlockerIssueId: selectedIntermediate.id,
        terminalBlocker: selectedIntermediate,
      },
    });

    const notices = container.querySelectorAll(
      '[data-testid="task-chat-blocker-links"]',
    );
    expect(notices[0]?.textContent).toContain(
      "Blocked byPAP-600Selected dependency",
    );
    expect(notices[0]?.textContent).toContain(
      "Root blockerPAP-650Stalled intermediate review",
    );
    expect(notices[1]?.textContent).toContain(
      "Still blocked byPAP-600Selected dependency",
    );
    expect(notices[1]?.textContent).toContain(
      "Root blocker remainsPAP-650Stalled intermediate review",
    );
    expect(container.textContent).not.toContain("Unrelated dependency");
    expect(container.textContent).not.toContain("Deeper structural leaf");
  });

  it("auto-follows the new bottom blocker row when a pinned thread becomes blocked", () => {
    const directBlocker = {
      id: "direct-1",
      identifier: "PAP-500",
      title: "Direct dependency",
      status: "in_progress" as const,
      priority: "medium" as const,
      assigneeAgentId: "agent-1",
      assigneeUserId: null,
    };
    const baseProps = {
      comments: createLongThreadComments(),
      onAdd: async () => {},
      blockedBy: [directBlocker],
    };

    render(<TaskChatThread {...baseProps} issueStatus="in_progress" />);
    const scroller = container.querySelector<HTMLElement>(
      '[data-testid="task-chat-scroller"]',
    )!;
    fakeScrollGeometry(scroller);

    render(<TaskChatThread {...baseProps} issueStatus="blocked" />);

    expect(scroller.scrollTop).toBe(scroller.scrollHeight);
  });

  it("keeps a short blocked thread to one top affordance", () => {
    renderThread({
      comments: createLongThreadComments().slice(0, 1),
      onAdd: async () => {},
      issueStatus: "blocked",
      blockedBy: [
        {
          id: "direct-1",
          identifier: "PAP-500",
          title: "Direct dependency",
          status: "todo",
          priority: "medium",
          assigneeAgentId: null,
          assigneeUserId: null,
        },
      ],
    });

    const notices = container.querySelectorAll(
      '[data-testid="task-chat-blocker-links"]',
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]?.getAttribute("data-placement")).toBe("top");
  });

  it("does not show blocker rows outside the blocked state", () => {
    renderThread({
      comments: createLongThreadComments(),
      onAdd: async () => {},
      issueStatus: "in_progress",
      blockedBy: [
        {
          id: "direct-1",
          identifier: "PAP-500",
          title: "Direct dependency",
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: "agent-1",
          assigneeUserId: null,
        },
      ],
    });

    expect(
      container.querySelector('[data-testid="task-chat-blocker-links"]'),
    ).toBeNull();
  });
});

describe("TaskChatThread queued message actions", () => {
  it("interrupts the exact run that a persisted queued message is waiting behind", () => {
    const onInterruptQueued = vi.fn(async () => {});
    const queuedComment = {
      id: "comment-queued",
      companyId: "company-1",
      issueId: "issue-1",
      authorType: "user" as const,
      authorAgentId: null,
      authorUserId: "user-1",
      body: "Use the latest requirements instead.",
      presentation: null,
      metadata: null,
      queueState: "queued" as const,
      queueTargetRunId: "run-active",
      createdAt: new Date("2026-08-14T12:00:00.000Z"),
      updatedAt: new Date("2026-08-14T12:00:00.000Z"),
    };

    renderThread({
      comments: [queuedComment],
      onAdd: async () => {},
      onInterruptQueued: onInterruptQueued,
    });

    const interrupt = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Interrupt",
    );
    expect(container.textContent).toContain("Queued");
    expect(interrupt).not.toBeUndefined();

    flushSync(() => interrupt!.click());
    expect(onInterruptQueued).toHaveBeenCalledOnce();
    expect(onInterruptQueued).toHaveBeenCalledWith("run-active");
  });

  it("disables the action while the queued run is being interrupted", () => {
    renderThread({
      comments: [
        {
          id: "comment-queued",
          companyId: "company-1",
          issueId: "issue-1",
          authorType: "user",
          authorAgentId: null,
          authorUserId: "user-1",
          body: "Use the latest requirements instead.",
          presentation: null,
          metadata: null,
          clientStatus: "queued",
          queueTargetRunId: "run-active",
          createdAt: new Date("2026-08-14T12:00:00.000Z"),
          updatedAt: new Date("2026-08-14T12:00:00.000Z"),
        },
      ],
      onAdd: async () => {},
      onInterruptQueued: async () => {},
      interruptingQueuedRunId: "run-active",
    });

    const interrupting = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Interrupting…",
    );
    expect(interrupting).not.toBeUndefined();
    expect(interrupting?.disabled).toBe(true);
  });
});

describe("TaskChatThread Paperclip Runner queue", () => {
  const queuedComment = {
    id: "queued-prp-1",
    companyId: "company-1",
    issueId: "issue-1",
    authorType: "user" as const,
    authorAgentId: null,
    authorUserId: "user-1",
    body: "Render this queued message exactly once.",
    presentation: null,
    metadata: null,
    createdAt: new Date("2026-08-22T15:00:00.000Z"),
    updatedAt: new Date("2026-08-22T15:00:00.000Z"),
  };
  const queue: IssueQueuedCommentQueue = {
    issueId: "issue-1",
    queueId: "wake-1",
    state: "deferred",
    targetRunId: "run-1",
    revision: "revision-1",
    protocol: "paperclip_runner_v1",
    steeringDisposition: "available",
    entries: [
      { comment: queuedComment, position: 0, canEdit: true, canDiscard: true },
    ],
  };

  function occurrenceCount(text: string) {
    return container.textContent?.split(text).length! - 1;
  }

  it("shows Grok correction guidance only while the author can edit the queued message", () => {
    const run = nativeRunningRun();
    const grok = grokRunnerAgent(run.agentId);
    const props = {
      conversationMode: true, currentUserId: "user-1", comments: [queuedComment],
      onAdd: async () => {}, onEditQueuedComment: async () => {}, agentMap: new Map([[grok.id, grok]]),
      activeRun: { ...run, startedAt: new Date(Date.now() - 298_000).toISOString(),
        execution: { phase: "working", label: "Working", cause: null, canStop: true, lastConfirmedActivityAt: null,
          retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null, nextAction: null,
          permittedActions: [], predecessorRunId: null, successorRunId: null } satisfies ExecutionProjection },
    };
    render(<TaskChatThread {...props} queuedCommentQueue={queue} />);
    expect(container.textContent).toContain("edit it to remove the secret");
    render(<TaskChatThread {...props} queuedCommentQueue={{ ...queue,
      entries: queue.entries.map(entry => ({ ...entry, canEdit: false })) }} />);
    expect(container.textContent).not.toContain("edit it to remove the secret");
  });

  it("keeps a chat follow-up in the conversation while its previous turn finishes", async () => {
    const props = {
      conversationMode: true,
      currentUserId: "user-1",
      comments: [queuedComment],
      onAdd: async () => {},
      queuedCommentQueue: { ...queue, steeringDisposition: "temporarily_unavailable" as const },
      onInterruptQueued: vi.fn(async () => {}),
      onEditQueuedComment: async () => {},
      onDiscardQueuedComment: async () => {},
    };
    render(<TaskChatThread {...props} />);
    const pane = container.querySelector('[data-testid="task-chat-queued-messages"]');
    expect(pane).not.toBeNull();
    expect(pane?.closest('[data-testid="task-chat-composer-stack"]')).toBeNull();
    expect(pane?.querySelector('[data-testid="task-chat-human-bubble"]')?.textContent).toBe(queuedComment.body);
    expect(pane?.textContent).toContain("Waiting for agent");
    expect(occurrenceCount(queuedComment.body)).toBe(1);
    expect(props.onInterruptQueued).not.toHaveBeenCalled();
    await act(async () => {
      render(<TaskChatThread {...props} queuedCommentQueue={{ ...queue, entries: [] }} />);
    });
    expect(container.querySelector('[data-testid="task-chat-queued-messages"]')).toBeNull();
    expect(occurrenceCount(queuedComment.body)).toBe(1);
  });

  it("reports the queued message open in the editor, so it is not delivered unsaved", async () => {
    const onQueuedCommentEditingChange = vi.fn();
    const props = { comments: [queuedComment], onAdd: async () => {}, onEditQueuedComment: async () => {},
      onQueuedCommentEditingChange, queuedCommentQueue: queue };
    render(<TaskChatThread {...props} />);
    expect(onQueuedCommentEditingChange).toHaveBeenLastCalledWith(null);
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label^="Queued message actions"]')!;
    await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const edit = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes("Edit message"))!;
    await act(async () => { edit.click(); });
    expect(onQueuedCommentEditingChange).toHaveBeenLastCalledWith(queuedComment.id);
  });

  it("hides queued actions while paused and restores the queue after resume", () => {
    const onSteerQueuedComment = vi.fn(async () => {});
    const props = {
      comments: [queuedComment],
      onAdd: async () => {},
      queuedCommentQueue: queue,
      onEditQueuedComment: async () => {},
      onReorderQueuedComments: async () => {},
      onSteerQueuedComment,
      onDiscardQueuedComment: async () => {},
    };
    render(<TaskChatThread {...props} />);
    expect(container.querySelector('[data-testid="task-chat-queued-messages"]')).not.toBeNull();

    render(<TaskChatThread {...props} composerPause={{ scope: "leaf", onResume: () => {} }} />);
    expect(container.querySelector('[data-testid="paused-composer-takeover"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-queued-messages"]')).toBeNull();
    expect(onSteerQueuedComment).not.toHaveBeenCalled();

    render(<TaskChatThread {...props} />);
    expect(container.querySelector('[data-testid="task-chat-queued-messages"]')).not.toBeNull();
    expect(occurrenceCount(queuedComment.body)).toBe(1);
  });

  it("hides legacy transcript interrupt actions while paused", () => {
    renderThread({
      comments: [{ ...queuedComment, queueState: "queued", queueTargetRunId: "run-1" }],
      onAdd: async () => {},
      onInterruptQueued: async () => {},
      composerPause: { scope: "leaf", onResume: () => {} },
    });
    expect(container.querySelector('[data-testid="paused-composer-takeover"]')).not.toBeNull();
    expect([...container.querySelectorAll("button")].some((button) => button.textContent === "Interrupt")).toBe(false);
  });

  it("suppresses the transcript echo until the queued entry is consumed", async () => {
    const props = {
      comments: [queuedComment],
      onAdd: async () => {},
      queuedCommentQueue: queue,
      onEditQueuedComment: async () => {},
      onReorderQueuedComments: async () => {},
      onSteerQueuedComment: async () => {},
      onDiscardQueuedComment: async () => {},
    };
    render(<TaskChatThread {...props} />);

    const stack = container.querySelector(
      '[data-testid="task-chat-composer-stack"]',
    );
    const queuePane = container.querySelector(
      '[data-testid="task-chat-queued-messages"]',
    );
    expect(queuePane?.parentElement).toBe(stack);
    expect(stack?.classList).not.toContain("gap-2");
    expect(
      container.querySelector(
        '[data-testid="task-chat-queued-message-queued-prp-1"]',
      ),
    ).not.toBeNull();
    expect(occurrenceCount(queuedComment.body)).toBe(1);

    await act(async () => {
      render(
        <TaskChatThread
          {...props}
          queuedCommentQueue={{ ...queue, revision: "revision-2", entries: [] }}
        />,
      );
      await Promise.resolve();
    });

    expect(
      container.querySelector(
        '[data-testid="task-chat-queued-message-queued-prp-1"]',
      ),
    ).toBeNull();
    expect(occurrenceCount(queuedComment.body)).toBe(1);
  });

  it.each(["steer", "interrupt"] as const)("preserves inline %s errors after the optimistic last row clears", async action => {
    let rejectDelivery!: (error: Error) => void;
    const delivery = new Promise<void>((_, reject) => { rejectDelivery = reject; });
    const actionQueue = { ...queue, protocol: action === "interrupt" ? "legacy" as const : queue.protocol };
    const props = { comments: [queuedComment], onAdd: async () => {}, queuedCommentQueue: actionQueue,
      onSteerQueuedComment: () => delivery, onInterruptQueued: () => delivery };
    render(<TaskChatThread {...props} />);
    await act(async () => {
      container.querySelector<HTMLButtonElement>(`[data-testid="task-chat-queued-${action}-queued-prp-1"]`)!.click();
    });
    render(<TaskChatThread {...props} queuedCommentQueue={null} />);
    expect(container.querySelector('[data-testid="task-chat-queued-messages"]')).toBeNull();
    await act(async () => {
      rejectDelivery(new Error("Connection lost"));
      await delivery.catch(() => undefined);
    });
    await act(async () => { render(<TaskChatThread {...props} />); });
    expect(container.textContent).toContain(action === "steer"
      ? "Couldn’t steer. Message is still queued." : "Couldn’t interrupt. Message is still queued.");
    expect(occurrenceCount(queuedComment.body)).toBe(1);
    await act(async () => { render(<TaskChatThread {...props} queuedCommentQueue={null} />); });
    expect(container.querySelector('[data-testid="task-chat-queued-messages"]')).toBeNull();
    expect(container.textContent).not.toContain(action === "steer"
      ? "Couldn’t steer. Message is still queued." : "Couldn’t interrupt. Message is still queued.");
  });

  it.each([
    { targetRunId: "run-1", protocol: "legacy", steeringDisposition: "unsupported" },
    { targetRunId: null, protocol: "legacy", steeringDisposition: "unsupported" },
    { targetRunId: "run-1", protocol: "paperclip_runner_v1", steeringDisposition: "temporarily_unavailable" },
    { targetRunId: "run-1", protocol: "paperclip_runner_v1", steeringDisposition: "unsupported" },
  ] as const)("offers Interrupt for a live $protocol queue with $steeringDisposition steering and Send for a stopped queue ($targetRunId)", ({ targetRunId, protocol, steeringDisposition }) => {
    const onInterruptQueued = vi.fn(async () => {});
    renderThread({
      comments: [
        {
          ...queuedComment,
          clientStatus: "queued",
          queueTargetRunId: "run-1",
        },
      ],
      onAdd: async () => {},
      onInterruptQueued: onInterruptQueued,
      queuedCommentQueue: {
        ...queue,
        targetRunId,
        protocol,
        steeringDisposition,
      },
      onEditQueuedComment: async () => {},
      onReorderQueuedComments: async () => {},
      onSteerQueuedComment: async () => {},
      onDiscardQueuedComment: async () => {},
    });

    expect(
      container.querySelector(
        '[data-testid="task-chat-queued-message-queued-prp-1"]',
      ),
    ).not.toBeNull();
    expect(occurrenceCount(queuedComment.body)).toBe(1);
    expect(container.textContent).not.toContain("QueuedInterrupt");

    const interrupt = container.querySelector<HTMLButtonElement>(
      '[data-testid="task-chat-queued-interrupt-queued-prp-1"]',
    );
    expect(interrupt).not.toBeNull();
    expect(interrupt!.textContent).toBe(targetRunId ? "Interrupt" : "Send");
    expect(onInterruptQueued).not.toHaveBeenCalled();
    flushSync(() => interrupt!.click());
    expect(onInterruptQueued).toHaveBeenCalledWith(targetRunId);
  });

  it.each([false, true])("cancels an optimistic queued row locally before server acknowledgement (conversation=%s)", async conversationMode => {
    const onCancelQueued = vi.fn();
    renderThread({
      conversationMode,
      comments: [],
      onAdd: async () => {},
      onCancelQueued: onCancelQueued,
      queuedCommentQueue: {
        ...queue,
        queueId: null,
        entries: [
          {
            ...queue.entries[0],
            comment: {
              ...queuedComment,
              id: "optimistic-local-1",
              body: "Delete before acknowledgement",
            },
            canEdit: false,
          },
        ],
      },
      onEditQueuedComment: async () => {},
      onReorderQueuedComments: async () => {},
      onSteerQueuedComment: async () => {},
      onDiscardQueuedComment: async () => {},
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="task-chat-queued-discard-optimistic-local-1"]',
        )
        ?.click();
    });

    expect(onCancelQueued).toHaveBeenCalledWith("optimistic-local-1");
    expect(
      container.querySelector(
        '[data-testid="task-chat-queued-message-optimistic-local-1"]',
      ),
    ).toBeNull();
  });

  it("shows sender avatars to the left of Interrupt for queued messages from agents and other users, not the viewer", () => {
    const agentComment = {
      ...queuedComment,
      id: "queued-agent-1",
      authorType: "agent" as const,
      authorAgentId: "agent-pr",
      authorUserId: null,
      body: "GitHub confirms PR merged into master.",
    };
    const otherHumanComment = {
      ...queuedComment,
      id: "queued-other-human-1",
      authorType: "user" as const,
      authorAgentId: null,
      authorUserId: "user-other",
      body: "Please check mobile too.",
    };
    const ownComment = {
      ...queuedComment,
      id: "queued-own-1",
      authorType: "user" as const,
      authorAgentId: null,
      authorUserId: "user-1",
      body: "My own follow-up.",
    };
    renderThread({
      comments: [agentComment, otherHumanComment, ownComment],
      onAdd: async () => {},
      onInterruptQueued: async () => {},
      currentUserId: "user-1",
      agentMap: new Map([
        ["agent-pr", { id: "agent-pr", name: "PR Follow-up" } as Agent],
      ]),
      userProfileMap: new Map([
        ["user-1", { label: "Alex", image: null }],
        ["user-other", { label: "Dana Park", image: "/api/assets/dana/content" }],
      ]),
      queuedCommentQueue: {
        ...queue,
        protocol: "legacy",
        steeringDisposition: "unsupported",
        entries: [
          { comment: agentComment, position: 0, canEdit: false, canDiscard: true },
          { comment: otherHumanComment, position: 1, canEdit: false, canDiscard: false },
          { comment: ownComment, position: 2, canEdit: true, canDiscard: true },
        ],
      },
    });

    const agentSender = container.querySelector<HTMLElement>('[data-testid="task-chat-queued-sender-queued-agent-1"]');
    const agentInterrupt = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-queued-interrupt-queued-agent-1"]');
    expect(agentSender).not.toBeNull();
    expect(agentSender!.getAttribute("aria-label")).toBe("Queued by PR Follow-up");
    expect(agentSender!.nextElementSibling).toBe(agentInterrupt);

    const humanSender = container.querySelector<HTMLElement>('[data-testid="task-chat-queued-sender-queued-other-human-1"]');
    const humanInterrupt = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-queued-interrupt-queued-other-human-1"]');
    expect(humanSender).not.toBeNull();
    expect(humanSender!.getAttribute("aria-label")).toBe("Queued by Dana Park");
    expect(humanSender!.nextElementSibling).toBe(humanInterrupt);

    expect(container.querySelector('[data-testid="task-chat-queued-sender-queued-own-1"]')).toBeNull();
  });
});

describe("TaskChatThread mobile composer dock", () => {
  it.each(["interaction", "document"])("keeps the linked mobile request in the message scroller (%s)", kind => {
    sidebarState.isMobile = true;
    const review = genericPendingRequestConfirmationInteraction;
    const anchor = `interaction-${review.id}`;
    const hash = kind === "interaction" ? `#${anchor}` : `#document-plan&interaction=${review.id}`;
    render(
      <TaskChatScrollNavigation.Provider value={{ key: "review", hash, restore: false }}>
        <TaskChatThread issueId={review.issueId} comments={[]} interactions={[review]} onAdd={vi.fn()} />
      </TaskChatScrollNavigation.Provider>,
    );

    const targets = container.querySelectorAll(`[id="${anchor}"]`);
    expect(targets).toHaveLength(1);
    expect(container.querySelector('[data-testid="task-chat-scroller"]')?.contains(targets[0])).toBe(true);
  });

  it("opens the reviewed revision on its owning task from the mobile composer", () => {
    sidebarState.isMobile = true;
    const review = genericPendingRequestConfirmationInteraction;
    renderThread({
      issueId: review.issueId, comments: [], onAdd: vi.fn(),
      interactions: [{
        ...review,
        payload: { ...review.payload, target: {
          type: "issue_document", key: "pilot-findings", issueId: "owner-task",
          label: "Pilot findings", revisionId: "reviewed-revision", revisionNumber: 2,
        } },
      }],
    });

    const card = container.querySelector('[data-testid="task-chat-composer-takeover"]');
    expect(container.querySelectorAll(`[id="interaction-${review.id}"]`)).toHaveLength(1);
    expect(card?.id).toBe(`interaction-${review.id}`);
    const link = card?.querySelector<HTMLAnchorElement>('a[href^="#document-pilot-findings"]');
    expect(link?.textContent).toContain("Pilot findings");
    expect(link?.getAttribute("href")).toBe(
      `#document-pilot-findings&revision=reviewed-revision&interaction=${review.id}&documentIssue=owner-task`,
    );
  });

  it("scrolls messages independently of the composer on mobile", () => {
    sidebarState.isMobile = true;

    renderThread({
      comments: createLongThreadComments(),
      onAdd: async () => {},
      draftKey: "task-chat-draft:issue-mobile",
    });

    const dock = container.querySelector('[data-testid="task-chat-composer-dock"]');
    const scroller = container.querySelector('[data-testid="task-chat-scroller"]');
    expect(dock).not.toBeNull();
    expect(scroller).not.toBeNull();
    expect(scroller?.textContent).toContain("Thread message 1");
    expect(scroller?.contains(dock)).toBe(false);
  });
});

describe("TaskChatThread live transcript", () => {
  it("collapses the turn plan to its header while a saved interaction opens in the composer", () => {
    nativeTranscriptState.transcriptByRun.set("run-plan-approval", [{
      kind: "provider_activity",
      ts: "2026-08-24T12:00:01.000Z",
      family: "plan",
      eventType: "plan.updated",
      status: "running",
      title: "Plan",
      payload: {
        planId: "turn-1",
        steps: [
          { stepId: "one", body: "Inspect", status: "completed" },
          { stepId: "two", body: "Build", status: "in_progress" },
        ],
      },
    }]);
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: {
        id: "run-plan-approval", status: "running" as const, invocationSource: "issue" as const, triggerDetail: null,
        startedAt: "2026-08-24T12:00:00.000Z", finishedAt: null, createdAt: "2026-08-24T12:00:00.000Z",
        agentId: "agent-1", agentName: "Codex", adapterType: "paperclip_runner", runtimeMode: "native" as const,
      },
      interactions: [{ ...genericPendingRequestConfirmationInteraction, sourceRunId: "run-plan-approval" }],
    });
    const island = container.querySelector('[data-testid="task-chat-turn-status-island"]')!;
    expect(island.querySelector('[data-testid="task-chat-turn-plan-headline"]')?.textContent).toBe("Build");
    expect(island.querySelector('[aria-label="Within-turn checklist"]')).toBeNull();
    expect(island.querySelector('[data-testid="task-chat-turn-plan-header"]')?.tagName).toBe("DIV");
  });

  it("places the turn status island below composer accessories and hides it when the turn is terminal", () => {
    nativeTranscriptState.transcriptByRun.set("run-status", [
      {
        kind: "provider_activity",
        ts: "2026-08-24T12:00:01.000Z",
        family: "plan",
        eventType: "plan.updated",
        status: "running",
        title: "Plan",
        payload: {
          planId: "turn-1",
          steps: [
            { stepId: "one", body: "Inspect", status: "completed" },
            { stepId: "two", body: "Build", status: "in_progress" },
          ],
        },
      },
      {
        kind: "workspace_change",
        ts: "2026-08-24T12:00:02.000Z",
        changeSetId: "turn-1:workspace",
        revision: 1,
        source: "harness_reported",
        complete: false,
        files: [
          {
            path: "ui/src/App.tsx",
            operation: "modify",
            previousPath: null,
            additions: 4,
            deletions: 1,
            binary: false,
            diff: null,
          },
        ],
        totals: { files: 1, additions: 4, deletions: 1 },
        patchArtifactRef: null,
      },
    ]);
    const activeRun = {
      id: "run-status",
      status: "running" as const,
      invocationSource: "issue" as const,
      triggerDetail: null,
      startedAt: "2026-08-24T12:00:00.000Z",
      finishedAt: null,
      createdAt: "2026-08-24T12:00:00.000Z",
      agentId: "agent-1",
      agentName: "Codex",
      adapterType: "paperclip_runner",
      runtimeMode: "native" as const,
    };

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: activeRun,
      composerAccessory: <div data-testid="composer-accessory">Monitor</div>,
    });

    const dock = container.querySelector(
      '[data-testid="task-chat-composer-dock"]',
    )!;
    const accessory = container.querySelector(
      '[data-testid="composer-accessory"]',
    )!;
    const island = container.querySelector(
      '[data-testid="task-chat-turn-status-island"]',
    )!;
    const stack = container.querySelector(
      '[data-testid="task-chat-composer-stack"]',
    )!;
    expect(
      island.querySelector('[data-testid="task-chat-turn-plan-headline"]')?.textContent,
    ).toBe("Build");
    expect(
      island.querySelector('[data-testid="task-chat-turn-plan-progress"]')?.textContent,
    ).toContain("1/2");
    expect(island.querySelector('[aria-current="step"]')?.textContent).toContain("Build");
    expect(island.textContent).toContain("1 file changed");
    expect(accessory.compareDocumentPosition(island)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(island.compareDocumentPosition(stack)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(dock.contains(island)).toBe(true);

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: {
        ...activeRun,
        status: "succeeded",
        finishedAt: "2026-08-24T12:01:00.000Z",
      },
    });
    expect(
      container.querySelector('[data-testid="task-chat-turn-status-island"]'),
    ).toBeNull();
  });

  it("keeps an unlinked persisted runner reply hidden while the live turn still owns that response", () => {
    nativeTranscriptState.transcriptByRun.set("run-runner", [
      {
        kind: "assistant",
        ts: "2026-08-21T15:44:20.000Z",
        text: "Completed the requested streaming test.",
        channel: "final",
        delta: true,
      },
    ]);
    const comment = {
      id: "comment-runner",
      companyId: "company-1",
      issueId: "issue-1",
      authorType: "agent" as const,
      authorAgentId: "agent-1",
      authorUserId: null,
      body: "Completed the requested streaming test.",
      presentation: null,
      metadata: null,
      runId: null,
      createdAt: new Date("2026-08-21T15:44:22.000Z"),
      updatedAt: new Date("2026-08-21T15:44:22.000Z"),
    };

    renderThread({
      comments: [comment],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: {
        id: "run-runner",
        status: "running",
        invocationSource: "issue",
        triggerDetail: null,
        startedAt: "2026-08-21T15:44:00.000Z",
        finishedAt: null,
        createdAt: "2026-08-21T15:44:00.000Z",
        agentId: "agent-1",
        agentName: "Runner",
        adapterType: "paperclip_runner",
        runtimeMode: "native",
      },
    });

    expect(
      container.textContent?.match(/Completed the requested streaming test\./g),
    ).toHaveLength(1);
    expect(
      container.querySelectorAll('[data-testid="task-chat-agent-bubble"]'),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-testid="task-chat-live-transcript"]'),
    ).not.toBeNull();
  });

  it("surfaces the live runtime status while no transcript has streamed yet", () => {
    // Sandbox runs spend their first minutes in preparation phases (config
    // seed, workspace sync) with zero transcript entries. The tail must show
    // the run's runtime-progress status instead of an opaque wait message.
    const baseRun = {
      id: "run-prep",
      status: "running" as const,
      invocationSource: "issue" as const,
      triggerDetail: null,
      startedAt: "2026-08-07T00:00:00.000Z",
      finishedAt: null,
      createdAt: "2026-08-07T00:00:00.000Z",
      agentId: "agent-1",
      agentName: "Coder",
      adapterType: "claude_local",
    };

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: {
        ...baseRun,
        currentStatusMessage: "Syncing workspace to environment",
      },
    });

    const tail = container.querySelector(
      '[data-testid="task-chat-live-transcript"]',
    );
    expect(tail).not.toBeNull();
    expect(tail!.textContent).toContain("Syncing workspace to environment");
    expect(tail!.textContent).not.toContain("Waiting for transcript...");

    // Without a runtime status, the working indicator remains the only visible activity.
    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: { ...baseRun, id: "run-prep-2" },
    });
    const tail2 = container.querySelector(
      '[data-testid="task-chat-live-transcript"]',
    );
    expect(tail2!.textContent).toContain("Working");
    expect(tail2!.textContent).not.toContain("Waiting for transcript...");
  });

  it("does not send a workspace bootstrap failure to connection settings", () => {
    const run = { id: "workspace-prep", status: "running" as const, invocationSource: "issue", triggerDetail: null,
      startedAt: "2026-09-15T10:00:00Z", finishedAt: null, createdAt: "2026-09-15T10:00:00Z",
      agentId: "agent-1", agentName: "Worker", adapterType: "process" };
    render(<TaskChatThread comments={[]} onAdd={async () => {}} issueStatus="in_progress" activeRun={run} />);
    render(<TaskChatThread comments={[]} onAdd={async () => {}} issueStatus="in_progress" linkedRuns={[
      { ...run, runId: run.id, status: "failed", errorCode: "workspace_git_scan_timeout", finishedAt: "2026-09-15T10:00:10Z" },
    ]} />);
    expect(container.textContent).toContain("Workspace setup failed before the agent started.");
    expect(container.textContent).not.toContain("Review the task’s connection");
  });

  it("renders in-flight output through TaskChatLiveTail, dropping the debug plumbing (PAP-463 C1)", () => {
    // Interleave the exact noise the old RunTranscriptView tail surfaced (init
    // row, stdout/stderr/system dumps) with real content. Only the streamed
    // reply markdown and the tool row may reach the thread.
    transcriptState.transcriptByRun.set("run-1", [
      {
        kind: "init",
        ts: "2026-08-07T00:00:00.000Z",
        model: "claude",
        sessionId: "sess-INITMARKER",
      },
      {
        kind: "system",
        ts: "2026-08-07T00:00:00.000Z",
        text: "SYSTEMNOISE environment hint",
      },
      {
        kind: "stdout",
        ts: "2026-08-07T00:00:00.000Z",
        text: "STDOUTNOISE raw json dump",
      },
      {
        kind: "stderr",
        ts: "2026-08-07T00:00:00.000Z",
        text: "STDERRNOISE adapter timeout note",
      },
      {
        kind: "assistant",
        ts: "2026-08-07T00:00:00.000Z",
        text: "Streaming through the shared renderer",
      },
      {
        kind: "tool_call",
        ts: "2026-08-07T00:00:00.000Z",
        name: "Read",
        toolUseId: "t1",
        input: { file_path: "src/app.ts" },
      },
    ]);

    renderThread({
      comments: [],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: {
        id: "run-1",
        status: "running",
        invocationSource: "issue",
        triggerDetail: null,
        startedAt: "2026-08-07T00:00:00.000Z",
        finishedAt: null,
        createdAt: "2026-08-07T00:00:00.000Z",
        agentId: "agent-1",
        agentName: "Coder",
        adapterType: "codex_local",
      },
    });

    const tail = container.querySelector(
      '[data-testid="task-chat-live-transcript"]',
    );
    expect(tail).not.toBeNull();
    // Clean content survives: streamed reply markdown + compact phase summary.
    expect(tail!.textContent).toContain(
      "Streaming through the shared renderer",
    );
    const phaseSummary = tail!.querySelector<HTMLButtonElement>(
      '[data-testid="task-chat-activity-phase-toggle"]',
    );
    expect(phaseSummary?.getAttribute("aria-expanded")).toBe("false");
    expect(tail!.textContent).toContain("src/app.ts");
    // None of the debug plumbing reaches the thread.
    for (const noise of [
      "INITMARKER",
      "SYSTEMNOISE",
      "STDOUTNOISE",
      "STDERRNOISE",
    ]) {
      expect(container.textContent).not.toContain(noise);
    }
  });

  it.each([false, true])("resolves canonical input with stale adapter metadata (saved card: %s)", async (hasSavedCard) => {
    transcriptState.transcriptByRun.set("run-input", [
      {
        kind: "runtime_request",
        ts: "2026-08-23T20:00:00.000Z",
        requestId: "question-1",
        requestKind: "runtime",
        turnId: "turn-1",
        requestType: "input",
        status: "pending",
        prompt: "Codex needs your input.",
        choices: [],
        fields: [],
        questionSet: {
          schema: "paperclip.question_set.v1",
          questions: [
            {
              id: "goal",
              prompt: "What should the server do?",
              required: true,
              answerMode: "single_select",
              options: [{ id: "api", label: "Starter API" }, { id: "worker", label: "Background worker" }],
            },
          ],
        },
      },
    ]);
    const resolveRuntimeRequest = vi
      .spyOn(heartbeatsApi, "resolveRuntimeRequest")
      .mockResolvedValue({} as never);

    const onSubmitInteractionAnswers = vi.fn().mockResolvedValue(undefined);
    const saved = {
      ...questionInteraction("saved-question", "What should the server do?", "2026-08-23T20:00:00.000Z"),
      sourceRunId: "run-input", continuationPolicy: "none",
      payload: { version: 1, runtimeRequestId: "question-1",
        questionSet: transcriptState.transcriptByRun.get("run-input")[0].questionSet,
        questions: [{ id: "goal", prompt: "What should the server do?", required: true, selectionMode: "single",
          options: [{ id: "api", label: "Starter API" }, { id: "worker", label: "Background worker" }] }] },
    } as IssueThreadInteraction;
    render(
      <TaskChatThread
        interactions={hasSavedCard ? [saved] : []}
        onSubmitInteractionAnswers={onSubmitInteractionAnswers}
        comments={[]}
        onAdd={async () => {}}
        issueStatus="in_progress"
        activeRun={{
          id: "run-input",
          status: "running",
          invocationSource: "issue",
          triggerDetail: null,
          startedAt: "2026-08-23T20:00:00.000Z",
          finishedAt: null,
          createdAt: "2026-08-23T20:00:00.000Z",
          agentId: "agent-1",
          agentName: "Runner",
          // Reproduces the lag that caused DOT-202: the transcript already has
          // a Paperclip request while the linked-run adapter classification is
          // still stale.
          adapterType: "codex_local",
        }}
      />,
    );

    const option = Array.from(
      container.querySelectorAll<HTMLElement>('[role="radio"], [role="checkbox"]'),
    ).find(
      (button) => button.textContent?.includes("Starter API"),
    );
    await act(async () => option?.click());
    const submit = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Submit answers",
    );
    await act(async () => submit?.click());

    if (hasSavedCard) {
      expect(resolveRuntimeRequest).not.toHaveBeenCalled();
      expect(onSubmitInteractionAnswers).toHaveBeenCalledWith(saved, [{ questionId: "goal", optionIds: ["api"] }]);
    } else expect(resolveRuntimeRequest).toHaveBeenCalledWith({
      runId: "run-input",
      requestId: "question-1",
      turnId: "turn-1",
      requestKind: "runtime",
      resolution: {
        action: "submit",
        response: {
          schema: "paperclip.question_response.v1",
          answers: { goal: { selectedOptionIds: ["api"] } },
        },
      },
    });
    expect(container.textContent).not.toContain("no longer attached");
  });

  it.each(["comment first", "history first", "navigate away"])("keeps one visible answer across independent completion reads (%s)", async (order) => {
    const run = nativePlanRun("handoff");
    const body = "I’d pick 7.";
    const at = new Date("2026-08-25T18:00:04Z");
    const props = { issueId: "chat", conversationMode: true, compactHistory: true, comments: [], onAdd: async () => {} };
    const linkedRuns = [{ ...run, runId: run.id, status: "succeeded", finishedAt: at.toISOString() }];
    const comments = [{ id: "reply", body, runId: run.id, createdByRunId: run.id, companyId: "company", issueId: props.issueId,
      authorType: "agent" as const, authorAgentId: run.agentId, authorUserId: null, createdAt: at, updatedAt: at,
      metadata: null, presentation: null }];
    const actual = await vi.importActual<typeof nativeTranscripts>("./transcript/useNativeRunTranscripts");
    vi.spyOn(nativeTranscripts, "useNativeRunTranscripts").mockImplementation(actual.useNativeRunTranscripts);
    const event: HeartbeatRunEvent = {
      id: 1, seq: 1, runId: run.id, companyId: "company", agentId: run.agentId,
      createdAt: at, eventType: "item.completed", stream: null, level: null, color: null, message: null,
      payload: { prpEvent: { schema: "paperclip.prp.event.v1", schemaVersion: 1, runId: run.id,
        eventType: "item.completed", itemId: "answer", emittedAt: at.toISOString(),
        payload: { kind: "agentMessage", channel: "final", text: body } } },
    };
    vi.spyOn(heartbeatsApi, "conversationEvents").mockResolvedValueOnce([event]).mockResolvedValue([]);
    const expectOneReply = () => expect(container.textContent?.split(body)).toHaveLength(2);
    await act(async () => renderThread({ ...props, activeRun: run }));
    expectOneReply();
    // The active run can clear before either persisted query returns.
    renderThread(props);
    expectOneReply();
    if (order === "navigate away") {
      renderThread({ ...props, issueId: "other-chat" });
      expect(container.textContent).not.toContain(body);
      renderThread(props);
      expect(container.textContent).not.toContain(body);
      return;
    }
    renderThread({ ...props, ...(order === "comment first" ? { comments } : { linkedRuns }) });
    expectOneReply();
    renderThread({ ...props, comments, linkedRuns });
    expectOneReply();
    expect(container.querySelector('[data-testid="task-chat-live-transcript"]')).toBeNull();
  });

  it.each(["done", "yielded"])(
    "renders one native turn while its completion comment refresh is delayed: %s",
    (disposition) => {
      const runId = "native-delayed-comment";
      const summary = "DELAYED-CANONICAL-REPLY";
      nativeTranscriptState.transcriptByRun.set(runId, [
        assistantEntry("2026-08-07T00:00:01Z", "UNIQUE-PROGRESS-LINE", "progress"),
        assistantEntry("2026-08-07T00:00:02Z", summary, "final"),
        {
          kind: "run_result",
          ts: "2026-08-07T00:00:03Z",
          disposition,
          summary,
          objectiveSatisfied: true,
          verification: [],
          remainingWork: [],
          blocker: null,
          artifacts: [],
          ...(disposition === "yielded"
            ? {
                acceptedResponseWake: {
                  runId,
                  sourceEventId: "accepted-result",
                },
              }
            : {}),
        },
        {
          kind: "run_terminal",
          ts: "2026-08-07T00:00:04Z",
          turnState: "completed",
          runState: "succeeded",
          disposition,
        },
      ]);
      const activeRun = {
        id: runId,
        runtimeMode: "native" as const,
        status: "running",
        invocationSource: "issue" as const,
        triggerDetail: null,
        startedAt: "2026-08-07T00:00:00Z",
        createdAt: "2026-08-07T00:00:00Z",
        finishedAt: null,
        agentId: "agent-1",
        agentName: "Runner",
        adapterType: "paperclip_runner",
      };
      const linkedRun = {
        ...activeRun,
        runId,
        status: "succeeded",
        finishedAt: "2026-08-07T00:00:05Z",
        resultJson: {
          nativeResult: {
            schema: "paperclip.run_result.v1",
            reportedWorkDisposition: disposition,
            summary,
          },
          presentationDecision: {
            schema: "paperclip.run_presentation_decision.v1",
            chosenSource: "existing_issue_comment",
            commentId: "delayed-comment",
          },
        },
      };
      const workingSnapshot = {
        agentMap: new Map([[activeRun.agentId, { id: activeRun.agentId, name: activeRun.agentName, adapterType: activeRun.adapterType } as Agent]]),
        issueAssigneeAgentId: activeRun.agentId,
        interruption: {
          state: "working" as const, responsibility: "system" as const, canRetry: false,
          intentId: null, userAction: null, nextRetryAt: null, sourceRunIds: [runId],
          observedRunId: runId, observedRunStatus: "running",
        },
      };
      renderThread({
        ...workingSnapshot,
        comments: [],
        onAdd: async () => {},
        issueStatus: "in_progress",
        activeRun: activeRun,
      });
      const expectReplyLayout = () => {
        const reply = container.querySelector('[data-conversation-text="final"]');
        expect(reply?.textContent).toContain(summary);
        expect(reply?.parentElement?.querySelector('button[aria-label="Copy message"]')).toBeTruthy();
      };
      // The terminal run/event query wins the race, but the canonical comment
      // request is still pending. The settled answer already owns the turn.
      renderThread({
        ...workingSnapshot,
        comments: [],
        onAdd: async () => {},
        issueStatus: "in_progress",
        linkedRuns: [linkedRun],
      });
      expandWorkedRow();
      expect(container.textContent?.split("UNIQUE-PROGRESS-LINE")).toHaveLength(
        2,
      );
      expect(container.textContent?.split(summary)).toHaveLength(2);
      expectReplyLayout();
      expect(container.textContent).not.toContain("Getting ready");
      expect(
        container.querySelector('[data-testid="task-chat-live-transcript"]'),
      ).toBeNull();
      renderThread({
        ...workingSnapshot,
        comments: [
          {
            id: "delayed-comment",
            companyId: "company-1",
            issueId: "issue-1",
            authorType: "agent",
            authorAgentId: "agent-1",
            authorUserId: null,
            createdByRunId: runId,
            runId,
            body: summary,
            presentation: null,
            metadata: null,
            createdAt: new Date("2026-08-07T00:00:05Z"),
            updatedAt: new Date("2026-08-07T00:00:05Z"),
          },
        ],
        onAdd: async () => {},
        issueStatus: "in_progress",
        linkedRuns: [linkedRun],
      });
      expect(container.textContent?.split("UNIQUE-PROGRESS-LINE")).toHaveLength(
        2,
      );
      expect(container.textContent?.split(summary)).toHaveLength(2);
      expectReplyLayout();
      expect(container.textContent).not.toContain("Getting ready");
      expect(
        container.querySelector('[data-testid="task-chat-final-response"]'),
      ).toBeNull();
    },
  );

  it.each([
    ["openai_dot", "Dot"],
    ["grok_bot", "Grok Bot"],
    ["muse", "Muse"],
    ["claude_duet", "Claude Duet"],
  ] as const)("explains an expired %s pickup and links to that run during recovery", (pickupExpiredFor, name) => {
    const runId = "missed-pickup";
    const execution: ExecutionProjection = {
      phase: "recovery_needed", label: "Stopped", cause: "provider_effect_inventory_unavailable", canStop: false, pickupExpiredFor,
      lastConfirmedActivityAt: null, retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null,
      nextAction: null, permittedActions: ["inspect_run"], predecessorRunId: null, successorRunId: null,
    };
    const run = {
      runId, runtimeMode: "native" as const, status: "failed", agentId: "agent", adapterType: "paperclip_runner",
      createdAt: "2026-12-01T10:00:00Z", startedAt: "2026-12-01T10:00:00Z", finishedAt: "2026-12-01T10:10:05Z",
      errorCode: "native_provider_terminal_failed", error: null, resultJson: null, execution,
    };
    const props = {
      issueId: "chat", issueStatus: "blocked", issueAssigneeAgentId: "agent", conversationMode: true,
      comments: [], onAdd: async () => {}, onCancelRun: vi.fn(), onRetryFailedRun: vi.fn(),
      // The agent can change providers after the assignment expired.
      agentMap: new Map([["agent", grokRunnerAgent("agent")]]),
      linkedRuns: [run],
      interruption: { state: "failed" as const, responsibility: "system" as const, userAction: null, canRetry: false,
        intentId: null, nextRetryAt: null, observedRunId: runId, observedRunStatus: "failed", sourceRunIds: [runId] },
    };
    nativeTranscriptState.transcriptByRun.set(runId, [
      { kind: "run_terminal", ts: run.finishedAt, turnState: "failed", runState: "failed", disposition: "blocked" },
    ]);
    renderThread(props);
    expect(container.textContent).toContain("Failed after 10m 5s");
    expect(container.textContent).toContain(`This assignment expired before ${name} accepted it.`);
    expect(container.querySelector('a[href="/agents/my-grok/runs/missed-pickup"]')?.textContent).toBe("View run");
    const runtime = container.querySelector('a[href="/agents/my-grok/runtime"]');
    if (pickupExpiredFor === "claude_duet") {
      expect(runtime).toBeNull();
      expect(container.textContent).toContain("new assignment");
      expect(container.textContent).toContain("fresh pickup prompt");
    } else {
      expect(runtime?.textContent).toBe("Runtime settings");
    }
    expect(container.textContent).not.toMatch(/native_provider|Try again|Copy .*pickup prompt/);
    expect(container.querySelector('[data-testid="task-chat-composer-stop"]')).toBeNull();
    // Older recovery notices were saved without a recoveryResponsibility.
    renderThread({ ...props, comments: [{
      id: "recovery-after-expiry", issueId: "chat", companyId: "company", authorType: "system",
      authorAgentId: null, authorUserId: null, metadata: null,
      body: "Paperclip retried continuation, but it still has no live execution path.",
      presentation: { kind: "system_notice", title: "No live execution path", tone: "danger", detailsDefaultOpen: false },
      createdAt: new Date("2026-12-01T10:10:06Z"), updatedAt: new Date("2026-12-01T10:10:06Z"),
    }] });
    expect(container.textContent).toContain("No live execution path");
    expect(container.textContent).toContain(`This assignment expired before ${name} accepted it.`);
    expect(container.querySelector('a[href="/agents/my-grok/runs/missed-pickup"]')?.textContent).toBe("View run");
    expect(container.textContent).not.toContain("Try again");
    renderThread({ ...props, agentMap: undefined, interruption: null });
    expect(container.querySelector('a[href="/agents/agent/runs/missed-pickup"]')?.textContent).toBe("View run");
    expect(container.textContent).not.toContain("Try again");
    renderThread({ ...props, linkedRuns: [{ ...run, execution: { ...execution, pickupExpiredFor: undefined },
      error: "Private provider text: assignment expired" }] });
    expect(container.textContent).not.toMatch(/assignment expired|Private provider text|Runtime settings/);
    renderThread({ ...props, issueStatus: "done" });
    expect(container.textContent).not.toContain("This assignment expired");
  });

  it("rechecks temporary recovery once without inventing a new run for the saved failure", async () => {
    vi.useFakeTimers();
    try {
      const runId = "expired";
      const waiting = { state: "working" as const, responsibility: "system" as const, userAction: null, canRetry: false,
        intentId: null, nextRetryAt: null, observedRunId: runId, observedRunStatus: "failed", sourceRunIds: [runId], recheckAfterMs: 2_000 };
      const props = {
        issueId: "issue", issueStatus: "blocked", issueAssigneeAgentId: "agent", conversationMode: true,
        comments: [], onAdd: async () => {}, onCancelRun: vi.fn(),
        agentMap: new Map([["agent", { id: "agent", name: "Worker", adapterType: "paperclip_runner" } as Agent]]),
        linkedRuns: [{ runId, runtimeMode: "native" as const, status: "failed", agentId: "agent", agentName: "Worker",
          adapterType: "paperclip_runner", createdAt: "2026-12-01T10:00:00Z", startedAt: "2026-12-01T10:00:00Z",
          finishedAt: "2026-12-01T10:10:08Z", errorCode: "native_provider_terminal_failed" }],
      };
      const refresh = vi.fn();
      nativeTranscriptState.transcriptByRun.set(runId, [
        { kind: "run_terminal", ts: "2026-12-01T10:10:08Z", turnState: "failed", runState: "failed", disposition: "blocked" },
      ]);
      renderThread({ ...props, interruption: { ...waiting, intentId: "real-retry" }, onRefreshLatestComments: refresh });
      expect(container.querySelector('[data-testid="task-chat-composer-stop"]')).not.toBeNull();
      renderThread({ ...props, interruption: { ...waiting, observedRunId: "another-run" }, onRefreshLatestComments: refresh });
      expect(container.textContent).toContain("Getting ready");
      renderThread({ ...props, interruption: waiting, onRefreshLatestComments: refresh });
      expect(container.textContent).toContain("Failed after 10m 8s");
      expect(container.textContent).not.toContain("Getting ready");
      expect(container.textContent).not.toContain("Working");
      expect(container.querySelector('[data-testid="task-chat-composer-stop"]')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_999); });
      expect(refresh).not.toHaveBeenCalled();
      renderThread({ ...props, interruption: { ...waiting }, onRefreshLatestComments: refresh });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(refresh).toHaveBeenCalledTimes(1);
      renderThread({ ...props, interruption: { ...waiting, state: "failed", recheckAfterMs: undefined }, onRefreshLatestComments: refresh });
      expect(container.textContent).not.toContain("Getting ready");
      expect(container.querySelector('[data-testid="task-chat-composer-stop"]')).toBeNull();
      renderThread({ ...props, interruption: waiting, onRefreshLatestComments: refresh });
      renderThread({ ...props, interruption: { ...waiting, observedRunStatus: "succeeded",
        recoveryStep: "finishing_recovery", recheckAfterMs: undefined }, onRefreshLatestComments: refresh });
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(container.textContent).toContain("Getting ready");
      expect(refresh).toHaveBeenCalledTimes(1);
      const onAdd = vi.fn(async () => {});
      renderThread({ ...props, interruption: waiting, onAdd });
      await act(async () => { editorCallbacks.change("Try another question."); });
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click(); });
      expect(onAdd).toHaveBeenCalledOnce();
      expect(container.textContent).toContain("Getting ready");
      expect(container.querySelector('[data-testid="task-chat-composer-stop"]')).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it.each([["failed", "Failed"], ["timed_out", "Timed out"]] as const)("distinguishes a %s native turn from Stop", (status, label) => {
    const runId = "failed-no-reply";
    nativeTranscriptState.transcriptByRun.set(runId, [
      { kind: "run_terminal", ts: "2026-11-06T15:14:26Z", turnState: "failed", runState: "failed", disposition: "blocked" },
    ]);
    renderThread({
      comments: [], onAdd: async () => {}, issueStatus: "blocked",
      interruption: { state: "failed", responsibility: "system", userAction: null, canRetry: true,
        intentId: null, nextRetryAt: null, observedRunId: runId, observedRunStatus: status, sourceRunIds: [runId] },
      linkedRuns: [{ runId, runtimeMode: "native", status, agentId: "agent-1", agentName: "Researcher", adapterType: "paperclip_runner",
        createdAt: "2026-11-06T15:14:05Z", startedAt: "2026-11-06T15:14:05Z", finishedAt: "2026-11-06T15:14:26Z" }],
    });
    expect(container.textContent).toContain(`${label} after 21s`);
    expect(container.textContent).not.toContain("Stopped");
  });

  it("renders one Stopped row when an interrupted native turn settles without a reply", () => {
    const runId = "native-interrupted";
    nativeTranscriptState.transcriptByRun.set(runId, [
      assistantEntry("2026-11-06T15:14:05Z", "INTERRUPTED-PROGRESS-LINE", "progress"),
      { kind: "run_terminal", ts: "2026-11-06T15:14:26Z", turnState: "cancelled", runState: "cancelled", disposition: "blocked" },
    ]);
    const activeRun = {
      id: runId, runtimeMode: "native" as const, status: "running", invocationSource: "issue" as const,
      triggerDetail: null, startedAt: "2026-11-06T15:14:05Z", createdAt: "2026-11-06T15:14:05Z", finishedAt: null,
      agentId: "agent-1", agentName: "Researcher", adapterType: "paperclip_runner",
    };
    renderThread({ comments: [], onAdd: async () => {}, issueStatus: "in_progress", activeRun });
    // Interrupt cancels the turn. A stopped turn posts no reply comment, so the
    // settled turn alone owns it; the live tail must not render a second row.
    renderThread({
      comments: [], onAdd: async () => {}, issueStatus: "in_progress",
      linkedRuns: [{ ...activeRun, runId, status: "cancelled", finishedAt: "2026-11-06T15:14:26Z",
        errorCode: "operator_interrupted", resultJson: { operatorInterrupted: true, cancelledByActorType: "user" } }],
    });
    expect(container.querySelector('[data-testid="task-chat-live-transcript"]')).toBeNull();
    expect(container.textContent?.split("INTERRUPTED-PROGRESS-LINE")).toHaveLength(2);
    expect(container.textContent?.match(/Stopped (for|after) /g)).toHaveLength(1);
  });

  it("keeps the transcript mounted through run settle until the settled turn renders (PAP-462 B4)", () => {
    transcriptState.transcriptByRun.set("run-1", [
      {
        kind: "assistant",
        ts: "2026-08-07T00:00:00.000Z",
        text: "Last words before the run stops",
      },
    ]);

    const liveProps = {
      comments: [] as never[],
      onAdd: async () => {},
      issueStatus: "in_progress",
      activeRun: {
        id: "run-1",
        status: "running",
        invocationSource: "issue" as const,
        triggerDetail: null,
        startedAt: "2026-08-07T00:00:00.000Z",
        finishedAt: null,
        createdAt: "2026-08-07T00:00:00.000Z",
        agentId: "agent-1",
        agentName: "Coder",
        adapterType: "codex_local",
      },
    };

    render(<TaskChatThread {...liveProps} />);
    expect(
      container.querySelector('[data-testid="task-chat-live-transcript"]'),
    ).not.toBeNull();

    // The run settles: the issue goes terminal and the run reports succeeded, so
    // `liveRun` flips to null — but no reply comment has landed yet. The
    // transcript must NOT vanish; it stays mounted (now as a settled tail) until
    // its settled turn/comment renders.
    render(
      <TaskChatThread
        {...liveProps}
        issueStatus="done"
        activeRun={{
          ...liveProps.activeRun,
          status: "succeeded",
          finishedAt: "2026-08-07T00:01:00.000Z",
        }}
      />,
    );

    expect(
      container.querySelector('[data-testid="task-chat-live-transcript"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("Last words before the run stops");
    // The pill has settled to its "Worked" state rather than flipping back to a
    // spinner while it waits for the reply comment.
    expect(container.textContent).toContain("Worked");
  });
});

describe("TaskChatThread composer execution controls", () => {
  it("reconciles a timed-out Stop from exact company-bound historical proof after its live action disappears", async () => {
    vi.useFakeTimers();
    try {
      const run = { id: "stopped-run", status: "running", runtimeMode: "native" as const, invocationSource: "issue", triggerDetail: null,
        startedAt: "2026-11-03T15:00:00Z", finishedAt: null, createdAt: "2026-11-03T15:00:00Z", agentId: "agent-1", agentName: "Alex", adapterType: "paperclip_runner" };
      const requested: Partial<HeartbeatRun> & { runtimeMode: "native" } = {
        id: run.id, companyId: "company", status: "cancelled", runtimeMode: "native",
        resultJson: { executionCancellation: { state: "requested" } },
      };
      const onStop = () => waitForStoppedRuns([run.id], { timeoutMs: 1000, getRun: async () => requested as HeartbeatRun });
      const base = { comments: [], onAdd: async () => {}, issueStatus: "in_progress", companyId: "company" };
      render(<TaskChatThread {...base} activeRun={run} onCancelRun={onStop} />);
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')!.click(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("stop was requested");
      const historical = { runId: run.id, agentId: run.agentId, adapterType: run.adapterType, createdAt: run.createdAt,
        startedAt: run.startedAt, finishedAt: run.startedAt, status: "cancelled", runtimeMode: "native" as const,
        resultJson: { executionCancellation: { state: "acknowledged" }, nativeCancellation: {
          schema: "paperclip.native-cancellation.v1", runId: run.id, companyId: "company", dispatchState: "acknowledged" } } };
      render(<TaskChatThread {...base} linkedRuns={[{ ...historical, runtimeMode: undefined }]} />);
      await act(async () => {}); expect(container.querySelector('[role="alert"]')).not.toBeNull();
      render(<TaskChatThread {...base} linkedRuns={[{ ...historical, resultJson: { executionCancellation: { state: "acknowledged" } } }]} />);
      await act(async () => {}); expect(container.querySelector('[role="alert"]')).not.toBeNull();
      render(<TaskChatThread {...base} linkedRuns={[{ ...historical, resultJson: { ...historical.resultJson,
        nativeCancellation: { ...historical.resultJson.nativeCancellation, companyId: "foreign" } } }]} />);
      await act(async () => {}); expect(container.querySelector('[role="alert"]')).not.toBeNull();
      render(<TaskChatThread {...base} linkedRuns={[historical]} />);
      await act(async () => {}); expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it.each(["process", "paperclip_runner"])("passes the task's stop action through for %s execution", async (adapterType) => {
    const onStop = vi.fn(async () => {});
    const run = {
      id: "task-run", status: "running", runtimeMode: adapterType === "process" ? "legacy" as const : "native" as const,
      invocationSource: "issue", triggerDetail: null, startedAt: "2026-09-09T12:00:00Z", finishedAt: null,
      createdAt: "2026-09-09T12:00:00Z", agentId: "agent-1", agentName: "Alex", adapterType,
    };
    render(<TaskChatThread comments={[]} onAdd={async () => {}} issueStatus="in_progress" activeRun={run} onCancelRun={onStop} stopScope="subtree" />);
    const button = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')!;
    expect(button.title).toBe("Stop response");
    await act(async () => { button.click(); });
    expect(onStop).toHaveBeenCalledOnce();
    render(<TaskChatThread comments={[]} onAdd={async () => {}} issueStatus="in_progress" activeRun={run} onCancelRun={onStop} stopPending />);
    expect(container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')?.disabled).toBe(true);
  });
  it("offers Stop where a running task's Stop lives while its run is still waiting in line", async () => {
    const onStop = vi.fn(async () => {});
    const waiting = { id: "waiting-run", status: "queued", invocationSource: "assignment", triggerDetail: null, startedAt: null,
      finishedAt: null, createdAt: "2026-11-13T12:00:00Z", agentId: "agent-1", agentName: "Codie", adapterType: "codex_local" };
    render(<TaskChatThread comments={[]} onAdd={async () => {}} issueStatus="todo" liveRuns={[waiting]} onCancelRun={onStop} />);
    const button = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    expect(button).not.toBeNull();
    await act(async () => { button!.click(); });
    expect(onStop).toHaveBeenCalledOnce();
  });
  it("offers Stop immediately during optimistic startup before a live run appears and clears Getting ready", async () => {
    let resolveAdd!: () => void;
    const onAdd = vi.fn(() => new Promise<void>((resolve) => { resolveAdd = resolve; }));
    const onStop = vi.fn(async () => {});
    const agentMap = new Map([["agent-1", { id: "agent-1", name: "Codie", status: "idle" as const, adapterType: "paperclip_runner" }]]);
    render(
      <TaskChatThread
        comments={[]}
        onAdd={onAdd}
        issueId="issue-1"
        issueStatus="todo"
        issueAssigneeAgentId="agent-1"
        agentMap={agentMap as never}
        onCancelRun={onStop}
      />,
    );
    await act(async () => { editorCallbacks.change("half-finished message"); });
    const send = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!;
    await act(async () => { send.click(); });
    expect(container.textContent).toContain("Getting ready");
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    expect(stop).not.toBeNull();
    await act(async () => {
      resolveAdd();
      stop!.click();
    });
    expect(onStop).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Getting ready");
  });
  it("keeps Getting ready visible and shows an error if startup Stop fails before cancelling a run", async () => {
    const onStop = vi.fn(async () => {
      throw new Error("Could not find a starting run to stop yet. Try Stop again if the agent starts.");
    });
    const agentMap = new Map([["agent-1", { id: "agent-1", name: "Codie", status: "idle" as const, adapterType: "paperclip_runner" }]]);
    render(
      <TaskChatThread
        comments={[]}
        onAdd={async () => {}}
        issueId="issue-1"
        issueStatus="todo"
        issueAssigneeAgentId="agent-1"
        agentMap={agentMap as never}
        onCancelRun={onStop}
      />,
    );
    await act(async () => { editorCallbacks.change("half-finished message"); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click();
    });
    expect(container.textContent).toContain("Getting ready");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')!.click();
    });
    expect(onStop).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Getting ready");
    expect(container.textContent).toContain("Could not find a starting run to stop yet.");
    expect(container.querySelector('[data-testid="task-chat-composer-stop"]')).not.toBeNull();
  });
  it("does not clear a newer message's Getting ready state when an earlier Stop finishes", async () => {
    let resolveStop!: () => void;
    const onStop = vi.fn(() => new Promise<void>((resolve) => { resolveStop = resolve; }));
    const agentMap = new Map([["agent-1", { id: "agent-1", name: "Codie", status: "idle" as const, adapterType: "paperclip_runner" }]]);
    render(
      <TaskChatThread
        comments={[]}
        onAdd={async () => {}}
        issueId="issue-1"
        issueStatus="todo"
        issueAssigneeAgentId="agent-1"
        agentMap={agentMap as never}
        onCancelRun={onStop}
      />,
    );
    await act(async () => { editorCallbacks.change("first message"); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click();
    });
    expect(container.textContent).toContain("Getting ready");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]')!.click();
    });
    // Send a second message while the earlier Stop is still in flight.
    await act(async () => { editorCallbacks.change("second message"); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click();
    });
    await act(async () => { resolveStop(); });
    expect(container.textContent).toContain("Getting ready");
    expect(container.querySelector('[data-testid="task-chat-composer-stop"]')).not.toBeNull();
  });
  it("keeps Stop available alongside Send while a run is booting and the user types a draft", async () => {
    const onStop = vi.fn(async () => {});
    const booting = {
      id: "booting-run",
      status: "running",
      runtimeMode: "native" as const,
      startupStage: "starting_environment" as const,
      invocationSource: "assignment",
      triggerDetail: null,
      startedAt: "2026-12-04T15:00:00Z",
      finishedAt: null,
      createdAt: "2026-12-04T15:00:00Z",
      agentId: "agent-1",
      agentName: "Codie",
      adapterType: "paperclip_runner",
    };
    render(<TaskChatThread comments={[]} onAdd={async () => {}} issueStatus="in_progress" liveRuns={[booting]} onCancelRun={onStop} />);
    await act(async () => { editorCallbacks.change("it's your job"); });
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    const send = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]');
    expect(stop).not.toBeNull();
    expect(send).not.toBeNull();
    await act(async () => { stop!.click(); });
    expect(onStop).toHaveBeenCalledOnce();
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="task-chat-composer-input"] textarea')?.value ?? "it's your job").toBe("it's your job");
  });
  it("does not offer Stop for settled work even when a callback is available", () => {
    render(<TaskChatThread comments={[]} onAdd={async () => {}} issueStatus="todo" onCancelRun={vi.fn()} />);
    expect(container.querySelector('[data-testid="task-chat-composer-stop"]')).toBeNull();
  });
});

it("explains a missing provider runtime with an installation repair", () => {
  renderThread({
    comments: [],
    onAdd: async () => {},
    linkedRuns: [{
      runId: "missing-runtime", runtimeMode: "native", status: "failed", errorCode: "native_provider_runtime_missing",
      agentId: "agent-1", agentName: "Content Strategist", adapterType: "paperclip_runner",
      createdAt: "2026-10-11T11:19:08Z", startedAt: "2026-10-11T11:19:08Z", finishedAt: "2026-10-11T11:19:14Z",
    }],
  });
  expect(container.textContent).toContain("Runtime missing");
  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-collapsible-marker"] button[aria-expanded]')!;
  flushSync(() => toggle.click());
  expect(container.textContent).toContain("Reinstall or rebuild Paperclip");
  expect(container.textContent).toContain("test the agent's runtime");
});

it("keeps each consecutive native runner turn's progress commentary on its own reply instead of stacking onto the latest message", () => {
  nativeTranscriptState.transcriptByRun.set("codie-run-1", [
    assistantEntry("2026-12-04T17:18:17.000Z", "I'll check the setup task's final notes.", "progress"),
    assistantEntry("2026-12-04T17:18:39.000Z", "PAP-7268 is complete (first update).", "final"),
  ]);
  nativeTranscriptState.transcriptByRun.set("codie-run-2", [
    assistantEntry("2026-12-04T17:52:43.000Z", "I'll check the latest saved result for PAP-7268.", "progress"),
    assistantEntry("2026-12-04T17:53:12.000Z", "PAP-7268 is Done (second update).", "final"),
  ]);

  const codie = { id: "agent-codie", name: "Codie", urlKey: "codie", icon: null } as unknown as Agent;
  renderThread({
    issueId: "chat-codie",
    conversationMode: true,
    agentMap: new Map([[codie.id, codie]]),
    comments: [
      {
        id: "reply-1",
        companyId: "company-1",
        issueId: "chat-codie",
        authorType: "agent",
        authorAgentId: codie.id,
        authorUserId: null,
        body: "PAP-7268 is complete (first update).",
        presentation: null,
        metadata: null,
        runId: "codie-run-1",
        createdByRunId: "codie-run-1",
        createdAt: new Date("2026-12-04T17:18:41.000Z"),
        updatedAt: new Date("2026-12-04T17:18:41.000Z"),
      },
      {
        id: "cross-task-msg",
        companyId: "company-1",
        issueId: "chat-codie",
        authorType: "agent",
        authorAgentId: codie.id,
        authorUserId: null,
        body: "- Native recovery PR #23696 merged.",
        presentation: null,
        metadata: {
          version: 1,
          sections: [],
          chatMessage: {
            sourceTaskId: "task-7354",
            sourceTaskIdentifier: "PAP-7354",
            sourceRunId: "other-task-run",
            contentHash: "hash-1",
          },
        },
        runId: "other-task-run",
        createdByRunId: "other-task-run",
        createdAt: new Date("2026-12-04T17:35:00.000Z"),
        updatedAt: new Date("2026-12-04T17:35:00.000Z"),
      },
      {
        id: "reply-2",
        companyId: "company-1",
        issueId: "chat-codie",
        authorType: "agent",
        authorAgentId: codie.id,
        authorUserId: null,
        body: "PAP-7268 is Done (second update).",
        presentation: null,
        metadata: null,
        runId: "codie-run-2",
        createdByRunId: "codie-run-2",
        createdAt: new Date("2026-12-04T17:53:15.000Z"),
        updatedAt: new Date("2026-12-04T17:53:15.000Z"),
      },
    ],
    onAdd: async () => {},
    linkedRuns: [
      {
        runId: "codie-run-1",
        runtimeMode: "native",
        status: "succeeded",
        agentId: codie.id,
        agentName: "Codie",
        adapterType: "paperclip_runner",
        createdAt: "2026-12-04T17:17:24.000Z",
        startedAt: "2026-12-04T17:17:24.000Z",
        finishedAt: "2026-12-04T17:18:39.000Z",
        execution: { phase: "completed", label: "Completed", canStop: false, cause: null, lastConfirmedActivityAt: null, retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null, nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null },
      },
      {
        runId: "codie-run-2",
        runtimeMode: "native",
        status: "succeeded",
        agentId: codie.id,
        agentName: "Codie",
        adapterType: "paperclip_runner",
        createdAt: "2026-12-04T17:52:00.000Z",
        startedAt: "2026-12-04T17:52:00.000Z",
        finishedAt: "2026-12-04T17:53:12.000Z",
        execution: { phase: "completed", label: "Completed", canStop: false, cause: null, lastConfirmedActivityAt: null, retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null, nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null },
      },
    ],
  });

  const firstCommentEl = container.querySelector("#comment-reply-1");
  const secondCommentEl = container.querySelector("#comment-reply-2");
  expandWorkedRow(firstCommentEl!);
  expandWorkedRow(secondCommentEl!);
  expect(firstCommentEl?.textContent).toContain("I'll check the setup task's final notes.");
  expect(firstCommentEl?.textContent).not.toContain("I'll check the latest saved result for PAP-7268.");
  expect(secondCommentEl?.textContent).toContain("I'll check the latest saved result for PAP-7268.");
  expect(secondCommentEl?.textContent).not.toContain("I'll check the setup task's final notes.");
});

describe("fast-response causal ordering and queued-tray visibility", () => {
  const ponytail = { id: "agent-ponytail", name: "Ponytail", urlKey: "ponytail", icon: null } as unknown as Agent;

  function exchange() {
    const run = nativeRunningRun();
    const prompt = { ...createLongThreadComments()[0], consumedByRunId: run.id, body: "Can we simplify storage?" };
    const receipt = { ...createLongThreadComments()[1], authorType: "agent" as const, authorUserId: null,
      authorAgentId: run.agentId, origin: "fast_response" as const, fastResponseSourceCommentId: prompt.id,
      id: "receipt", body: "I’ll review the proposal." };
    const finishedAt = "2026-08-25T18:00:04.000Z";
    const answer = { ...receipt, id: "answer", body: "One store is enough.", origin: "comment" as const,
      fastResponseSourceCommentId: undefined, runId: run.id, createdByRunId: run.id, createdAt: new Date(finishedAt) };
    const linked = { ...run, runId: run.id, finishedAt, status: "succeeded" };
    const props = { issueId: prompt.issueId, onAdd: async () => {}, onVote: vi.fn(),
      agentMap: new Map([[run.agentId, { id: run.agentId, name: run.agentName } as Agent]]) };
    return { run, linked, prompt, receipt, answer, props };
  }

  it.each([true, false])("continues the fast reply through streaming, save and reload with activity last (streamlined=%s)", async (streamlined) => {
    streamlinedState.enabled = streamlined;
    const { run, linked, prompt, receipt, answer, props } = exchange();
    const progress = assistantEntry(run.startedAt, "Inspecting storage.", "progress");
    const final = assistantEntry(linked.finishedAt, answer.body, "final");
    const comments = [prompt, receipt];
    const expectOneReply = () => {
      expect(container.querySelectorAll('[data-testid="task-chat-agent-identity"]')).toHaveLength(1);
      expect(container.querySelectorAll('[data-testid="task-chat-bubble-actions"]')).toHaveLength(1);
      expect(container.querySelectorAll('[aria-label="Message details"]')).toHaveLength(1);
      expect(container.querySelector("#comment-receipt")?.textContent).toContain(receipt.body);
      const text = container.textContent!;
      expect(text.split(receipt.body)).toHaveLength(2);
      expect(text.split(answer.body)).toHaveLength(2);
      expect(text.indexOf(receipt.body)).toBeLessThan(text.indexOf(answer.body));
      expect(text.indexOf(answer.body)).toBeLessThan(text.indexOf("Activity"));
    };
    nativeTranscriptState.transcriptByRun.set(run.id, [progress]);
    render(<TaskChatThread {...props} comments={comments} activeRun={run} />);
    expect(container.querySelectorAll('[data-testid="task-chat-agent-identity"]')).toHaveLength(1);
    expect(container.querySelector('#comment-receipt button')).toBeNull();
    expect(container.textContent).toContain(progress.text);
    nativeTranscriptState.transcriptByRun.set(run.id, [progress, final]);
    render(<TaskChatThread {...props} comments={comments} activeRun={run} />);
    expectOneReply();
    for (const key of [undefined, "reload"]) {
      render(<TaskChatThread key={key} {...props} comments={[...comments, answer]} linkedRuns={[linked]} />);
      await settleThreadLayout();
      expectOneReply();
      expect(container.querySelector('#comment-answer [aria-label="Helpful"]')).not.toBeNull();
      expandWorkedRow();
      const text = container.textContent!;
      expect(text.indexOf(answer.body)).toBeLessThan(text.indexOf(progress.text));
    }
  });

  it("reserves reply space above the fast-response header in coordinator mode and hoists the final reply reference above the agent identity", async () => {
    const { run, linked, prompt, receipt, answer, props } = exchange();
    const replyAnswer = { ...answer, replyToCommentId: prompt.id };

    render(
      <CoordinatorPresentation.Provider value>
        <TaskChatThread {...props} comments={[prompt, receipt]} activeRun={run} />
      </CoordinatorPresentation.Provider>,
    );
    const receiptEl = container.querySelector("#comment-receipt");
    const spacer = receiptEl?.querySelector('[data-testid="task-chat-reply-slot-spacer"]');
    const identity = receiptEl?.querySelector('[data-testid="task-chat-agent-identity"]');
    expect(spacer).not.toBeNull();
    expect(identity).not.toBeNull();
    expect(Boolean(spacer && identity && (spacer.compareDocumentPosition(identity) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    // Live continuation tail must not render a second reserved spacer.
    expect(container.querySelectorAll('[data-testid="task-chat-reply-slot-spacer"]')).toHaveLength(1);

    render(
      <CoordinatorPresentation.Provider value>
        <TaskChatThread {...props} comments={[prompt, receipt, replyAnswer]} linkedRuns={[linked]} />
      </CoordinatorPresentation.Provider>,
    );
    await settleThreadLayout();
    const replyLines = container.querySelectorAll('[data-testid="task-chat-reply-line"]');
    const identities = container.querySelectorAll('[data-testid="task-chat-agent-identity"]');
    expect(replyLines).toHaveLength(1);
    expect(identities).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="task-chat-reply-slot-spacer"]')).toHaveLength(0);
    expect(Boolean(replyLines[0]!.compareDocumentPosition(identities[0]!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    const text = container.textContent!;
    expect(text.indexOf(prompt.body, text.indexOf(prompt.body) + 1)).toBeLessThan(text.indexOf(run.agentName));
    expect(text.indexOf(run.agentName)).toBeLessThan(text.indexOf(receipt.body));
    expect(text.indexOf(receipt.body)).toBeLessThan(text.indexOf(replyAnswer.body));
  });

  it("counts admission above a fast response and removes the clock once the answer settles", () => {
    const { run, linked, prompt, receipt, answer, props } = exchange();
    const createdAt = new Date(Date.parse(run.startedAt) - 21_000).toISOString();
    const status = () => container.querySelector('[data-testid="task-chat-turn-status-header"]');
    vi.useFakeTimers({ now: Date.parse(run.startedAt) + 2_000 });
    try {
      renderThread({ ...props, comments: [prompt, receipt], activeRun: { ...run, createdAt } });
      expect(status()?.textContent).toBe("Working for 23s");
      vi.setSystemTime(Date.parse(linked.finishedAt));
      nativeTranscriptState.transcriptByRun.set(run.id, [assistantEntry(linked.finishedAt, answer.body, "final")]);
      for (const key of [undefined, "reload"]) {
        render(<TaskChatThread key={key} {...props} comments={[prompt, receipt, answer]} linkedRuns={[{ ...linked, createdAt }]} />);
        expect(container.textContent?.split(answer.body)).toHaveLength(2);
        expect(status()).toBeNull();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the Working for status indicator above fast responses and preserves alignment with and without a fast response", () => {
    const { run, prompt, receipt, answer, props } = exchange();
    const restoringRun = { ...run, startupStage: "restoring_session" as const };
    render(<TaskChatThread {...props} comments={[prompt, receipt]} activeRun={restoringRun} />);
    const identityRows = container.querySelectorAll('[data-testid="task-chat-runner-identity-row"]');
    expect(identityRows).toHaveLength(1);
    const identityRow = identityRows[0]!;
    const agentIdentityInFast = identityRow.querySelector('[data-testid="task-chat-agent-identity"]');
    const statusHeader = identityRow.querySelector('[data-testid="task-chat-turn-status-header"]');
    const receiptBody = container.querySelector('#comment-receipt [data-testid="task-chat-agent-bubble"]');
    const activityTail = container.querySelector('[data-testid="task-chat-current-activity"]');

    expect(container.querySelectorAll('[data-testid="task-chat-agent-identity"]')).toHaveLength(1);
    expect(agentIdentityInFast).not.toBeNull();
    expect(statusHeader?.textContent).toMatch(/^Working for /);
    expect(activityTail?.textContent).toContain("Restoring session");
    expect(Boolean(statusHeader && receiptBody && (statusHeader.compareDocumentPosition(receiptBody) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    expect(Boolean(receiptBody && activityTail && (receiptBody.compareDocumentPosition(activityTail) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    expect(identityRow.className).not.toContain("px-1");
    expect(identityRow.className).not.toContain("pb-1");
    expect(receiptBody?.className).toContain("px-1");
    expect(activityTail?.className).toContain("px-1");

    nativeTranscriptState.transcriptByRun.set(run.id, [
      assistantEntry(run.startedAt, answer.body, "final"),
    ]);
    render(<TaskChatThread {...props} comments={[prompt, receipt]} activeRun={restoringRun} />);
    expect(container.querySelectorAll('[data-testid="task-chat-agent-identity"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="task-chat-turn-status-header"]')).toBeNull();

    nativeTranscriptState.transcriptByRun.delete(run.id);
    render(<TaskChatThread key="without-fast" {...props} comments={[prompt]} activeRun={restoringRun} />);
    const identityRowWithAgent = container.querySelector('[data-testid="task-chat-runner-identity-row"]');
    const agentIdentity = identityRowWithAgent?.querySelector('[data-testid="task-chat-agent-identity"]');
    const agentAvatarSlot = identityRowWithAgent?.querySelector('[data-testid="task-chat-agent-avatar"]');
    const statusWithoutFast = identityRowWithAgent?.querySelector('[data-testid="task-chat-turn-status-header"]');
    const tailWithoutFast = container.querySelector('[data-testid="task-chat-current-activity"]');
    expect(statusWithoutFast?.textContent).toMatch(/^Working for /);
    expect(tailWithoutFast?.textContent).toContain("Restoring session");
    expect(Boolean(statusWithoutFast && tailWithoutFast && (statusWithoutFast.compareDocumentPosition(tailWithoutFast) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    expect(agentIdentity?.className).not.toContain("px-1");
    expect(agentAvatarSlot?.className).toContain("size-5");
    expect(agentAvatarSlot?.className).toContain("justify-center");
    expect(identityRowWithAgent?.className).not.toContain("px-1");
    expect(identityRowWithAgent?.className).toContain("pb-1");
  });

  it("does not rerender settled fast-response headers during active streaming updates", () => {
    const settledCount = 10;
    const rawItems: TaskChatMessageItem[] = [];
    const commentsById = new Map<string, { consumedByRunId?: string | null; fastResponseSourceCommentId?: string | null }>();
    for (let i = 0; i < settledCount; i += 1) {
      const promptId = `settled-prompt-${i}`;
      const receiptId = `settled-receipt-${i}`;
      const runId = `settled-run-${i}`;
      commentsById.set(promptId, { consumedByRunId: runId });
      commentsById.set(receiptId, { fastResponseSourceCommentId: promptId });
      rawItems.push(
        { kind: "message", id: promptId, author: "human", text: `Question ${i}` },
        { kind: "message", id: receiptId, author: "agent", authorName: "Mayer", agent: { id: "agent-1" }, origin: "fast_response", text: `Checking ${i}` },
        { kind: "message", id: `settled-answer-${i}`, author: "agent", authorName: "Mayer", agent: { id: "agent-1" }, sourceRunId: runId, text: `Answer ${i}` },
      );
    }
    commentsById.set("active-prompt", { consumedByRunId: "active-run" });
    commentsById.set("active-receipt", { fastResponseSourceCommentId: "active-prompt" });
    rawItems.push(
      { kind: "message", id: "active-prompt", author: "human", text: "Active question" },
      { kind: "message", id: "active-receipt", author: "agent", authorName: "Mayer", agent: { id: "agent-1" }, origin: "fast_response", text: "Checking now." },
    );

    const { items: grouped, tailOpeningId } = groupFastReplies(rawItems, commentsById as never, {
      tailRunId: "active-run",
      tailAgentId: "agent-1",
    });
    expect(tailOpeningId).toBe("active-receipt");
    const settledReceipts = grouped.filter(
      (item): item is TaskChatMessageItem => item.kind === "message" && item.origin === "fast_response" && item.id !== "active-receipt",
    );
    const activeReceipt = grouped.find(
      (item): item is TaskChatMessageItem => item.kind === "message" && item.id === "active-receipt",
    )!;
    expect(settledReceipts).toHaveLength(settledCount);

    let settledCommits = 0;
    let activeCommits = 0;
    const SettledReceipts = memo(({ items }: { items: readonly TaskChatMessageItem[] }) => (
      <Profiler id="settled" onRender={() => { settledCommits += 1; }}>
        {items.map((item) => (
          <TaskChatBubble key={item.id} item={item} />
        ))}
      </Profiler>
    ));
    const ActiveReceipt = memo(({ item }: { item: TaskChatMessageItem }) => (
      <Profiler id="active" onRender={() => { activeCommits += 1; }}>
        <TaskChatBubble item={item} />
      </Profiler>
    ));

    const renderWithStep = (step: number) =>
      render(
        <TailOpeningHeaderContext.Provider
          value={{
            commentId: "active-receipt",
            header: <div data-testid="live-header">Working for {step}s</div>,
          }}
        >
          <SettledReceipts items={settledReceipts} />
          <ActiveReceipt item={activeReceipt} />
        </TailOpeningHeaderContext.Provider>,
      );

    renderWithStep(1);
    settledCommits = 0;
    activeCommits = 0;

    const streamUpdates = 5;
    for (let step = 2; step < 2 + streamUpdates; step += 1) {
      renderWithStep(step);
    }

    expect(activeCommits).toBe(streamUpdates);
    expect(settledCommits).toBe(0);
    expect(container.querySelector('[data-testid="live-header"]')?.textContent).toBe("Working for 6s");
  });

  it("keeps progress and final comments together with the work below the last answer", async () => {
    const { run, linked, prompt, receipt, answer, props } = exchange();
    const draft = { ...answer, id: "draft", body: "Draft proposal.", createdAt: new Date(answer.createdAt.getTime() - 1000) };
    nativeTranscriptState.transcriptByRun.set(run.id, [
      assistantEntry(run.startedAt, "Inspecting storage.", "progress"),
      assistantEntry(linked.finishedAt, answer.body, "final"),
    ]);
    render(<TaskChatThread {...props} comments={[prompt, receipt, draft, answer]} linkedRuns={[linked]} />);
    await settleThreadLayout();
    expect(container.querySelectorAll('[data-testid="task-chat-agent-identity"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="task-chat-bubble-actions"]')).toHaveLength(1);
    expect(container.querySelector('#comment-answer [aria-label="Helpful"]')).not.toBeNull();
    expect(container.querySelector('#comment-answer [aria-label="Message details"]')).not.toBeNull();
    expect(container.textContent).toContain(draft.body);
    expect(container.textContent!.indexOf("Activity")).toBeGreaterThan(container.textContent!.indexOf(answer.body));
  });

  it("summarizes checks instead of showing a placeholder tool name in the preview", () => {
    const at = "2026-08-25T18:00:04Z";
    for (const name of [null, "tool", "Unnamed tool", "acp_tool"]) {
      const tool = { at, name, kind: "tool" as const };
      expect(compactWorkLabel([tool, { at, name: null, kind: "check" }])).toBe("Ran checks");
      expect(compactWorkLabel([tool])).toBe("Activity");
    }
    expect(compactWorkLabel([{ at, name: "register_deliverable", kind: "tool" }])).toBe("Register deliverable");
  });

  it("places explicit legacy final output above the activity as it arrives", () => {
    const { run, linked, prompt, receipt, answer, props } = exchange();
    transcriptState.transcriptByRun.set(run.id, [
      assistantEntry(run.startedAt, "Inspecting storage.", "progress"),
      assistantEntry(linked.finishedAt, answer.body, "final"),
    ]);
    renderThread({ ...props, comments: [prompt, receipt],
      activeRun: { ...run, runtimeMode: "legacy", adapterType: "codex_local" } });
    expect(container.querySelectorAll('[data-testid="task-chat-agent-identity"]')).toHaveLength(1);
    expect(container.textContent).toContain(answer.body);
    expect(container.textContent!.indexOf(answer.body)).toBeLessThan(container.textContent!.indexOf("Activity"));
  });

  it("keeps a transcript-only answer above its activity until the saved comment arrives", () => {
    const { run, linked, prompt, receipt, answer, props } = exchange();
    nativeTranscriptState.transcriptByRun.set(run.id, [
      assistantEntry(run.startedAt, "Inspecting storage.", "progress"),
      assistantEntry(linked.finishedAt, answer.body, "final"),
    ]);
    renderThread({ ...props, comments: [prompt, receipt], linkedRuns: [linked] });
    expect(container.querySelectorAll('[data-testid="task-chat-agent-identity"]')).toHaveLength(1);
    expect(container.textContent).toContain(answer.body);
    expect(container.textContent!.indexOf(answer.body)).toBeLessThan(container.textContent!.indexOf("Activity"));
  });

  it("votes on the saved answer and copies the entire reply", async () => {
    const { prompt, receipt, answer, props } = exchange();
    const clipboard = await import("@/lib/clipboard");
    const write = vi.spyOn(clipboard, "copyTextToClipboard").mockResolvedValue(undefined);
    renderThread({ ...props, comments: [prompt, receipt, answer], feedbackDataSharingPreference: "not_allowed" });
    expect(container.querySelector('#comment-answer [aria-label="Message details"]')).not.toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('#comment-answer [aria-label="Copy message"]')!.click();
      container.querySelector<HTMLButtonElement>('#comment-answer [aria-label="Helpful"]')!.click();
    });
    expect(write).toHaveBeenCalledExactlyOnceWith(`${receipt.body}\n\n${answer.body}`);
    expect(props.onVote).toHaveBeenCalledExactlyOnceWith(answer.id, "up", {});
  });

  it("keeps the acknowledgement when the run stops without an answer", () => {
    const { linked, prompt, receipt, props } = exchange();
    renderThread({ ...props, comments: [prompt, receipt],
      linkedRuns: [{ ...linked, status: "cancelled" }] });
    expect(container.querySelector("#comment-receipt")?.textContent).toContain(receipt.body);
    expect(container.querySelector('#comment-receipt [aria-label="Message details"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-chat-final-response"]')).toBeNull();
  });

  it("leaves another run, author, intervening message or relay separate", () => {
    const { prompt, receipt, answer, props } = exchange();
    for (const following of [
      [{ ...answer, runId: "other", createdByRunId: "other" }],
      [{ ...answer, authorAgentId: "other" }],
      [{ ...prompt, id: "new", createdAt: new Date("2026-08-16") }, answer],
      [{ ...answer, metadata: { version: 1 as const, sections: [],
        chatMessage: { sourceTaskIdentifier: "OTHER-1", sourceTaskId: "other", sourceRunId: "relay", contentHash: "hash" },
      } }],
    ]) {
      renderThread({ ...props, comments: [prompt, receipt, ...following] });
      expect(container.querySelectorAll('[data-testid="task-chat-agent-identity"]')).toHaveLength(2);
      expect(container.querySelector('#comment-receipt [aria-label="Helpful"]')).toBeNull();
      expect(container.querySelector('#comment-receipt [aria-label="Message details"]')).not.toBeNull();
    }
  });

  it("keeps fast-response receipts directly after their source comment and ahead of the run turn even when the source comment anchors later at run start or drains after a previous turn", () => {
    nativeTranscriptState.transcriptByRun.set("run-spell", [
      assistantEntry("2026-12-05T18:58:25.000Z", "Checking the letters so far.", "progress"),
    ]);

    renderThread({
      issueId: "bot-13",
      agentMap: new Map([[ponytail.id, ponytail]]),
      linkedRuns: [
        {
          runId: "run-spell",
          runtimeMode: "native",
          status: "succeeded",
          agentId: ponytail.id,
          agentName: "Ponytail",
          adapterType: "paperclip_runner",
          createdAt: "2026-12-05T18:58:11.000Z",
          startedAt: "2026-12-05T18:58:18.000Z",
          finishedAt: "2026-12-05T18:59:56.000Z",
          execution: { phase: "completed", label: "Completed", canStop: false, cause: null, lastConfirmedActivityAt: null, retryAt: null, attempt: 1, maxAttempts: 3, recoveryOwner: null, nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null },
        },
      ],
      comments: [
        // User asked "what's that spell??" at 18:58:10, fast response landed at 18:58:10.5,
        // run started 8s later at 18:58:18 (re-anchoring the user comment to 18:58:18).
        {
          id: "spell-fr",
          companyId: "company-1",
          issueId: "bot-13",
          authorType: "agent",
          authorAgentId: ponytail.id,
          authorUserId: null,
          origin: "fast_response",
          fastResponseRequestId: "fr-req-1",
          fastResponseSourceCommentId: "spell",
          body: "Got it—I'll check what the letters spell.",
          presentation: null,
          metadata: null,
          createdAt: new Date("2026-12-05T18:58:10.500Z"),
          updatedAt: new Date("2026-12-05T18:58:10.500Z"),
        },
        {
          id: "spell",
          companyId: "company-1",
          issueId: "bot-13",
          authorType: "user",
          authorAgentId: null,
          authorUserId: "user-1",
          body: "what's that spell??",
          presentation: null,
          metadata: null,
          conversationAnchorAt: "2026-12-05T18:58:18.000Z",
          conversationAnchorSequence: 0,
          createdAt: new Date("2026-12-05T18:58:10.300Z"),
          updatedAt: new Date("2026-12-05T18:58:10.300Z"),
        },
        // Historically persisted fast response for queued "make me a cheer" landed at 18:59:14,
        // BEFORE Ponytail replied "AB." at 18:59:56 and BEFORE "make me a cheer" drained at 18:59:57.
        {
          id: "cheer-fr",
          companyId: "company-1",
          issueId: "bot-13",
          authorType: "agent",
          authorAgentId: ponytail.id,
          authorUserId: null,
          origin: "fast_response",
          fastResponseRequestId: "fr-req-2",
          fastResponseSourceCommentId: "cheer",
          body: "Got it—I'll put together a cheer.",
          presentation: null,
          metadata: null,
          createdAt: new Date("2026-12-05T18:59:14.000Z"),
          updatedAt: new Date("2026-12-05T18:59:14.000Z"),
        },
        {
          id: "ab-reply",
          companyId: "company-1",
          issueId: "bot-13",
          authorType: "agent",
          authorAgentId: ponytail.id,
          authorUserId: null,
          body: "AB.",
          presentation: null,
          metadata: null,
          runId: "run-spell",
          createdByRunId: "run-spell",
          createdAt: new Date("2026-12-05T18:59:56.000Z"),
          updatedAt: new Date("2026-12-05T18:59:56.000Z"),
        },
        {
          id: "cheer",
          companyId: "company-1",
          issueId: "bot-13",
          authorType: "user",
          authorAgentId: null,
          authorUserId: "user-1",
          body: "make me a cheer",
          presentation: null,
          metadata: null,
          conversationAnchorAt: "2026-12-05T18:59:57.000Z",
          conversationAnchorSequence: 0,
          createdAt: new Date("2026-12-05T18:59:13.800Z"),
          updatedAt: new Date("2026-12-05T18:59:13.800Z"),
        },
        {
          id: "cheer-reply",
          companyId: "company-1",
          issueId: "bot-13",
          authorType: "agent",
          authorAgentId: ponytail.id,
          authorUserId: null,
          body: "Give me an A! Give me a B! Go AB!",
          presentation: null,
          metadata: null,
          runId: "run-cheer",
          createdByRunId: "run-cheer",
          createdAt: new Date("2026-12-05T19:00:18.000Z"),
          updatedAt: new Date("2026-12-05T19:00:18.000Z"),
        },
      ],
      onAdd: async () => {},
    });

    const renderedIds = Array.from(container.querySelectorAll('[id^="comment-"]')).map((el) => el.id);
    expect(renderedIds).toEqual([
      "comment-spell",
      "comment-spell-fr",
      "comment-ab-reply",
      "comment-cheer",
      "comment-cheer-fr",
      "comment-cheer-reply",
    ]);
    expandWorkedRow(container.querySelector("#comment-ab-reply")!);
    const text = container.textContent ?? "";
    expect(text.indexOf("what's that spell??")).toBeLessThan(
      text.indexOf("Got it—I'll check what the letters spell."),
    );
    expect(text.indexOf("Got it—I'll check what the letters spell.")).toBeLessThan(
      text.indexOf("Checking the letters so far."),
    );
  });

  it("hides a fast response whose source comment is currently queued in the bottom tray or deleted, while keeping receipts whose older source comment is paged out and keeping initial-task receipts below the brief", () => {
    const queuedComment = {
      id: "queued-cheer",
      companyId: "company-1",
      issueId: "bot-13",
      authorType: "user" as const,
      authorAgentId: null,
      authorUserId: "user-1",
      body: "make me a cheer",
      presentation: null,
      metadata: null,
      createdAt: new Date("2026-12-05T18:59:13.800Z"),
      updatedAt: new Date("2026-12-05T18:59:13.800Z"),
    };
    const queuedCommentQueue: IssueQueuedCommentQueue = {
      issueId: "bot-13",
      queueId: "wake-1",
      state: "deferred",
      targetRunId: "run-active",
      revision: "rev-1",
      protocol: "paperclip_runner_v1",
      steeringDisposition: "available",
      entries: [
        {
          position: 0,
          canEdit: true,
          canDiscard: true,
          comment: queuedComment,
        },
      ],
    };

    renderThread({
      issueId: "bot-13",
      issueBrief: {
        description: "Provide the letter A",
        author: "human",
        authorName: "User",
        createdAt: "2026-12-05T18:47:47.000Z",
        onSave: () => {},
      },
      agentMap: new Map([[ponytail.id, ponytail]]),
      queuedCommentQueue,
      comments: [
        {
          id: "initial-fr",
          companyId: "company-1",
          issueId: "bot-13",
          authorType: "agent",
          authorAgentId: ponytail.id,
          authorUserId: null,
          origin: "fast_response",
          fastResponseRequestId: "fr-req-init",
          fastResponseSourceCommentId: null,
          body: "Got it—I'll provide the letter A.",
          presentation: null,
          metadata: null,
          createdAt: new Date("2026-12-05T18:47:48.000Z"),
          updatedAt: new Date("2026-12-05T18:47:48.000Z"),
        },
        {
          id: "paged-out-source-fr",
          companyId: "company-1",
          issueId: "bot-13",
          authorType: "agent",
          authorAgentId: ponytail.id,
          authorUserId: null,
          origin: "fast_response",
          fastResponseRequestId: "fr-req-old",
          fastResponseSourceCommentId: "not-in-page",
          body: "Got it—I'll provide the letter B.",
          presentation: null,
          metadata: null,
          createdAt: new Date("2026-12-05T18:54:08.000Z"),
          updatedAt: new Date("2026-12-05T18:54:08.000Z"),
        },
        {
          id: "deleted-source",
          companyId: "company-1",
          issueId: "bot-13",
          authorType: "user",
          authorAgentId: null,
          authorUserId: "user-1",
          body: "",
          presentation: null,
          metadata: null,
          deletedAt: new Date("2026-12-05T18:56:00.000Z"),
          createdAt: new Date("2026-12-05T18:55:00.000Z"),
          updatedAt: new Date("2026-12-05T18:56:00.000Z"),
        },
        {
          id: "deleted-source-fr",
          companyId: "company-1",
          issueId: "bot-13",
          authorType: "agent",
          authorAgentId: ponytail.id,
          authorUserId: null,
          origin: "fast_response",
          fastResponseRequestId: "fr-req-del",
          fastResponseSourceCommentId: "deleted-source",
          body: "Got it—I'll handle the deleted request.",
          presentation: null,
          metadata: null,
          createdAt: new Date("2026-12-05T18:55:01.000Z"),
          updatedAt: new Date("2026-12-05T18:55:01.000Z"),
        },
        queuedComment,
        {
          id: "queued-cheer-fr",
          companyId: "company-1",
          issueId: "bot-13",
          authorType: "agent",
          authorAgentId: ponytail.id,
          authorUserId: null,
          origin: "fast_response",
          fastResponseRequestId: "fr-req-queued",
          fastResponseSourceCommentId: "queued-cheer",
          body: "Sure thing, I'll write a cheer.",
          presentation: null,
          metadata: null,
          createdAt: new Date("2026-12-05T18:59:14.000Z"),
          updatedAt: new Date("2026-12-05T18:59:14.000Z"),
        },
      ],
      onAdd: async () => {},
    });

    const renderedIds = Array.from(container.querySelectorAll('[id^="comment-"]')).map((el) => el.id);
    expect(renderedIds).toEqual(["comment-initial-fr", "comment-paged-out-source-fr"]);
    expect(container.querySelector("#comment-queued-cheer-fr")).toBeNull();
    expect(container.querySelector("#comment-deleted-source-fr")).toBeNull();

    const text = container.textContent ?? "";
    expect(text.indexOf("Provide the letter A")).toBeGreaterThan(-1);
    expect(text.indexOf("Got it—I'll provide the letter A.")).toBeGreaterThan(
      text.indexOf("Provide the letter A"),
    );
  });
});

it.each(["Ran checks", "Activity"] as const)("reopens the same %s details after refresh", async (label) => {
  const researchOnly = label === "Activity";
  const run = nativeRunningRun();
  const started = run.startedAt;
  const finishedAt = "2026-08-25T18:00:04.000Z";
  const progress = assistantEntry(started, "Let me check.", "progress");
  const final = assistantEntry(finishedAt, "Here is the answer.", "final");
  const check = { kind: "provider_activity", ts: started, family: "verification",
    eventType: "verification.recorded", status: "completed", title: "Verification",
    summary: "Check result", payload: { verificationId: "check", commandOrCheck: "Check result", status: "passed" } };
  const history = researchOnly ? [{ kind: "provider_activity", ts: started, family: "research", eventType: "research.completed",
    status: "completed", title: "Research", summary: "Find the source", payload: { researchId: "source", query: "Find the source" } }] : [progress, check];
  const detail = researchOnly ? "Find the source" : "Check result";
  const linked = { workPreview: [{ kind: researchOnly ? "progress" as const : "check" as const, at: finishedAt, name: null }], ...run, runId: run.id, status: "succeeded", finishedAt };
  const saved = { ...createLongThreadComments()[0], id: "answer", authorType: "agent" as const,
    authorAgentId: run.agentId, authorUserId: null, body: final.text, runId: run.id, createdAt: new Date(finishedAt) };
  const props = { issueId: "fold-work", compactHistory: true, onExpandHistory: vi.fn(), onAdd: async () => {} };
  const toggle = () => [...container.querySelectorAll("button")].find(button => button.textContent === label && button.parentElement?.hasAttribute("data-work-disclosure"));
  nativeTranscriptState.hydratedRunIds = new Set([run.id]);
  nativeTranscriptState.transcriptByRun.set(run.id, history);
  render(<TaskChatThread key="live" {...props} comments={[]} activeRun={run} />);
  if (!researchOnly) expect(container.textContent).toContain(progress.text);
  expect(toggle()).toBeUndefined();
  nativeTranscriptState.transcriptByRun.set(run.id, [...history, final]);
  render(<TaskChatThread key="live" {...props} comments={[]} activeRun={run} />);
  expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
  expect(container.textContent).not.toContain(progress.text);
  expect(container.textContent).toContain(final.text);
  act(() => toggle()!.click());
  expect(container.textContent).toContain(detail);
  render(<TaskChatThread key="live" {...props} comments={[saved]} linkedRuns={[linked]} />);
  await settleThreadLayout();
  expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
  if (!researchOnly) expect(container.textContent).toContain(progress.text);
  nativeTranscriptState.transcriptByRun.clear();
  nativeTranscriptState.hydratedRunIds.clear();
  render(<TaskChatThread key="reload" {...props} comments={[saved]} linkedRuns={[linked]} />);
  await settleThreadLayout();
  expect(transcriptHookRuns.native.at(-1)).toEqual([]);
  expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
  expect(container.textContent).toContain(final.text);
  act(() => toggle()!.click());
  expect(transcriptHookRuns.native.at(-1)).toMatchObject([{ id: run.id, conversationOnly: false }]);
  expect(container.textContent).toContain("Loading activity…");
  expect(container.textContent).toContain(final.text);
  nativeTranscriptState.hydratedRunIds.add(run.id);
  nativeTranscriptState.transcriptByRun.set(run.id, [...history, final]);
  render(<TaskChatThread key="reload" {...props} comments={[saved]} linkedRuns={[linked]} />);
  expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
  if (!researchOnly) expect(container.textContent).toContain(progress.text);
  expect(container.textContent).toContain(detail);
  expect(props.onExpandHistory).not.toHaveBeenCalled();
});

it("keeps a running refresh compact and shows a saved answer without adding an empty activity row", async () => {
  const run = nativeRunningRun();
  const props = { issueId: "no-activity", compactHistory: true, onExpandHistory: vi.fn(), onAdd: async () => {} };
  const final = assistantEntry(run.startedAt, "Just the answer.", "final");
  nativeTranscriptState.hydratedRunIds = new Set([run.id]);
  nativeTranscriptState.transcriptByRun.set(run.id, [final]);
  render(<TaskChatThread key="live" {...props} comments={[]} activeRun={run} />);
  expect(transcriptHookRuns.native.at(-1)).toMatchObject([{id: run.id, conversationOnly: true}]);
  expect(container.textContent).toContain(final.text);
  expect(container.querySelector("[data-work-disclosure]")).toBeNull();
  nativeTranscriptState.transcriptByRun.clear();
  const saved = { ...createLongThreadComments()[0], id: "bare-reply", authorType: "agent" as const, authorAgentId: run.agentId,
    authorUserId: null, body: final.text, runId: run.id };
  render(<TaskChatThread key="refresh" {...props} comments={[saved]} linkedRuns={[{ ...run, runId: run.id, status: "succeeded", workPreview: [] }]} />);
  await settleThreadLayout();
  expect(container.textContent).toContain(final.text);
  expect(container.querySelector("[data-work-disclosure]")).toBeNull();
  expect(transcriptHookRuns.native.at(-1)).toEqual([]);
});

it("shows one disclosure for the two IDs of a recorded Antigravity call live and after refresh", async () => {
  const fixture = (await import("./transcript/fixtures/antigravity-swarm-run.json")).default;
  // One recorded provider execution and its bridge item, followed by the saved reply.
  const events = fixture.events.filter(event => event.seq >= 33 && event.seq <= 38) as unknown as HeartbeatRunEvent[];
  const run = { ...nativeRunningRun(), id: fixture.runId, startedAt: String(events[0].createdAt) };
  const finishedAt = String(events.at(-1)!.createdAt);
  const final = assistantEntry(finishedAt, "The file is attached.", "final");
  const entries = [...nativeRunEventsToTranscript(events), final];
  const props = { issueId: "one-call", compactHistory: true, onExpandHistory: vi.fn(), onAdd: async () => {} };
  const fold = () => container.querySelector<HTMLButtonElement>("[data-work-disclosure] > button")!;
  nativeTranscriptState.hydratedRunIds = new Set([run.id]);
  nativeTranscriptState.transcriptByRun.set(run.id, entries);
  render(<TaskChatThread key="live" {...props} comments={[]} activeRun={run} />);
  expect(fold().textContent).toBe("Register deliverable");
  expect(container.textContent).toContain(final.text);
  act(() => fold().click());
  const liveDetails = container.querySelector("[data-work-disclosure]")!.textContent;
  expect(liveDetails).toContain("u1.txt");
  expect(container.querySelectorAll("[data-work-disclosure] button[aria-expanded]")).toHaveLength(1);

  nativeTranscriptState.transcriptByRun.clear();
  nativeTranscriptState.hydratedRunIds.clear();
  const saved = { ...createLongThreadComments()[0], id: "answer", authorType: "agent" as const,
    authorAgentId: run.agentId, authorUserId: null, body: final.text, runId: run.id, createdAt: new Date(finishedAt) };
  const linked = { ...run, runId: run.id, status: "succeeded", finishedAt,
    workPreview: [{ kind: "tool" as const, at: run.startedAt, name: "register_deliverable" }] };
  const reload = () => render(<TaskChatThread key="reload" {...props} comments={[saved]} linkedRuns={[linked]} />);
  reload();
  await settleThreadLayout();
  expect(transcriptHookRuns.native.at(-1)).toEqual([]);
  expect(fold().textContent).toBe("Register deliverable");
  expect(container.textContent).toContain(final.text);
  act(() => fold().click());
  expect(transcriptHookRuns.native.at(-1)).toMatchObject([{ id: run.id, conversationOnly: false }]);
  nativeTranscriptState.hydratedRunIds.add(run.id);
  nativeTranscriptState.transcriptByRun.set(run.id, entries);
  reload();
  expect(container.querySelector("[data-work-disclosure]")!.textContent).toBe(liveDetails);
});

it("caps synchronous frame-0 work to the latest 16 viewport-tail items on a 200-message conversation and hydrates older messages after the next frame", async () => {
  const TOTAL_MESSAGES = 200;
  const comments = Array.from({ length: TOTAL_MESSAGES }, (_, idx) => {
    const num = String(idx + 1).padStart(3, "0");
    return {
      ...createLongThreadComments()[0],
      id: `conv-msg-${num}`,
      body: `Conversation message #${num}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, idx)),
    };
  });
  const rafCallbacks: FrameRequestCallback[] = [];
  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    rafCallbacks.push(cb);
    return rafCallbacks.length;
  });

  try {
    render(
      <TaskChatThread
        issueId="long-conv-200"
        conversationMode
        preferImmediateReveal
        comments={comments}
        onAdd={async () => {}}
      />,
    );

    // Frame 0: deterministic render-work cap — strictly 16 tail rows mounted, not all 200.
    const frame0Rows = container.querySelectorAll("[data-thread-anchor]");
    expect(frame0Rows).toHaveLength(16);
    expect(container.textContent).toContain("Conversation message #200");
    expect(container.textContent).toContain("Conversation message #185");
    expect(container.textContent).not.toContain("Conversation message #001");
    expect(container.textContent).not.toContain("Conversation message #184");

    for (let frame = 0; frame < 30 && container.querySelectorAll("[data-thread-anchor]").length < TOTAL_MESSAGES; frame += 1) {
      await act(async () => {
        rafCallbacks.splice(0).forEach((callback) => callback(performance.now()));
        await Promise.resolve();
      });
    }

    const expandedRows = container.querySelectorAll("[data-thread-anchor]");
    expect(expandedRows).toHaveLength(TOTAL_MESSAGES);
    expect(container.textContent).toContain("Conversation message #001");
    expect(container.textContent).toContain("Conversation message #184");
    expect(container.textContent).toContain("Conversation message #200");
  } finally {
    rafSpy.mockRestore();
  }
});

it("skips tail-only deferral only when restoring an actually saved reading position on browser Back, while keeping tail-first paint on direct POP loads", () => {
  const TOTAL_MESSAGES = 200;
  const comments = Array.from({ length: TOTAL_MESSAGES }, (_, idx) => {
    const num = String(idx + 1).padStart(3, "0");
    return {
      ...createLongThreadComments()[0],
      id: `back-msg-${num}`,
      body: `Back-nav message #${num}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, idx)),
    };
  });
  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);

  try {
    // 1. Direct POP open (restore=true, no saved reading position): MUST still cap frame 0 to 16 rows.
    render(
      <TaskChatScrollNavigation.Provider
        value={{ key: "direct-pop-entry", restore: true, hash: "", pathname: "/ACME/chats/helper" }}
      >
        <TaskChatThread
          issueId="long-conv-direct-pop"
          conversationMode
          preferImmediateReveal
          comments={comments}
          onAdd={async () => {}}
        />
      </TaskChatScrollNavigation.Provider>,
    );
    expect(container.querySelectorAll("[data-thread-anchor]")).toHaveLength(16);

    // 2. Seed a saved reading position for "back-entry", then re-open with restore=true.
    function SeedSavedPosition() {
      const nav = useTaskChatScrollNavigation();
      nav.remember(420, null, false);
      return null;
    }
    render(
      <TaskChatScrollNavigation.Provider
        value={{ key: "back-entry", restore: true, hash: "", pathname: "/ACME/chats/helper" }}
      >
        <SeedSavedPosition />
      </TaskChatScrollNavigation.Provider>,
    );
    render(
      <TaskChatScrollNavigation.Provider
        value={{ key: "back-entry", restore: true, hash: "", pathname: "/ACME/chats/helper" }}
      >
        <TaskChatThread
          issueId="long-conv-back"
          conversationMode
          preferImmediateReveal
          comments={comments}
          onAdd={async () => {}}
        />
      </TaskChatScrollNavigation.Provider>,
    );

    // Every saved row must already be mounted on frame 0 so anchor restoration never loses the reader's place.
    expect(container.querySelectorAll("[data-thread-anchor]")).toHaveLength(TOTAL_MESSAGES);
    expect(container.textContent).toContain("Back-nav message #001");
    expect(container.textContent).toContain("Back-nav message #200");
  } finally {
    rafSpy.mockRestore();
  }
});
