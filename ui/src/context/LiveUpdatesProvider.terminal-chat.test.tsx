// @vitest-environment jsdom
import type { Issue } from "@paperclipai/shared";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveRunForIssue } from "../api/heartbeats";
import { issuesApi } from "../api/issues";
import { resolveInterruptibleIssueRun } from "../hooks/useStopStartingRun";
import { readFromIssueChatBootstrap, resetIssueChatBootstrapsForTest, startIssueChatBootstrap } from "../lib/issue-chat-bootstrap";
import { queryKeys } from "../lib/queryKeys";
import { LiveUpdatesProvider, useTaskRunLiveUpdates } from "./LiveUpdatesProvider";

const { pushToast } = vi.hoisted(() => ({ pushToast: vi.fn() }));
vi.mock("./CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1" } }),
}));
vi.mock("./ToastContext", () => ({ useToastActions: () => ({ pushToast }) }));
vi.mock("../lib/router", () => ({
  useLocation: () => ({ pathname: "/DEMO/chats/agent-1", search: "" }),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class Socket {
  static instances: Socket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  constructor() { Socket.instances.push(this); }
  send() {}
  close() { this.readyState = 3; }
}

describe("LiveUpdatesProvider terminal chat runs", () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.stubGlobal("WebSocket", Socket);
    Socket.instances = [];
    resetIssueChatBootstrapsForTest();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } });
    client.setQueryData(queryKeys.auth.session, { user: { id: "viewer" }, session: { id: "session", userId: "viewer" } });
    client.setQueryData(queryKeys.health, { deploymentMode: "authenticated" });
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(["present", "empty", "missing", "newer run", "pending bootstrap"] as const)(
    "clears a finished run in an unfocused chat before an older read settles (live cache %s)",
    async liveCache => {
      const chat = { id: liveCache === "pending bootstrap" ? "chat-bootstrap" : "chat-1", companyId: "company-1", assigneeAgentId: "agent-1", conversationAgentId: "agent-1" };
      const run: LiveRunForIssue = {
        id: "run-1", issueId: chat.id, agentId: chat.assigneeAgentId, agentName: "Dot",
        adapterType: "paperclip_runner", runtimeMode: "native", status: "running",
        invocationSource: "on_demand", triggerDetail: null, startedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(), finishedAt: null,
      };
      const runKeys = { live: queryKeys.issues.liveRuns(chat.id), active: queryKeys.issues.activeRun(chat.id),
        detail: queryKeys.issues.detail(chat.id) };
      client.setQueryData(queryKeys.companies.list("viewer"), { companies: [{ id: chat.companyId, issuePrefix: "DEMO" }] });
      client.setQueryData(queryKeys.agents.list(chat.companyId), [{ id: chat.assigneeAgentId }]);
      client.setQueryData(queryKeys.agentChats.detail(chat.companyId, "viewer", chat.assigneeAgentId), chat);
      client.setQueryData(runKeys.detail, { ...chat, executionRunId: liveCache === "present" ? run.id : null });
      const bootstrapPending = liveCache === "pending bootstrap";
      if (liveCache !== "missing" && !bootstrapPending) {
        client.setQueryData(runKeys.live, liveCache === "present" ? [run] : []);
      }
      client.setQueryData(runKeys.active, run);
      let resolveOldRead!: (value: LiveRunForIssue[]) => void;
      const oldRead = new Promise<LiveRunForIssue[]>(resolve => { resolveOldRead = resolve; });
      let resolveFreshRead!: (value: LiveRunForIssue[]) => void;
      const freshRead = new Promise<LiveRunForIssue[]>(resolve => { resolveFreshRead = resolve; });
      const liveRead = vi.fn<(options?: { signal?: AbortSignal }) => Promise<LiveRunForIssue[]>>()
        .mockImplementation(() => new Promise(() => {}));
      type BootstrapResponse = Awaited<ReturnType<typeof issuesApi.chatBootstrap>>;
      let resolveBootstrap!: (value: BootstrapResponse) => void;
      const bootstrap = new Promise<BootstrapResponse>(resolve => { resolveBootstrap = resolve; });
      if (bootstrapPending) {
        vi.spyOn(issuesApi, "chatBootstrap").mockReturnValueOnce(bootstrap);
        void startIssueChatBootstrap(client, chat.companyId, chat.id);
      } else {
        liveRead.mockReturnValueOnce(oldRead);
      }
      liveRead.mockReturnValueOnce(freshRead);
      const activeRead = vi.fn<() => Promise<LiveRunForIssue | null>>().mockImplementation(() => new Promise(() => {}));
      function Chat() {
        useTaskRunLiveUpdates({ ...chat, issueId: chat.id, issueQueryRef: chat.id });
        const { data: live } = useQuery({
          queryKey: runKeys.live,
          queryFn: ({ signal }) => readFromIssueChatBootstrap(client, runKeys.live, chat.id, item => item.liveRuns, liveRead, { signal }),
        });
        const { data: active } = useQuery({
          queryKey: runKeys.active,
          queryFn: ({ signal }) => readFromIssueChatBootstrap(client, runKeys.active, chat.id, item => item.activeRun, activeRead, { signal }),
        });
        const selected = resolveInterruptibleIssueRun(active, live);
        return selected ? <span>Working <button data-testid="stop" data-run={selected.id}>Stop</button></span> : <span>Idle</span>;
      }
      await act(async () => root.render(<QueryClientProvider client={client}><LiveUpdatesProvider><Chat /></LiveUpdatesProvider></QueryClientProvider>));
      await act(async () => vi.advanceTimersByTimeAsync(5));
      const socket = Socket.instances[0];
      await act(async () => socket.onopen?.());
      await act(async () => vi.advanceTimersByTimeAsync(305));
      expect(container.querySelector('[data-testid="stop"]')?.getAttribute("data-run")).toBe(run.id);
      await act(async () => {
        void client.invalidateQueries({ queryKey: runKeys.live, exact: true }, { cancelRefetch: false });
        await vi.advanceTimersByTimeAsync(5);
      });
      expect(liveRead).toHaveBeenCalledTimes(bootstrapPending ? 0 : 1);
      const nextRun = { ...run, id: "run-2" };
      const nextRunInCache = liveCache === "newer run";
      if (nextRunInCache) {
        await act(async () => client.setQueryData(runKeys.live, [nextRun]));
      }
      const displayedRunId = () => container.querySelector('[data-testid="stop"]')?.getAttribute("data-run") ?? null;
      let eventId = 0;
      const deliverTerminal = async (runId: string) => {
        await act(async () => socket.onmessage?.({ data: JSON.stringify({ id: ++eventId, companyId: chat.companyId,
          type: "heartbeat.run.status", createdAt: new Date().toISOString(),
          payload: { issueId: chat.id, agentId: run.agentId, runId, status: "succeeded" } }) }));
        await act(async () => vi.advanceTimersByTimeAsync(5));
      };
      await deliverTerminal("other-run");
      expect(container.querySelector('[data-testid="stop"]')?.getAttribute("data-run")).toBe(run.id);
      await deliverTerminal(run.id);
      expect(displayedRunId()).toBe(nextRunInCache ? nextRun.id : null);
      expect(client.getQueryData(runKeys.detail)).toMatchObject({ executionRunId: null });
      expect(Object.values(runKeys).map(key => client.getQueryState(key)?.error ?? null)).toEqual([null, null, null]);

      await act(async () => {
        if (bootstrapPending) {
          resolveBootstrap({ items: [{
            ref: chat.id,
            issue: chat as Issue,
            recentComments: { comments: [], hasMore: false, latestCommentId: null },
            commentInputFacts: [],
            recentActivity: [],
            recentRuns: [],
            interactions: [],
            attachments: [],
            liveRuns: [run],
            activeRun: run,
          }] });
        } else {
          resolveOldRead([run]);
        }
      });
      await act(async () => vi.advanceTimersByTimeAsync(5));
      expect(displayedRunId()).toBe(nextRunInCache ? nextRun.id : null);

      expect(liveRead).toHaveBeenCalledTimes(bootstrapPending ? 1 : 2);
      if (!bootstrapPending) expect(liveRead.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
      await act(async () => resolveFreshRead([nextRun]));
      await act(async () => vi.advanceTimersByTimeAsync(5));
      expect(container.querySelector('[data-testid="stop"]')?.getAttribute("data-run")).toBe(nextRun.id);
      await deliverTerminal(run.id);
      expect(container.querySelector('[data-testid="stop"]')?.getAttribute("data-run")).toBe(nextRun.id);
    },
  );
});
