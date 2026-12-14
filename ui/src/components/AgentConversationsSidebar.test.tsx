// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { AgentConversationsSidebar } from "./AgentConversationsSidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent = (id: string, name: string) => ({ id, name, companyId: "company-1", urlKey: name.toLowerCase(), role: "general", title: null,
  status: "idle", adapterType: "process", adapterConfig: {}, runtimeConfig: {} }) as unknown as Agent;
const roster = [agent("a-1", "Alpha"), agent("b-1", "Bravo"), agent("c-1", "Charlie"), agent("d-1", "Delta")];
const query = <T,>(data: T) => ({ data, isSuccess: true, isPending: false, isFetched: true, error: null, status: "success", fetchStatus: "idle", refetch: vi.fn() });
const chats = [{ id: "chat-c", conversationAgentId: "c-1" }, { id: "chat-a", conversationAgentId: "a-1" }] as Issue[];

vi.mock("@/hooks/useAgentChatNavigation", () => ({
  useAgentChatNavigation: () => ({ companyId: "company-1", userId: "user-1", agents: query(roster), chats: query(chats), session: query({}) }),
  useOpenAgentChat: () => vi.fn(),
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", issuePrefix: "PAP" } }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewAgent: vi.fn() }) }));
vi.mock("@/hooks/useResourceMemberships", () => ({ useResourceMemberships: () => ({ isSuccess: false }), resourceMembershipState: () => "member" }));
vi.mock("./AgentChatPin", () => ({
  useAgentChatPins: () => ({ orderedKeys: [], error: null, reorder: vi.fn() }),
  agentChatPinKey: (companyId: string, id: string) => `agent-chat:${companyId}:${id}`,
  AgentChatPin: () => null,
}));

describe("AgentConversationsSidebar order", () => {
  let root: Root | null = null;
  let container: HTMLDivElement;
  afterEach(() => {
    act(() => root?.unmount());
    container.remove();
  });

  function namesAt(path: string) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}><AgentConversationsSidebar /></MemoryRouter>
    </QueryClientProvider>));
    return [...container.querySelectorAll('nav[aria-label="Agent conversations"] a')].map(link => link.getAttribute("aria-label"));
  }

  it("keeps an opened agent without a chat in its place instead of moving it to the top", () => {
    const expected = ["Open chat with Charlie", "Open chat with Alpha", "Open chat with Bravo", "Open chat with Delta"];
    expect(namesAt("/chats")).toEqual(expected);
    act(() => root?.unmount());
    container.remove();
    expect(namesAt("/chats/delta")).toEqual(expected);
  });
});
