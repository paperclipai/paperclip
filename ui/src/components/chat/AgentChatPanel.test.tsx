// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type AnchorHTMLAttributes } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
import { AgentChatConversationTasks } from "./AgentChatPanel";

vi.mock("@/api/issues", () => ({ issuesApi: { list: vi.fn() } }));
vi.mock("@/lib/router", () => ({
  Link: ({
    to, disableIssueQuicklook: _disableIssueQuicklook, ...props
  }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string; disableIssueQuicklook?: boolean }) => (
    <a href={to} {...props} />
  ),
}));
vi.mock("@/components/coordinator/CoordinatorChatTaskHandoffs", () => ({
  useCoordinatorChatTaskHandoffs: () => ({
    data: [],
    handoffs: [
      { id: "handoff-1", issueId: "task-1", identifier: "VET-1", title: "Handed-off task", status: "todo", createdAt: "2026-12-01T20:00:00Z" },
      { id: "handoff-2", issueId: "task-2", identifier: "VET-2", title: "Handed off to someone else", status: "todo", createdAt: "2026-12-01T20:01:00Z" },
    ],
    status: "success",
    fetchStatus: "idle",
    refetch: vi.fn(),
  }),
}));

it("refreshes directly assigned tasks on company task creation and retains chat handoffs without duplicates", async () => {
  const companyId = "company-1";
  const agentId = "agent-1";
  const existing = {
    id: "task-1", identifier: "VET-1", title: "Handed-off task", status: "todo",
    createdAt: new Date("2026-12-01T20:00:00Z"), updatedAt: new Date("2026-12-01T20:00:00Z"),
  };
  const created = {
    ...existing, id: "task-3", identifier: "VET-3", title: "New task from Engineer profile",
    createdAt: new Date("2026-12-01T20:02:00Z"), updatedAt: new Date("2026-12-01T20:02:00Z"),
  };
  const chat = { ...existing, id: "chat-1", identifier: "VET-4", title: "Standing conversation" };
  const list = vi.mocked(issuesApi.list);
  list.mockResolvedValue([existing, chat] as Awaited<ReturnType<typeof issuesApi.list>>);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previousActEnvironment = environment.IS_REACT_ACT_ENVIRONMENT;
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <AgentChatConversationTasks conversationIssueId="chat-1" companyId={companyId} agentId={agentId} />
      </QueryClientProvider>,
    ));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const rows = () => [...container.querySelectorAll("[data-testid=agent-chat-task-row]")];
    expect(rows().map((row) => row.getAttribute("href"))).toEqual(["/issues/VET-2", "/issues/VET-1"]);

    list.mockResolvedValue([created, existing, chat] as Awaited<ReturnType<typeof issuesApi.list>>);
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.issues.list(companyId) });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(list).toHaveBeenLastCalledWith(companyId, expect.objectContaining({ assigneeAgentId: agentId }));
    expect(rows().map((row) => row.getAttribute("href"))).toEqual(["/issues/VET-3", "/issues/VET-2", "/issues/VET-1"]);
    expect(container.textContent).toContain("New task from Engineer profile");
  } finally {
    await act(async () => root.unmount());
    environment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    client.clear();
  }
});
