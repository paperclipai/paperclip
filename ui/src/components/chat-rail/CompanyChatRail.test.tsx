// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentChatsApi } from "@/api/agentChats";
import { api } from "@/api/client";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
import { CompanyChatRail } from "./CompanyChatRail";

const fixtures = vi.hoisted(() => ({
  chats: [
    { id: "old", title: "Sebastian Heyneman’s message", isUnreadForMe: true },
    { id: "weekly", title: "Weekly wrap" },
    { id: "planning", title: "Planning" },
    { id: "roadmap", title: "Roadmap" },
  ],
  pinnedIds: ["old", "weekly", "planning"],
  newChat: { id: "fresh", title: "What changed?" },
}));

vi.mock("@/api/client", async importOriginal => ({
  ...await importOriginal<typeof import("@/api/client")>(),
  api: { get: vi.fn(), put: vi.fn() },
}));
vi.mock("@/api/agentChats", () => ({
  agentChatsApi: { list: vi.fn(), startThread: vi.fn() },
}));
vi.mock("@/api/issues", () => ({ issuesApi: { addComment: vi.fn() } }));
vi.mock("@/api/agents", () => ({
  agentsApi: { list: async () => [{ id: "agent-id", name: "Planner", status: "idle", adapterType: "claude_local" }] },
}));
vi.mock("@/api/projects", () => ({
  projectsApi: { get: async () => ({ id: "project-id", companyId: "company-id", name: "Tuolomne" }) },
}));
vi.mock("@/components/primary-agent/PrimaryAgentPresentation", () => ({
  usePrimaryAgentPresentation: () => ({ primaryAgentId: "agent-id", loading: false }),
}));
vi.mock("./ChatRailConversation", () => ({
  ChatRailConversation: ({ chat }: { chat: { title: string } }) => <div>Chat transcript for {chat.title}</div>,
}));

describe("company chat rail", () => {
  let root: Root;
  let host: HTMLDivElement;
  let client: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    fixtures.pinnedIds = ["old", "weekly", "planning"];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    client.setQueryData(queryKeys.auth.session, { user: { id: "board-id" } });
    vi.mocked(api.get).mockImplementation(async () => ({ pinnedIds: fixtures.pinnedIds }));
    vi.mocked(api.put).mockImplementation(async (_path, input) => {
      const { issueId, pinned } = input as { issueId: string; pinned: boolean };
      const rest = fixtures.pinnedIds.filter(id => id !== issueId);
      fixtures.pinnedIds = pinned ? [...rest, issueId].slice(-3) : rest;
      return { pinnedIds: fixtures.pinnedIds };
    });
    vi.mocked(agentChatsApi.list).mockResolvedValue([...fixtures.chats, fixtures.newChat] as Awaited<ReturnType<typeof agentChatsApi.list>>);
    vi.mocked(agentChatsApi.startThread).mockResolvedValue(fixtures.newChat as Awaited<ReturnType<typeof agentChatsApi.startThread>>);
    vi.mocked(issuesApi.addComment).mockResolvedValue({} as Awaited<ReturnType<typeof issuesApi.addComment>>);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    client.clear();
    host.remove();
  });

  async function render(children: ReactNode = <CompanyChatRail companyId="company-id" userId="board-id" />) {
    await act(() => root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/CO/projects/tuolomne"]}>{children}</MemoryRouter>
      </QueryClientProvider>,
    ));
    await vi.waitFor(() => expect(button("Unpin Weekly wrap")).toBeDefined());
  }

  function button(name: string) {
    return [...host.querySelectorAll("button")].find(item => (item.getAttribute("aria-label") ?? item.textContent?.trim()) === name);
  }

  async function click(name: string) {
    const control = button(name);
    expect(control, name).toBeDefined();
    await act(() => control!.click());
  }

  it("loads pinned tabs, shows unread, and toggles the panel with its tab and Escape", async () => {
    await render();
    expect(api.get).toHaveBeenCalledWith("/companies/company-id/chat-rail");
    expect(agentChatsApi.list).toHaveBeenCalledWith("company-id", true);
    expect(button("Sebastian Heyneman’s messageUnread")).toBeDefined();
    expect(host.querySelector("[role=dialog]")).toBeNull();

    await click("Weekly wrap");
    expect(host.querySelector("[role=dialog]")?.textContent).toContain("Chat transcript for Weekly wrap");
    await click("Weekly wrap");
    expect(host.querySelector("[role=dialog]")).toBeNull();
    await click("Weekly wrap");
    await act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(host.querySelector("[role=dialog]")).toBeNull();
    expect(document.activeElement).toBe(button("Weekly wrap"));
  });

  it("pins from history, evicts the oldest tab at three, and unpins", async () => {
    await render();
    await click("Chat history");
    await click("Pin Roadmap");
    await vi.waitFor(() => expect(button("Unpin Roadmap")).toBeDefined());
    expect(host.querySelectorAll("nav button[aria-label^=Unpin]")).toHaveLength(3);
    expect(button("Unpin Sebastian Heyneman’s message")).toBeUndefined();

    await click("Unpin Weekly wrap");
    await vi.waitFor(() => expect(button("Unpin Weekly wrap")).toBeUndefined());
    expect(api.put).toHaveBeenLastCalledWith("/companies/company-id/chat-rail", { issueId: "weekly", pinned: false });
  });

  it("sends the current project's title and ID to the default agent, then pins and opens the new chat", async () => {
    await render();
    await click("Agent");
    await vi.waitFor(() => expect(host.querySelector("[role=dialog]")?.textContent).toContain("Tuolomne"));
    const input = host.querySelector("textarea")!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "What changed?");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Send message");
    await vi.waitFor(() => expect(host.querySelector("[role=dialog]")?.textContent).toContain("Chat transcript for What changed?"));
    expect(agentChatsApi.startThread).toHaveBeenCalledWith("company-id", "agent-id", expect.any(String), "What changed?");
    expect(issuesApi.addComment).toHaveBeenCalledWith(
      "fresh", "Page context: Project Tuolomne (ID: project-id)\n\nWhat changed?", undefined, undefined, undefined, expect.any(String),
    );
    expect(api.put).toHaveBeenCalledWith("/companies/company-id/chat-rail", { issueId: "fresh", pinned: true });
    expect(host.querySelectorAll("nav button[aria-label^=Unpin]")).toHaveLength(3);
  });
});
