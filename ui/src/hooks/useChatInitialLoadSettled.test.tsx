// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Wrench } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AttentionSummary } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { EMPTY_ATTENTION_VIEW_COUNTS } from "@/lib/attention-views";
import { queryKeys } from "@/lib/queryKeys";
import { attentionApi } from "@/api/attention";
import { browserUseApi } from "@/api/browser-use";
import { issuesApi } from "@/api/issues";
import { recentTasksApi } from "@/api/recentTasks";
import { providerToolIconsApi } from "@/api/provider-tool-icons";
import { ProviderToolIcon, ProviderToolIconsProvider, useProviderToolIcons } from "@/components/ProviderToolIcon";
import { useCoordinatorAttentionCount } from "./useCoordinatorAttentionCount";
import { useRecentTasks } from "./useRecentTasks";
import { useTaskBrowsers } from "./useTaskBrowsers";
import { useTaskPanelPeople } from "./useTaskPanelPeople";
import {
  CHAT_CHROME_SETTLE_MAX_WAIT_MS,
  hasAgentChatPainted,
  isAgentChatRoute,
  markAgentChatPainted,
  resetAgentChatPaintedForTest,
  useChatInitialLoadSettled,
} from "./useChatInitialLoadSettled";

vi.mock("./useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({
    enabled: true,
    userId: "user-1",
    settled: true,
  }),
}));

vi.mock("@/context/ThemeContext", () => ({
  useResolvedTheme: () => "light",
}));

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

function renderInRoute(route: string, ui: ReactNode) {
  return act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[route]}>{ui}</MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.stubGlobal(
    "requestAnimationFrame",
    (cb: FrameRequestCallback) => setTimeout(() => cb(0), 16) as unknown as number,
  );
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  vi.stubGlobal(
    "requestIdleCallback",
    (cb: () => void) => setTimeout(cb, 50) as unknown as number,
  );
  vi.stubGlobal("cancelIdleCallback", (id: number) => clearTimeout(id));
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  localStorage.clear();
  sessionStorage.clear();
  resetAgentChatPaintedForTest();
  client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  client.clear();
  resetAgentChatPaintedForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("isAgentChatRoute", () => {
  it.each([
    ["/ACME/chats/codie", true],
    ["/ACME/chats/codie/", true],
    ["/chats/codie", true],
    ["/chats/agent%20one", true],
    ["/ACME/chats", false],
    ["/ACME/chats/", false],
    ["/ACME/issues", false],
    ["/ACME/issues/ACME-42", false],
    ["/ACME/decisions", false],
    ["/", false],
  ])("classifies %s as agentChatRoute=%s", (pathname, expected) => {
    expect(isAgentChatRoute(pathname)).toBe(expected);
  });
});

describe("useChatInitialLoadSettled", () => {
  it("stays false on /chats/:agentRef until markAgentChatPainted fires, then flips true on the next frame (even while other queries are still fetching)", async () => {
    void client
      .fetchQuery({
        queryKey: ["slow-sidebar-query"],
        queryFn: () => new Promise<string>(() => {}),
      })
      .catch(() => {});

    const states: boolean[] = [];
    function Probe() {
      states.push(useChatInitialLoadSettled());
      return null;
    }

    await renderInRoute("/ACME/chats/codie", <Probe />);
    expect(states[0]).toBe(false);

    // Even after 300ms (and with no queries or slow queries), must stay false until paint signal.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(states.at(-1)).toBe(false);

    // Conversation messages commit -> markAgentChatPainted() waits for the two-frame paint boundary.
    await act(async () => {
      markAgentChatPainted();
      await vi.advanceTimersByTimeAsync(16);
    });
    expect(hasAgentChatPainted()).toBe(false);
    expect(states.at(-1)).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(hasAgentChatPainted()).toBe(true);
    expect(states.at(-1)).toBe(true);
  });

  it("does not race ahead of conversation paint when no queries are fetching and 2,000ms elapse", async () => {
    const states: boolean[] = [];
    function Probe() {
      states.push(useChatInitialLoadSettled());
      return null;
    }

    await renderInRoute("/ACME/chats/codie", <Probe />);
    expect(states[0]).toBe(false);

    // With 0 queries fetching and 2s elapsed (beyond the old 1.5s timer), still false until paint signal!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(states.at(-1)).toBe(false);

    await act(async () => {
      markAgentChatPainted();
      await vi.advanceTimersByTimeAsync(40);
    });
    expect(states.at(-1)).toBe(true);
  });

  it("unblocks after CHAT_CHROME_SETTLE_MAX_WAIT_MS fallback even if paint never signals", async () => {
    const states: boolean[] = [];
    function Probe() {
      states.push(useChatInitialLoadSettled());
      return null;
    }

    await renderInRoute("/ACME/chats/codie", <Probe />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAT_CHROME_SETTLE_MAX_WAIT_MS - 20);
    });
    expect(states.at(-1)).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30);
    });
    expect(states.at(-1)).toBe(true);
  });

  it("is immediately true on non-chat routes", async () => {
    const states: boolean[] = [];
    function Probe() {
      states.push(useChatInitialLoadSettled());
      return null;
    }

    await renderInRoute("/ACME/issues", <Probe />);
    expect(states).toEqual([true]);
  });
});

describe("deferred sidebar/chrome/browsers queries on /chats/:agentRef", () => {
  const companyId = "company-1";
  const taskId = "12345678-1234-4234-8234-123456789abc";

  const summaryPayload: AttentionSummary = {
    companyId,
    generatedAt: "2026-04-01T10:00:00.000Z",
    deskBadgeCount: 3,
    totalCount: 3,
    waitingCount: 0,
    nextSnoozeAt: null,
    viewCounts: { ...EMPTY_ATTENTION_VIEW_COUNTS, mine: 3, all: 3 },
    countsBySourceKind: {
      agent_error_alert: 0,
      approval: 0,
      blocker_attention: 0,
      budget_alert: 0,
      decision: 3,
      failed_run: 0,
      issue_thread_interaction: 0,
      join_request: 0,
      productivity_review: 0,
      recovery_action: 0,
      review: 0,
    },
  };

  it("defers attention/summary, tool-icons, recent-tasks/summaries, and browsers until after first paint settle on /chats/:agentRef", async () => {
    const summarySpy = vi.spyOn(attentionApi, "summary").mockResolvedValue(summaryPayload);
    const toolIconsSpy = vi.spyOn(providerToolIconsApi, "list").mockResolvedValue({
      icons: [
        {
          gatewayToolName: "mcp.linear-abc123:list-issues",
          icons: [{ src: "https://cdn.example.com/linear.png", mimeType: "image/png" }],
        },
      ],
    });
    const recentListSpy = vi.spyOn(recentTasksApi, "list").mockResolvedValue({
      entries: [
        {
          issueId: taskId,
          recordedAt: "2026-04-01T10:00:00.000Z",
        },
      ],
    });
    const summariesSpy = vi.spyOn(issuesApi, "summaries").mockResolvedValue([]);
    const browsersSpy = vi.spyOn(browserUseApi, "list").mockResolvedValue([]);

    let finishBootstrap!: (value: string) => void;
    void client
      .fetchQuery({
        queryKey: ["agent-chat-bootstrap"],
        queryFn: () =>
          new Promise<string>((resolve) => {
            finishBootstrap = resolve;
          }),
      })
      .catch(() => {});

    function ToolIconConsumer() {
      const icons = useProviderToolIcons("mcp.linear-abc123:list-issues");
      return <ProviderToolIcon icons={icons} fallback={Wrench} testId="tool-icon" />;
    }

    function ChatChromeProbe() {
      const count = useCoordinatorAttentionCount(companyId, true);
      useRecentTasks({ companyId, userId: "user-1" });
      // Two subscribers mirroring IssueDetail + TaskSidePanel
      useTaskBrowsers(taskId, companyId);
      useTaskBrowsers(taskId, companyId);
      return (
        <ProviderToolIconsProvider companyId={companyId}>
          <span data-testid="attention-count">{count}</span>
          <ToolIconConsumer />
        </ProviderToolIconsProvider>
      );
    }

    await renderInRoute("/ACME/chats/codie", <ChatChromeProbe />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    // None of the non-critical sidebar/chrome/browsers queries may fire before chat settles.
    expect(summarySpy).not.toHaveBeenCalled();
    expect(toolIconsSpy).not.toHaveBeenCalled();
    expect(recentListSpy).not.toHaveBeenCalled();
    expect(summariesSpy).not.toHaveBeenCalled();
    expect(browsersSpy).not.toHaveBeenCalled();
    // Fallback taxonomy icon renders immediately while provider icons are deferred.
    expect(container.querySelector('[data-testid="tool-icon"]')?.tagName.toLowerCase()).toBe("svg");

    // Once conversation messages pass the two-frame paint boundary, all deferred queries load!
    await act(async () => {
      markAgentChatPainted();
      finishBootstrap("ok");
      await vi.advanceTimersByTimeAsync(40);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    expect(summarySpy).toHaveBeenCalledTimes(1);
    expect(toolIconsSpy).toHaveBeenCalledTimes(1);
    expect(recentListSpy).toHaveBeenCalledTimes(1);
    expect(summariesSpy).toHaveBeenCalledTimes(1);
    // Deduplicated across both subscribers into a single request!
    expect(browsersSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="attention-count"]')?.textContent).toBe("3");
    expect(container.querySelector('[data-testid="tool-icon"]')?.tagName.toLowerCase()).toBe("img");
  });

  it("preserves immediate fetching on non-chat pages", async () => {
    const summarySpy = vi.spyOn(attentionApi, "summary").mockResolvedValue(summaryPayload);
    const toolIconsSpy = vi.spyOn(providerToolIconsApi, "list").mockResolvedValue({ icons: [] });
    const browsersSpy = vi.spyOn(browserUseApi, "list").mockResolvedValue([]);

    function NonChatProbe() {
      useCoordinatorAttentionCount(companyId, true);
      useTaskBrowsers(taskId, companyId);
      return (
        <ProviderToolIconsProvider companyId={companyId}>
          <div />
        </ProviderToolIconsProvider>
      );
    }

    await renderInRoute("/ACME/issues/ACME-42", <NonChatProbe />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(summarySpy).toHaveBeenCalledTimes(1);
    expect(toolIconsSpy).toHaveBeenCalledTimes(1);
    expect(browsersSpy).toHaveBeenCalledTimes(1);
  });

  it("preserves cached assignee names in useTaskPanelPeople while deferring cold requests", async () => {
    const agentsSpy = vi.spyOn(agentsApi, "list").mockResolvedValue([]);
    const directorySpy = vi.spyOn(accessApi, "listUserDirectory").mockResolvedValue({ users: [] });

    client.setQueryData(queryKeys.agents.list(companyId), [
      { id: "agent-1", name: "Codie" } as Agent,
    ]);

    function PeopleProbe() {
      const chatChromeReady = useChatInitialLoadSettled();
      const { assigneeName } = useTaskPanelPeople(companyId, chatChromeReady);
      return <span data-testid="assignee">{assigneeName({ assigneeAgentId: "agent-1" })}</span>;
    }

    let finishBootstrap!: (value: string) => void;
    void client
      .fetchQuery({
        queryKey: ["agent-chat-bootstrap"],
        queryFn: () =>
          new Promise<string>((resolve) => {
            finishBootstrap = resolve;
          }),
      })
      .catch(() => {});

    await renderInRoute("/ACME/chats/codie", <PeopleProbe />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    // Cached name is visible immediately while cold fetches stay deferred.
    expect(container.querySelector('[data-testid="assignee"]')?.textContent).toBe("Codie");
    expect(agentsSpy).not.toHaveBeenCalled();
    expect(directorySpy).not.toHaveBeenCalled();

    await act(async () => {
      markAgentChatPainted();
      finishBootstrap("ok");
      await vi.advanceTimersByTimeAsync(40);
    });
    expect(directorySpy).toHaveBeenCalledTimes(1);
  });
});
