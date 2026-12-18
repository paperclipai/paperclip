// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueThreadInteraction } from "@paperclipai/shared";

const sidebarState = vi.hoisted(() => ({ isMobile: false }));

vi.mock("@/lib/ui-refresh", () => ({
  uiRefresh: true,
  saveUiRefresh: vi.fn(),
  uiStyle: (_production: string, refresh: string) => refresh,
}));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/issues/issue-1", hash: "", search: "", key: "test", state: null }),
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));
vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: sidebarState.isMobile }),
}));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: false, loaded: true }),
}));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true, loaded: true }),
}));
vi.mock("@/hooks/useIssuePlanDocument", () => ({
  useIssuePlanDocument: () => ({ data: null }),
}));
vi.mock("@/components/transcript/useLiveRunTranscripts", () => ({
  useLiveRunTranscripts: () => ({
    transcriptByRun: new Map(),
    isInitialHydrating: false,
    hydratedRunIds: undefined,
    truncatedRunIds: new Set(),
  }),
}));
vi.mock("@/components/transcript/useNativeRunTranscripts", () => ({
  useNativeRunTranscripts: () => ({
    transcriptByRun: new Map(),
    errorsByRun: new Map(),
    hydratedRunIds: undefined,
    terminalHydratedRunIds: new Set(),
  }),
}));

import { ThemeProvider } from "@/context/ThemeContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TaskChatThread } from "../TaskChatThread";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mockGeometry(el: HTMLElement, metrics: { clientHeight?: number; scrollHeight?: number; height?: number }) {
  if (metrics.clientHeight !== undefined) {
    Object.defineProperty(el, "clientHeight", { configurable: true, value: metrics.clientHeight });
  }
  if (metrics.scrollHeight !== undefined) {
    Object.defineProperty(el, "scrollHeight", { configurable: true, value: metrics.scrollHeight });
  }
  if (metrics.height !== undefined) {
    el.getBoundingClientRect = () =>
      ({
        top: 0,
        left: 0,
        right: 400,
        bottom: metrics.height!,
        width: 400,
        height: metrics.height!,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
  }
}

function pendingQuestionInteraction(): IssueThreadInteraction {
  return {
    id: "interaction-question-1",
    companyId: "company-1",
    issueId: "issue-1",
    kind: "ask_user_questions",
    title: "Choose deployment region",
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
    createdAt: new Date("2026-08-25T18:00:01.000Z"),
    updatedAt: new Date("2026-08-25T18:00:01.000Z"),
    resolvedAt: null,
    payload: {
      version: 1,
      questions: [
        {
          id: "region-q",
          prompt: "Which region should this workspace use?",
          selectionMode: "single",
          required: true,
          options: [
            { id: "us-east-1", label: "us-east-1" },
            { id: "eu-west-1", label: "eu-west-1" },
          ],
        },
      ],
    },
    result: null,
  } as IssueThreadInteraction;
}

describe("TaskChatThread question card scroll-scrub with UI Refresh", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let queryClient: QueryClient;
  let originalRaf: typeof requestAnimationFrame;
  let originalCancelRaf: typeof cancelAnimationFrame;

  beforeEach(() => {
    sidebarState.isMobile = false;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    originalRaf = window.requestAnimationFrame;
    originalCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(performance.now());
      return 1;
    }) as typeof requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn();
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container.remove();
    queryClient.clear();
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
  });

  it.each([false, true])(
    "folds a pending ask_user_questions card on scroll and restores answer controls on expand (mobile=%s)",
    async (mobile) => {
      sidebarState.isMobile = mobile;
      const onSubmitInteractionAnswers = vi.fn().mockResolvedValue(undefined);
      root = createRoot(container);
      act(() => {
        root!.render(
          <QueryClientProvider client={queryClient}>
            <ThemeProvider>
              <TooltipProvider>
                <TaskChatThread
                  comments={[]}
                  interactions={[pendingQuestionInteraction()]}
                  onAdd={vi.fn().mockResolvedValue(undefined)}
                  onSubmitInteractionAnswers={onSubmitInteractionAnswers}
                  issueStatus="in_progress"
                />
              </TooltipProvider>
            </ThemeProvider>
          </QueryClientProvider>,
        );
      });

      const thread = container.querySelector<HTMLElement>('[data-testid="task-chat-thread"]')!;
      const scroller = container.querySelector<HTMLElement>('[data-testid="task-chat-scroller"]')!;
      const dock = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-dock"]')!;
      const takeover = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-takeover"]')!;
      const body = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-takeover-body"]')!;

      mockGeometry(scroller, { clientHeight: 600, scrollHeight: 1800, height: 600 });
      scroller.scrollTop = 1200;
      mockGeometry(dock, { height: 480 });
      mockGeometry(takeover, { height: 380 });
      mockGeometry(body, { clientHeight: 300, scrollHeight: 300, height: 300 });

      expect(thread.dataset.takeoverScrollScrub).toBe("true");
      expect(takeover.dataset.scrubbedCompact).toBeUndefined();
      expect(body.inert).toBe(false);

      act(() => {
        scroller.scrollTop = 900;
        scroller.dispatchEvent(new Event("scroll"));
      });

      expect(takeover.dataset.scrubbedCompact).toBe("true");
      expect(body.style.maxHeight).toBe("0px");
      expect(body.inert).toBe(true);

      const expandButton = mobile
        ? Array.from(takeover.querySelectorAll<HTMLButtonElement>("button")).find(
            (button) => button.textContent?.trim() === "See more",
          )
        : takeover.querySelector<HTMLButtonElement>('button[aria-label^="Expand "]');
      expect(expandButton).toBeTruthy();

      act(() => {
        expandButton!.click();
      });

      expect(takeover.dataset.scrubbedCompact).toBeUndefined();
      expect(body.style.maxHeight).toBe("");
      expect(body.inert).toBe(false);

      const optionControl = Array.from(body.querySelectorAll<HTMLElement>('[role="radio"], label, button')).find(
        (el) => el.textContent?.includes("us-east-1"),
      );
      expect(optionControl).toBeTruthy();
      act(() => {
        optionControl!.click();
      });

      const submitButton = Array.from(body.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.includes("Submit"),
      );
      expect(submitButton).toBeTruthy();
      await act(async () => {
        submitButton!.click();
      });

      expect(onSubmitInteractionAnswers).toHaveBeenCalledOnce();
    },
  );
});
