// @vitest-environment jsdom

import { act, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Agent, Issue } from "@paperclipai/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { agentChatsApi } from "@/api/agentChats";
import { heartbeatsApi, type LiveRunForIssue } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { ApiError } from "@/api/client";
import * as companyContext from "@/context/CompanyContext";
import { __liveUpdatesTestUtils } from "@/context/LiveUpdatesProvider";
import { createConnectivityStore } from "@/lib/connectivity";
import { createAppQueryClient } from "@/lib/query-client";
import { queryKeys } from "@/lib/queryKeys";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MinichatProvider,
  pageMemoryKey,
  resolveMinichatDefaultAgentId,
  useMinichat,
} from "@/context/MinichatContext";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import { ThemeProvider } from "@/context/ThemeContext";
import { saveExperimentalMinichat } from "@/lib/experimental-minichat";
import { MinichatHost, minichatMessages, orderMinichatAgents } from "./MinichatHost";
import { MinichatWindow } from "./MinichatWindow";
import { SentFromContextBadge } from "./SentFromContextBadge";
import { toMinichatPageContextPayload, type MinichatPageContext } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_RECORD_CONTEXT: MinichatPageContext = {
  kind: "record",
  kindLabel: "Record",
  entityTitle: "Acme Corp — Enterprise Renewal",
  entityId: "rec_01j9x4k8m2",
  pageUrl: "/PAP/records/crm/accounts?record=rec_01j9x4k8m2",
  params: [
    { label: "Database", value: "crm/accounts", mono: true },
    { label: "Stage", value: "Negotiation" },
  ],
};

describe("toMinichatPageContextPayload", () => {
  it("strips UI-only default agent hints and enforces wire contract bounds", () => {
    const payload = toMinichatPageContextPayload({
      kind: "record",
      kindLabel: "  Record\nExtra  ",
      entityTitle: "A".repeat(200),
      entityId: "id-1",
      pageUrl: "https://evil.example.com/phish",
      defaultAgentId: "agent-1",
      defaultAgentReason: "Page default",
      params: Array.from({ length: 12 }, (_, idx) => ({
        label: `Field ${idx + 1}`,
        value: `Value ${idx + 1}`,
      })),
    });

    expect(payload).not.toHaveProperty("defaultAgentId");
    expect(payload).not.toHaveProperty("defaultAgentReason");
    expect(payload.pageUrl).toBe("/");
    expect(payload.kindLabel).toBe("Record Extra");
    expect(payload.entityTitle.length).toBe(160);
    expect(payload.params).toHaveLength(8);
  });
});

describe("resolveMinichatDefaultAgentId", () => {
  const agents = [
    { id: "agent-1", status: "idle" as const },
    { id: "agent-2", status: "running" as const },
    { id: "agent-3", status: "idle" as const },
    { id: "agent-terminated", status: "terminated" as const },
  ];

  it("follows priority order: selected -> page default -> page memory -> recent -> first active", () => {
    const pageUrl = SAMPLE_RECORD_CONTEXT.pageUrl;
    const companyId = "company-1";
    const lastAgentByPage = { [pageMemoryKey(companyId, pageUrl)]: "agent-2" };

    // 1. Explicit selection wins
    expect(
      resolveMinichatDefaultAgentId({
        agents,
        selectedAgentId: "agent-3",
        context: { ...SAMPLE_RECORD_CONTEXT, defaultAgentId: "agent-1" },
        companyId,
        lastAgentByPage,
        recentAgentIds: ["agent-2"],
      }),
    ).toBe("agent-3");

    // 2. Page-specific default wins over page memory and recents
    expect(
      resolveMinichatDefaultAgentId({
        agents,
        selectedAgentId: null,
        context: { ...SAMPLE_RECORD_CONTEXT, defaultAgentId: "agent-1" },
        companyId,
        lastAgentByPage,
        recentAgentIds: ["agent-3"],
      }),
    ).toBe("agent-1");

    // 3. Page memory wins over global recents
    expect(
      resolveMinichatDefaultAgentId({
        agents,
        selectedAgentId: null,
        context: SAMPLE_RECORD_CONTEXT,
        companyId,
        lastAgentByPage,
        recentAgentIds: ["agent-3"],
      }),
    ).toBe("agent-2");

    // 4. Global recent wins over fallback first active
    expect(
      resolveMinichatDefaultAgentId({
        agents,
        selectedAgentId: null,
        context: SAMPLE_RECORD_CONTEXT,
        companyId,
        lastAgentByPage: {},
        recentAgentIds: ["agent-terminated", "agent-3"],
      }),
    ).toBe("agent-3");

    // 5. Fallback to first non-terminated agent
    expect(
      resolveMinichatDefaultAgentId({
        agents,
        selectedAgentId: null,
        context: SAMPLE_RECORD_CONTEXT,
        companyId,
        lastAgentByPage: {},
        recentAgentIds: [],
      }),
    ).toBe("agent-1");
  });
});

describe("MinichatProvider and SentFromContextBadge", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.experimentalMinichat);
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.experimentalMinichat);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("resets drag offset on close and remembers selected agent per page", () => {
    let api: ReturnType<typeof useMinichat> | null = null;
    function Harness() {
      api = useMinichat();
      return null;
    }

    root = createRoot(container);
    act(() => {
      root!.render(
        <MinichatProvider>
          <Harness />
        </MinichatProvider>,
      );
    });

    act(() => {
      api!.openMinichat(SAMPLE_RECORD_CONTEXT, "company-1");
      api!.setOffset({ x: -120, y: 40 });
      api!.selectAgent("agent-2", "company-1");
    });

    expect(api!.open).toBe(true);
    expect(api!.offset).toEqual({ x: -120, y: 40 });
    expect(api!.lastAgentByPage[pageMemoryKey("company-1", SAMPLE_RECORD_CONTEXT.pageUrl)]).toBe(
      "agent-2",
    );

    act(() => {
      api!.closeMinichat();
    });

    expect(api!.open).toBe(false);
    expect(api!.offset).toEqual({ x: 0, y: 0 });
  });

  it("renders SentFromContextBadge with quiet kind label", () => {
    saveExperimentalMinichat(true);
    root = createRoot(container);
    act(() => {
      root!.render(<SentFromContextBadge context={SAMPLE_RECORD_CONTEXT} />);
    });

    const badge = container.querySelector('[data-testid="sent-from-context-badge"]');
    expect(badge?.textContent).toContain("Sent from record");
  });

  it("orders a 1,000-agent roster deterministically and avoids re-sorting across unrelated re-renders", () => {
    const roster = Array.from({ length: 1_000 }, (_, idx) => ({
      id: `agent-${String(idx).padStart(4, "0")}`,
      name: `Agent ${String(999 - idx).padStart(4, "0")}`,
      status: (idx % 20 === 0 ? "terminated" : "idle") as "terminated" | "idle",
    }));
    const recent = ["agent-0501", "agent-0003"];
    const ordered = orderMinichatAgents(roster, recent);
    expect(ordered).toHaveLength(950);
    expect(ordered[0]?.id).toBe("agent-0501");
    expect(ordered[1]?.id).toBe("agent-0003");
    expect(ordered.some((a) => a.status === "terminated")).toBe(false);

    let sortCalls = 0;
    function MemoProbe({ dragTick }: { dragTick: number }) {
      const recentKey = recent.join(",");
      const stableRecent = useMemo(
        () => (recentKey ? recentKey.split(",") : []),
        [recentKey],
      );
      const list = useMemo(() => {
        sortCalls += 1;
        return orderMinichatAgents(roster, stableRecent);
      }, [stableRecent]);
      return <output data-drag={dragTick}>{list.length}</output>;
    }

    root = createRoot(container);
    act(() => {
      root!.render(<MemoProbe dragTick={0} />);
    });
    for (let tick = 1; tick <= 20; tick += 1) {
      act(() => {
        root!.render(<MemoProbe dragTick={tick} />);
      });
    }
    expect(sortCalls).toBe(1);
  });

  it.each([
    ["openai_dot", "running", "Waiting for Dot pickup", false],
    ["openai_dot", "running", "Waiting for Dot", true],
    ["grok_bot", "running", "Waiting for Grok Bot", false],
    ["muse", "running", "Waiting for Muse", false],
    ["claude_duet", "queued", "Waiting for Claude Duet", false],
    ["codex", "running", null, false],
  ])("uses the expected minichat status and handoff for %s (%s, %s)", async (provider, status, label, routed) => {
    const connectivity = createConnectivityStore({ browserOnline: true });
    const client = createAppQueryClient({ connectivity });
    const chat = { id: "chat", companyId: "company", conversationAgentId: "agent", conversationUserId: "reader" } as Issue;
    client.setQueryData(queryKeys.auth.session, { user: { id: "reader" } });
    client.setQueryData(queryKeys.agents.list("company"), [{
      id: "agent", name: "Test agent", urlKey: "test-agent", status: "running",
      adapterType: "paperclip_runner", adapterConfig: { provider },
      runtimeConfig: routed ? { aiConnection: { mode: "router", connectionId: "00000000-0000-4000-8000-000000000001" } } : {},
    }]);
    vi.spyOn(companyContext, "useCompany").mockReturnValue({
      selectedCompanyId: "company", selectedCompany: { issuePrefix: "PAP" },
    } as ReturnType<typeof companyContext.useCompany>);
    vi.spyOn(agentChatsApi, "ensure").mockResolvedValue(chat);
    vi.spyOn(agentChatsApi, "list").mockResolvedValue([chat]);
    vi.spyOn(issuesApi, "listComments").mockResolvedValue([]);
    const startedAt = new Date(Date.now() - 61_000).toISOString();
    const run = {
      id: "run", agentId: "agent", issueId: "chat", status, adapterType: "paperclip_runner",
      createdAt: startedAt, startedAt, execution: { phase: "waiting_for_provider", label, lastConfirmedActivityAt: startedAt },
    } as LiveRunForIssue;
    const readRuns = vi.spyOn(heartbeatsApi, "liveRunsForIssue").mockResolvedValue([run]);
    let state: ReturnType<typeof useMinichat>;
    let pathname = "";
    function Host() {
      state = useMinichat();
      pathname = useLocation().pathname;
      return <MinichatHost />;
    }
    root = createRoot(container);
    try {
      await act(async () => root!.render(<QueryClientProvider client={client}><ThemeProvider>
        <MemoryRouter initialEntries={["/OTHER/routines"]}><MinichatProvider><Host /></MinichatProvider></MemoryRouter>
      </ThemeProvider></QueryClientProvider>));
      await act(async () => state.openMinichat(SAMPLE_RECORD_CONTEXT, "company"));
      if (label === null) {
        await vi.waitFor(() => expect(container.textContent).toContain("Working…"));
        expect(readRuns).not.toHaveBeenCalled();
        return;
      }
      const statusRow = () => Array.from(container.querySelectorAll('[role="status"]')).find(node => node.textContent === label);
      await vi.waitFor(() => expect(statusRow()).toBeDefined());
      const handoff = Array.from(container.querySelectorAll<HTMLAnchorElement>("a"))
        .find(link => link.textContent === "Open full chat");
      expect(handoff?.getAttribute("href")).toBe("/PAP/chats/test-agent");
      expect(container.textContent).not.toContain("Working…");
      expect(container.textContent?.includes("for any approval request")).toBe(provider === "openai_dot" && !routed);
      expect(readRuns).toHaveBeenCalledTimes(1);
      expect(readRuns.mock.calls[0]?.[0]).toBe("chat");
      if (routed) {
        readRuns.mockResolvedValue([{ ...run, execution: { ...run.execution!, phase: "working", label: "Working" } }]);
        await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(chat.id) }); });
        await vi.waitFor(() => expect(container.querySelector('[role="status"]')?.textContent).toBe("Working"));
        expect(container.textContent).not.toContain("for any approval request");
      }
      await act(async () => handoff!.click());
      expect(pathname).toBe("/PAP/chats/test-agent");
      expect(container.querySelector('[data-testid="minichat-thread"]')).toBeNull();
    } finally {
      await act(async () => root?.unmount());
      root = null;
      client.clear();
      connectivity.dispose();
    }
  });

  it("keeps Dot status through progress and clears delayed guidance when the run finishes", async () => {
    const connectivity = createConnectivityStore({ browserOnline: true });
    const client = createAppQueryClient({ connectivity });
    const chat = { id: "chat", companyId: "company", conversationAgentId: "agent", conversationUserId: "reader" } as Issue;
    client.setQueryData(queryKeys.auth.session, { user: { id: "reader" } });
    client.setQueryData(queryKeys.agents.list("company"), [{
      id: "agent", name: "Dot", urlKey: "dot", status: "running",
      adapterType: "paperclip_runner", adapterConfig: { provider: "openai_dot" },
    }]);
    vi.spyOn(companyContext, "useCompany").mockReturnValue({
      selectedCompanyId: "company", selectedCompany: { issuePrefix: "PAP" },
    } as ReturnType<typeof companyContext.useCompany>);
    vi.spyOn(agentChatsApi, "ensure").mockResolvedValue(chat);
    vi.spyOn(agentChatsApi, "list").mockResolvedValue([chat]);
    const readComments = vi.spyOn(issuesApi, "listComments").mockResolvedValue([]);
    const startedAt = new Date(Date.now() - 61_000).toISOString();
    const waiting = {
      id: "first", agentId: "agent", issueId: "chat", status: "running", adapterType: "paperclip_runner",
      createdAt: startedAt, startedAt,
      execution: { phase: "waiting_for_provider", label: "Waiting for Dot", lastConfirmedActivityAt: startedAt },
    } as LiveRunForIssue;
    const successor = { ...waiting, id: "next", execution: { ...waiting.execution!, phase: "working" as const, label: "Working" } };
    const readRuns = vi.spyOn(heartbeatsApi, "liveRunsForIssue").mockResolvedValue([waiting]);
    const reply = (runId: string) => ({
      id: "reply-" + runId, companyId: "company", issueId: "chat", authorType: "agent" as const,
      authorAgentId: "agent", authorUserId: null, metadata: null, presentation: null,
      createdAt: new Date(), updatedAt: new Date(), body: "Reply for " + runId, createdByRunId: runId,
    });
    let state: ReturnType<typeof useMinichat>;
    function Host() {
      state = useMinichat();
      return <MinichatHost />;
    }
    root = createRoot(container);
    try {
      await act(async () => root!.render(<QueryClientProvider client={client}><ThemeProvider>
        <MemoryRouter initialEntries={["/PAP/routines"]}><MinichatProvider><Host /></MinichatProvider></MemoryRouter>
      </ThemeProvider></QueryClientProvider>));
      const open = () => act(async () => state.openMinichat(SAMPLE_RECORD_CONTEXT, "company"));
      const refresh = () => act(async () => {
        await Promise.all([
          client.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(chat.id) }),
          client.invalidateQueries({ queryKey: queryKeys.issues.comments(chat.id) }),
        ]);
      });
      const status = () => container.querySelector('[role="status"]')?.textContent;
      await open();
      await vi.waitFor(() => expect(status()).toBe("Waiting for Dot"));
      const handoff = Array.from(container.querySelectorAll<HTMLAnchorElement>("a"))
        .find(link => link.textContent === "Open full chat");
      await act(async () => handoff!.click());
      expect(container.querySelector('[data-testid="minichat-thread"]')).toBeNull();

      readRuns.mockResolvedValue([successor]);
      readComments.mockResolvedValue([reply("first")]);
      await open();
      await vi.waitFor(() => expect(status()).toBe("Working"));
      await vi.waitFor(() => expect(container.textContent).toContain("Reply for first"));
      expect(container.textContent).toContain("for any approval request");
      expect(container.textContent).not.toContain("Waiting for Dot");

      readComments.mockResolvedValue([{ ...reply("next"), id: "progress", body: "Still checking" }, reply("first")]);
      await refresh();
      await vi.waitFor(() => expect(container.textContent).toContain("Still checking"));
      expect(status()).toBe("Working");
      expect(container.textContent).toContain("for any approval request");

      readRuns.mockResolvedValue([{ ...successor, execution: { ...successor.execution, phase: "finishing", label: "Finishing" } }]);
      readComments.mockResolvedValue([reply("next"), reply("first")]);
      await refresh();
      await vi.waitFor(() => expect(container.textContent).toContain("Reply for next"));
      expect(status()).toBe("Finishing");
      expect(container.textContent).not.toContain("for any approval request");

      vi.useFakeTimers();
      readRuns.mockResolvedValue([]);
      await refresh();
      await vi.waitFor(() => expect(status()).toBeUndefined());
      readRuns.mockClear();
      await act(async () => vi.advanceTimersByTimeAsync(6100));
      expect(readRuns).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("for any approval request");
      expect(container.textContent).not.toContain("Working…");

      readRuns.mockRejectedValue(new ApiError("Forbidden", 403, null));
      await refresh();
      await vi.waitFor(() => expect(status()).toBe("Chat status unavailable"));
      readRuns.mockClear();
      await act(async () => vi.advanceTimersByTimeAsync(6100));
      expect(readRuns).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Open full chat");
      expect(container.textContent).not.toContain("Waiting for Dot");
      expect(container.textContent).not.toContain("Working…");
    } finally {
      vi.useRealTimers();
      await act(async () => root?.unmount());
      root = null;
      client.clear();
      connectivity.dispose();
    }
  });

  it.each([false, true])("refreshes the open minichat session divider after 41 later messages (retry: %s)", async retry => {
    const connectivity = createConnectivityStore({ browserOnline: true });
    const client = createAppQueryClient({ connectivity });
    const chat = { id: "chat", companyId: "company", conversationAgentId: "agent" } as Issue;
    client.setQueryData(queryKeys.auth.session, { user: { id: "reader" } });
    client.setQueryData(queryKeys.agents.list("company"), [{ id: "agent", name: "Leo", status: "idle" }]);
    vi.spyOn(companyContext, "useCompany").mockReturnValue({ selectedCompanyId: "company" } as ReturnType<typeof companyContext.useCompany>);
    vi.spyOn(agentChatsApi, "ensure").mockResolvedValue(chat);
    vi.spyOn(agentChatsApi, "list").mockResolvedValueOnce([chat]).mockResolvedValue([{ ...chat, conversationBoundaryCommentId: "reset" }]);
    const queued = Array.from({ length: 41 }, (_, i) => ({
      id: "q" + i, companyId: "company", issueId: "chat", body: "Question " + i, authorType: "user" as const,
      authorUserId: "reader", authorAgentId: null, metadata: null, presentation: null,
      createdAt: new Date(i + 2), updatedAt: new Date(i + 2),
    })).reverse();
    const reply = { ...queued[0]!, id: "reply", body: "Old answer", authorType: "agent" as const,
      authorAgentId: "agent", authorUserId: null, createdAt: new Date(50) };
    vi.spyOn(issuesApi, "listComments").mockResolvedValueOnce(queued.slice(0, 40)).mockResolvedValue([reply, ...queued.slice(0, 39)]);
    const getComment = vi.spyOn(issuesApi, "getComment").mockResolvedValue({ ...queued[0]!, id: "reset", body: "/new", createdAt: new Date(1),
      conversationSessionGeneration: 1, conversationSessionStartedAt: new Date(51) });
    if (retry) getComment.mockRejectedValueOnce(new ApiError("Not found", 404, null));
    let state: ReturnType<typeof useMinichat>;
    function Host() {
      state = useMinichat();
      return <MinichatHost />;
    }
    root = createRoot(container);
    try {
      await act(async () => root!.render(<QueryClientProvider client={client}><ThemeProvider>
        <MemoryRouter initialEntries={["/PAP/routines"]}><MinichatProvider><Host /></MinichatProvider></MemoryRouter>
      </ThemeProvider></QueryClientProvider>));
      await act(async () => state.openMinichat(SAMPLE_RECORD_CONTEXT, "company"));
      const thread = () => container.querySelector('[data-testid="minichat-thread"]')?.textContent;
      await vi.waitFor(() => expect(thread()).toContain("Question 40"));
      await act(async () => {
        __liveUpdatesTestUtils.invalidateActivityQueries(client, "company",
          { entityType: "issue", entityId: "chat", action: "issue.conversation_session_started", actorType: "system" },
          { userId: "reader", agentId: null }, { pathname: "/PAP/routines", isForegrounded: true });
      });
      if (retry) {
        const retryButton = () => container.querySelector<HTMLButtonElement>('[role="alert"] button');
        await vi.waitFor(() => expect(retryButton()?.textContent).toBe("Retry"));
        expect(thread()).toContain("Old answer");
        await act(async () => retryButton()!.click());
      }
      await vi.waitFor(() => expect(thread()).toMatch(/Old answer.*New session.*Question 2.*Question 40/s));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(getComment).toHaveBeenCalledTimes(retry ? 2 : 1);
    } finally {
      await act(async () => root?.unmount());
      root = null;
      client.clear();
      connectivity.dispose();
    }
  });

  it("keeps the minichat session divider and send order with or without full chat batch and steering data", () => {
    const input = { companyId: "company", issueId: "chat", authorType: "user" as const, authorUserId: "board",
      authorAgentId: null, metadata: null, presentation: null, updatedAt: new Date(1), body: "Question" };
    const comments = ["a", "b", "steer", "reset", "next"].map((id, i) => ({
      ...input, id, createdAt: new Date(i + 1),
      ...(id === "reset" ? { body: "/new", conversationSessionGeneration: 1, conversationSessionStartedAt: new Date(8) } : {}),
    }));
    const projected = comments.map((row, i) => i < 2
      ? { ...row, consumedByRunId: "run", conversationAnchorAt: new Date(6), conversationAnchorSequence: 1 - i }
      : row.id === "steer" ? { ...row, steeredIntoRunId: "run", conversationAnchorAt: new Date(7) } : row);
    for (const rows of [comments, projected]) {
      const messages = minichatMessages(rows.slice().reverse());
      expect(messages.map(row => row.id)).toEqual(["a", "b", "steer", "reset", "next"]);
      expect(messages.filter(row => row.sessionStart).map(row => row.id)).toEqual(["reset"]);
    }
  });

  it("shows the same session divider in minichat even when the original question is outside the window", () => {
    const message = (id: string, body: string, time: number) => ({
      id, body, issueId: "issue", companyId: "company", authorType: "user" as const, authorUserId: "user",
      authorAgentId: null, presentation: null, metadata: null, createdAt: new Date(time), updatedAt: new Date(time),
    });
    const messages = minichatMessages([
      message("pending", "/new", 6),
      { ...message("reply", "Earlier result", 4), authorType: "agent", authorAgentId: "agent", authorUserId: null },
      message("after", "New request", 3),
      { ...message("reset", "/new", 2), conversationSessionGeneration: 1, conversationSessionStartedAt: new Date(5) },
    ]);
    root = createRoot(container);
    act(() => root!.render(<ThemeProvider><MinichatWindow open minimized={false} agents={[{ id: "agent", name: "Leo" } as Agent]}
      activeAgentId="agent" onSelectAgent={vi.fn()} context={SAMPLE_RECORD_CONTEXT} messages={messages}
      onSendMessage={vi.fn()} onMinimizeChange={vi.fn()} onClose={vi.fn()} reducedMotion /></ThemeProvider>));
    const text = container.querySelector('[data-testid="minichat-thread"]')?.textContent;
    expect(text).toMatch(/Earlier result.*New session.*New request.*\/new/s);
    expect(text?.match(/\/new/g)).toHaveLength(1);
  });

  it("renders MinichatWindow without a composer context chip, prevents horizontal scroll, and hides/disables dragging on mobile", () => {
    const sampleAgent = {
      id: "agent-1",
      name: "Mayer",
      role: "engineer",
      title: "Staff Engineer",
      status: "idle",
    } as unknown as Agent;

    const onSendMessage = vi.fn();
    const onOffsetChange = vi.fn();
    const matchMediaMock = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    vi.stubGlobal("matchMedia", matchMediaMock);

    root = createRoot(container);
    act(() => {
      root!.render(
        <MinichatWindow
          open
          minimized={false}
          agents={[sampleAgent]}
          activeAgentId="agent-1"
          onSelectAgent={vi.fn()}
          context={SAMPLE_RECORD_CONTEXT}
          messages={[
            {
              id: "msg-1",
              author: "user",
              body: "https://example.com/" + "very-long-unbroken-segment-".repeat(8),
              timestamp: "Just now",
              pageContext: SAMPLE_RECORD_CONTEXT,
            },
          ]}
          onSendMessage={onSendMessage}
          onMinimizeChange={vi.fn()}
          onClose={vi.fn()}
          offset={{ x: -200, y: 120 }}
          onOffsetChange={onOffsetChange}
          reducedMotion
        />,
      );
    });

    // Retained desktop offset is reset immediately when opening on mobile
    expect(onOffsetChange).toHaveBeenCalledWith({ x: 0, y: 0 });
    onOffsetChange.mockClear();

    // No extra info chip or detach button in composer
    expect(
      container.querySelector('[aria-label="Detach page context from next message"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain("Attach record context");

    // Drag grip is hidden on mobile (< md)
    const dragGrip = container.querySelector('[data-testid="minichat-drag-grip"]');
    expect(dragGrip).not.toBeNull();
    expect(dragGrip?.getAttribute("class")).toContain("hidden");
    expect(dragGrip?.getAttribute("class")).toContain("md:block");

    // Pointer drag is ignored on mobile viewports
    const dragHandle = container.querySelector('[data-testid="minichat-drag-handle"]');
    expect(dragHandle).not.toBeNull();
    act(() => {
      dragHandle!.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 100, clientY: 100 }),
      );
      dragHandle!.dispatchEvent(
        new MouseEvent("pointermove", { bubbles: true, clientX: 50, clientY: 140 }),
      );
    });
    expect(onOffsetChange).not.toHaveBeenCalled();

    // Thread container prevents horizontal scrolling
    const thread = container.querySelector('[data-testid="minichat-thread"]');
    expect(thread?.className).toContain("overflow-x-hidden");
    expect(thread?.className).toContain("min-w-0");

    // Sending a message invokes onSendMessage with body only (context always passed by host)
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    act(() => {
      nativeSetter?.call(textarea, "Check this record");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sendButton = container.querySelector(
      'button[aria-label="Send message"]',
    ) as HTMLButtonElement;
    act(() => {
      sendButton.click();
    });
    expect(onSendMessage).toHaveBeenCalledTimes(1);
    expect(onSendMessage).toHaveBeenCalledWith("Check this record");
  });
});
