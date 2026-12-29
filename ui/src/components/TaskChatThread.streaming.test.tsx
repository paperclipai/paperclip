// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { TooltipProvider } from "@/components/ui/tooltip";

const seen = vi.hoisted(() => ({
  transcripts: new Map<string, unknown[]>(),
  thread: [] as Record<string, unknown>[],
  composer: [] as Record<string, unknown>[],
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ enabled: false, loaded: true }) }));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: true, loaded: true }) }));
vi.mock("@/hooks/useIssuePlanDocument", () => ({ useIssuePlanDocument: () => ({ data: null }) }));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/issues/issue", hash: "", search: "", key: "test", state: null }),
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/components/transcript/useLiveRunTranscripts", () => ({
  useLiveRunTranscripts: () => ({ transcriptByRun: new Map(seen.transcripts), isInitialHydrating: false, truncatedRunIds: new Set() }),
}));
vi.mock("@/components/transcript/useNativeRunTranscripts", () => ({
  useNativeRunTranscripts: () => ({ transcriptByRun: new Map(seen.transcripts), errorsByRun: new Map(), hydratedRunIds: new Set(), terminalHydratedRunIds: new Set() }),
}));
vi.mock("@/components/task-chat/TaskChatThreadView", async (original) => ({
  ...await original<object>(),
  TaskChatThreadView: (props: Record<string, unknown>) => { seen.thread.push(props); return <div>{props.tail as never}</div>; },
}));
vi.mock("@/components/task-chat/TaskChatComposer", async (original) => ({
  ...await original<object>(),
  TaskChatComposer: (props: Record<string, unknown>) => { seen.composer.push(props); return null; },
}));

import { TaskChatThread } from "./TaskChatThread";

const COMMENT_COUNT = 400;
const at = (second: number) => new Date(Date.UTC(2026, 7, 25, 18, 0, second)).toISOString();

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let bodyReads: number;
let bodyReadLimit: number;

beforeEach(() => {
  seen.transcripts.clear();
  seen.thread.length = 0;
  seen.composer.length = 0;
  bodyReads = 0;
  bodyReadLimit = Infinity;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  flushSync(() => root.unmount());
  client.clear();
  container.remove();
});

function longHistory() {
  return Array.from({ length: COMMENT_COUNT }, (_, index) => ({
    id: `comment-${index}`, companyId: "company-1", issueId: "issue-1", authorType: "user", authorAgentId: null,
    authorUserId: "user-1", presentation: null, metadata: null, createdAt: new Date(at(index)), updatedAt: new Date(at(index)),
    get body() {
      bodyReads += 1;
      if (bodyReads > bodyReadLimit) throw new Error(`More than ${bodyReadLimit} message reads`);
      return `Message ${index}`;
    },
  }));
}

it.each(["legacy", "native"] as const)("leaves a long history and the message box alone while a %s reply streams", async (runtimeMode) => {
  const comments = longHistory();
  const activeRun = {
    id: "live-run", runtimeMode, status: "running", invocationSource: "issue", triggerDetail: null,
    startedAt: at(COMMENT_COUNT + 1), finishedAt: null, createdAt: at(COMMENT_COUNT + 1), agentId: "agent-1",
    agentName: "Runner", adapterType: runtimeMode === "native" ? "paperclip_runner" : "claude_local",
  };
  const show = (text: string) => {
    seen.transcripts.set("live-run", [{ kind: "assistant", ts: at(COMMENT_COUNT + 2), text, channel: "progress" }]);
    flushSync(() => root.render(
      <QueryClientProvider client={client}><ThemeProvider><TooltipProvider>
        <TaskChatThread {...{
          issueId: "issue-1", companyId: "company-1", conversationMode: true, issueStatus: "in_progress", comments,
          onAdd: async () => {}, onRetryFailedRun: async () => {},
          activeRun,
        } as unknown as ComponentProps<typeof TaskChatThread>} />
      </TooltipProvider></ThemeProvider></QueryClientProvider>,
    ));
  };

  show("One");
  await vi.waitFor(() => {
    expect(container.textContent).toContain("One");
    expect(seen.thread.at(-1)?.items).toHaveLength(COMMENT_COUNT);
  }, { timeout: 5_000 });
  show("One two");
  const settled = seen.thread.at(-1)!;
  const composerRenders = seen.composer.length;
  expect(composerRenders).toBeGreaterThan(0);
  expect(bodyReads).toBeGreaterThanOrEqual(COMMENT_COUNT);

  bodyReadLimit = bodyReads;
  for (const text of ["One two three", "One two three four", "One two three four five"]) show(text);
  const streamed = seen.thread.at(-1)!;
  expect(container.textContent).toContain("One two three four five");
  expect(streamed).not.toBe(settled);
  const changed = Object.keys(streamed).filter((key) => !Object.is(streamed[key], settled[key]));
  expect(changed.filter((key) => !["tail", "contentKey", "header"].includes(key))).toEqual([]);
  expect(seen.composer).toHaveLength(composerRenders);
});
