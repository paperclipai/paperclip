// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ISSUE_SUMMARIES_MAX_IDS, type ConversationTaskHandoff } from "@paperclipai/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { IssueChatComment } from "@/lib/issue-chat-messages";
import { queryKeys } from "@/lib/queryKeys";
import { useChatTaskSummaries } from "./useChatTaskSummaries";

const summaries = vi.hoisted(() => vi.fn());
vi.mock("@/api/issues", () => ({ issuesApi: { summaries } }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ enabled: true, userId: "user-1" }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let reads = 0;
let readLimit = 0;
const taskId = (index: number) => `task-${String(index).padStart(4, "0")}`;
function messages(from: number, to: number): IssueChatComment[] {
  return Array.from({ length: to - from }, (_, offset) => ({
    id: `comment-${from + offset}`,
    get metadata() {
      reads += 1;
      if (reads > readLimit) throw new Error(`Read ${reads} comments, limit ${readLimit}`);
      return { version: 1, sections: [], chatMessage: { sourceTaskId: taskId(from + offset) } };
    },
  }) as unknown as IssueChatComment);
}
const handoffs = [{ id: "handoff", issueId: "covered", identifier: "PAP-1", title: "Covered", status: "blocked" }] as ConversationTaskHandoff[];

afterEach(() => summaries.mockReset());

it("reads each message of a long chat once, asks in batches and keeps results stable", async () => {
  summaries.mockImplementation(async (_company: string, ids: string[]) => ids.map((id) => ({
    id, identifier: id, title: `Title ${id}`,
    ...(id === "covered" ? { status: "blocked", blockerAttention: { state: "covered" } } : { status: "in_progress", displayStatus: "monitoring" }),
  })));
  let latest!: ReturnType<typeof useChatTaskSummaries>;
  function Reader({ comments }: { comments: IssueChatComment[] }) {
    latest = useChatTaskSummaries("company-1", comments, handoffs);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const client = new QueryClient();
  const render = (comments: IssueChatComment[]) => act(async () => {
    root.render(<QueryClientProvider client={client}><Reader comments={comments} /></QueryClientProvider>);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const recent = messages(300, 600);
  readLimit = 300;
  await render(recent);
  await vi.waitFor(() => expect(latest.tasks.size).toBe(301));
  expect(summaries).toHaveBeenCalledTimes(Math.ceil(301 / ISSUE_SUMMARIES_MAX_IDS));
  expect(summaries.mock.calls.every(([, ids]) => ids.length <= ISSUE_SUMMARIES_MAX_IDS)).toBe(true);
  expect(latest.tasks.get(taskId(300))?.displayStatus).toBe("monitoring");
  expect(latest.handoffs[0]).toMatchObject({ status: "blocked", blockerAttention: { state: "covered" } });

  const settled = latest;
  await render(recent);
  expect(latest).toBe(settled);

  readLimit += 600;
  await render([...messages(0, 300), ...recent]);
  await vi.waitFor(() => expect(latest.tasks.size).toBe(601));
  expect(latest.tasks.get(taskId(0))?.title).toBe(`Title ${taskId(0)}`);
  act(() => root.unmount());
});

it("leaves the sidebar's copy of the same tasks alone", async () => {
  summaries.mockImplementation(async (_company: string, ids: string[]) => ids.map((id) => ({ id, title: id, status: "todo" })));
  const client = new QueryClient();
  const sidebarKey = queryKeys.issues.summaryBatch("company-1", "user-1", ["covered"]);
  const sidebarRows = [{ id: "covered", isRecentEligibleForMe: true }];
  client.setQueryData(sidebarKey, sidebarRows, { updatedAt: 0 });
  let loaded = 0;
  const none: IssueChatComment[] = [];
  function Reader() {
    loaded = useChatTaskSummaries("company-1", none, handoffs).tasks.size;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<QueryClientProvider client={client}><Reader /></QueryClientProvider>));
  await act(async () => { await vi.waitFor(() => expect(summaries).toHaveBeenCalled()); });
  await vi.waitFor(() => expect(loaded).toBe(1));
  expect(client.getQueryData(sidebarKey)).toBe(sidebarRows);
  await client.invalidateQueries({ queryKey: sidebarKey });
  expect(summaries).toHaveBeenCalledTimes(2);
  act(() => root.unmount());
});
